/**
 * Jicooの予約をDiscordに通知するGAS（gas-jicoo-notify/Code.gs）のテスト。実行: npm test
 * GAS のソースを vm で読み、Discord・スプレッドシート・キャッシュ・ロックはすべて偽物で通す（本物には何も送らない）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SRC = readFileSync(new URL('../gas-jicoo-notify/Code.gs', import.meta.url), 'utf8');
const KEY = 'k'.repeat(64);
const HOOK = 'https://discord.example/api/webhooks/1/secret-token';

/** 偽物のGASを作って読みこむ。responses は Discord の返事（数字＝ステータス、Error＝例外）を順に */
function load({ props: initial = {}, responses = [], lockFails = false, sheetFails = false } = {}) {
  const props = { WEBHOOK_KEY: KEY, DISCORD_WEBHOOK_URL: HOOK, MENTION_USER_IDS: '111111111111111111', LOG_SHEET_ID: 'sheet-x', ...initial };
  const cache = {};
  const fetches = [];
  const sleeps = [];
  const logs = [];
  const sheets = {};
  let opened = null;
  let uuid = 0;
  const queue = [...responses];
  const ctx = {
    console: { error: () => {}, log: () => {} },
    Logger: { log: m => logs.push(String(m)) },
    JSON, Math, Date, String, Number, Array, isFinite, isNaN,
    PropertiesService: { getScriptProperties: () => ({
      getProperty: k => (props[k] === undefined || props[k] === '' ? null : props[k]),
      setProperty: (k, v) => { props[k] = v; },
    }) },
    CacheService: { getScriptCache: () => ({ get: k => cache[k] ?? null, put: (k, v) => { cache[k] = v; } }) },
    LockService: { getScriptLock: () => ({
      waitLock: () => { if (lockFails) throw new Error('ロックが取れない'); },
      releaseLock: () => {},
    }) },
    UrlFetchApp: { fetch: (url, opt) => {
      fetches.push({ url, opt, body: JSON.parse(opt.payload) });
      const r = queue.length ? queue.shift() : 204;
      if (r instanceof Error) throw r;
      const code = typeof r === 'number' ? r : r.code;
      const text = typeof r === 'number' ? '' : r.text;
      return { getResponseCode: () => code, getContentText: () => text };
    } },
    Utilities: { sleep: ms => sleeps.push(ms), getUuid: () => `0000000${++uuid}-aaaa-bbbb-cccc-dddddddddddd` },
    SpreadsheetApp: { openById: id => {
      if (sheetFails) throw new Error('シートが開けない');
      opened = id;
      return {
        getSheetByName: n => sheets[n] || null,
        insertSheet: n => (sheets[n] = { rows: [], frozen: 0, appendRow(r) { this.rows.push([...r]); }, setFrozenRows(x) { this.frozen = x; } }),
      };
    } },
    ContentService: {
      MimeType: { JSON: 'JSON' },
      createTextOutput: text => ({ text, mime: null, setMimeType(m) { this.mime = m; return this; } }),
    },
    ScriptApp: { getService: () => ({ getUrl: () => props.__url ?? 'https://script.google.com/macros/s/AKfy/exec' }) },
  };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  const post = (payload, key = KEY) => ctx.doPost({
    parameter: key === null ? {} : { key },
    postData: { contents: typeof payload === 'string' ? payload : JSON.stringify(payload) },
  });
  const rows = () => (sheets['予約通知ログ'] ? sheets['予約通知ログ'].rows : []);
  return { ctx, props, cache, fetches, sleeps, logs, sheets, post, rows, lastRow: () => rows().at(-1), opened: () => opened };
}

/** 公式の項目名に合わせた見本（12月3日（木）20:00〜21:00・日本時間） */
function booking(event = 'guest_booked', over = {}) {
  return {
    webhookId: '7f1c2b9e-0000-4000-8000-000000000001',
    event,
    createdAt: '2026-11-29T02:00:00.000Z',
    object: {
      uid: 'evt_1', eventTypeUid: 'et_1', status: 'open', timeZone: 'Asia/Tokyo',
      startedAt: '2026-12-03T11:00:00.000Z', endedAt: '2026-12-03T12:00:00.000Z',
      contact: { name: '山田 太郎', email: 'taro@example.com' },
      answers: [{ question: 'LINEの表示名', content: ['たろう'], questionCode: null, contentCode: null }],
      tracking: { utm_source: null },
      ...over,
    },
  };
}

// ── event ごとの文 ────────────────────────────────────

test('guest_booked：見出し・日本時間の日時・名前・回答・メンションが入る', () => {
  const g = load();
  const out = g.post(booking());
  assert.equal(out.text, '{"ok":true}');
  assert.equal(g.fetches.length, 1);
  assert.equal(g.fetches[0].url, HOOK);
  assert.equal(g.fetches[0].opt.method, 'post');
  assert.equal(g.fetches[0].opt.contentType, 'application/json');
  assert.equal(g.fetches[0].body.content, [
    '<@111111111111111111>',
    '**🟢 個別相談の予約が入りました**',
    '日時：12月3日（木）20:00〜21:00',
    'お名前：山田 太郎',
    'LINEの表示名：たろう',
  ].join('\n'));
  assert.equal(JSON.stringify(g.fetches[0].body.allowed_mentions), '{"parse":[],"users":["111111111111111111"]}');
});

test('event ごとに見出しが変わる', () => {
  const titles = {
    guest_booked: '🟢 個別相談の予約が入りました',
    guest_rescheduled: '🟡 個別相談の日時が変更されました',
    host_rescheduled: '🟡 個別相談の日時が変更されました',
    guest_cancelled: '🔴 個別相談がキャンセルされました',
    host_cancelled: '🔴 個別相談がキャンセルされました',
    host_booking_request_accepted: '🟢 個別相談の予約が確定しました',
    guest_booking_request_created: '🟠 個別相談の予約リクエストが届きました（承認待ち）',
  };
  for (const [event, title] of Object.entries(titles)) {
    const g = load();
    g.post(booking(event));
    assert.equal(g.fetches.length, 1, event);
    const lines = g.fetches[0].body.content.split('\n');
    assert.equal(lines[0], '<@111111111111111111>', event);
    assert.equal(lines[1], `**${title}**`, event);
    assert.equal(g.lastRow()[5], '成功', event);
  }
});

test('キャンセル：キャンセルした人と理由が入る', () => {
  const g = load();
  g.post(booking('guest_cancelled', { status: 'cancel', cancelledBy: 'guest', cancelReason: '都合がつかなくなった' }));
  const c = g.fetches[0].body.content;
  assert.match(c, /キャンセルした人：ゲスト/);
  assert.match(c, /理由：都合がつかなくなった/);
});

test('通知しない event（recording_ready など）は、記録だけ', () => {
  for (const event of ['recording_ready', 'host_booking_request_declined', 'some_future_event']) {
    const g = load();
    g.post(booking(event));
    assert.equal(g.fetches.length, 0, event);
    assert.equal(g.lastRow()[1], event);
    assert.equal(g.lastRow()[5], '記録だけ（通知しないevent）');
  }
});

// ── 日時 ──────────────────────────────────────────────

test('日時は日本時間：UTCの夜は、日本の次の日になる', () => {
  const g = load();
  g.post(booking('guest_booked', { startedAt: '2026-12-31T15:00:00Z', endedAt: '2026-12-31T15:30:00.000000Z' }));
  assert.match(g.fetches[0].body.content, /日時：1月1日（金）0:00〜0:30\n/);
});

test('日時：日をまたぐときは終わりにも日付／終わりが無ければ「〜」まで／読めなければ行ごと出さない', () => {
  const g = load();
  assert.equal(g.ctx.formatRange_('2026-12-03T14:30:00Z', '2026-12-03T15:30:00Z'), '12月3日（木）23:30〜12月4日（金）0:30');
  assert.equal(g.ctx.formatRange_('2026-12-03T20:05:00+09:00', null), '12月3日（木）20:05〜');
  assert.equal(g.ctx.formatRange_('いつか', '2026-12-03T12:00:00Z'), '');
  assert.equal(g.ctx.formatRange_(undefined, undefined), '');
  g.post(booking('guest_booked', { startedAt: 'こわれた日時' }));
  assert.doesNotMatch(g.fetches[0].body.content, /日時/);
  assert.match(g.fetches[0].body.content, /お名前：山田 太郎/);
});

// ── 回答・電話・URL ───────────────────────────────────

test('回答：複数えらぶ質問は「、」でつなぐ／文字のままでも読む／空の回答は出さない', () => {
  const g = load();
  g.post(booking('guest_booked', { answers: [
    { question: '相談したいこと', content: ['集客', null, 'その他の内容'], contentCode: ['01', '02', null], questionCode: null },
    { question: 'お名前（ふりがな）', content: 'やまだ たろう', contentCode: null, questionCode: 'kana' },
    { question: '空の質問', content: [], contentCode: null, questionCode: null },
    { content: ['質問の名前が無い回答'] },
    null, 'こわれた行',
  ] }));
  const c = g.fetches[0].body.content;
  assert.match(c, /相談したいこと：集客、その他の内容\n/);
  assert.match(c, /お名前（ふりがな）：やまだ たろう\n/);
  assert.doesNotMatch(c, /空の質問/);
  assert.match(c, /回答：質問の名前が無い回答$/);
});

test('電話番号・Web会議のURL・予約の詳細のURLは、届いていれば出す（URLでないものは出さない）', () => {
  const g = load();
  g.post(booking('guest_booked', {
    contact: { name: '山田 太郎', phone: '090-0000-0000' },
    meetingUrl: 'https://meet.example/abc',
    url: 'https://www.jicoo.com/x/evt_1',
  }));
  const c = g.fetches[0].body.content;
  assert.match(c, /電話番号：090-0000-0000\n/);
  assert.match(c, /Web会議：https:\/\/meet\.example\/abc\n/);
  assert.match(c, /予約の詳細：https:\/\/www\.jicoo\.com\/x\/evt_1$/);

  const g2 = load();
  g2.post(booking('guest_booked', { location: '東京の会議室', url: 'javascript:alert(1)' }));
  assert.doesNotMatch(g2.fetches[0].body.content, /Web会議|予約の詳細|電話番号/);
});

// ── メンション ────────────────────────────────────────

test('メンション：カンマ区切りで複数／おかしな値は捨てる／同じIDは1回', () => {
  const g = load({ props: { MENTION_USER_IDS: ' 111111111111111111, <@222222222222222222> ,everyone,abc,111111111111111111' } });
  g.post(booking());
  const b = g.fetches[0].body;
  assert.ok(b.content.startsWith('<@111111111111111111> <@222222222222222222>\n**🟢'));
  assert.equal(JSON.stringify(b.allowed_mentions.users), '["111111111111111111","222222222222222222"]');
});

test('メンション：空なら、メンションなしで出す', () => {
  const g = load({ props: { MENTION_USER_IDS: '' } });
  g.post(booking());
  const b = g.fetches[0].body;
  assert.ok(b.content.startsWith('**🟢 個別相談の予約が入りました**'));
  assert.equal(JSON.stringify(b.allowed_mentions), '{"parse":[],"users":[]}');
});

test('名前や回答に @everyone やほかの人のメンションが入っていても、飛ばない設定になっている', () => {
  const g = load();
  g.post(booking('guest_booked', { contact: { name: '@everyone <@999999999999999999>' } }));
  const b = g.fetches[0].body;
  assert.equal(JSON.stringify(b.allowed_mentions), '{"parse":[],"users":["111111111111111111"]}');
});

// ── 重複 ──────────────────────────────────────────────

test('同じ webhookId の2回目は通知しない（記録は「重複」）', () => {
  const g = load();
  g.post(booking());
  g.post(booking());
  assert.equal(g.fetches.length, 1);
  assert.equal(g.rows().length, 3); // 見出し＋2行
  assert.equal(g.rows()[1][5], '成功');
  assert.equal(g.rows()[2][5], '重複');
  g.post({ ...booking(), webhookId: '7f1c2b9e-0000-4000-8000-000000000002' });
  assert.equal(g.fetches.length, 2);
});

test('通知に失敗した webhookId は、送り直しでもう一度試す', () => {
  const g = load({ responses: [500, 500, 500, 204] });
  g.post(booking());
  assert.match(g.lastRow()[5], /^通知失敗：Discordの返事が 500/);
  g.post(booking());
  assert.equal(g.lastRow()[5], '成功');
  assert.equal(g.fetches.length, 4);
});

// ── 合言葉 ────────────────────────────────────────────

test('合言葉ちがいは捨てる（通知しない。記録は「合言葉ちがい」で、本文は短く切る）', () => {
  for (const key of ['wrong', '', null, KEY + 'x', KEY.slice(1)]) {
    const g = load();
    const out = g.post({ ...booking(), pad: 'x'.repeat(5000) }, key);
    assert.equal(out.text, '{"ok":false}');
    assert.equal(g.fetches.length, 0);
    assert.equal(g.lastRow()[5], '合言葉ちがい');
    assert.equal(g.lastRow()[1], '');
    assert.equal(g.lastRow()[6].length, 500);
  }
});

test('WEBHOOK_KEY がまだ無いときは、何が来ても捨てる', () => {
  for (const key of ['', null, 'null', 'undefined']) {
    const g = load({ props: { WEBHOOK_KEY: '' } });
    g.post(booking(), key);
    assert.equal(g.fetches.length, 0);
    assert.equal(g.lastRow()[5], '合言葉ちがい');
  }
});

// ── 欠けた形・想定外の形 ──────────────────────────────

test('項目が欠けていても落ちない（取れた行だけ出す）', () => {
  const g = load();
  g.post({ webhookId: 'w-1', event: 'guest_booked', object: { startedAt: '2026-12-03T11:00:00Z' } });
  assert.equal(g.fetches[0].body.content, '<@111111111111111111>\n**🟢 個別相談の予約が入りました**\n日時：12月3日（木）20:00〜');
  assert.equal(g.lastRow()[5], '成功');
});

test('object が無い・形がちがうときも、見出しとメンションは必ず出す', () => {
  for (const object of [undefined, null, 'text', [], { contact: 'x', answers: 'y', startedAt: {} }]) {
    const g = load();
    g.post({ webhookId: 'w-2', event: 'guest_booked', object });
    assert.equal(g.fetches.length, 1);
    assert.equal(g.fetches[0].body.content,
      '<@111111111111111111>\n**🟢 個別相談の予約が入りました**\n（くわしい内容を読み取れませんでした。Jicooを確認してください）');
  }
});

test('想定外の形（JSONでない・event が無い・配列など）でも、最低限の通知が出る', () => {
  for (const body of ['これはJSONではない', '', '[]', '"text"', '123', 'null', '{}', '{"event":123}', '{"event":null,"object":{}}']) {
    const g = load();
    const out = g.post(body);
    assert.equal(out.text, '{"ok":true}', body);
    assert.equal(g.fetches.length, 1, body);
    assert.equal(g.fetches[0].body.content, '<@111111111111111111>\n予約の通知が届きました。Jicooを確認してください', body);
    assert.equal(g.lastRow()[5], '成功', body);
    assert.equal(g.lastRow()[6], body);
  }
});

test('postData が無い呼び出しでも落ちない', () => {
  const g = load();
  const out = g.ctx.doPost({ parameter: { key: KEY } });
  assert.equal(out.text, '{"ok":true}');
  assert.equal(g.fetches.length, 1);
  assert.equal(g.ctx.doPost(undefined).text, '{"ok":false}');
});

test('長すぎる内容は、Discordの上限（2000文字）におさめる', () => {
  const g = load();
  const answers = Array.from({ length: 40 }, (_, i) => ({ question: `質問${i}`, content: ['あ'.repeat(1000)] }));
  g.post(booking('guest_booked', { answers }));
  assert.ok(g.fetches[0].body.content.length <= 2000);
  assert.match(g.fetches[0].body.content, /^<@111111111111111111>\n\*\*🟢 個別相談の予約が入りました\*\*\n日時：12月3日/);
});

test('ロックが取れなくても通知は出す', () => {
  const g = load({ lockFails: true });
  g.post(booking());
  assert.equal(g.fetches.length, 1);
  assert.equal(g.lastRow()[5], '成功');
});

// ── Discordへの投稿のやり直し ─────────────────────────

test('Discordへの投稿に失敗したら、待って合計3回まで試す', () => {
  const g = load({ responses: [500, new Error('つながらない'), 204] });
  g.post(booking());
  assert.equal(g.fetches.length, 3);
  assert.equal(JSON.stringify(g.sleeps), '[1000,2000]');
  assert.equal(g.lastRow()[5], '成功');
});

test('3回ともだめなら、記録に「通知失敗」と理由を残す（ウェブフックのURLは記録に出さない）', () => {
  const g = load({ responses: [502, 503, new Error(`Request failed for ${HOOK} returned 500`)] });
  const out = g.post(booking());
  assert.equal(out.text, '{"ok":true}');
  assert.equal(g.fetches.length, 3);
  assert.match(g.lastRow()[5], /^通知失敗：Request failed for （URL） returned 500$/);
  assert.ok(!JSON.stringify(g.rows()).includes('secret-token'));
});

test('429（送りすぎ）は、Discordが言う時間だけ待ってやり直す', () => {
  const g = load({ responses: [{ code: 429, text: '{"retry_after":0.5}' }, 204] });
  g.post(booking());
  assert.equal(g.fetches.length, 2);
  assert.equal(JSON.stringify(g.sleeps), '[700]');
  assert.equal(g.lastRow()[5], '成功');
});

test('404 など（URLのまちがい）は、やり直さずに「通知失敗」', () => {
  const g = load({ responses: [{ code: 404, text: '{"message":"Unknown Webhook"}' }] });
  g.post(booking());
  assert.equal(g.fetches.length, 1);
  assert.match(g.lastRow()[5], /^通知失敗：Discordの返事が 404：.*Unknown Webhook/);
});

test('DISCORD_WEBHOOK_URL が入っていなければ「通知失敗」と記録する', () => {
  const g = load({ props: { DISCORD_WEBHOOK_URL: '' } });
  g.post(booking());
  assert.equal(g.fetches.length, 0);
  assert.equal(g.lastRow()[5], '通知失敗：DISCORD_WEBHOOK_URL が入っていない');
});

// ── 記録 ──────────────────────────────────────────────

test('記録：タブを自動で作り、見出しと1件1行を残す', () => {
  const g = load();
  const payload = booking();
  g.post(payload);
  assert.equal(g.opened(), 'sheet-x');
  assert.equal(g.sheets['予約通知ログ'].frozen, 1);
  assert.equal(JSON.stringify(g.rows()[0]),
    JSON.stringify(['受け取った日時', 'event', 'webhookId', '面談の日時', 'お名前', '通知の結果', '届いたJSONそのまま']));
  const row = g.rows()[1];
  assert.ok(row[0] instanceof Date);
  assert.equal(JSON.stringify(row.slice(1)), JSON.stringify([
    'guest_booked', '7f1c2b9e-0000-4000-8000-000000000001', '12月3日（木）20:00〜21:00', '山田 太郎', '成功', JSON.stringify(payload),
  ]));
});

test('記録：LOG_SHEET_ID が空なら、記録をとばして通知だけする', () => {
  const g = load({ props: { LOG_SHEET_ID: '' } });
  g.post(booking());
  assert.equal(g.fetches.length, 1);
  assert.equal(g.opened(), null);
});

test('記録：シートが開けなくても、通知は出て、返事も正常', () => {
  const g = load({ sheetFails: true });
  const out = g.post(booking());
  assert.equal(out.text, '{"ok":true}');
  assert.equal(g.fetches.length, 1);
});

test('記録：式になる文字（=で始まる名前など）は文字として入れ、長すぎるJSONは切る', () => {
  const g = load();
  g.post(booking('guest_booked', { contact: { name: '=IMPORTXML("http://x","//a")' }, pad: 'x'.repeat(60000) }));
  assert.equal(g.lastRow()[4], '\'=IMPORTXML("http://x","//a")');
  assert.ok(g.lastRow()[6].length < 50000);
});

// ── 手で動かす関数 ────────────────────────────────────

test('setupKey：長い合言葉を作って入れ、Jicooに登録するURLを完成形でログに出す', () => {
  const g = load({ props: { WEBHOOK_KEY: '' } });
  g.ctx.setupKey();
  const key = g.props.WEBHOOK_KEY;
  assert.match(key, /^[0-9a-d]{64}$/);
  assert.ok(g.logs.includes(`Jicooに登録するURL：https://script.google.com/macros/s/AKfy/exec?key=${key}`));
  // 作った合言葉で受け取れる
  g.post(booking(), key);
  assert.equal(g.fetches.length, 1);
});

test('setupKey：すでに合言葉があれば作り直さない／resetKey は作り直す', () => {
  const g = load();
  g.ctx.setupKey();
  assert.equal(g.props.WEBHOOK_KEY, KEY);
  assert.ok(g.logs.some(l => l.endsWith(`/exec?key=${KEY}`)));
  g.ctx.resetKey();
  assert.notEqual(g.props.WEBHOOK_KEY, KEY);
  g.post(booking(), KEY);
  assert.equal(g.lastRow()[5], '合言葉ちがい');
});

test('setupKey：まだデプロイしていない（/exec のURLが無い）ときは、その案内を出す', () => {
  const g = load({ props: { WEBHOOK_KEY: '', __url: 'https://script.google.com/macros/s/AKfy/dev' } });
  g.ctx.setupKey();
  assert.ok(g.logs.some(l => l.includes('先に「デプロイ」をしてください')));
  assert.ok(g.logs.some(l => l.endsWith(`?key=${g.props.WEBHOOK_KEY}`)));
  assert.ok(!g.logs.some(l => l.includes('/dev')));
});

test('testNotify：「【テスト】」付きの通知を1通、メンション付きで出す', () => {
  const g = load();
  g.ctx.testNotify();
  assert.equal(g.fetches.length, 1);
  const lines = g.fetches[0].body.content.split('\n');
  assert.equal(lines[0], '<@111111111111111111>');
  assert.equal(lines[1], '【テスト】**🟢 個別相談の予約が入りました**');
  assert.match(lines[2], /^日時：\d{1,2}月\d{1,2}日（[日月火水木金土]）20:00〜21:00$/);
  assert.equal(lines[3], 'お名前：テスト 太郎');
  assert.equal(g.lastRow()[5], '【テスト】成功');
});

test('testNotify：出せなかったら、エラーで知らせる', () => {
  const g = load({ props: { DISCORD_WEBHOOK_URL: '' } });
  assert.throws(() => g.ctx.testNotify(), /テストの通知を出せませんでした/);
});

// ── 決まりごと ────────────────────────────────────────

test('コードに値を書いていない（ウェブフックのURL・スプシのID・ユーザーID）', () => {
  assert.doesNotMatch(SRC, /discord(app)?\.com\/api\/webhooks/);
  assert.doesNotMatch(SRC, /13xNVL50/);
  assert.doesNotMatch(SRC, /\d{17,20}/);
});
