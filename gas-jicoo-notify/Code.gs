/**
 * Jicooの予約をDiscordに通知する（実装指示_87）
 *
 * 流れ:
 *   Jicoo（予約が入る）→ Webhook（POST）→ このウェブアプリ（doPost）
 *     → Discordのウェブフックに投稿（メンション付き）→ スプレッドシートに1行記録
 *
 * 動画の視聴ページ（gas/Code.gs）とは別のApps Scriptのプロジェクトとして動かす。
 *
 * 値はコードに書かない。全部スクリプトプロパティから読む:
 *   DISCORD_WEBHOOK_URL … 通知先チャンネルのウェブフックURL
 *   MENTION_USER_IDS    … メンションする人のDiscordユーザーID（カンマ区切りで複数可。空ならメンションなし）
 *   LOG_SHEET_ID        … 記録するスプレッドシートのID（空なら記録をとばして通知だけする）
 *   WEBHOOK_KEY         … 合言葉。setupKey() が自動で入れる
 *
 * 手で動かす関数:
 *   setupKey()   … 合言葉を作って、Jicooに登録するURLをログに出す（すでにあれば作り直さない）
 *   resetKey()   … 合言葉を作り直す（Jicooに登録したURLも付け替えが要る）
 *   testNotify() … 見本の予約データで、Discordに「【テスト】」付きの通知を1通出す
 *
 * Jicooの署名（Jicoo-Webhook-Signature ヘッダ）は、doPost がヘッダを読めないので検証できない。
 * 代わりに、URLの ?key=合言葉 で守る。
 *
 * Jicooが送ってくる形（公式のデベロッパーポータルで確認した項目名）:
 *   { webhookId, event, createdAt,
 *     object: { uid, eventTypeUid, status, timeZone, startedAt, endedAt,
 *               cancelReason, cancelledAt, cancelledBy,
 *               contact: { name, email },
 *               answers: [{ question, content, questionCode, contentCode }],
 *               tracking: {...}, downloadLink } }
 *   電話番号・Web会議のURL・予約の詳細のURLは、公式の一覧には無い。
 *   もし届いたら拾えるように、ありそうな名前だけ見ている（PHONE_KEYS・MEETING_URL_KEYS・DETAIL_URL_KEYS）。
 */

var LOG_TAB = '予約通知ログ';
var LOG_HEADERS = ['受け取った日時', 'event', 'webhookId', '面談の日時', 'お名前', '通知の結果', '届いたJSONそのまま'];

/** event ごとの見出し。ここに無い event は通知しない（記録だけ） */
var EVENT_TITLES = {
  guest_booked: '🟢 個別相談の予約が入りました',
  guest_rescheduled: '🟡 個別相談の日時が変更されました',
  host_rescheduled: '🟡 個別相談の日時が変更されました',
  guest_cancelled: '🔴 個別相談がキャンセルされました',
  host_cancelled: '🔴 個別相談がキャンセルされました',
  host_booking_request_accepted: '🟢 個別相談の予約が確定しました',
  // 指示の表には無いが、公式の一覧にある event。承認待ちの予約に気づけないと困るので通知する
  guest_booking_request_created: '🟠 個別相談の予約リクエストが届きました（承認待ち）',
};

var FALLBACK_TEXT = '予約の通知が届きました。Jicooを確認してください';

var RESULT_OK = '成功';
var RESULT_FAIL = '通知失敗';
var RESULT_DUP = '重複';
var RESULT_BAD_KEY = '合言葉ちがい';
var RESULT_SILENT = '記録だけ（通知しないevent）';

var DISCORD_TRIES = 3;
var DISCORD_MAX_CHARS = 1900;      // Discordの上限は2000文字
var ANSWER_MAX_LINES = 15;
var LINE_MAX_CHARS = 300;
var CELL_MAX_CHARS = 45000;        // スプレッドシートの1セルの上限は50000文字
var BAD_KEY_RAW_MAX_CHARS = 500;   // 合言葉ちがいの本文は、記録を短く切る
var DEDUPE_SECONDS = 21600;        // 同じ webhookId を覚えておく時間（6時間。キャッシュの上限）

var PHONE_KEYS = ['phone', 'phoneNumber', 'tel', 'telephone'];
var MEETING_URL_KEYS = ['meetingUrl', 'meetingURL', 'conferenceUrl', 'webConferenceUrl', 'videoUrl', 'joinUrl', 'locationUrl', 'location'];
var DETAIL_URL_KEYS = ['bookingUrl', 'detailUrl', 'eventUrl', 'manageUrl', 'url'];

var WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'];
var JST_OFFSET_MS = 9 * 3600 * 1000;

// ── 入口 ──────────────────────────────────────────────

function doPost(e) {
  var receivedAt = new Date();
  var raw = (e && e.postData && typeof e.postData.contents === 'string') ? e.postData.contents : '';
  var result;
  var payload = null;
  try {
    var props = PropertiesService.getScriptProperties();
    var expected = props.getProperty('WEBHOOK_KEY');
    var given = (e && e.parameter && e.parameter.key != null) ? String(e.parameter.key) : '';
    if (!expected || !sameText_(given, String(expected))) {
      result = RESULT_BAD_KEY;
      writeLog_(receivedAt, null, result, raw.slice(0, BAD_KEY_RAW_MAX_CHARS));
      return json_({ ok: false });
    }
    try { payload = JSON.parse(raw); } catch (err) { payload = null; }
    result = handle_(payload, props);
  } catch (err) {
    result = RESULT_FAIL + '：' + errText_(err);
  }
  writeLog_(receivedAt, payload, result, raw);
  return json_({ ok: true });
}

/** URLをブラウザで開いたとき用。動いているかだけ返す（中身は何も出さない） */
function doGet() {
  return ContentService.createTextOutput('ok');
}

/** 合言葉が合ったあとの本体。通知の結果（記録に残す文字）を返す */
function handle_(payload, props) {
  var shaped = isObject_(payload);
  var event = (shaped && typeof payload.event === 'string') ? payload.event : '';
  var webhookId = (shaped && payload.webhookId != null) ? String(payload.webhookId) : '';

  // 形は読めて、通知しない event（recording_ready など）は記録だけ
  if (event && !EVENT_TITLES[event]) return RESULT_SILENT;

  var lock = null;
  try {
    lock = LockService.getScriptLock();
    lock.waitLock(20000);
  } catch (err) {
    lock = null; // ロックが取れなくても通知は出す（黙って落ちるほうがまずい）
  }
  try {
    var cache = webhookId ? CacheService.getScriptCache() : null;
    var cacheKey = 'wh_' + webhookId;
    if (cache && cache.get(cacheKey)) return RESULT_DUP;

    var content = buildContent_(payload, '');
    var sent = postToDiscord_(props, content);
    if (!sent.ok) return RESULT_FAIL + '：' + sent.reason;
    // 成功したときだけ覚える（失敗のあとの送り直しは、もう一度試せるように）
    if (cache) cache.put(cacheKey, '1', DEDUPE_SECONDS);
    return RESULT_OK;
  } finally {
    if (lock) { try { lock.releaseLock(); } catch (err) { /* 何もしない */ } }
  }
}

// ── 文を作る ──────────────────────────────────────────

/** Discordに出す本文（メンションは含まない）。どんな形が来ても、必ず何かの文字を返す */
function buildContent_(payload, prefix) {
  var head = prefix || '';
  try {
    var event = (isObject_(payload) && typeof payload.event === 'string') ? payload.event : '';
    var title = EVENT_TITLES[event];
    if (!title) return head + FALLBACK_TEXT;

    var obj = isObject_(payload.object) ? payload.object : {};
    var lines = [head + '**' + title + '**'];
    var detail = [];

    var when = formatRange_(obj.startedAt, obj.endedAt);
    if (when) detail.push('日時：' + when);

    var contact = isObject_(obj.contact) ? obj.contact : {};
    var name = text_(contact.name);
    if (name) detail.push('お名前：' + clip_(name, LINE_MAX_CHARS));

    answerLines_(obj.answers).forEach(function (l) { detail.push(l); });

    var phone = pick_([contact, obj], PHONE_KEYS, false);
    if (phone) detail.push('電話番号：' + clip_(phone, LINE_MAX_CHARS));

    var meeting = pick_([obj, obj.location, obj.conference, obj.meeting], MEETING_URL_KEYS, true);
    if (meeting) detail.push('Web会議：' + meeting);

    var link = pick_([obj], DETAIL_URL_KEYS, true);
    if (link) detail.push('予約の詳細：' + link);

    if (event === 'guest_cancelled' || event === 'host_cancelled') {
      var by = obj.cancelledBy === 'guest' ? 'ゲスト' : obj.cancelledBy === 'host' ? 'ホスト' : '';
      if (by) detail.push('キャンセルした人：' + by);
      var reason = text_(obj.cancelReason);
      if (reason) detail.push('理由：' + clip_(reason, LINE_MAX_CHARS));
    }

    // 中身が1つも取れなかったら、Jicooを見てもらう
    if (!detail.length) detail.push('（くわしい内容を読み取れませんでした。Jicooを確認してください）');

    return clip_(lines.concat(detail).join('\n'), DISCORD_MAX_CHARS);
  } catch (err) {
    return head + FALLBACK_TEXT;
  }
}

/** フォームの回答を「質問：答え」の行にする */
function answerLines_(answers) {
  var out = [];
  if (!Array.isArray(answers)) return out;
  for (var i = 0; i < answers.length; i++) {
    var a = answers[i];
    if (!isObject_(a)) continue;
    var c = a.content;
    var parts = Array.isArray(c) ? c : [c];
    var answer = parts.map(text_).filter(function (s) { return s; }).join('、');
    if (!answer) continue;
    var q = text_(a.question) || '回答';
    if (out.length >= ANSWER_MAX_LINES) { out.push('（回答はこのあとも続きます。Jicooを確認してください）'); break; }
    out.push(clip_(q, 100) + '：' + clip_(answer, LINE_MAX_CHARS));
  }
  return out;
}

/** 日本時間で「12月3日（木）20:00〜21:00」の形にする。読めなければ ''（行ごと出さない） */
function formatRange_(startedAt, endedAt) {
  var s = jstParts_(startedAt);
  if (!s) return '';
  var out = s.date + s.time + '〜';
  var e = jstParts_(endedAt);
  if (e) out += (e.date === s.date ? '' : e.date) + e.time;
  return out;
}

function jstParts_(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  if (value === '') return null;
  var d = new Date(value);
  if (isNaN(d.getTime())) return null;
  var j = new Date(d.getTime() + JST_OFFSET_MS); // UTCの読み方で取り出すと日本時間になる
  return {
    date: (j.getUTCMonth() + 1) + '月' + j.getUTCDate() + '日（' + WEEKDAYS[j.getUTCDay()] + '）',
    time: j.getUTCHours() + ':' + ('0' + j.getUTCMinutes()).slice(-2),
  };
}

/** 置き場の候補（sources）から、名前の候補（keys）で最初に見つかった文字を返す。urlOnly なら http(s) で始まるものだけ */
function pick_(sources, keys, urlOnly) {
  for (var i = 0; i < sources.length; i++) {
    var src = sources[i];
    if (!isObject_(src)) continue;
    for (var k = 0; k < keys.length; k++) {
      var v = text_(src[keys[k]]);
      if (!v) continue;
      if (urlOnly && !/^https?:\/\/\S+$/.test(v)) continue;
      return v;
    }
  }
  return '';
}

// ── Discord ───────────────────────────────────────────

/** スクリプトプロパティ MENTION_USER_IDS を、数字だけのIDの配列にする */
function mentionIds_(props) {
  var rawIds = props.getProperty('MENTION_USER_IDS') || '';
  var seen = {};
  return String(rawIds).split(/[,、\s]+/).map(function (s) { return s.replace(/[<@!>]/g, ''); })
    .filter(function (s) {
      if (!/^\d{5,25}$/.test(s) || seen[s]) return false;
      seen[s] = true;
      return true;
    });
}

/** Discordに送る形。メンションは指定したIDだけ飛ばす（本文に @everyone などが入っていても飛ばない） */
function discordBody_(props, content) {
  var ids = mentionIds_(props);
  var mention = ids.map(function (id) { return '<@' + id + '>'; }).join(' ');
  return {
    content: (mention ? mention + '\n' : '') + content,
    allowed_mentions: { parse: [], users: ids },
  };
}

/** Discordに投稿する。合計3回まで試す。{ ok, reason } を返す */
function postToDiscord_(props, content) {
  var url = props.getProperty('DISCORD_WEBHOOK_URL');
  if (!url) return { ok: false, reason: 'DISCORD_WEBHOOK_URL が入っていない' };
  var body = JSON.stringify(discordBody_(props, content));
  var reason = '';
  for (var i = 1; i <= DISCORD_TRIES; i++) {
    var wait = 1000 * i;
    try {
      var res = UrlFetchApp.fetch(String(url), {
        method: 'post',
        contentType: 'application/json',
        payload: body,
        muteHttpExceptions: true,
      });
      var code = res.getResponseCode();
      if (code >= 200 && code < 300) return { ok: true, reason: '' };
      reason = 'Discordの返事が ' + code + '：' + clip_(String(res.getContentText() || ''), 200);
      if (code === 429) {
        try {
          var after = Number(JSON.parse(res.getContentText()).retry_after);
          if (after > 0) wait = Math.min(Math.ceil(after * 1000) + 200, 10000);
        } catch (err) { /* 待ち時間が読めなければ、いつもの待ち時間 */ }
      } else if (code >= 400 && code < 500) {
        break; // URLや形のまちがい。同じものを送り直しても通らない
      }
    } catch (err) {
      reason = errText_(err);
    }
    if (i < DISCORD_TRIES) Utilities.sleep(wait);
  }
  // ウェブフックのURLは秘密なので、理由の文字に混ざっていたら消す
  return { ok: false, reason: reason.split(String(url)).join('（URL）') };
}

// ── 記録 ──────────────────────────────────────────────

/** スプレッドシートに1行残す。記録の失敗で通知を止めない（ここで出たエラーは外に出さない） */
function writeLog_(receivedAt, payload, result, raw) {
  try {
    var id = PropertiesService.getScriptProperties().getProperty('LOG_SHEET_ID');
    if (!id) return;
    var ss = SpreadsheetApp.openById(String(id));
    var sheet = ss.getSheetByName(LOG_TAB);
    if (!sheet) {
      sheet = ss.insertSheet(LOG_TAB);
      sheet.appendRow(LOG_HEADERS);
      sheet.setFrozenRows(1);
    }
    var p = isObject_(payload) ? payload : {};
    var obj = isObject_(p.object) ? p.object : {};
    var contact = isObject_(obj.contact) ? obj.contact : {};
    sheet.appendRow([
      receivedAt,
      cell_(p.event),
      cell_(p.webhookId),
      cell_(formatRange_(obj.startedAt, obj.endedAt)),
      cell_(contact.name),
      cell_(result),
      cell_(raw),
    ]);
  } catch (err) {
    try { console.error('記録に失敗: ' + errText_(err)); } catch (e2) { /* 何もしない */ }
  }
}

/** セルに入れる文字。長すぎるものは切り、式として動いてしまう頭の文字（= + - @）は文字として入れる */
function cell_(v) {
  var s = text_(v);
  if (s.length > CELL_MAX_CHARS) s = s.slice(0, CELL_MAX_CHARS) + '…（長いので切った）';
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

// ── 手で動かす関数 ────────────────────────────────────

/** 合言葉を作って WEBHOOK_KEY に入れ、Jicooに登録するURLをログに出す。すでにあれば作り直さない */
function setupKey() {
  var props = PropertiesService.getScriptProperties();
  var key = props.getProperty('WEBHOOK_KEY');
  if (key) {
    Logger.log('合言葉はもう作ってあります（作り直していません）。作り直すなら resetKey() を動かしてください。');
  } else {
    key = newKey_();
    props.setProperty('WEBHOOK_KEY', key);
    Logger.log('合言葉を作りました。');
  }
  logJicooUrl_(key);
}

/** 合言葉を作り直す。前の合言葉のURLは使えなくなるので、Jicooに登録したURLも付け替える */
function resetKey() {
  var key = newKey_();
  PropertiesService.getScriptProperties().setProperty('WEBHOOK_KEY', key);
  Logger.log('合言葉を作り直しました。前のURLはもう使えません。Jicooに登録したURLを下のものに付け替えてください。');
  logJicooUrl_(key);
}

function newKey_() {
  return (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '');
}

function logJicooUrl_(key) {
  var base = '';
  try { base = ScriptApp.getService().getUrl() || ''; } catch (err) { base = ''; }
  if (/\/exec$/.test(base)) {
    Logger.log('Jicooに登録するURL：' + base + '?key=' + key);
  } else {
    Logger.log('ウェブアプリのURL（最後が /exec のもの）を読み取れませんでした。先に「デプロイ」をしてください。');
    Logger.log('Jicooに登録するURL：（デプロイの画面に出るウェブアプリのURL）?key=' + key);
  }
}

/** 見本の予約データで、Discordに「【テスト】」付きの通知を1通出す（メンションも付ける） */
function testNotify() {
  var props = PropertiesService.getScriptProperties();
  var sample = samplePayload_();
  var sent = postToDiscord_(props, buildContent_(sample, '【テスト】'));
  var result = sent.ok ? RESULT_OK : RESULT_FAIL + '：' + sent.reason;
  writeLog_(new Date(), sample, '【テスト】' + result, JSON.stringify(sample));
  Logger.log('テストの通知：' + result);
  if (!sent.ok) throw new Error('テストの通知を出せませんでした：' + sent.reason);
}

/** 見本の予約データ（明日の20:00〜21:00・日本時間） */
function samplePayload_() {
  var jstNow = new Date(Date.now() + JST_OFFSET_MS);
  var start = Date.UTC(jstNow.getUTCFullYear(), jstNow.getUTCMonth(), jstNow.getUTCDate() + 1, 20, 0) - JST_OFFSET_MS;
  return {
    webhookId: 'test-' + Utilities.getUuid(),
    event: 'guest_booked',
    createdAt: new Date().toISOString(),
    object: {
      uid: 'test',
      status: 'open',
      timeZone: 'Asia/Tokyo',
      startedAt: new Date(start).toISOString(),
      endedAt: new Date(start + 3600 * 1000).toISOString(),
      contact: { name: 'テスト 太郎', email: 'test@example.com' },
      answers: [{ question: 'LINEの表示名', content: ['てすと'], questionCode: null, contentCode: null }],
    },
  };
}

// ── 小さな道具 ────────────────────────────────────────

function isObject_(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** 文字か数字だけを、前後の空白を取った文字にする。それ以外は '' */
function text_(v) {
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' && isFinite(v)) return String(v);
  return '';
}

function clip_(s, max) {
  return s.length > max ? s.slice(0, max) + '…' : s;
}

function errText_(err) {
  return clip_(String((err && err.message) || err), 300);
}

/** 文字を最後まで比べる（合っている所までの長さで、かかる時間が変わらないように） */
function sameText_(a, b) {
  if (a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}
