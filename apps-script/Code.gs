/**
 * 馬拉松跑者 3D 跳躍閃避 — Google Apps Script 網頁應用程式＋線上排行榜
 *
 * 檔案：Code.gs、Index.html（經典賽道）、Kanazawa.html＋KzData.html＋KzCity.html（金澤賽道，網址加 ?course=kanazawa）
 * 部署：部署 → 新增部署作業 → 類型「網頁應用程式」
 * 更新：部署 → 管理部署作業 → 編輯 → 版本選「新版本」→ 部署（/exec 網址不變）
 *   執行身分：我　／　誰可以存取：任何人
 * 第一次有人送出成績時，會自動在你的 Google 雲端硬碟建立「馬拉松跑者排行榜」試算表。
 * 想先看到試算表，可在編輯器選擇函式 setup 按「執行」，網址會印在執行紀錄裡。
 */

// 經典賽道與金澤賽道分開排名；舊的「成績」工作表保留當備份，不再讀取
const SHEET_NAME = '成績（分賽道）';
const HEADERS = ['時間戳記', '姓名', '分數', '距離(K)', '比賽時間(秒)', '比賽時間', '完賽', '賽道', '造型'];
const COURSES = ['classic', 'kanazawa'];
const NAME_MAX = 12;

function doGet(e) {
  if (e && e.parameter && e.parameter.action === 'top') {
    return json_(getTop({ name: e.parameter.name || '', course: e.parameter.course || '' }));
  }
  // ?course=kanazawa → 金澤賽道版
  const kanazawa = e && e.parameter && e.parameter.course === 'kanazawa';
  const page = kanazawa
    ? HtmlService.createTemplateFromFile('Kanazawa').evaluate()   // 內嵌 KzData、KzCity 兩個檔案
    : HtmlService.createHtmlOutputFromFile('Index');
  return page
    .setTitle(kanazawa ? '馬拉松跑者 · 金澤賽道' : '馬拉松跑者 3D 跳躍閃避')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1.0, viewport-fit=cover')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

/** 把另一個 HTML 檔的內容嵌進頁面（金澤版的街景資料與程式） */
function include(name) {
  return HtmlService.createHtmlOutputFromFile(name).getContent();
}

/** 供 GitHub Pages 版跨網域送成績（Content-Type: text/plain，避免 CORS 預檢） */
function doPost(e) {
  try {
    const body = JSON.parse(e.postData.contents || '{}');
    if (body.action === 'submit') return json_(submitScore(body));
    return json_(getTop(body));
  } catch (err) {
    return json_({ ok: false, error: String(err) });
  }
}

function setup() {
  const ss = getSpreadsheet_();
  Logger.log('排行榜試算表：' + ss.getUrl());
}

/** 送出一筆成績，回傳前 10 名與此玩家名次 */
function submitScore(rec) {
  const name = cleanName_(rec && rec.name);
  if (!name) return { ok: false, error: '缺少姓名' };
  const score = Math.max(0, Math.min(1e7, Math.floor(Number(rec.score) || 0)));
  const dist = Math.max(0, Math.min(1000, Number(rec.dist) || 0));
  const time = Math.max(0, Math.min(360000, Math.floor(Number(rec.time) || 0)));
  const finished = rec.finished ? '是' : '';
  const course = cleanCourse_(rec.course);
  const look = cleanLook_(rec.look);

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    getSheet_().appendRow([new Date(), name, score, Math.round(dist * 100) / 100, time, fmtTime_(time), finished, course, look]);
  } finally {
    lock.releaseLock();
  }
  return getTop({ name: name, course: course, runScore: score });
}

/** 每人取最佳一次（依分數），排出前 10 名；只算同一條賽道 */
function getTop(opts) {
  const course = cleanCourse_(opts && opts.course);
  const sheet = getSheet_();
  const n = sheet.getLastRow() - 1;
  const best = {};
  if (n > 0) {
    const rows = sheet.getRange(2, 1, n, HEADERS.length).getValues();
    rows.forEach(function (r) {
      if ((r[7] || 'classic') !== course) return;
      const name = String(r[1]);
      const item = { name: name, score: Number(r[2]) || 0, dist: Number(r[3]) || 0, time: Number(r[4]) || 0, finished: r[6] === '是', look: String(r[8] || '') };
      const cur = best[name];
      if (!cur || item.score > cur.score || (item.score === cur.score && item.dist > cur.dist)) {
        if (cur && cur.bestFinish) item.bestFinish = cur.bestFinish;
        best[name] = item;
      }
      // 完賽時間另外記最佳（最短）
      if (item.finished) {
        const b = best[name];
        if (!b.bestFinish || item.time < b.bestFinish) b.bestFinish = item.time;
      }
    });
  }
  const list = Object.keys(best).map(function (k) { return best[k]; });
  list.sort(function (a, b) { return b.score - a.score || b.dist - a.dist; });
  const me = cleanName_(opts && opts.name);
  let myRank = 0;
  list.forEach(function (it, i) { if (it.name === me) myRank = i + 1; });
  // 這一場成績在排行榜上的名次（跟其他人的最佳成績比，不用自己以前的紀錄）
  let run = null;
  if (opts && opts.runScore !== undefined) {
    const rs = Number(opts.runScore) || 0;
    run = { rank: 1 + list.filter(function (it) { return it.name !== me && it.score > rs; }).length, total: list.length };
  }
  return {
    ok: true,
    version: 2,
    course: course,
    run: run,
    total: list.length,
    myRank: myRank,
    top: list.slice(0, 10).map(function (it, i) {
      return { rank: i + 1, name: it.name, score: it.score, dist: it.dist, finish: it.bestFinish ? fmtTime_(it.bestFinish) : '',
        look: parseLook_(it.look) };   // 得名那一次（最高分）的造型
    }),
    // 頒獎台用：每人最佳完賽時間（快到慢）
    finishers: list.filter(function (it) { return it.bestFinish; })
      .sort(function (a, b) { return a.bestFinish - b.bestFinish; })
      .slice(0, 200)
      .map(function (it) { return { name: it.name, time: it.bestFinish }; })
  };
}

function getSpreadsheet_() {
  const props = PropertiesService.getScriptProperties();
  let id = props.getProperty('SHEET_ID');
  if (id) {
    try { return SpreadsheetApp.openById(id); } catch (e) { /* 試算表被刪除，重建 */ }
  }
  const ss = SpreadsheetApp.create('馬拉松跑者排行榜');
  const sh = ss.getSheets()[0];
  sh.setName(SHEET_NAME);
  sh.appendRow(HEADERS);
  sh.setFrozenRows(1);
  sh.getRange(1, 1, 1, HEADERS.length).setFontWeight('bold');
  props.setProperty('SHEET_ID', ss.getId());
  return ss;
}

function getSheet_() {
  const ss = getSpreadsheet_();
  let sh = ss.getSheetByName(SHEET_NAME);
  if (!sh) {                      // 第一次：建立新的分賽道工作表（等於排行榜從零開始）
    sh = ss.insertSheet(SHEET_NAME, 0);
    sh.appendRow(HEADERS);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, HEADERS.length).setFontWeight('bold');
  }
  return sh;
}

function cleanCourse_(c) {
  return COURSES.indexOf(String(c || '')) >= 0 ? String(c) : 'classic';
}

/** 只留下造型需要的欄位，避免存入奇怪的資料 */
function cleanLook_(raw) {
  let o = raw;
  if (typeof o === 'string') { try { o = JSON.parse(o); } catch (e) { o = null; } }
  if (!o || typeof o !== 'object') return '';
  const out = {};
  const color = /^#[0-9a-fA-F]{6}$/, word = /^[a-z]{1,12}$/;
  ['skin', 'hairColor', 'shorts', 'shoes'].forEach(function (k) { if (color.test(String(o[k] || ''))) out[k] = String(o[k]); });
  ['hair', 'hat', 'glasses', 'outfit'].forEach(function (k) { if (word.test(String(o[k] || ''))) out[k] = String(o[k]); });
  if (o.gender === 'f' || o.gender === 'm') out.gender = o.gender;
  const bib = String(o.bib || '').replace(/[^0-9]/g, '').slice(0, 5);
  if (bib) out.bib = bib;
  return JSON.stringify(out);
}

function parseLook_(s) {
  try { return s ? JSON.parse(s) : null; } catch (e) { return null; }
}

function cleanName_(s) {
  return String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, NAME_MAX);
}

function fmtTime_(sec) {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h + ':' + ('0' + m).slice(-2) + ':' + ('0' + s).slice(-2);
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
