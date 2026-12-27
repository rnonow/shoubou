/**
 * 消防団連絡アプリ（Googleスプレッドシート版）
 * スプレッドシートの「拡張機能 → Apps Script」に貼り付けて使う。
 * データは同じスプレッドシートの各シートに保存される。
 */

var SHEETS = {
  members:   ['id', 'name', 'token', 'is_admin', 'created_at', 'role'],
  // 列は必ず「末尾に追加」する（既存データの位置を変えないため）
  dispatches:['id', 'date', 'kind', 'place', 'note', 'member_ids', 'created_by', 'created_at', 'start_time', 'end_time', 'event_id'],
  events:    ['id', 'title', 'starts_at', 'place', 'note', 'created_by', 'created_at', 'ends_at', 'category', 'dispatch_kind'],
  // category：fire＝消防関係（出動記録と連動）／空・other＝その他
  rsvps:     ['event_id', 'member_id', 'status', 'comment', 'updated_at'],
  notices:   ['id', 'title', 'body', 'image_ids', 'created_by', 'created_at'],
  ledger:    ['id', 'date', 'type', 'amount', 'category', 'memo', 'receipt_ids', 'created_by', 'created_at', 'updated_at', 'account', 'member_id', 'account_to'],
  // type：income＝収入／expense＝支出／transfer＝お金の場所のあいだの移動（収入・支出には数えない）
  // account：cash＝現金（手元の財布）／safe＝現金（金庫保管）／bank＝銀行。transfer のときは「出したほう」。空は手元の現金扱い
  // account_to：transfer のときの「入れたほう」。空（金庫ができる前の記録）は、銀行からなら手元、それ以外なら銀行
  // member_id：活動費を払った団員（活動費の行だけ）
  receipts:  ['id', 'file_id', 'amount', 'memo', 'sent_by', 'sent_at', 'status', 'entry_id'],
  dues:      ['fy', 'amount', 'updated_at'], // 年ごとの活動費（1人あたりの金額）。fy は西暦の年（1月〜12月）
  cats:      ['name'], // 収支簿の項目（上から順に、入力のときのリストに出る）。1件も無ければ DEFAULT_CATS を使う
};
var SHEET_NAMES = { members: '団員', dispatches: '出動記録', events: 'イベント', rsvps: '出欠', notices: 'お知らせ', ledger: '収支簿', receipts: 'レシート', dues: '活動費', cats: '項目' };
var SETTINGS = '設定';
var DUES = '活動費'; // 集金の計算に使う項目なので、名前の変更・削除はできない（画面側 DUES と合わせる）
var DEFAULT_CATS = [DUES, '会費', '補助金', '寄付', '飲食', '消耗品', '備品', '燃料・交通費', '慶弔', 'その他']; // 画面側 CATEGORIES と合わせる
var ACCOUNTS = ['cash', 'safe', 'bank']; // お金の場所（画面側 ACCOUNTS と合わせる）
var MAX_CATS = 50, MAX_CAT_LEN = 20;
var ROLES = ['部長', '副部長', '班長', '会計']; // 各1人まで

/** 最初に1回だけ実行する：シートを作る */
function setup() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  Object.keys(SHEETS).forEach(function (key) {
    var sh = ss.getSheetByName(SHEET_NAMES[key]) || ss.insertSheet(SHEET_NAMES[key]);
    sh.getRange(1, 1, 1, SHEETS[key].length).setValues([SHEETS[key]]).setFontWeight('bold');
    sh.getRange('A:Z').setNumberFormat('@'); // 日付などが勝手に変換されないよう文字列で保存
    sh.setFrozenRows(1);
  });
  var st = ss.getSheetByName(SETTINGS) || ss.insertSheet(SETTINGS, 0);
  st.getRange('A:B').setNumberFormat('@');
  if (!st.getRange('B1').getValue()) {
    st.getRange('A1:B3').setValues([
      ['参加コード', String(Math.floor(100000 + Math.random() * 900000))],
      ['団の名前', '消防団'],
      ['', '※参加コードは管理者がアプリの「団員」タブからも変更できます'],
    ]);
  }
  var s1 = ss.getSheetByName('シート1'); if (s1 && ss.getSheets().length > 1 && s1.getLastRow() === 0) ss.deleteSheet(s1);
  clearCache();
  Logger.log('準備完了。参加コード: ' + st.getRange('B1').getValue());
}

function doGet(e) {
  var t = HtmlService.createTemplateFromFile('index');
  var p = (e && e.parameter) || {};
  t.focusEvent = p.event || '';
  // 登録はURLの k=… に持たせる（iPhoneなどではアプリを閉じると端末内の保存が消えることがあるため）
  t.token = p.k || '';
  // 最初の画面に必要なデータは「キャッシュにあるときだけ」埋め込む。
  // キャッシュが無いときにここでスプレッドシートを全部読むと、その間（数秒）画面が真っ白／真っ黒のままになるので、
  // まず画面（読み込み中の表示）を返し、データは画面側から取りに来てもらう。
  var first = null, snap = null;
  t.bootError = '';
  try {
    snap = cachedSnapshot_();
    if (snap && t.token) first = sync_(t.token, snap);
  } catch (err) { t.bootError = String(err && err.message || err); Logger.log(err && err.stack || err); }
  t.initial = first && first.me ? JSON.stringify(first) : '';
  t.appUrl = ScriptApp.getService().getUrl();
  t.teamName = (snap && snap.team_name) || teamName_();
  return t.evaluate()
    .setTitle(t.teamName + ' 連絡アプリ')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

// ---------- データ操作の共通部品 ----------
function sheet_(key) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(SHEET_NAMES[key]);
  if (!sh) { // 新しく増えたシートは自動で作る（setup の再実行は不要）
    // 同時に開いた人が先に作っていた場合は、そのシートを使う
    try { sh = ss.insertSheet(SHEET_NAMES[key]); }
    catch (e) { sh = ss.getSheetByName(SHEET_NAMES[key]); if (!sh) throw e; return sh; }
    sh.getRange(1, 1, 1, SHEETS[key].length).setValues([SHEETS[key]]).setFontWeight('bold');
    sh.getRange('A:Z').setNumberFormat('@');
    sh.setFrozenRows(1);
  }
  return sh;
}
function setting_(row) { var st = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SETTINGS); return st ? String(st.getRange(row, 2).getValue()).trim() : ''; }
function rows_(key) {
  var sh = sheet_(key), cols = SHEETS[key], n = sh.getLastRow() - 1;
  if (n < 1) return [];
  return sh.getRange(2, 1, n, cols.length).getValues().map(function (r, i) {
    var o = { _row: i + 2 };
    cols.forEach(function (c, j) { o[c] = cell_(c, r[j]); });
    return o;
  });
}
/** セルの値を文字列にする。シートを手で直すと日付・時刻が「日付型」に変わることがあるので、元の書き方に戻す */
function cell_(col, v) {
  if (v === '' || v == null) return '';
  if (Object.prototype.toString.call(v) !== '[object Date]') return String(v);
  if (/_time$/.test(col)) return Utilities.formatDate(v, sheetTz_(), 'HH:mm');
  return col === 'date' ? Utilities.formatDate(v, sheetTz_(), 'yyyy-MM-dd') : v.toISOString();
}
function sheetTz_() { return SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone() || 'Asia/Tokyo'; }
/** 手で入れた「2026/1/5」なども 2026-01-05 にそろえる（年ごとの集計から漏れないように） */
function ymd_(s) {
  var m = String(s || '').match(/^(\d{4})[\/.\-](\d{1,2})[\/.\-](\d{1,2})/);
  return m ? m[1] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2) : String(s || '');
}
function ensureHeader_(sh, cols) {
  if (sh.getLastColumn() < cols.length) { // 列が増えた後の初回だけ見出しを補う
    sh.getRange(1, 1, 1, cols.length).setValues([cols]).setFontWeight('bold');
    sh.getRange('A:Z').setNumberFormat('@');
  }
}
function append_(key, obj) {
  var sh = sheet_(key), cols = SHEETS[key];
  ensureHeader_(sh, cols);
  // appendRow は「2026-12-26」を日付に変えてしまうことがあるので使わず、文字列の書式にしてから書く
  var row = sh.getLastRow() + 1;
  if (row > sh.getMaxRows()) sh.insertRowsAfter(sh.getMaxRows(), 50);
  sh.getRange(row, 1, 1, cols.length).setNumberFormat('@').setValues([cols.map(function (c) { return obj[c] == null ? '' : String(obj[c]); })]);
}
function update_(key, row, obj) {
  var cols = SHEETS[key];
  ensureHeader_(sheet_(key), cols);
  sheet_(key).getRange(row, 1, 1, cols.length).setNumberFormat('@').setValues([cols.map(function (c) { return obj[c] == null ? '' : String(obj[c]); })]);
}
function deleteWhere_(key, pred) {
  var sh = sheet_(key), list = rows_(key);
  for (var i = list.length - 1; i >= 0; i--) if (pred(list[i])) sh.deleteRow(list[i]._row);
}
/** お金の場所。空や知らない値は手元の現金とみなす */
function account_(v) { return ACCOUNTS.indexOf(v) >= 0 ? v : 'cash'; }
/** 移動の「入れたほう」。空の古い記録は、手元と銀行のあいだの移動とみなす */
function accountTo_(x) { return ACCOUNTS.indexOf(x.account_to) >= 0 ? x.account_to : account_(x.account) === 'bank' ? 'cash' : 'bank'; }
function newId_() { return Utilities.getUuid().slice(0, 8); }
function now_() { return new Date().toISOString(); }
function pubMember_(m) { return { id: m.id, name: m.name, is_admin: m.is_admin === 'true', role: m.role || '', has_app: !!m.token }; } // has_app：本人がアプリに登録済みか（管理者が名前だけ登録した人は false）
function fail_(msg) { throw new Error(msg); }
// 1人の団員が複数の端末（スマホのブラウザとLINE内ブラウザなど）で使えるよう、token 列はカンマ区切りで複数持てる
function hasToken_(m, token) { return !!token && String(m.token || '').split(',').indexOf(token) >= 0; }
function findByToken_(list, token) { return token ? list.filter(function (m) { return hasToken_(m, token); })[0] : null; }
function normName_(s) { return String(s || '').normalize('NFKC').replace(/\s+/g, ''); }
var MAX_DEVICES = 5;

// ---------- 画面から呼ばれる入口 ----------
// 画面は action='sync' で全データを1回で受け取り、変更系の操作も最新の全データを返す。
// 読み取りはキャッシュ（CacheService）から返すので、スプレッドシートを毎回読まない。
var CACHE_KEY = 'snapshot_v9';
var STAMP_KEY = 'snapshot_stamp'; // 書き込みのたびに変わる印。読んでいる間に書き込みがあったかどうかを見分ける

function api(action, body, token) {
  body = body || {};
  if (action === 'sync') return sync_(token);
  if (action === 'notices.image' || action === 'image') return image_(token, body.file_id, body.thumb);
  if (action === 'ledger.pdf') return ledgerPdf_(token, body);
  // 時間のかかる処理（ドライブへの保存）はロックの外で先に行う
  if (action === 'notices.add') { requireMember_(token); body.image_ids = saveImages_(body.images || [], 'notice'); delete body.images; }
  if (action === 'receipts.add' || action === 'ledger.add' || action === 'ledger.update') {
    var who = requireMember_(token);
    if (action !== 'receipts.add' && !canAccount_(who, load_().members)) fail_('収支簿を編集できるのは会計の人と管理者だけです。');
    body.file_ids = saveImages_(body.images || [], 'receipt'); delete body.images;
  }
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  var result;
  try {
    result = mutate_(action, body, token);
    SpreadsheetApp.flush(); // 書き込みを確定させてから、次の人に順番をゆずる
    CacheService.getScriptCache().put(STAMP_KEY, Utilities.getUuid(), 21600);
    CacheService.getScriptCache().remove(CACHE_KEY);
  } finally { lock.releaseLock(); }
  // 書き込んだ直後は、消したはずの古いキャッシュが返ることがあるので、必ずシートを読み直して返す
  var out = sync_(result && result.token || token, load_(true));
  out.result = result;
  return out;
}

// 団の名前だけは別に覚えておく（起動時に全データのキャッシュが切れていても、スプレッドシートを開かずに済むように）
var TEAM_KEY = 'team_name_v1';
function teamName_() {
  var cache = CacheService.getScriptCache();
  var name = cache.get(TEAM_KEY);
  if (name) return name;
  name = setting_(2) || '消防団';
  cache.put(TEAM_KEY, name, 21600);
  return name;
}

/** キャッシュにある全データ（無ければ null。スプレッドシートは読まない） */
function cachedSnapshot_() {
  var hit = CacheService.getScriptCache().get(CACHE_KEY);
  return hit ? JSON.parse(hit) : null;
}

/** スプレッドシート全体を読み込む（キャッシュがあればそれを使う。fresh なら必ずシートを読む） */
function load_(fresh) {
  var cache = CacheService.getScriptCache();
  var hit = fresh ? null : cache.get(CACHE_KEY);
  if (hit) return JSON.parse(hit);
  var stamp = cache.get(STAMP_KEY);
  var d = {
    members: rows_('members'), events: rows_('events'), rsvps: rows_('rsvps'), dispatches: rows_('dispatches'), notices: rows_('notices'),
    ledger: rows_('ledger'), receipts: rows_('receipts'), dues: rows_('dues'), cats: rows_('cats'),
    join_code: setting_(1), team_name: setting_(2),
  };
  var json = JSON.stringify(d);
  // 読んでいる間に別の書き込みがあったら、この内容は古いかもしれないので覚えない（続けて「受け取った」を押すと「未」に戻って見える原因になる）
  // 覚えられるのは100KBまで（日本語は1文字3バイト）。入りきらなくてもエラーにせず、毎回シートから読む
  try {
    if (Utilities.newBlob(json).getBytes().length < 95000 && cache.get(STAMP_KEY) === stamp) cache.put(CACHE_KEY, json, 21600); // 最大6時間。書き込みがあれば即消す
  } catch (e) { Logger.log('キャッシュに入りませんでした：' + e); }
  if (d.team_name) cache.put(TEAM_KEY, d.team_name, 21600);
  return d;
}

function sync_(token, snap) {
  var d = snap || load_();
  var me = findByToken_(d.members, token);
  if (!me) return { me: null };
  var byEvent = {};
  d.rsvps.forEach(function (r) {
    (byEvent[r.event_id] = byEvent[r.event_id] || []).push({ member_id: r.member_id, status: r.status, comment: r.comment });
  });
  var out = {
    me: pubMember_(me),
    members: d.members.map(pubMember_),
    events: d.events.map(function (e) {
      return { id: e.id, title: e.title, starts_at: e.starts_at, ends_at: e.ends_at, place: e.place, note: e.note, created_by: e.created_by, rsvps: byEvent[e.id] || [],
               category: e.category === 'fire' ? 'fire' : 'other', dispatch_kind: e.dispatch_kind || '' };
    }),
    dispatches: d.dispatches.map(function (x) {
      return { id: x.id, date: x.date, start_time: x.start_time, end_time: x.end_time, kind: x.kind, place: x.place, note: x.note, created_by: x.created_by, event_id: x.event_id || '',
               dispatch_members: x.member_ids ? x.member_ids.split(',').map(function (m) { return { member_id: m }; }) : [] };
    }),
    notices: (d.notices || []).map(function (n) {
      return { id: n.id, title: n.title, body: n.body, image_ids: n.image_ids ? n.image_ids.split(',') : [], created_by: n.created_by,
               created_at: n.created_at };
    }),
    ledger: (d.ledger || []).map(function (x) {
      return { id: x.id, date: ymd_(x.date), type: x.type, amount: Number(x.amount) || 0, category: x.category, memo: x.memo,
               receipt_ids: x.receipt_ids ? x.receipt_ids.split(',') : [], created_by: x.created_by, updated_at: x.updated_at || x.created_at, created_at: x.created_at,
               account: account_(x.account), account_to: x.type === 'transfer' ? accountTo_(x) : '', member_id: x.member_id || '' };
    }),
    receipts: (d.receipts || []).map(function (r) {
      return { id: r.id, file_id: r.file_id, amount: r.amount ? Number(r.amount) : null, memo: r.memo, sent_by: r.sent_by, sent_at: r.sent_at, status: r.status, entry_id: r.entry_id };
    }),
    dues: (d.dues || []).map(function (x) { return { fy: Number(x.fy), amount: Number(x.amount) || 0 }; }),
    categories: catNames_(d.cats),
    can_account: canAccount_(me, d.members),
    team_name: d.team_name,
    app_version: typeof APP_VERSION === 'undefined' ? '' : APP_VERSION, // 画面の版（Version.gs）
  };
  if (me.is_admin === 'true') out.join_code = d.join_code;
  return out;
}

/** 変更系の操作（ロック中に実行） */
function mutate_(action, b, token) {
  var members = rows_('members');
  var me = findByToken_(members, token);

  if (action === 'join') {
    var code = setting_(1);
    if (!code || String(b.code || '').trim() !== code) fail_('参加コードが違います。');
    var name = String(b.name || '').trim(); if (!name) fail_('名前を入れてください。');
    var newToken = Utilities.getUuid();
    // 同じ名前の団員がいれば、その人として入り直す（記録・出欠・管理者権限を引き継ぐ）
    var same = members.filter(function (x) { return normName_(x.name) === normName_(name); })[0];
    if (same) {
      var toks = String(same.token || '').split(',').filter(String), again = toks.length > 0; // 管理者が名前だけ登録していた人は、これが初めての登録
      toks.push(newToken);
      same.token = toks.slice(-MAX_DEVICES).join(',');
      update_('members', same._row, same);
      return { token: newToken, rejoined: again };
    }
    var m = { id: newId_(), name: name, token: newToken, is_admin: members.length === 0 ? 'true' : 'false', created_at: now_() };
    append_('members', m);
    return { token: m.token };
  }

  if (!me) fail_('登録が確認できません。もう一度参加コードを入力してください。');
  var isAdmin = me.is_admin === 'true';
  var canEdit = function (createdBy) { return createdBy === me.id || isAdmin; };
  var adminOnly = function () { if (!isAdmin) fail_('管理者だけができる操作です。'); };

  switch (action) {
    case 'members.add': // 管理者が団員の名前だけを先に登録する（あとで本人が同じ名前で参加すると、この団員に紐付く）
      adminOnly();
      var taken = members.map(function (m) { return normName_(m.name); }), added = [], skipped = [];
      (b.names || []).forEach(function (raw) {
        var nm = String(raw || '').trim(), key = normName_(nm); if (!key) return;
        if (taken.indexOf(key) >= 0) { skipped.push(nm); return; }
        taken.push(key); added.push(nm);
        append_('members', { id: newId_(), name: nm, token: '', is_admin: 'false', created_at: now_() });
      });
      if (!added.length && !skipped.length) fail_('名前を入れてください。');
      return { added: added, skipped: skipped };

    case 'members.rename': // id があれば、管理者がほかの団員の名前を直す
      var rn = b.id && b.id !== me.id ? members.filter(function (m) { return m.id === b.id; })[0] : me;
      if (rn !== me) adminOnly();
      if (!rn) fail_('団員が見つかりません。');
      var newName = String(b.name || '').trim(); if (!normName_(newName)) fail_('名前を入れてください。');
      if (members.some(function (m) { return m !== rn && normName_(m.name) === normName_(newName); })) fail_('同じ名前の団員がすでにいます。');
      rn.name = newName; update_('members', rn._row, rn); return { ok: true };

    case 'members.remove':
      adminOnly(); deleteWhere_('members', function (m) { return m.id === b.id; }); return { ok: true };

    case 'members.setAdmin':
      adminOnly();
      var t = members.filter(function (m) { return m.id === b.id; })[0]; if (!t) fail_('団員が見つかりません。');
      if (!b.is_admin && members.filter(function (m) { return m.is_admin === 'true' && m.token && m.id !== t.id; }).length === 0) fail_('管理者が1人もいなくなるため外せません。');
      if (b.is_admin && !t.token) fail_('本人がまだアプリに登録していないため、管理者にできません。');
      t.is_admin = b.is_admin ? 'true' : 'false'; update_('members', t._row, t); return { ok: true };

    case 'members.setRole': // 役職を付ける（同じ役職の前の人からは外れる）。id が空なら、その役職を空席にする
      adminOnly();
      if (ROLES.indexOf(b.role) < 0) fail_('役職が不正です。');
      var target = b.id ? members.filter(function (m) { return m.id === b.id; })[0] : null;
      if (b.id && !target) fail_('団員が見つかりません。');
      members.forEach(function (m) {
        if (m.role === b.role && m !== target) { m.role = ''; update_('members', m._row, m); }
      });
      if (target && target.role !== b.role) { target.role = b.role; update_('members', target._row, target); }
      return { ok: true };

    case 'members.transferAdmin': // 管理者を引き継ぐ：相手を管理者にして、自分は一般団員になる
      adminOnly();
      var to = members.filter(function (m) { return m.id === b.id; })[0];
      if (!to) fail_('団員が見つかりません。');
      if (to.id === me.id) fail_('自分自身には引き継げません。');
      if (!to.token) fail_('本人がまだアプリに登録していないため、引き継げません。'); // 管理者として入れる人がいなくなるのを防ぐ
      to.is_admin = 'true'; update_('members', to._row, to);
      me.is_admin = 'false'; update_('members', me._row, me);
      return { ok: true, to: to.name };

    case 'settings.setJoinCode':
      adminOnly();
      var c = String(b.code || '').trim(); if (c.length < 4) fail_('参加コードは4文字以上にしてください。');
      SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SETTINGS).getRange('B1').setValue(c);
      return { ok: true };

    case 'dispatches.add':
      if (!b.date || !b.kind) fail_('日付と種別は必須です。');
      if (b.event_id) { // イベントの出動記録がすでにあれば、新しく作らずに団員を足す（同時に入力しても重複しない）
        var linked = rows_('dispatches').filter(function (x) { return x.event_id === b.event_id; })[0];
        if (linked) {
          var ids = linked.member_ids ? linked.member_ids.split(',') : [];
          (b.member_ids || []).forEach(function (m) { if (ids.indexOf(m) < 0) ids.push(m); });
          linked.member_ids = ids.join(','); update_('dispatches', linked._row, linked);
          return { id: linked.id, merged: true };
        }
      }
      var d = { id: newId_(), date: b.date, start_time: b.start_time, end_time: b.end_time, kind: b.kind, place: b.place, note: b.note,
                member_ids: (b.member_ids || []).join(','), created_by: me.id, created_at: now_(), event_id: b.event_id || '' };
      append_('dispatches', d); return { id: d.id };

    case 'dispatches.addMe': // 出動記録に自分を出動した団員として加える
      var da = rows_('dispatches').filter(function (x) { return x.id === b.id; })[0];
      if (!da) fail_('出動記録が見つかりません。');
      var dids = da.member_ids ? da.member_ids.split(',') : [];
      if (dids.indexOf(me.id) < 0) { dids.push(me.id); da.member_ids = dids.join(','); update_('dispatches', da._row, da); }
      return { ok: true };

    case 'dispatches.setMembers': // 出動した団員を直す（記録した本人か管理者）
      var ds = rows_('dispatches').filter(function (x) { return x.id === b.id; })[0];
      if (!ds) fail_('出動記録が見つかりません。');
      if (!canEdit(ds.created_by)) fail_('記録した本人か管理者だけが直せます。');
      var known = members.map(function (m) { return m.id; });
      var gone = (ds.member_ids ? ds.member_ids.split(',') : []).filter(function (id) { return known.indexOf(id) < 0; }); // 退団した人の記録は残す
      ds.member_ids = gone.concat((b.member_ids || []).filter(function (id, i, a) { return known.indexOf(id) >= 0 && a.indexOf(id) === i; })).join(',');
      update_('dispatches', ds._row, ds); return { ok: true };

    case 'dispatches.delete':
      var dd = rows_('dispatches').filter(function (x) { return x.id === b.id; })[0];
      if (!dd) return { ok: true };
      if (!canEdit(dd.created_by)) fail_('記録した本人か管理者だけが削除できます。');
      sheet_('dispatches').deleteRow(dd._row); return { ok: true };

    case 'notices.add':
      if (!String(b.title || '').trim()) fail_('タイトルを入れてください。');
      var nt = { id: newId_(), title: String(b.title).trim(), body: b.body || '', image_ids: (b.image_ids || []).join(','), created_by: me.id, created_at: now_() };
      append_('notices', nt); return { id: nt.id };

    case 'notices.delete':
      var nd = rows_('notices').filter(function (x) { return x.id === b.id; })[0];
      if (!nd) return { ok: true };
      if (!canEdit(nd.created_by)) fail_('書いた本人か管理者だけが削除できます。');
      if (nd.image_ids) nd.image_ids.split(',').forEach(function (fid) { try { DriveApp.getFileById(fid).setTrashed(true); } catch (e) {} });
      sheet_('notices').deleteRow(nd._row); return { ok: true };

    // ---------- 収支簿 ----------
    case 'receipts.add': // 団員なら誰でもレシートを送れる
      if (!(b.file_ids || []).length) fail_('レシートの写真を選んでください。');
      var rids = b.file_ids.map(function (fid) {
        var rc = { id: newId_(), file_id: fid, amount: cleanAmount_(b.amount, true), memo: b.memo || '', sent_by: me.id, sent_at: now_(), status: 'pending', entry_id: '' };
        append_('receipts', rc); return rc.id;
      });
      return { ids: rids };

    case 'receipts.delete': // 送った本人（未処理のときだけ）か会計
      var rd = rows_('receipts').filter(function (x) { return x.id === b.id; })[0];
      if (!rd) return { ok: true };
      var acct = canAccount_(me, members);
      if (!acct && !(rd.sent_by === me.id && rd.status === 'pending')) fail_('消せるのは、送った本人（未処理のとき）か会計の人・管理者だけです。');
      if (rd.status === 'linked') fail_('収支に登録済みのレシートです。先に収支の行から外してください。');
      try { DriveApp.getFileById(rd.file_id).setTrashed(true); } catch (e) {}
      sheet_('receipts').deleteRow(rd._row); return { ok: true };

    case 'receipts.dismiss': // 会計：収支に登録しないで「処理済み」にする
      requireAccount_(me, members);
      var rs = rows_('receipts').filter(function (x) { return x.id === b.id; })[0];
      if (!rs) fail_('レシートが見つかりません。');
      rs.status = b.undo ? 'pending' : 'done'; update_('receipts', rs._row, rs); return { ok: true };

    case 'ledger.add':
    case 'ledger.update':
      requireAccount_(me, members);
      // 新しい記録の番号は画面側で決める。返事が届かず送り直しても、同じ番号なら二重に登録されない
      var newId = /^[0-9a-z]{8,20}$/.test(b.new_id || '') ? b.new_id : '', eid = action === 'ledger.update' ? b.id : newId;
      var entry = eid ? rows_('ledger').filter(function (x) { return x.id === eid; })[0] : null;
      if (action === 'ledger.update' && !entry) fail_('収支の行が見つかりません。');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(b.date || '')) fail_('日付を入れてください。');
      if (['income', 'expense', 'transfer'].indexOf(b.type) < 0) fail_('収入・支出・移動のどれかを選んでください。');
      if (ACCOUNTS.indexOf(b.account || 'cash') < 0 || (b.type === 'transfer' && b.account_to && ACCOUNTS.indexOf(b.account_to) < 0)) fail_('お金の場所（手元・金庫・銀行）を選んでください。');
      if (b.type === 'transfer' && accountTo_(b) === account_(b.account)) fail_('移動は、「どこから」と「どこへ」に別の場所を選んでください。');
      var amount = cleanAmount_(b.amount, false);
      var recs = rows_('receipts');
      // この行に付けるレシート：選んだ既存レシート＋会計が直接付けた写真
      var keep = (b.receipt_ids || []).filter(function (id) { return recs.some(function (r) { return r.id === id; }); });
      (b.file_ids || []).forEach(function (fid) {
        var rc = { id: newId_(), file_id: fid, amount: '', memo: '', sent_by: me.id, sent_at: now_(), status: 'linked', entry_id: '' };
        append_('receipts', rc); recs.push(rc); keep.push(rc.id);
      });
      var e2 = entry || { id: newId || newId_(), created_by: me.id, created_at: now_() };
      var before = entry && entry.receipt_ids ? entry.receipt_ids.split(',') : [];
      e2.date = b.date; e2.type = b.type; e2.amount = String(amount); e2.category = b.category || ''; e2.memo = b.memo || '';
      e2.account = account_(b.account); e2.account_to = b.type === 'transfer' ? accountTo_(b) : '';
      e2.member_id = b.type === 'income' && b.member_id ? String(b.member_id) : ''; // 活動費を払った団員
      e2.receipt_ids = keep.join(','); e2.updated_at = now_();
      if (entry) update_('ledger', entry._row, e2); else append_('ledger', e2);
      // レシートの状態をそろえる
      rows_('receipts').forEach(function (r) {
        var on = keep.indexOf(r.id) >= 0, was = before.indexOf(r.id) >= 0;
        if (on && (r.status !== 'linked' || r.entry_id !== e2.id)) { r.status = 'linked'; r.entry_id = e2.id; update_('receipts', r._row, r); }
        else if (!on && was) { r.status = 'pending'; r.entry_id = ''; update_('receipts', r._row, r); }
      });
      return { id: e2.id };

    case 'dues.set': // 活動費（1人あたり）を年ごとに決める
      requireAccount_(me, members);
      if (!/^\d{4}$/.test(String(b.fy || ''))) fail_('年が正しくありません。');
      var dueAmount = cleanAmount_(b.amount, false);
      var due = rows_('dues').filter(function (x) { return String(x.fy) === String(b.fy); })[0];
      var dueRow = { fy: String(b.fy), amount: dueAmount, updated_at: now_() };
      if (due) update_('dues', due._row, dueRow); else append_('dues', dueRow);
      return { ok: true };

    // 収支の項目（入力のときに選ぶリスト）
    case 'cats.add':
      requireAccount_(me, members);
      var cats = catNames_(rows_('cats')), addName = cleanCat_(b.name);
      if (hasCat_(cats, addName)) return { ok: true }; // 送り直しても二重にならない
      if (cats.length >= MAX_CATS) fail_('項目は' + MAX_CATS + '個までです。');
      saveCats_(cats.concat(addName)); return { ok: true };

    case 'cats.rename': // past が true なら、これまでの記録の項目名もそろえて変える
      requireAccount_(me, members);
      var cr = catNames_(rows_('cats')), toName = cleanCat_(b.to), ci = cr.indexOf(b.name);
      if (b.name === DUES) fail_('「' + DUES + '」は集金の計算に使うため、変更できません。');
      if (ci < 0) fail_('項目が見つかりません。');
      if (hasCat_(cr.filter(function (n) { return n !== b.name; }), toName)) fail_('同じ名前の項目がすでにあります。');
      cr[ci] = toName; saveCats_(cr);
      if (b.past) {
        var lrows = rows_('ledger');
        if (lrows.length) sheet_('ledger').getRange(2, SHEETS.ledger.indexOf('category') + 1, lrows.length, 1).setNumberFormat('@')
          .setValues(lrows.map(function (x) { return [normName_(x.category) === normName_(b.name) ? toName : x.category]; }));
      }
      return { ok: true };

    case 'cats.move': // 並び順を1つ上（下）へ
      requireAccount_(me, members);
      var cm = catNames_(rows_('cats')), mi = cm.indexOf(b.name), mj = mi + (b.up ? -1 : 1);
      if (mi < 0 || mj < 0 || mj >= cm.length) return { ok: true };
      cm[mi] = cm[mj]; cm[mj] = b.name; saveCats_(cm); return { ok: true };

    case 'cats.delete': // リストから外すだけ。これまでの記録の項目名は書き換えない（画面では「その他」として扱う）
      requireAccount_(me, members);
      if (b.name === DUES) fail_('「' + DUES + '」は集金の計算に使うため、削除できません。');
      saveCats_(catNames_(rows_('cats')).filter(function (n) { return n !== b.name; })); return { ok: true };

    case 'ledger.delete': // レシートは消さずに「未処理」に戻す
      requireAccount_(me, members);
      var ld = rows_('ledger').filter(function (x) { return x.id === b.id; })[0];
      if (!ld) return { ok: true };
      rows_('receipts').forEach(function (r) { if (r.entry_id === ld.id) { r.status = 'pending'; r.entry_id = ''; update_('receipts', r._row, r); } });
      sheet_('ledger').deleteRow(ld._row); return { ok: true };

    case 'events.add':
      if (!b.title || !b.starts_at) fail_('タイトルと日時は必須です。');
      var ev = { id: newId_(), title: b.title, starts_at: b.starts_at, ends_at: b.ends_at, place: b.place, note: b.note, created_by: me.id, created_at: now_(),
                 category: b.category === 'fire' ? 'fire' : 'other', dispatch_kind: b.category === 'fire' ? (b.dispatch_kind || '訓練') : '' };
      append_('events', ev); return { id: ev.id };

    case 'events.delete':
      var ee = rows_('events').filter(function (x) { return x.id === b.id; })[0];
      if (!ee) return { ok: true };
      if (!canEdit(ee.created_by)) fail_('作成した本人か管理者だけが削除できます。');
      deleteWhere_('rsvps', function (r) { return r.event_id === b.id; });
      sheet_('events').deleteRow(ee._row); return { ok: true };

    case 'events.rsvp':
      if (['yes', 'no', 'maybe'].indexOf(b.status) < 0) fail_('回答が不正です。');
      var cur = rows_('rsvps').filter(function (r) { return r.event_id === b.event_id && r.member_id === me.id; })[0];
      var rec = { event_id: b.event_id, member_id: me.id, status: b.status, comment: b.comment || '', updated_at: now_() };
      if (cur) update_('rsvps', cur._row, rec); else append_('rsvps', rec);
      return { ok: true };

    case 'events.rsvpFor': // 管理者が団員の代わりに出欠をまとめて入力する（status が none なら未回答に戻す）
      adminOnly();
      if (!rows_('events').some(function (x) { return x.id === b.event_id; })) fail_('イベントが見つかりません。');
      var answers = b.answers || [];
      answers.forEach(function (a) {
        if (['yes', 'no', 'maybe', 'none'].indexOf(a.status) < 0) fail_('回答が不正です。');
        if (!members.some(function (m) { return m.id === a.member_id; })) fail_('団員が見つかりません。');
      });
      var olds = rows_('rsvps').filter(function (r) { return r.event_id === b.event_id; }), clear = [];
      answers.forEach(function (a) {
        var old = olds.filter(function (r) { return r.member_id === a.member_id; })[0];
        if (a.status === 'none') { clear.push(a.member_id); return; }
        var row = { event_id: b.event_id, member_id: a.member_id, status: a.status, comment: old ? old.comment : '', updated_at: now_() };
        if (old) update_('rsvps', old._row, row); else append_('rsvps', row);
      });
      if (clear.length) deleteWhere_('rsvps', function (r) { return r.event_id === b.event_id && clear.indexOf(r.member_id) >= 0; });
      return { ok: true };
  }
  fail_('不明な操作です: ' + action);
}

/** スプレッドシートを手で書き換えたら自動でキャッシュを消す */
function onEdit() { clearCache(); }

// ---------- お知らせの写真（Googleドライブに非公開で保存） ----------
var IMAGE_FOLDER = '消防団アプリ_お知らせ写真';
var MAX_IMAGES = { notice: 10, receipt: 10 }; // 1回に送れる写真の枚数（画面側 NOTICE_MAX と合わせる）

function requireMember_(token) {
  var me = findByToken_(load_().members, token);
  if (!me) fail_('登録が確認できません。もう一度参加コードを入力してください。');
  return me;
}
var FOLDERS = {
  notice:  { name: IMAGE_FOLDER, prop: 'IMAGE_FOLDER_ID' },
  receipt: { name: '消防団アプリ_レシート', prop: 'RECEIPT_FOLDER_ID' },
};
function imageFolder_(kind) {
  var props = PropertiesService.getScriptProperties(), f0 = FOLDERS[kind];
  var id = props.getProperty(f0.prop);
  if (id) { try { return DriveApp.getFolderById(id); } catch (e) {} }
  var f = DriveApp.createFolder(f0.name); // 共有設定はしない（団専用アカウントだけが見られる）
  props.setProperty(f0.prop, f.getId());
  return f;
}
function saveImages_(images, kind) {
  var max = MAX_IMAGES[kind] || 10;
  if (images.length > max) fail_('写真は' + max + '枚までです。');
  if (!images.length) return [];
  var folder = imageFolder_(kind);
  return images.map(function (img, i) {
    var m = String(img.data || '').match(/^data:(image\/[a-z+.-]+);base64,(.+)$/);
    if (!m) fail_('写真の形式が読めませんでした。');
    var blob = Utilities.newBlob(Utilities.base64Decode(m[2]), m[1], kind + '_' + now_().replace(/[:.]/g, '') + '_' + (i + 1) + '.jpg');
    return folder.createFile(blob).getId();
  });
}
function findNotice_(id) {
  var n = (load_().notices || []).filter(function (x) { return x.id === id; })[0];
  if (!n) fail_('お知らせが見つかりません。');
  return n;
}
/** 写真は団員だけに、お知らせかレシートに付いているものだけを返す（ドライブの他のファイルは読めない） */
function image_(token, fileId, thumb) {
  requireMember_(token);
  var d = load_();
  var ok = (d.notices || []).some(function (n) { return n.image_ids && n.image_ids.split(',').indexOf(fileId) >= 0; }) ||
           (d.receipts || []).some(function (r) { return r.file_id === fileId; });
  if (!fileId || !ok) fail_('写真が見つかりません。');
  var file = DriveApp.getFileById(fileId), blob = null;
  if (thumb) { try { blob = file.getThumbnail(); } catch (e) {} } // 一覧用は小さい画像（速い）。まだ作られていなければ元の写真
  if (!blob) blob = file.getBlob();
  return { data: 'data:' + blob.getContentType() + ';base64,' + Utilities.base64Encode(blob.getBytes()) };
}

// ---------- 収支簿の年間まとめ（PDF） ----------
/**
 * 画面で作った「年間まとめ」のHTMLをPDFにして返す（会計の人と管理者だけ）。
 * HTMLの中の {{IMG:写真ID}} は、レシートの写真に差し替える（レシート以外の写真・ファイルは入れない）。
 * 写真が多くて重いときは、途中から小さい画像（サムネイル）にして、PDFが大きくなりすぎないようにする。
 */
var PDF_PHOTO_LIMIT = 10 * 1024 * 1024;
function ledgerPdf_(token, b) {
  var who = requireMember_(token);
  if (!canAccount_(who, load_().members)) fail_('まとめを出力できるのは会計の人と管理者だけです。');
  var html = String(b.html || '');
  if (!html || html.length > 3000000) fail_('まとめの内容が大きすぎます。');
  var allowed = {};
  (load_().receipts || []).forEach(function (r) { if (r.file_id) allowed[r.file_id] = true; });
  var total = 0;
  html = html.replace(/\{\{IMG:([\w-]+)\}\}/g, function (m, fid) {
    if (!allowed[fid]) return '';
    try {
      var file = DriveApp.getFileById(fid), blob = null;
      if (total > PDF_PHOTO_LIMIT) { try { blob = file.getThumbnail(); } catch (e) {} }
      if (!blob) blob = file.getBlob();
      var bytes = blob.getBytes(); total += bytes.length;
      return 'data:' + blob.getContentType() + ';base64,' + Utilities.base64Encode(bytes);
    } catch (e) { return ''; }
  });
  var name = String(b.name || '収支簿.pdf').replace(/[\\/:*?"<>|]/g, '');
  var pdf = Utilities.newBlob(html, 'text/html', 'report.html').getAs('application/pdf').setName(name);
  return { data: Utilities.base64Encode(pdf.getBytes()), name: name };
}

// ---------- 収支簿の権限 ----------
/** 収支簿を操作できるのは役職「会計」の人と管理者（管理者はアプリのすべての機能を使える）。ほかの団員はレシートを送ることと見ることだけ */
function canAccount_(me, members) {
  return !!me && (me.role === '会計' || me.is_admin === 'true');
}
function requireAccount_(me, members) { if (!canAccount_(me, members)) fail_('収支簿を編集できるのは会計の人と管理者だけです。'); }
// ---------- 収支簿の項目 ----------
/** 項目名の一覧。シートを手で直しても困らないよう、空欄と重複は除き、「活動費」は必ず入れる */
function catNames_(rows) {
  var out = [];
  (rows || []).forEach(function (r) { var n = String(r.name || '').trim(); if (n && !hasCat_(out, n)) out.push(n); });
  if (!out.length) return DEFAULT_CATS.slice();
  return out.indexOf(DUES) < 0 ? [DUES].concat(out) : out;
}
function hasCat_(list, name) { return list.some(function (n) { return normName_(n) === normName_(name); }); }
function cleanCat_(v) {
  var n = String(v || '').trim();
  if (!normName_(n)) fail_('項目の名前を入れてください。');
  if (n.length > MAX_CAT_LEN) fail_('項目の名前は' + MAX_CAT_LEN + '文字までです。');
  return n;
}
function saveCats_(names) {
  var sh = sheet_('cats'), old = sh.getLastRow() - 1;
  sh.getRange(2, 1, names.length, 1).setNumberFormat('@').setValues(names.map(function (n) { return [n]; }));
  if (old > names.length) sh.getRange(names.length + 2, 1, old - names.length, 1).clearContent();
}
function cleanAmount_(v, optional) {
  var s = String(v == null ? '' : v).normalize('NFKC').replace(/[,円¥\s]/g, '');
  if (!s) { if (optional) return ''; fail_('金額を入れてください。'); }
  if (!/^\d+$/.test(s) || Number(s) <= 0) fail_('金額は1以上の数字で入れてください。');
  return String(Number(s));
}

/** 最初に1回だけ（または機能追加でGoogleに「承認が必要」と言われたときに）実行する */
function authorize() {
  DriveApp.getRootFolder();
  Logger.log('承認できました。アプリはそのまま使えます。');
}

/** スプレッドシートを手で直接書き換えたあとは、これを実行するとすぐ画面に反映される（放っておいても6時間で反映） */
function clearCache() { CacheService.getScriptCache().put(STAMP_KEY, Utilities.getUuid(), 21600); CacheService.getScriptCache().removeAll([CACHE_KEY, TEAM_KEY]); }
