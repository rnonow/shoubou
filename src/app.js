"use strict";
window.__stage = "本体開始";
const CFG = window.APP_CONFIG || {};
const DEMO = CFG.MODE !== "gas";
const KINDS = ["火災", "救助", "水害・災害", "警戒", "捜索", "訓練", "その他"];
const TOKEN_KEY = "shobodan_token", CACHE_KEY = "shobodan_cache_v2";
// 登録（token）は「ページのURL（?k=…）」と「端末内の保存」の両方に持つ。
// iPhone などではアプリを閉じると端末内の保存が消えることがあるので、URL側が本命。
let token = CFG.TOKEN || safeGet(TOKEN_KEY) || "";
function safeGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function setToken(t) {
  token = t || "";
  try { t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY); } catch {}
  // 画面上部のURLを書き換える（ホーム画面に追加・ブックマークするとこのURLが保存される）
  if (!DEMO && window.google?.script?.history) google.script.history.replace(null, t ? { k: t } : {}, "");
}
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const state = { data: null, tab: "events", year: new Date().getFullYear(), past: false, focusEvent: null, pending: 0, prefill: null, noKeep: false };

// ---------- 通信 ----------
// サーバーは常に「全データ」を返す。画面はそれを state.data に持ち、タブ切替などでは通信しない。
function call(action, body = {}) {
  if (DEMO) return new Promise((ok, ng) => setTimeout(() => { try { ok(mock(action, body)); } catch (e) { ng(e); } }, 150));
  return new Promise((ok, ng) => {
    google.script.run
      .withSuccessHandler(ok)
      .withFailureHandler((e) => ng(new Error(String(e && e.message || e).replace(/^Error:\s{0,9}/, ""))))
      .api(action, body, token);
  });
}
function busy(d) { state.pending += d; $("#sync").hidden = state.pending <= 0; }
// 起動直後・再読み込み中に出す表示（build.py の最初の画面と同じもの）
const LOADING_HTML = '<div class="loading"><div class="spin"></div><p>読み込み中…</p><p class="muted">開くまでに数秒かかることがあります</p></div>';
function setData(d) {
  if (!d || !d.me) return;
  state.data = d;
  checkVersion(d.app_version);
  if (d.team_name) $("#team").textContent = "🚒 " + d.team_name;
  try { localStorage.setItem(CACHE_KEY, JSON.stringify(d)); } catch {}
  render();
}
// アプリを更新したあとも古い画面が開いたままのことがあるので、サーバーの版と違うときは知らせる
function checkVersion(v) {
  const old = !!(v && CFG.VERSION && v !== CFG.VERSION), bar = document.getElementById("newver");
  if (!old) return void bar?.remove();
  if (bar) return;
  const url = CFG.APP_URL + (token ? "?k=" + encodeURIComponent(token) : "");
  $("#app").insertAdjacentHTML("beforebegin", `<div id="newver">アプリが新しくなりました。<a class="btn small" target="_top" href="${esc(url)}">新しい画面を開く</a></div>`);
}
// 続けて操作したとき、先に返ってきた「古い全データ」で画面が巻き戻らないようにするための数
let writing = 0, writeSeq = 0, overlapped = false; // 送信中の変更の数／変更の通し番号／送信が重なったか
async function sync() {
  const seq = writeSeq;
  busy(1);
  try {
    const d = await callWithTimeout("sync", {}, 45000);
    if (!d.me) { // 登録が消された・無効になった
      setToken(""); try { localStorage.removeItem(CACHE_KEY); } catch {} state.data = null; $("#nav").hidden = true; return showJoin();
    }
    if (!state.data || (!writing && seq === writeSeq)) setData(d); // 読んでいる間に変更があれば、その変更の返事のほうが新しい
  } catch (e) {
    if (!state.data) showError(e.message); // 何も表示できていないときは、止まったままにせず理由を出す
    else toast("更新できませんでした：" + e.message);
  }
  finally { busy(-1); }
}
function showError(msg) {
  window.__booted = true;
  if (CFG.BOOT_ERROR) msg = (msg || "") + "（サーバー：" + CFG.BOOT_ERROR + "）";
  $("#app").innerHTML = `<div class="card" style="border:2px solid #c62828"><h3>読み込めませんでした</h3>
    <p>${esc(msg || "通信エラー")}</p>
    <p class="muted">電波のよい所でもう一度試してください。続くときは、この画面を管理者に見せてください。</p>
    <p><button class="btn" id="retry">もう一度読み込む</button></p></div>`;
  $("#retry").onclick = () => { $("#app").innerHTML = LOADING_HTML; sync(); };
}
/** 画面を先に書き換え（optimistic）、裏でサーバーに送る。失敗したら最新データに戻す */
async function mutate(action, body, optimistic) {
  if (optimistic && state.data) {
    const draft = JSON.parse(JSON.stringify(state.data));
    optimistic(draft); state.data = draft; render();
  }
  busy(1);
  if (writing++) overlapped = true;
  writeSeq++;
  let d;
  // 返事が届かないまま待ち続けると、その後の更新も画面に出なくなるので、時間を区切る
  try { d = await callWithTimeout(action, body, body && body.images && body.images.length ? 240000 : 90000, "保存の返事が届きませんでした"); }
  catch (e) { writing--; toast(e.message); if (!writing) { overlapped = false; sync(); } throw e; }
  finally { busy(-1); }
  writing--;
  if (!writing) { // 全部送り終えてから画面を最新にする（重なったときは、返事の順番が前後するので読み直す）
    const again = overlapped; overlapped = false;
    if (again) await sync(); else setData(d);
  }
  return d.result;
}

// ---------- お試しモード用の偽サーバー（localStorage） ----------
function mock(action, b) {
  const db = JSON.parse(localStorage.demoDB || "null") || seed();
  const meId = "demo-me";
  let me = db.members.find((m) => m.id === meId) || null;
  let result = { ok: true };
  const ev = (id) => db.events.find((e) => e.id === id);
  if (action === "image") return { data: (db.imgs || {})[b.file_id] };
  const saveImgs = (images) => (images || []).map((im) => { db.imgs = db.imgs || {}; const fid = "f" + (++db.seq); db.imgs[fid] = im.data; return fid; });
  db.ledger = db.ledger || []; db.receipts = db.receipts || [];
  if (action !== "sync") {
    if (action === "join") {
      if (b.code !== db.code) throw new Error("参加コードが違います（お試しモードは " + db.code + "）");
      if (!me) { me = { id: meId, name: b.name || "あなた", is_admin: true }; db.members.push(me); }
      result = { token: "demo" };
    } else switch (action) {
      case "members.rename": db.members.find((m) => m.id === (b.id || meId)).name = b.name; break;
      case "members.add": { const added = [], skipped = [];
        b.names.forEach((n) => { if (db.members.some((m) => normName(m.name) === normName(n))) return skipped.push(n); added.push(n); db.members.push({ id: "n" + (++db.seq), name: n, is_admin: false, has_app: false }); });
        result = { added, skipped }; break; }
      case "members.setAdmin": db.members.find((m) => m.id === b.id).is_admin = !!b.is_admin; break;
      case "settings.setJoinCode": if (String(b.code).length < 4) throw new Error("参加コードは4文字以上にしてください。"); db.code = b.code; break;
      case "members.setRole": db.members.forEach((m) => { if (m.role === b.role) m.role = ""; if (m.id === b.id) m.role = b.role; }); break;
      case "members.transferAdmin": db.members.find((m) => m.id === b.id).is_admin = true; me.is_admin = false; break;
      case "notices.add": result = { id: String(++db.seq) }; db.notices = db.notices || [];
        db.imgs = db.imgs || {};
        db.notices.push({ id: result.id, title: b.title, body: b.body, created_by: meId, created_at: new Date().toISOString(),
          image_ids: (b.images || []).map((im, i) => { const fid = "f" + result.id + "_" + i; db.imgs[fid] = im.data; return fid; }) }); break;
      case "notices.delete": db.notices = db.notices.filter((n) => n.id !== b.id); break;
      case "receipts.add": saveImgs(b.images).forEach((fid) => db.receipts.push({ id: String(++db.seq), file_id: fid, amount: b.amount ? Number(b.amount) : null, memo: b.memo, sent_by: meId, sent_at: new Date().toISOString(), status: "pending", entry_id: "" })); break;
      case "receipts.delete": db.receipts = db.receipts.filter((r) => r.id !== b.id); break;
      case "receipts.dismiss": db.receipts.find((r) => r.id === b.id).status = b.undo ? "pending" : "done"; break;
      case "ledger.add": case "ledger.update": {
        const ids = (b.receipt_ids || []).slice();
        saveImgs(b.images).forEach((fid) => { const id = String(++db.seq); db.receipts.push({ id, file_id: fid, sent_by: meId, sent_at: new Date().toISOString(), status: "linked" }); ids.push(id); });
        const row = { id: b.id || b.new_id || String(++db.seq), date: b.date, type: b.type, account: accOf(b), account_to: b.type === "transfer" ? accToOf(b) : "", member_id: b.type === "income" ? b.member_id || "" : "", amount: Number(b.amount), category: b.category, memo: b.memo, receipt_ids: ids, updated_at: new Date().toISOString(), created_at: db.ledger.find((x) => x.id === b.id)?.created_at || new Date().toISOString() };
        db.ledger = db.ledger.filter((x) => x.id !== row.id).concat(row);
        db.receipts.forEach((r) => { if (ids.includes(r.id)) { r.status = "linked"; r.entry_id = row.id; } else if (r.entry_id === row.id) { r.status = "pending"; r.entry_id = ""; } });
        result = { id: row.id }; break; }
      case "dues.set": db.dues = (db.dues || []).filter((x) => x.fy !== Number(b.fy)).concat({ fy: Number(b.fy), amount: Number(b.amount) }); break;
      case "cats.add": editCats((l) => (l.includes(b.name) ? l : l.concat(b.name)))(db); break;
      case "cats.rename": renameCat(db, b.name, b.to, b.past); break;
      case "cats.move": editCats((l) => moveCat(l, b.name, b.up))(db); break;
      case "cats.delete": editCats((l) => l.filter((c) => c !== b.name))(db); break;
      case "ledger.delete": db.ledger = db.ledger.filter((x) => x.id !== b.id); db.receipts.forEach((r) => { if (r.entry_id === b.id) { r.status = "pending"; r.entry_id = ""; } }); break;
      case "members.remove": db.members = db.members.filter((m) => m.id !== b.id); break;
      case "dispatches.add": {
        const linked = b.event_id && db.dispatches.find((x) => x.event_id === b.event_id);
        if (linked) { (b.member_ids || []).forEach((m) => { if (!linked.dispatch_members.some((x) => x.member_id === m)) linked.dispatch_members.push({ member_id: m }); }); result = { id: linked.id, merged: true }; break; }
        result = { id: String(++db.seq) };
        db.dispatches.push({ id: result.id, date: b.date, start_time: b.start_time, end_time: b.end_time, kind: b.kind, place: b.place, note: b.note, event_id: b.event_id || "", created_by: meId, dispatch_members: (b.member_ids || []).map((x) => ({ member_id: x })) }); break; }
      case "dispatches.addMe": { const x = db.dispatches.find((d) => d.id === b.id); if (x && !x.dispatch_members.some((m) => m.member_id === meId)) x.dispatch_members.push({ member_id: meId }); break; }
      case "dispatches.setMembers": { const x = db.dispatches.find((d) => d.id === b.id);
        x.dispatch_members = x.dispatch_members.filter((y) => !db.members.some((m) => m.id === y.member_id)).concat(b.member_ids.map((id) => ({ member_id: id }))); break; }
      case "events.rsvpFor": applyAnswers(ev(b.event_id), b.answers); break;
      case "dispatches.delete": db.dispatches = db.dispatches.filter((d) => d.id !== b.id); break;
      case "events.add": result = { id: String(++db.seq) };
        db.events.push({ id: result.id, title: b.title, starts_at: b.starts_at, ends_at: b.ends_at, place: b.place, note: b.note, category: b.category, dispatch_kind: b.dispatch_kind, created_by: meId, rsvps: [] }); break;
      case "events.delete": db.events = db.events.filter((e) => e.id !== b.id); break;
      case "events.rsvp": { const e = ev(b.event_id);
        e.rsvps = e.rsvps.filter((r) => r.member_id !== meId).concat({ member_id: meId, status: b.status, comment: b.comment }); break; }
      default: throw new Error("unknown " + action);
    }
    localStorage.demoDB = JSON.stringify(db);
  }
  if (!me) return { me: null };
  return JSON.parse(JSON.stringify({ me, members: db.members, events: db.events, dispatches: db.dispatches, notices: db.notices || [], ledger: db.ledger, receipts: db.receipts, dues: db.dues || [], categories: db.categories || CATEGORIES, can_account: true, join_code: db.code, result }));
}
function seed() {
  const names = ["佐藤", "鈴木", "高橋", "田中", "伊藤", "渡辺", "山本"];
  const members = names.map((n, i) => ({ id: "m" + i, name: n, is_admin: i === 0, role: ["部長", "副部長", "班長", "会計"][i] || "" }));
  const d = (off) => new Date(Date.now() + off * 864e5);
  const ymd = (x) => x.toISOString().slice(0, 10);
  const at = (off, h) => { const x = d(off); x.setHours(h, 0, 0, 0); return x.toISOString(); };
  return {
    seq: 100, code: "1234", members,
    dispatches: [
      { id: "1", date: ymd(d(-3)), start_time: "02:15", end_time: "05:40", kind: "火災", place: "○○町2丁目 倉庫", note: "建物火災。放水、残火処理。", created_by: "m0", dispatch_members: ["m0", "m2", "m3", "m5"].map((x) => ({ member_id: x })) },
      { id: "2", date: ymd(d(-20)), start_time: "14:00", end_time: "16:10", kind: "捜索", place: "△△山 登山口", note: "行方不明者捜索。2時間で発見。", created_by: "m1", dispatch_members: ["m1", "m2", "m4"].map((x) => ({ member_id: x })) },
    ],
    events: [
      { id: "10", title: "年末夜警", starts_at: at(14, 19), ends_at: at(14, 22), place: "第1分団詰所", note: "防寒着持参", created_by: "m0", rsvps: [{ member_id: "m0", status: "yes" }, { member_id: "m2", status: "yes" }, { member_id: "m4", status: "no", comment: "仕事のため" }, { member_id: "m5", status: "maybe" }] },
      { id: "11", title: "ポンプ操法 訓練", starts_at: at(5, 8), ends_at: at(5, 12), place: "小学校グラウンド", note: "", category: "fire", dispatch_kind: "訓練", created_by: "m1", rsvps: [{ member_id: "m1", status: "yes" }] },
    ],
  };
}

// ---------- 共通 ----------
function toast(msg) { const t = $("#toast"); t.textContent = msg; t.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 2500); }
// アプリの中に出す確認画面。iPhone の Safari などでは、標準の確認・入力の小窓が出ないことがあるので使わない。
// 押したボタンの値（やめたら null）を返す。read(box, 値) があれば、その返り値を結果にする（undefined なら閉じずに待つ）
function dialog(html, buttons, read) {
  return new Promise((done) => {
    const box = document.createElement("div");
    box.className = "dlg"; box.setAttribute("role", "dialog"); box.setAttribute("aria-modal", "true");
    box.innerHTML = `<div class="dlgin">${html}<div class="dlgbtn">${buttons.map(([v, l, c], i) => `<button class="btn ${c || ""}" data-i="${i}">${esc(l)}</button>`).join("")}</div></div>`;
    const close = (v) => { box.remove(); done(v); };
    box.querySelectorAll("[data-i]").forEach((b) => (b.onclick = () => {
      let v = buttons[Number(b.dataset.i)][0];
      if (v !== null && read) { v = read(box, v); if (v === undefined) return; }
      close(v);
    }));
    box.onclick = (e) => { if (e.target === box) close(null); };
    box.onkeydown = (e) => { if (e.key === "Escape") close(null); };
    document.body.appendChild(box);
    (box.querySelector("input,textarea") || box.querySelector("[data-i]")).focus();
  });
}
const msgHtml = (t) => `<p class="dlgmsg">${esc(t)}</p>`;
const askYes = async (text, ok = "はい", ng = "やめる") => (await dialog(msgHtml(text), [[null, ng, "sub"], [true, ok]])) === true;
const askText = (text, value = "") => dialog(`${msgHtml(text)}<input id="dlgv" value="${esc(value)}">`, [[null, "やめる", "sub"], ["ok", "決定"]], (box) => box.querySelector("#dlgv").value);
/** 入力された金額を数字だけにする。金額として正しくなければ null */
const readYen = (v) => { const a = String(v).normalize("NFKC").replace(/[,円¥\s]/g, ""); return /^\d+$/.test(a) && Number(a) > 0 ? a : null; };
const fmtDate = (iso) => new Date(iso).toLocaleString("ja-JP", { month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit" });
const hm = (iso) => new Date(iso).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });
/** イベントの日時表示：12/7(月) 19:00〜22:00（日をまたぐと「翌」） */
function fmtRange(s, e) {
  if (!e) return fmtDate(s);
  const sd = new Date(s), ed = new Date(e);
  const days = Math.round((new Date(ed.toDateString()) - new Date(sd.toDateString())) / 864e5);
  return fmtDate(s) + "〜" + (days === 0 ? "" : days === 1 ? "翌" : fmtDate(e).replace(/\s.*$/, " ")) + hm(e);
}
/** 出動の時間表示：19:05〜21:30 */
function fmtTimes(d) {
  if (!d.start_time && !d.end_time) return "";
  const next = d.start_time && d.end_time && d.end_time < d.start_time ? "翌" : "";
  return `${d.start_time || "?"}〜${next}${d.end_time || ""}`;
}
const me = () => state.data.me;
const nameOf = (id) => state.data.members.find((m) => m.id === id)?.name ?? "（退団）";
const ROLES = ["部長", "副部長", "班長", "会計"];
const roleTag = (m) => (m && m.role ? ` <span class="role">${esc(m.role)}</span>` : "");
/** 名前＋役職（HTML） */
const label = (idOrMember) => { const m = typeof idOrMember === "string" ? state.data.members.find((x) => x.id === idOrMember) : idOrMember; return m ? esc(m.name) + roleTag(m) : "（退団）"; };
const roleOrder = (m) => { const i = ROLES.indexOf(m.role); return i < 0 ? 99 : i; };
const noApp = (m) => !!m && m.has_app === false; // 管理者が名前だけ登録した人（本人はまだアプリに入っていない）
const normName = (s) => String(s || "").normalize("NFKC").replace(/\s+/g, ""); // 同じ名前かどうかの比べ方（サーバー側 normName_ と同じ）
/** 代わりに入力した出欠をイベントに反映する（none は未回答に戻す） */
function applyAnswers(ev, answers) {
  answers.forEach((a) => {
    const old = ev.rsvps.find((r) => r.member_id === a.member_id);
    ev.rsvps = ev.rsvps.filter((r) => r.member_id !== a.member_id);
    if (a.status !== "none") ev.rsvps.push({ member_id: a.member_id, status: a.status, comment: old?.comment || "" });
  });
}
const canEdit = (createdBy) => createdBy === me().id || me().is_admin;
const tmpId = () => "tmp" + Date.now();
const ignore = () => {}; // 失敗時の表示は mutate が行う

// ---------- 起動 ----------
function boot() {
  window.__stage = "起動開始";
  // 30秒たっても何も出ないときは、止まったままにしない
  setTimeout(() => { if (!state.data && /読み込み中/.test($("#app").textContent)) showError("時間がかかりすぎています。"); }, 30000);
  $("#team").textContent = "🚒 " + (CFG.TEAM_NAME || "消防団");
  $("header").insertAdjacentHTML("beforeend", '<span id="sync" hidden>更新中…</span>');
  if (DEMO) $("#demo").hidden = false;
  const focus = CFG.FOCUS_EVENT || new URLSearchParams(location.search).get("event");
  if (focus) { state.focusEvent = String(focus); state.tab = "events"; }
  document.querySelectorAll("#nav button").forEach((b) => (b.onclick = () => { state.tab = b.dataset.tab; state.ledOpen = state.rcOpen = false; state.focusEvent = null; state.prefill = null; render(); window.scrollTo(0, 0); }));
  if (!token) return showJoin();
  if (!CFG.TOKEN) setToken(token); // 端末内にだけ残っていた登録をURLにも反映
  else try { localStorage.setItem(TOKEN_KEY, token); } catch {}
  // サーバーが埋め込んだデータ、なければ前回のデータですぐ表示して、裏で最新に更新
  let first = null;
  try { first = CFG.INITIAL ? JSON.parse(CFG.INITIAL) : JSON.parse(safeGet(CACHE_KEY) || "null"); } catch {}
  if (first && first.me) { CFG.INITIAL ? setData(first) : ((state.data = first), render()); }
  if (CFG.BOOT_ERROR) console.warn("server:", CFG.BOOT_ERROR);
  sync(); // 画面に埋め込まれたデータが古いこともあるので、必ず最新を取りに行く
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && state.data) sync(); });
}
function showJoin() {
  $("#app").innerHTML = `<div class="card"><h2>団員登録</h2>
    <p class="muted">はじめて使うときだけ、団から聞いた参加コードを入力してください。${DEMO ? "（お試しモードは 1234）" : ""}<br>登録はこの端末（このブラウザ）に記憶されます。<br><b>前に登録したことがある人は、前と同じ名前</b>で入ると、これまでの記録がそのまま使えます。管理者が先に名前を登録している場合も、その名前で入ってください。</p>
    <label>名前（団内で呼ばれている名前）</label><input id="jn">
    <label>参加コード</label><input id="jc" inputmode="numeric">
    <p><button class="btn" id="jb">登録する</button></p></div>`;
  $("#jb").onclick = async () => {
    $("#jb").disabled = true; $("#jb").textContent = "登録中…";
    try {
      const d = await call("join", { name: $("#jn").value, code: $("#jc").value });
      setToken(d.result.token);
      setData(d);
      if (!DEMO) showSaveTip(d.result.rejoined ? true : undefined);
    } catch (e) { toast(e.message); $("#jb").disabled = false; $("#jb").textContent = "登録する"; }
  };
}
function showSaveTip(rejoined) {
  const box = document.createElement("div");
  box.className = "card"; box.id = "savetip"; box.style.border = "2px solid #06c755";
  box.innerHTML = `<h3>${rejoined === true ? "おかえりなさい。前の登録を引き継ぎました" : rejoined === false ? "この端末を保存する" : "登録できました"}</h3>
    <p>次から参加コードを入れなくて済むように、<b>今のこの画面を</b>保存してください。</p>
    <p class="muted">・iPhone（Safari）：下の共有ボタン □↑ →「ホーム画面に追加」<br>
    ・Android（Chrome）：右上の ︙ →「ホーム画面に追加」<br>
    ・LINEの中で開いている場合：右下の … →「ブラウザで開く」してから上の方法で</p>
    <p class="muted">このリンクはあなた専用です。グループには送らないでください。</p>
    <button class="btn small" id="tipok">わかった</button>`;
  document.getElementById("savetip")?.remove(); $("#app").before(box); window.scrollTo(0, 0);
  $("#tipok").onclick = () => box.remove();
}
function render() {
  if (!state.data) return;
  try { renderInner(); } catch (e) { console.error(e); showError("画面の表示でエラー：" + e.message); }
}
function renderInner() {
  $("#nav").hidden = false;
  $("#who").textContent = me().name + (me().is_admin ? "（管理者）" : "");
  document.querySelectorAll("#nav button").forEach((b) => {
    const on = b.dataset.tab === state.tab;
    b.classList.toggle("on", on);
    if (on) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current"); // 読み上げ機能にも伝える
  });
  // 入力途中の内容は書き換えで消えないよう退避して戻す
  const keep = {}; if (!state.noKeep) document.querySelectorAll("#app input, #app textarea, #app select").forEach((i) => { if (i.id) keep[i.id] = i.type === "checkbox" ? i.checked : i.value; });
  const open = [...document.querySelectorAll("#app details[open]")].map((d) => d.id);
  const focused = document.activeElement && document.activeElement.id;
  ({ notices: renderNotices, events: renderEvents, dispatches: renderDispatches, ledger: renderLedger, members: renderMembers })[state.tab]();
  state.noKeep = false;
  renderTodo();
  Object.entries(keep).forEach(([id, v]) => { const i = document.getElementById(id); if (i && i.dataset.keep !== "no") { if (i.type === "checkbox") i.checked = v; else i.value = v; } });
  open.forEach((id) => { const d = id && document.getElementById(id); if (d) d.open = true; });
  if (focused) document.getElementById(focused)?.focus();
  document.querySelectorAll("#app [data-sync]").forEach((el) => el.onchange && el.onchange()); // 戻した値に合わせて表示を切り替える
}

// ---------- 消防関係のイベントと出動記録の連動 ----------
const ymdLocal = (iso) => new Date(iso).toLocaleDateString("sv-SE"); // 端末の日付で YYYY-MM-DD
const isFire = (e) => e.category === "fire";
const linkedDispatch = (e) => state.data.dispatches.find((d) => d.event_id === e.id);
const eventStarted = (e) => ymdLocal(e.starts_at) <= new Date().toLocaleDateString("sv-SE"); // イベントの日になったか
const isAttendee = (e) => e.rsvps.some((r) => r.member_id === me().id && (r.status === "yes" || r.status === "maybe"));
/** 管理者が代わりに記録すべきイベント：アプリに入っていない団員が参加（未定）で、まだ出動記録がない */
const needsProxy = (e) => me().is_admin && !linkedDispatch(e) && e.rsvps.some((r) => (r.status === "yes" || r.status === "maybe") && noApp(state.data.members.find((m) => m.id === r.member_id)));
/** 自分が入力すべき出動記録：当日〜14日後まで、参加（未定）と答えた消防関係のイベントで、まだ自分が記録に入っていないもの */
function todoEvents() {
  const limit = new Date(Date.now() - 14 * 864e5).toLocaleDateString("sv-SE");
  return state.data.events.filter((e) => isFire(e) && !e.id.startsWith("tmp") && eventStarted(e) && ymdLocal(e.starts_at) >= limit
    && (needsProxy(e) || (isAttendee(e) && !(linkedDispatch(e)?.dispatch_members || []).some((x) => x.member_id === me().id))));
}
function renderTodo() {
  const list = todoEvents();
  const nb = document.querySelector('#nav button[data-tab="dispatches"]');
  if (nb) nb.classList.toggle("badge", list.length > 0);
  if (!list.length || state.tab === "members" || state.tab === "ledger") return;
  const box = document.createElement("div");
  box.className = "card todo";
  box.innerHTML = `<h3>🚒 出動記録を入力してください</h3>` + list.map((e) => {
    const d = linkedDispatch(e);
    return `<div class="spread" style="margin-top:6px"><div><b>${esc(e.title)}</b><div class="muted">${fmtRange(e.starts_at, e.ends_at)}</div></div>
      ${d ? `<button class="btn small" data-addme="${d.id}">自分も出動に追加</button>` : `<button class="btn small" data-rec="${e.id}">入力する</button>`}</div>`;
  }).join("");
  $("#app").prepend(box);
  box.querySelectorAll("[data-rec]").forEach((b) => (b.onclick = () => startRecord(b.dataset.rec)));
  box.querySelectorAll("[data-addme]").forEach((b) => (b.onclick = () => addMe(b.dataset.addme)));
}
/** イベントの内容を入れた状態で、出動記録の入力画面を開く */
function startRecord(eventId) {
  state.prefill = state.data.events.find((e) => e.id === eventId) || null;
  state.tab = "dispatches"; state.focusEvent = null; state.noKeep = true;
  if (state.prefill) state.year = Number(ymdLocal(state.prefill.starts_at).slice(0, 4));
  render(); window.scrollTo(0, 0);
}
function addMe(dispatchId) {
  mutate("dispatches.addMe", { id: dispatchId }, (d) => {
    const x = d.dispatches.find((y) => y.id === dispatchId);
    if (x && !x.dispatch_members.some((m) => m.member_id === d.me.id)) x.dispatch_members.push({ member_id: d.me.id });
  }).catch(ignore);
  toast("出動記録に追加しました");
}
/** イベントの札に出す、出動記録の状態 */
function fireStatus(e) {
  if (!isFire(e)) return "";
  const d = linkedDispatch(e);
  if (d) return `<div class="firelink">✅ 出動記録あり（${d.dispatch_members.length}人）${d.dispatch_members.some((x) => x.member_id === me().id) ? "" : ` <button class="btn sub small" data-addme="${d.id}">自分も追加</button>`}</div>`;
  if (e.id.startsWith("tmp")) return "";
  if (!eventStarted(e)) return `<div class="firelink muted">当日になると、参加者に出動記録の入力をお願いします</div>`;
  return `<div class="firelink">出動記録はまだです <button class="btn small" data-rec="${e.id}">出動記録を入力</button></div>`;
}

// ---------- イベント ----------
const proxy = {}; // 代わりに入力中の出欠（保存前）：イベントid -> { 団員id: status }
/** 管理者が団員の出欠を代わりに入力する欄 */
function proxyBox(e) {
  const others = state.data.members.filter((m) => m.id !== me().id);
  if (!me().is_admin || !others.length) return "";
  const draft = proxy[e.id] || {};
  return `<details id="px${e.id}" class="proxy"><summary>✏️ 団員の出欠を代わりに入力（管理者）</summary>
    <p class="muted">選んだら最後に「保存する」を押してください。選んだボタンをもう一度押すと未回答に戻ります。</p>
    ${others.map((m) => { const s = draft[m.id] ?? e.rsvps.find((r) => r.member_id === m.id)?.status;
      return `<div class="pxrow"><span>${label(m)}</span><div class="rsvp" data-px="${e.id}" data-m="${m.id}">${[["yes", "参加"], ["maybe", "未定"], ["no", "不参加"]].map(([v, l]) => `<button class="${v} ${s === v ? "on" : ""}" data-s="${v}">${l}</button>`).join("")}</div></div>`; }).join("")}
    <p><button class="btn small" data-pxsave="${e.id}">保存する</button></p></details>`;
}
function bindProxy() {
  document.querySelectorAll("[data-px] button").forEach((b) => (b.onclick = () => {
    const box = b.parentElement, on = !b.classList.contains("on");
    box.querySelectorAll("button").forEach((x) => x.classList.toggle("on", on && x === b));
    (proxy[box.dataset.px] = proxy[box.dataset.px] || {})[box.dataset.m] = on ? b.dataset.s : "none";
  }));
  document.querySelectorAll("[data-pxsave]").forEach((b) => (b.onclick = () => {
    const id = b.dataset.pxsave, e = state.data.events.find((x) => x.id === id), draft = proxy[id] || {};
    const answers = Object.entries(draft).map(([member_id, status]) => ({ member_id, status }))
      .filter((a) => state.data.members.some((m) => m.id === a.member_id) && a.status !== (e.rsvps.find((r) => r.member_id === a.member_id)?.status || "none"));
    if (!answers.length) return toast("変更がありません");
    delete proxy[id];
    document.getElementById("px" + id).open = false;
    mutate("events.rsvpFor", { event_id: id, answers }, (d) => applyAnswers(d.events.find((x) => x.id === id), answers))
      .then(() => toast(answers.length + "人の出欠を保存しました"))
      .catch(() => { proxy[id] = { ...draft, ...proxy[id] }; render(); }); // 保存できなかったときは、選んだ内容を残す
  }));
}
function renderEvents() {
  const now = Date.now(), day = 864e5;
  const events = state.data.events
    .filter((e) => { const t = new Date(e.ends_at || e.starts_at).getTime(); return state.past ? t < now && t >= now - 365 * day : t >= now - day; })
    .sort((a, b) => state.past ? b.starts_at.localeCompare(a.starts_at) : a.starts_at.localeCompare(b.starts_at));
  const myAns = (e) => e.rsvps.find((r) => r.member_id === me().id);
  const html = events.map((e) => {
    const by = { yes: [], maybe: [], no: [] };
    e.rsvps.forEach((r) => by[r.status]?.push(r));
    const answered = new Set(e.rsvps.map((r) => r.member_id));
    const none = state.data.members.filter((m) => !answered.has(m.id));
    const mine = myAns(e);
    const tags = (list, cls) => list.map((r) => `<span class="tag ${cls}">${label(r.member_id)}${r.comment ? "：" + esc(r.comment) : ""}</span>`).join("");
    const tmp = e.id.startsWith("tmp");
    return `<div class="card" id="ev${e.id}" ${state.focusEvent === e.id ? 'style="outline:3px solid #c62828"' : ""}>
      <div class="spread"><h3>${isFire(e) ? '<span class="kind">🚒 消防関係</span> ' : ""}${esc(e.title)}</h3>${canEdit(e.created_by) && !tmp ? `<button class="btn sub small" data-del-ev="${e.id}">削除</button>` : ""}</div>
      <div class="muted">🕒 ${fmtRange(e.starts_at, e.ends_at)}${e.place ? "　📍" + esc(e.place) : ""}</div>
      ${e.note ? `<div style="margin-top:6px;white-space:pre-wrap">${esc(e.note)}</div>` : ""}
      ${fireStatus(e)}
      ${tmp ? '<p class="muted">保存中…</p>' : `
      <div class="rsvp" data-ev="${e.id}">
        ${[["yes", "参加"], ["maybe", "未定"], ["no", "不参加"]].map(([s, l]) => `<button class="${s} ${mine?.status === s ? "on" : ""}" data-s="${s}">${l}</button>`).join("")}
      </div>
      <input id="cm${e.id}" placeholder="ひとこと（任意：遅れます 等）" data-cm="${e.id}" value="${esc(mine?.comment)}">`}
      <div style="margin-top:8px;font-size:15px">
        <div>参加 <b>${by.yes.length}</b>　未定 <b>${by.maybe.length}</b>　不参加 <b>${by.no.length}</b>　未回答 <b>${none.length}</b></div>
        <div>${tags(by.yes, "yes")}${tags(by.maybe, "maybe")}${tags(by.no, "no")}${none.map((m) => `<span class="tag none">${label(m)}</span>`).join("")}</div>
      </div>
      ${tmp ? "" : proxyBox(e)}
      ${tmp ? "" : `<p class="row"><button class="btn line small" data-share="${e.id}">LINEで出欠を呼びかける</button></p>`}
    </div>`;
  }).join("");
  $("#app").innerHTML = `
    <details class="card" id="newev"><summary>＋ イベントを作る</summary>
      <label>種別</label><select id="ecat" data-sync="1"><option value="other">その他</option><option value="fire">消防関係（出動記録と連動）</option></select>
      <div id="ekbox" hidden><label>出動記録の種別</label><select id="ekind">${KINDS.map((k) => `<option ${k === "訓練" ? "selected" : ""}>${k}</option>`).join("")}</select>
        <p class="muted" style="margin:4px 0 0">イベントの日になると、参加と答えた人に出動記録の入力をお願いする表示が出ます。</p></div>
      <label>タイトル</label><input id="et" placeholder="例：年末夜警">
      <label>日付</label><input type="date" id="ed">
      <div class="row"><div style="flex:1"><label>開始</label><input type="time" id="es"></div><div style="flex:1"><label>終了</label><input type="time" id="ee"></div></div>
      <label>場所</label><input id="ep">
      <label>メモ</label><textarea id="en" placeholder="持ち物・集合など"></textarea>
      <p><button class="btn" id="eb">作成する</button></p></details>
    <div class="spread"><h2>${state.past ? "過去のイベント" : "これからのイベント"}</h2>
      <button class="btn sub small" id="tp">${state.past ? "これからを見る" : "過去を見る"}</button></div>
    ${html || '<p class="muted">イベントはまだありません。</p>'}`;
  $("#tp").onclick = () => { state.past = !state.past; render(); };
  $("#ecat").onchange = () => { $("#ekbox").hidden = $("#ecat").value !== "fire"; };
  $("#eb").onclick = async () => {
    if (!$("#et").value || !$("#ed").value || !$("#es").value) return toast("タイトル・日付・開始時間を入れてください");
    const start = new Date($("#ed").value + "T" + $("#es").value);
    let end = null;
    if ($("#ee").value) { end = new Date($("#ed").value + "T" + $("#ee").value); if (end <= start) end.setDate(end.getDate() + 1); } // 終了が開始より前なら翌日
    const body = { title: $("#et").value, starts_at: start.toISOString(), ends_at: end ? end.toISOString() : "", place: $("#ep").value, note: $("#en").value,
      category: $("#ecat").value, dispatch_kind: $("#ecat").value === "fire" ? $("#ekind").value : "" };
    ["et", "ed", "es", "ee", "ep", "en"].forEach((id) => ($("#" + id).value = "")); $("#newev").open = false;
    state.past = false;
    const p = mutate("events.add", body, (d) => d.events.push({ id: tmpId(), ...body, created_by: d.me.id, rsvps: [] }));
    p.catch(ignore);
    if (await askYes("作成しました。LINEのグループに出欠の呼びかけを送りますか？", "送る", "送らない")) { const r = await p; share(r.id); }
  };
  const answer = (id, patch) => {
    const e = state.data.events.find((x) => x.id === id); const mine = myAns(e) || {};
    const body = { event_id: id, status: patch.status ?? mine.status, comment: patch.comment ?? mine.comment ?? "" };
    if (!body.status) return toast("先に 参加／未定／不参加 を選んでください");
    mutate("events.rsvp", body, (d) => {
      const ev = d.events.find((x) => x.id === id);
      ev.rsvps = ev.rsvps.filter((r) => r.member_id !== d.me.id).concat({ member_id: d.me.id, status: body.status, comment: body.comment });
    }).catch(ignore);
  };
  bindProxy();
  document.querySelectorAll(".rsvp[data-ev] button").forEach((b) => (b.onclick = () => {
    const id = b.parentElement.dataset.ev;
    answer(id, { status: b.dataset.s, comment: document.getElementById("cm" + id).value });
  }));
  document.querySelectorAll("[data-cm]").forEach((i) => (i.onchange = () => answer(i.dataset.cm, { comment: i.value })));
  document.querySelectorAll("[data-del-ev]").forEach((b) => (b.onclick = async () => {
    if (!(await askYes("このイベントを削除しますか？"))) return;
    const id = b.dataset.delEv;
    mutate("events.delete", { id }, (d) => (d.events = d.events.filter((x) => x.id !== id))).catch(ignore);
  }));
  document.querySelectorAll("[data-share]").forEach((b) => (b.onclick = () => share(b.dataset.share)));
  document.querySelectorAll(".firelink [data-rec]").forEach((b) => (b.onclick = () => startRecord(b.dataset.rec)));
  document.querySelectorAll(".firelink [data-addme]").forEach((b) => (b.onclick = () => addMe(b.dataset.addme)));
  if (state.focusEvent) { document.getElementById("ev" + state.focusEvent)?.scrollIntoView({ block: "center" }); }
}

async function share(eventId) {
  const e = state.data.events.find((x) => x.id === eventId);
  if (!e) return;
  const url = (DEMO ? location.href.split("?")[0] : CFG.APP_URL) + "?event=" + e.id;
  // 管理者だけがアプリを使っている間は、リンクを送っても開けないので、LINEでの返信をお願いする
  const ms = state.data.members, some = ms.some(noApp), solo = some && !ms.some((m) => !noApp(m) && !m.is_admin);
  const ask = solo ? "参加・不参加を、このLINEに返信してください。"
    : `参加・不参加はこちらから回答してください👇\n${url}${some ? "\n（アプリを使っていない人は、このLINEに返信してください）" : ""}${isFire(e) ? "\n\n🚒 消防関係のため、当日は参加者がアプリで出動記録を入力してください。" : ""}`;
  const text = `【出欠確認】${e.title}\n🕒 ${fmtRange(e.starts_at, e.ends_at)}${e.place ? "\n📍 " + e.place : ""}\n\n${ask}`;
  if (/iPhone|iPad|Android/i.test(navigator.userAgent)) {
    window.open("https://line.me/R/share?text=" + encodeURIComponent(text), "_blank");
  } else {
    try { await navigator.clipboard.writeText(text); toast("呼びかけ文をコピーしました。LINEのグループに貼り付けてください"); }
    catch { await dialog(`${msgHtml("この文面をコピーしてLINEに貼り付けてください")}<textarea rows="8" readonly>${esc(text)}</textarea>`, [[null, "閉じる"]]); }
  }
}

// ---------- 出動記録 ----------
function renderDispatches() {
  const list = state.data.dispatches.filter((d) => d.date.startsWith(String(state.year))).sort((a, b) => (b.date + (b.start_time || "")).localeCompare(a.date + (a.start_time || "")));
  const count = {}; const kinds = {};
  list.forEach((d) => { kinds[d.kind] = (kinds[d.kind] || 0) + 1; d.dispatch_members.forEach((x) => (count[x.member_id] = (count[x.member_id] || 0) + 1)); });
  const thisYear = new Date().getFullYear();
  const years = [thisYear, thisYear - 1, thisYear - 2];
  // 消防関係のイベントから開いたときは、イベントの内容を最初から入れておく
  const pf = state.prefill;
  const pfTime = (iso) => (iso ? new Date(iso).toTimeString().slice(0, 5) : "");
  const pfKind = pf ? (KINDS.includes(pf.dispatch_kind) ? pf.dispatch_kind : "訓練") : "";
  // 管理者が代わりに記録するときは、自分が参加していなければ自分にチェックを入れない
  const pfOn = (m) => (m.id === me().id && (!pf || !me().is_admin || isAttendee(pf))) || (pf && pf.rsvps.some((r) => r.member_id === m.id && r.status === "yes"));
  $("#app").innerHTML = `
    <details class="card" id="newd" ${pf ? "open" : ""}><summary>＋ 出動を記録する</summary>
      ${pf ? `<p class="firelink">📅 イベント「${esc(pf.title)}」の出動記録です <button class="btn sub small" id="pfx">やめる</button></p>` : ""}
      <label>日付</label><input type="date" id="dd" value="${pf ? ymdLocal(pf.starts_at) : new Date().toLocaleDateString("sv-SE")}">
      <div class="row"><div style="flex:1"><label>出動（開始）</label><input type="time" id="dts" value="${pf ? pfTime(pf.starts_at) : ""}"></div><div style="flex:1"><label>引き揚げ（終了）</label><input type="time" id="dte" value="${pf ? pfTime(pf.ends_at) : ""}"></div></div>
      <label>種別</label><select id="dk">${KINDS.map((k) => `<option ${k === pfKind ? "selected" : ""}>${k}</option>`).join("")}</select>
      <label>場所</label><input id="dp" placeholder="例：○○町2丁目" value="${pf ? esc(pf.place) : ""}">
      <label>出動した団員</label>
      <div class="checks">${state.data.members.map((m) => `<label><input type="checkbox" id="dm_${m.id}" value="${m.id}" ${pfOn(m) ? "checked" : ""}>${label(m)}</label>`).join("")}</div>
      <label>内容・メモ</label><textarea id="dn" placeholder="活動内容、使用資機材など">${pf ? esc(pf.title) : ""}</textarea>
      <p><button class="btn" id="db">記録する</button></p></details>
    <div class="spread"><h2>出動記録</h2><select id="yr" data-keep="no" style="width:auto">${years.map((y) => `<option ${y === state.year ? "selected" : ""}>${y}</option>`).join("")}</select></div>
    <div class="card"><h3>${state.year}年の集計　計 ${list.length} 件</h3>
      <div>${Object.entries(kinds).map(([k, n]) => `<span class="tag">${esc(k)} ${n}</span>`).join("") || '<span class="muted">なし</span>'}</div>
      <details id="dstat" style="margin-top:8px"><summary>団員ごとの出動回数</summary><table>
        ${state.data.members.map((m) => ({ m, n: count[m.id] || 0 })).sort((a, b) => b.n - a.n).map(({ m, n }) => `<tr><td>${label(m)}</td><td class="n">${n} 回</td></tr>`).join("")}
      </table></details></div>
    ${list.map((d) => `<div class="card">
      <div class="spread"><div><span class="kind">${esc(d.kind)}</span>　${esc(d.date)}${fmtTimes(d) ? "　" + esc(fmtTimes(d)) : ""}</div>${canEdit(d.created_by) && !d.id.startsWith("tmp") ? `<button class="btn sub small" data-del-d="${d.id}">削除</button>` : ""}</div>
      ${d.place ? `<div class="muted">📍 ${esc(d.place)}</div>` : ""}
      ${d.event_id ? `<div class="muted">📅 イベント：${esc(state.data.events.find((e) => e.id === d.event_id)?.title ?? "（削除済み）")}</div>` : ""}
      ${d.note ? `<div style="margin-top:6px;white-space:pre-wrap">${esc(d.note)}</div>` : ""}
      <div style="margin-top:6px">${d.dispatch_members.map((x) => `<span class="tag">${label(x.member_id)}</span>`).join("")}</div>
      <div class="muted" style="margin-top:4px">${d.id.startsWith("tmp") ? "保存中…" : "記録：" + esc(nameOf(d.created_by))}</div>
      ${canEdit(d.created_by) && !d.id.startsWith("tmp") ? (state.editD === d.id
        ? `<div id="edm"><label>出動した団員</label><div class="checks">${state.data.members.map((m) => `<label><input type="checkbox" id="em_${d.id}_${m.id}" value="${m.id}" ${d.dispatch_members.some((x) => x.member_id === m.id) ? "checked" : ""}>${label(m)}</label>`).join("")}</div>
          <p class="row"><button class="btn small" id="edsave">保存する</button><button class="btn sub small" id="edcancel">やめる</button></p></div>`
        : `<p class="row"><button class="btn sub small" data-ed-d="${d.id}">出動した人を直す</button></p>`) : ""}</div>`).join("") || '<p class="muted">記録はまだありません。</p>'}`;
  $("#yr").onchange = (e) => { state.year = Number(e.target.value); render(); };
  if ($("#pfx")) $("#pfx").onclick = () => { state.prefill = null; state.noKeep = true; render(); };
  $("#db").onclick = () => {
    const member_ids = [...document.querySelectorAll("#newd .checks input:checked")].map((i) => i.value);
    const body = { date: $("#dd").value, start_time: $("#dts").value, end_time: $("#dte").value, kind: $("#dk").value, place: $("#dp").value, note: $("#dn").value, member_ids, event_id: pf ? pf.id : "" };
    if (!body.date) return toast("日付を入れてください");
    $("#dp").value = $("#dn").value = $("#dts").value = $("#dte").value = ""; $("#newd").open = false;
    state.year = Number(body.date.slice(0, 4));
    state.prefill = null;
    const linked = pf && state.data.dispatches.find((x) => x.event_id === pf.id); // 他の人が先に入力していたら、そこに足す
    mutate("dispatches.add", body, (d) => {
      const x = linked && d.dispatches.find((y) => y.id === linked.id);
      if (x) member_ids.forEach((m) => { if (!x.dispatch_members.some((y) => y.member_id === m)) x.dispatch_members.push({ member_id: m }); });
      else d.dispatches.push({ id: tmpId(), ...body, created_by: d.me.id, dispatch_members: member_ids.map((x) => ({ member_id: x })) });
    }).catch(ignore);
    toast(linked ? "先に入力された記録に追加しました" : "記録しました");
  };
  document.querySelectorAll("[data-ed-d]").forEach((b) => (b.onclick = () => { state.editD = b.dataset.edD; render(); }));
  if ($("#edsave")) {
    $("#edcancel").onclick = () => { state.editD = null; render(); };
    $("#edsave").onclick = () => {
      const id = state.editD, member_ids = [...document.querySelectorAll("#edm input:checked")].map((i) => i.value);
      state.editD = null;
      mutate("dispatches.setMembers", { id, member_ids }, (d) => {
        const x = d.dispatches.find((y) => y.id === id);
        x.dispatch_members = x.dispatch_members.filter((y) => !d.members.some((m) => m.id === y.member_id)).concat(member_ids.map((m) => ({ member_id: m })));
      }).then(() => toast("出動した人を直しました")).catch(ignore);
    };
  }
  document.querySelectorAll("[data-del-d]").forEach((b) => (b.onclick = async () => {
    if (!(await askYes("この記録を削除しますか？"))) return;
    const id = b.dataset.delD;
    mutate("dispatches.delete", { id }, (d) => (d.dispatches = d.dispatches.filter((x) => x.id !== id))).catch(ignore);
  }));
}

// ---------- お知らせ ----------
const imgCache = {}; // file_id -> dataURL（この画面を開いている間だけ）
const NOTICE_MAX = 10; // 1回に付けられる写真の枚数（お知らせ・レシート・収支簿で共通。サーバー側 MAX_IMAGES と合わせる）
// 写真を選んだときに縮めて list に足す（上限を超えた分は知らせて捨てる。10枚でも一度に送れるよう少し小さめに縮める）
async function addPhotos(list, files) {
  if (list.length + files.length > NOTICE_MAX) toast("写真は" + NOTICE_MAX + "枚までです");
  for (const f of files.slice(0, Math.max(0, NOTICE_MAX - list.length))) {
    try { list.push(await shrinkImage(f, 1280, 0.72)); } catch (err) { toast(err.message); }
  }
}
/** 写真を縮小してJPEGにする（通信量とドライブ容量を抑える） */
function shrinkImage(file, max = 1600, quality = 0.8) {
  return new Promise((ok, ng) => {
    const url = URL.createObjectURL(file); const img = new Image();
    img.onload = () => {
      const r = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement("canvas"); c.width = Math.round(img.width * r); c.height = Math.round(img.height * r);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height); URL.revokeObjectURL(url);
      ok(c.toDataURL("image/jpeg", quality));
    };
    img.onerror = () => { URL.revokeObjectURL(url); ng(new Error("写真を読み込めませんでした")); };
    img.src = url;
  });
}
const fullCache = {};
const inflight = {};
/** 時間切れつきでサーバーを呼ぶ（返事がないまま待ち続けない） */
function callWithTimeout(action, body, ms, msg = "時間切れ") {
  return Promise.race([call(action, body), new Promise((_, ng) => setTimeout(() => ng(new Error(msg)), ms))]);
}
function photoBox(fid, cap) { return `<span class="thumb" data-fid="${esc(fid)}" data-cap="${esc(cap || "")}"><i>読み込み中…</i><img hidden></span>`; }
function paint(fid) {
  document.querySelectorAll(`.thumb[data-fid="${fid}"]`).forEach((t) => {
    const img = t.querySelector("img"), i = t.querySelector("i");
    if (imgCache[fid]) { img.src = imgCache[fid]; img.hidden = false; i.hidden = true; }
    else if (inflight[fid] === "error") { i.textContent = "読み込めません（タップで再試行）"; i.hidden = false; }
  });
}
function loadOne(fid) {
  if (imgCache[fid] || inflight[fid] === true) return;
  inflight[fid] = true;
  callWithTimeout("image", { file_id: fid, thumb: true }, 25000)
    .then((r) => { imgCache[fid] = r.data; inflight[fid] = false; })
    .catch((e) => { inflight[fid] = "error"; console.warn("photo", fid, e.message); toast("写真を読み込めませんでした：" + e.message); })
    .finally(() => paint(fid));
}
function loadImages() {
  document.querySelectorAll(".thumb[data-fid]").forEach((t) => {
    const fid = t.dataset.fid;
    paint(fid); loadOne(fid);
    t.onclick = async () => {
      if (inflight[fid] === "error") { inflight[fid] = false; t.querySelector("i").textContent = "読み込み中…"; return loadOne(fid); }
      if (!imgCache[fid]) return;
      showImage(fullCache[fid] || imgCache[fid], t.dataset.cap, fid); // まず小さい画像で開き、大きい画像が届いたら差し替える
      if (!fullCache[fid]) {
        try { fullCache[fid] = (await callWithTimeout("image", { file_id: fid }, 40000)).data; } catch (e) { return; }
      }
      const ov = document.querySelector(`.overlay[data-fid="${fid}"] img`); if (ov) ov.src = fullCache[fid];
    };
  });
}
function showImage(src, cap, fid) {
  const ov = document.createElement("div"); ov.className = "overlay"; ov.dataset.fid = fid || "";
  ov.innerHTML = `<img src="${src}">${cap ? `<p>${esc(cap)}</p>` : ""}<p>タップで閉じる</p>`; ov.onclick = () => ov.remove(); document.body.append(ov);
}
let pendingImages = []; // 投稿前に選んだ写真（dataURL）
function renderNotices() {
  const list = (state.data.notices || []).slice().sort((a, b) => b.created_at.localeCompare(a.created_at));
  const fmt = (iso) => new Date(iso).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  $("#app").innerHTML = `
    <details class="card" id="newn"><summary>＋ お知らせを書く</summary>
      <label>タイトル</label><input id="nt" placeholder="例：12月 部長会のお知らせ">
      <label>本文</label><textarea id="nb" placeholder="内容（任意）"></textarea>
      <label>資料の写真（${NOTICE_MAX}枚まで）</label>
      <input type="file" id="nf" accept="image/&#42;" multiple data-keep="no">
      <div class="thumbs" id="npv">${pendingImages.map((d, i) => `<span class="thumb"><img src="${d}"><button data-rmimg="${i}">×</button></span>`).join("")}</div>
      <p><button class="btn" id="nbtn">投稿する</button></p></details>
    <h2>お知らせ</h2>
    ${list.map((n) => {
      const tmp = n.id.startsWith("tmp");
      const canFix = canEdit(n.created_by) && !tmp;
      return `<div class="card">
      <div class="spread"><h3>${esc(n.title)}</h3>${canFix ? `<button class="btn sub small" data-del-n="${n.id}">削除</button>` : ""}</div>
      <div class="muted">${fmt(n.created_at)}　${label(n.created_by)}</div>
      ${n.body ? `<div style="margin-top:6px;white-space:pre-wrap">${esc(n.body)}</div>` : ""}
      ${n.image_ids.length ? `<div class="thumbs">${n.image_ids.map((fid) => tmp ? `<span class="thumb"><img src="${esc(fid)}"></span>` : photoBox(fid)).join("")}</div>` : ""}
      ${tmp ? '<p class="muted">送信中…（写真があると少し時間がかかります）</p>' : ""}
    </div>`; }).join("") || '<p class="muted">お知らせはまだありません。</p>'}`;
  $("#nf").onchange = async (e) => {
    const files = [...e.target.files];
    await addPhotos(pendingImages, files);
    render();
  };
  document.querySelectorAll("[data-rmimg]").forEach((b) => (b.onclick = (e) => { e.preventDefault(); pendingImages.splice(Number(b.dataset.rmimg), 1); render(); }));
  $("#nbtn").onclick = () => {
    const title = $("#nt").value.trim(); if (!title) return toast("タイトルを入れてください");
    const total = pendingImages.reduce((a, d) => a + d.length, 0);
    if (total > 12000000) return toast("写真のデータが大きすぎます。枚数を減らしてください");
    const body = { title, body: $("#nb").value, images: pendingImages.map((d) => ({ data: d })) };
    const previews = pendingImages.slice();
    pendingImages = []; $("#nt").value = $("#nb").value = ""; $("#newn").open = false;
    mutate("notices.add", body, (d) => { d.notices = d.notices || []; d.notices.push({ id: tmpId(), title, body: body.body, image_ids: previews, created_by: d.me.id, created_at: new Date().toISOString() }); })
      .then(() => toast("投稿しました")).catch(ignore);
  };
  document.querySelectorAll("[data-del-n]").forEach((b) => (b.onclick = async () => {
    if (!(await askYes("このお知らせを削除しますか？（写真も削除されます）"))) return;
    const id = b.dataset.delN;
    mutate("notices.delete", { id }, (d) => (d.notices = d.notices.filter((x) => x.id !== id))).catch(ignore);
  }));
  document.querySelectorAll(".thumb:not([data-fid]) img").forEach((im) => (im.onclick = () => im.src && showImage(im.src)));
  loadImages();
}

// ---------- 収支簿 ----------
const yen = (n) => "¥" + Number(n || 0).toLocaleString("ja-JP");
const fyOf = (date) => Number(date.slice(0, 4)); // 収支簿は1月〜12月で区切る（変数名の fy は「その年」の意味）
const CATEGORIES = ["活動費", "会費", "補助金", "寄付", "飲食", "消耗品", "備品", "燃料・交通費", "慶弔", "その他"]; // 最初に入っている項目（サーバー側 DEFAULT_CATS と合わせる）
const DUES = "活動費"; // 団員から集める活動費の項目名
const catList = () => (state.data.categories?.length ? state.data.categories : CATEGORIES); // 会計・管理者が決めた項目
const findCat = (name) => catList().find((c) => normName(c) === normName(name));
const OTHER = "その他";
/** 画面やまとめに出す項目名。リストにない項目（前に自由に入力したもの・削除したもの）は「その他」として扱う。記録そのものは書き換えない */
const catOf = (x) => { const c = String(x.category || "").trim(); return c ? findCat(c) || OTHER : ""; };
const NEW_CAT = "__new__"; // 選択リストの「新しい項目を追加」の値
const CAT_MAX = 20; // 項目名の文字数（サーバー側 MAX_CAT_LEN と合わせる）
/** 項目名として使えるか確かめる。だめなら理由を出して null */
function readCat(v) {
  const n = String(v || "").trim();
  if (!normName(n)) return toast("項目の名前を入れてください"), null;
  if (n.length > CAT_MAX) return toast("項目の名前は" + CAT_MAX + "文字までです"), null;
  return n;
}
/** 項目リストを画面で先に書き換える（fn は新しいリストを返す） */
const editCats = (fn) => (d) => { d.categories = fn((d.categories?.length ? d.categories : CATEGORIES).slice()); };
const addCat = (name) => mutate("cats.add", { name }, editCats((l) => l.concat(name)));
const moveCat = (l, name, up) => { const i = l.indexOf(name), j = i + (up ? -1 : 1); if (i >= 0 && j >= 0 && j < l.length) [l[i], l[j]] = [l[j], l[i]]; return l; };
const renameCat = (d, name, to, past) => { editCats((l) => l.map((c) => (c === name ? to : c)))(d); if (past) d.ledger.forEach((x) => { if (normName(x.category) === normName(name)) x.category = to; }); };
// お金の場所：cash＝現金（手元の財布）、safe＝現金（金庫保管）、bank＝銀行。サーバー側 ACCOUNTS と合わせる
// 移動（transfer）のときは account が「出したほう」、account_to が「入れたほう」
const ACCOUNTS = { cash: "現金（手元）", safe: "現金（金庫保管）", bank: "銀行" };
const ACC_KEYS = Object.keys(ACCOUNTS), ACC_ICON = { cash: "💴", safe: "🔒", bank: "🏦" }, ACC_SHORT = { cash: "手元", safe: "金庫", bank: "銀行" };
const accOf = (x) => (ACC_KEYS.includes(x?.account) ? x.account : "cash");
/** 移動の「入れたほう」。空の古い記録は、手元と銀行のあいだの移動とみなす */
const accToOf = (x) => (ACC_KEYS.includes(x?.account_to) ? x.account_to : accOf(x) === "bank" ? "cash" : "bank");
const perAcc = (fn) => Object.fromEntries(ACC_KEYS.map((k) => [k, fn(k)]));
/** その行で、それぞれの場所のお金がいくら増えた（減った）か */
function moves(x) {
  const r = perAcc(() => 0);
  if (x.type === "income") r[accOf(x)] += x.amount;
  else if (x.type === "expense") r[accOf(x)] -= x.amount;
  else if (x.type === "transfer") { r[accOf(x)] -= x.amount; r[accToOf(x)] += x.amount; }
  return r;
}
const addBal = (s, m) => perAcc((k) => s[k] + m[k]);
const balances = (list) => list.reduce((s, x) => addBal(s, moves(x)), perAcc(() => 0));
const totalOf = (b) => ACC_KEYS.reduce((s, k) => s + b[k], 0);
const typeName = (x) => (x.type === "income" ? "収入" : x.type === "expense" ? "支出" : accToOf(x) === "bank" ? "預け入れ" : accOf(x) === "bank" ? "引き出し" : "移動");
const placeName = (x) => (x.type === "transfer" ? ACC_SHORT[accOf(x)] + "→" + ACC_SHORT[accToOf(x)] : ACCOUNTS[accOf(x)]);
const sumType = (list, t) => list.filter((x) => x.type === t).reduce((s, x) => s + x.amount, 0);
// 日付順。同じ日の中は登録した順（修正しても順番が変わらないように、更新日時は使わない）
const byDateAsc = (a, b) => (a.date + (a.created_at || a.updated_at || "")).localeCompare(b.date + (b.created_at || b.updated_at || ""));
/** 活動費の集金状況（その年）：団員ごとに払った金額。外れた団員の分も残す */
function duesStatus(fy) {
  const D = state.data;
  // その年の金額。まだ決めていない年は、それより前のいちばん近い年の金額を引き継ぐ（年が変わっても決め直さなくてよい）
  const set = (D.dues || []).filter((x) => x.fy <= fy && x.amount > 0).sort((a, b) => b.fy - a.fy)[0], per = set ? set.amount : 0, perFrom = set ? set.fy : 0;
  const paid = {};
  (D.ledger || []).filter((x) => x.type === "income" && x.member_id && fyOf(x.date) === fy).forEach((x) => { (paid[x.member_id] = paid[x.member_id] || []).push(x); });
  const ids = [...D.members.slice().sort((a, b) => roleOrder(a) - roleOrder(b)).map((m) => m.id), ...Object.keys(paid).filter((id) => !D.members.some((m) => m.id === id))];
  const rows = ids.map((id) => {
    const list = paid[id] || [], got = list.reduce((s, x) => s + x.amount, 0);
    return { id, list, got, state: !got ? "none" : per && got < per ? "part" : "done" };
  });
  // 収支の記録から入れたなどで、だれの分か決まっていない活動費（どの団員も「受領済み」にならないので知らせる）
  const unknown = (D.ledger || []).filter((x) => x.type === "income" && !x.member_id && x.category.trim() === DUES && fyOf(x.date) === fy);
  return { per, perFrom, unknown, rows, got: rows.reduce((s, r) => s + r.got, 0), done: rows.filter((r) => r.state === "done").length, count: D.members.length };
}
const memberOptions = () => state.data.members.slice().sort((a, b) => roleOrder(a) - roleOrder(b)).map((m) => `<option value="${esc(m.id)}">${esc(m.name)}</option>`).join("");
let receiptDraft = [];   // 団員がこれから送るレシート写真
let entryDraft = [];     // 会計が収支の行に直接付ける写真
let editing = null;      // 修正中の行 { id?, receipt_ids: [] }

// ---------- レシート一覧（送ったレシートをあとから見返す） ----------
const RC_PAGE = 10; // 一度に出す件数（写真を1枚ずつサーバーから読むので、少しずつ出す）
const RC_STATE = { pending: ["未処理", "none"], linked: ["収支に登録済み", "yes"], done: ["処理済み", "no"] };
/** 見られるレシート（会計・管理者は全部、ほかの団員は自分が送った分）を新しい順に。付いている収支の行も添える */
function receiptList() {
  const D = state.data, all = !!D.can_account || DEMO, byRc = {};
  (D.ledger || []).forEach((x) => x.receipt_ids.forEach((id) => (byRc[id] = x)));
  return (D.receipts || []).filter((r) => all || r.sent_by === me().id).map((r) => {
    const x = byRc[r.id];
    return { r, x, st: x ? "linked" : r.status === "pending" ? "pending" : "done", y: fyOf(x ? x.date : ymdLocal(r.sent_at)) };
  }).sort((a, b) => String(b.r.sent_at).localeCompare(String(a.r.sent_at)));
}
function fillReceipts() {
  const box = $("#rcbody"); if (!box) return;
  const D = state.data, acct = !!D.can_account || DEMO, all = receiptList();
  const f = (state.rc = state.rc || { st: "", y: "", n: RC_PAGE });
  const years = [...new Set(all.map((o) => o.y))].sort((a, b) => b - a);
  const list = all.filter((o) => (!f.st || o.st === f.st) && (!f.y || o.y === f.y));
  box.innerHTML = `<div class="row" style="flex-wrap:nowrap">
      <select id="rcst" data-keep="no"><option value="">すべての状態</option>${Object.entries(RC_STATE).map(([k, v]) => `<option value="${k}" ${f.st === k ? "selected" : ""}>${v[0]}</option>`).join("")}</select>
      <select id="rcy" data-keep="no"><option value="">すべての年</option>${years.map((y) => `<option value="${y}" ${f.y === y ? "selected" : ""}>${y}年</option>`).join("")}</select></div>
    <p class="muted">${list.length}枚。写真をタップすると大きく見られます。</p>
    ${list.slice(0, f.n).map(({ r, x, st }) => {
      const amount = r.amount || (x && x.amount), memo = r.memo || (x && x.memo) || "", sent = new Date(r.sent_at).toLocaleDateString("ja-JP");
      const cap = [amount ? yen(amount) : "", memo, nameOf(r.sent_by) + "・" + sent].filter(Boolean).join("　");
      return `<div class="rcrow">${photoBox(r.file_id, cap)}<div>
        <span class="tag ${RC_STATE[st][1]}">${RC_STATE[st][0]}</span> ${amount ? `<b>${yen(amount)}</b>` : ""}
        ${memo ? `<div>${esc(memo)}</div>` : ""}
        <div class="muted">${label(r.sent_by)}・${sent}</div>
        ${x ? `<div class="muted">収支：${esc(x.date)} ${esc(catOf(x))} ${yen(x.amount)}</div>` : ""}
        ${x ? `<button class="btn sub small" data-goto="${esc(x.id)}">収支の記録を見る</button>` : acct && st === "done" ? `<button class="btn sub small" data-undis="${esc(r.id)}">未処理に戻す</button>` : ""}</div></div>`;
    }).join("") || '<p class="muted">レシートはありません。</p>'}
    ${list.length > f.n ? `<p><button class="btn sub" id="rcmore">もっと見る（残り${list.length - f.n}枚）</button></p>` : ""}`;
  $("#rcst").onchange = (e) => { f.st = e.target.value; f.n = RC_PAGE; fillReceipts(); };
  $("#rcy").onchange = (e) => { f.y = Number(e.target.value) || ""; f.n = RC_PAGE; fillReceipts(); };
  if ($("#rcmore")) $("#rcmore").onclick = () => { f.n += RC_PAGE; fillReceipts(); };
  box.querySelectorAll("[data-goto]").forEach((b) => (b.onclick = () => {
    const x = state.data.ledger.find((y) => y.id === b.dataset.goto); if (!x) return;
    state.fy = fyOf(x.date); state.ledOpen = true; render();
    document.getElementById("led_" + x.id)?.scrollIntoView({ block: "center" });
  }));
  box.querySelectorAll("[data-undis]").forEach((b) => (b.onclick = () => {
    const id = b.dataset.undis;
    mutate("receipts.dismiss", { id, undo: true }, (d) => (d.receipts.find((r) => r.id === id).status = "pending")).then(() => toast("未処理に戻しました")).catch(ignore);
  }));
  loadImages();
}
function renderLedger() {
  const D = state.data, acct = !!D.can_account || DEMO;
  const ledger = (D.ledger || []).slice().sort((a, b) => byDateAsc(b, a));
  const receipts = D.receipts || [];
  const bal = balances(ledger), balance = totalOf(bal);
  const nowFy = fyOf(new Date().toLocaleDateString("sv-SE"));
  // 開いたまま年をまたいだときも、「今の年」を見ていたなら新しい年に切り替える
  if (!state.fy || (state.nowFy !== nowFy && state.fy === state.nowFy)) state.fy = nowFy;
  state.nowFy = nowFy;
  const fys = [...new Set([nowFy, ...ledger.map((x) => fyOf(x.date))])].sort((a, b) => b - a);
  const inFy = ledger.filter((x) => fyOf(x.date) === state.fy);
  const cb = balances(ledger.filter((x) => fyOf(x.date) < state.fy));
  const eb = balances(ledger.filter((x) => fyOf(x.date) <= state.fy));
  const months = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((m) => {
    const ms = inFy.filter((x) => Number(x.date.slice(5, 7)) === m);
    return { m, inc: sumType(ms, "income"), exp: sumType(ms, "expense") };
  }).filter((r) => r.inc || r.exp);
  const ds = duesStatus(state.fy);
  const pending = receipts.filter((r) => r.status === "pending");
  const mine = pending.filter((r) => r.sent_by === me().id);
  const rcpById = (id) => receipts.find((r) => r.id === id);
  const thumb = (fid) => (fid.startsWith("data:") ? `<span class="thumb"><img src="${fid}"></span>` : photoBox(fid));
  const treasurer = D.members.find((m) => m.role === "会計");
  const ed = editing;
  const edType = ed?.type || "expense", edAcc = accOf(ed), edTo = accToOf(ed);
  const accButtons = (cur) => ACC_KEYS.map((k) => `<button class="maybe ${cur === k ? "on" : ""}" data-a="${k}">${ACC_ICON[k]} ${ACCOUNTS[k].replace("（", "<br>（")}</button>`).join("");
  const accLabel = (type) => (type === "transfer" ? "どこから（お金を出したほう）" : "お金の場所");
  // 修正中の行が一覧に出ていれば、その場所に入力欄を出す（出ていなければ上の「収支を記録」の場所）
  const edInList = acct && !!state.ledOpen && !!ed?.id && inFy.some((x) => x.id === ed.id);
  const payers = D.members.slice().sort((a, b) => roleOrder(a) - roleOrder(b)).map((m) => m.id);
  if (ed?.member_id && !payers.includes(ed.member_id)) payers.push(ed.member_id); // 退団した人の分も残す
  const cats = catList();
  // リストにない項目の記録を直すときは「その他」と出す。選び直さなければ、元の項目名のまま保存する
  const catOptions = (cur) => { const sel = findCat(cur); return `<option value="">項目を選ぶ</option>${cur && !sel ? `<option value="${esc(cur)}" selected>${OTHER}（元の項目：${esc(cur)}）</option>` : ""}${cats.map((c) => `<option value="${esc(c)}" ${c === sel ? "selected" : ""}>${esc(c)}</option>`).join("")}<option value="${NEW_CAT}">＋ 新しい項目を追加…</option>`; };
  const formHtml = () => `<details class="card" id="newl" ${ed ? "open" : ""}><summary>${ed && ed.id ? "✏️ 収支を修正" : "＋ 収支を記録（会計）"}</summary>
      <label>日付</label><input type="date" id="ld" data-keep="no" value="${esc(ed?.date || new Date().toLocaleDateString("sv-SE"))}">
      <div class="rsvp" id="ltype">${[["income", "収入", "yes"], ["expense", "支出", "no"], ["transfer", "移動", "maybe"]].map(([v, l, c]) => `<button class="${c} ${edType === v ? "on" : ""}" data-t="${v}">${l}</button>`).join("")}</div>
      <label id="lacclabel">${accLabel(edType)}</label>
      <div class="rsvp acc" id="lacc">${accButtons(edAcc)}</div>
      <div id="ltowrap" ${edType === "transfer" ? "" : "hidden"}><label>どこへ（お金を入れたほう）</label><div class="rsvp acc" id="lto">${accButtons(edTo)}</div></div>
      <label>金額（円）</label><input id="la" data-keep="no" inputmode="numeric" value="${esc(ed?.amount || "")}">
      <label>項目</label><select id="lc" data-keep="no">${catOptions(ed?.category || "")}</select>
      <div id="lmemwrap" ${edType === "income" && ed?.category === DUES ? "" : "hidden"}><label>だれの${DUES}か（集金の「受領済み」に数えます）</label><select id="lmem" data-keep="no"><option value="">選ばない</option>${payers.map((id) => `<option value="${esc(id)}" ${ed?.member_id === id ? "selected" : ""}>${esc(nameOf(id))}</option>`).join("")}</select></div>
      <label>内容</label><input id="lm" data-keep="no" value="${esc(ed?.memo || "")}" placeholder="例：夜警用の電池">
      <label>レシート</label>
      <div class="thumbs">${(ed?.receipt_ids || []).map((id) => { const r = rcpById(id); return r ? `<span class="thumb" data-fid="${esc(r.file_id)}"><i>読み込み中…</i><img hidden><button data-unlink="${id}">×</button></span>` : ""; }).join("")}
        ${entryDraft.map((d, i) => `<span class="thumb"><img src="${d}"><button data-rme="${i}">×</button></span>`).join("")}</div>
      <input type="file" id="lf" accept="image/&#42;" multiple data-keep="no">
      <p class="row"><button class="btn" id="lbtn">${ed && ed.id ? "修正を保存" : "記録する"}</button>${ed ? `<button class="btn sub" id="lcancel">やめる</button>` : ""}</p></details>`;
  const stateTag = { done: '<span class="duedone">✓ 受領済み</span>', part: '<span class="tag maybe">一部だけ受領</span>', none: '<span class="tag none">未受領</span>' };
  $("#app").innerHTML = `
    <div class="card"><div class="muted">現在の残高</div><div class="big ${balance < 0 ? "neg" : ""}">${yen(balance)}</div>
      <table style="margin:4px 0 6px">${ACC_KEYS.map((k) => `<tr><td>${ACC_ICON[k]} ${k === "cash" ? "現金（手元の財布）" : ACCOUNTS[k]}</td><td class="n ${bal[k] < 0 ? "exp" : ""}">${yen(bal[k])}</td></tr>`).join("")}</table>
      <div class="muted">会計：${treasurer ? label(treasurer) : "（未設定。管理者が団員タブの「役職」で決めてください。決まるまでは管理者が記録できます）"}</div>
      <p><button class="btn sub" id="golist" style="width:100%">📋 記録を見る${acct ? "・修正する" : ""}</button></p></div>

    <details class="card" id="sendr"><summary>📷 レシートを送る（だれでも）</summary>
      <p class="muted">立て替えたときなどに、レシートの写真を会計の人に送れます。</p>
      <input type="file" id="rf" accept="image/&#42;" multiple data-keep="no">
      <div class="thumbs">${receiptDraft.map((d, i) => `<span class="thumb"><img src="${d}"><button data-rmr="${i}">×</button></span>`).join("")}</div>
      <label>金額（わかれば）</label><input id="ra" inputmode="numeric" placeholder="例：1280">
      <label>メモ</label><input id="rm" placeholder="例：夜警の差し入れ（立替：自分）">
      <p><button class="btn" id="rbtn">送る</button></p></details>

    ${mine.length && !acct ? `<div class="card"><h3>送ったレシート（未処理）</h3>${mine.map((r) => `<div class="spread" style="margin:6px 0"><div class="row" style="flex-wrap:nowrap">${thumb(r.file_id)}<div>${r.amount ? yen(r.amount) : ""} ${esc(r.memo)}<div class="muted">${new Date(r.sent_at).toLocaleDateString("ja-JP")}</div></div></div><button class="btn sub small" data-delr="${r.id}">取り消す</button></div>`).join("")}</div>` : ""}

    ${acct ? `<div class="card"><h3>未処理のレシート（${pending.length}）</h3>
      ${pending.map((r) => `<div class="spread" style="margin:6px 0;align-items:flex-start"><div class="row" style="align-items:flex-start;flex-wrap:nowrap">${thumb(r.file_id)}<div>${r.amount ? `<b>${yen(r.amount)}</b> ` : ""}${esc(r.memo)}<div class="muted">${label(r.sent_by)}・${new Date(r.sent_at).toLocaleDateString("ja-JP")}</div></div></div>
        <div style="display:flex;flex-direction:column;gap:4px"><button class="btn small" data-use="${r.id}">収支に登録</button><button class="btn sub small" data-dis="${r.id}">処理済み</button></div></div>`).join("") || '<p class="muted">ありません。</p>'}
    </div>

    ${edInList ? "" : formHtml()}` : ""}

    ${acct ? `<details class="card" id="catset"><summary>🏷 項目の設定（${cats.length}個）</summary>
      <p class="muted">ここで決めた項目が、収支を記録するときのリストに、この順番で出ます。リストにない項目の記録は「${OTHER}」として表示・集計します。</p>
      <div class="row" style="flex-wrap:nowrap"><input id="catn" maxlength="${CAT_MAX}" placeholder="新しい項目（例：電気代）" style="flex:1;min-width:0"><button class="btn small" id="catadd" style="white-space:nowrap">追加</button></div>
      ${cats.map((c, i) => `<div class="catrow"><span>${esc(c)}</span><button class="btn sub small" data-catup="${esc(c)}" aria-label="${esc(c)}を上へ" ${i ? "" : "disabled"}>↑</button><button class="btn sub small" data-catdown="${esc(c)}" aria-label="${esc(c)}を下へ" ${i < cats.length - 1 ? "" : "disabled"}>↓</button>${c === DUES ? '<span class="muted catfix">変更不可</span>' : `<button class="btn sub small" data-catren="${esc(c)}">直す</button><button class="btn sub small" data-catdel="${esc(c)}">削除</button>`}</div>`).join("")}
      <p class="muted">「${DUES}」は集金の計算に使うため、名前の変更と削除はできません。</p></details>` : ""}

    <details class="card" id="rclist" ${state.rcOpen ? "open" : ""}><summary>🧾 ${acct ? "レシート一覧" : "自分が送ったレシート"}（${receiptList().length}枚）</summary><div id="rcbody"></div></details>

    <div class="spread"><h2>収支（${state.fy}年）</h2><select id="fy" data-keep="no" style="width:auto">${fys.map((y) => `<option value="${y}" ${y === state.fy ? "selected" : ""}>${y}年</option>`).join("")}</select></div>
    <div class="card"><table>
      <tr><td>前年からの繰越</td><td class="n">${yen(totalOf(cb))}</td></tr>
      <tr><td>収入</td><td class="n inc">+${yen(sumType(inFy, "income"))}</td></tr>
      <tr><td>支出</td><td class="n exp">−${yen(sumType(inFy, "expense"))}</td></tr>
      <tr><td><b>年末（今）の残高</b></td><td class="n"><b>${yen(totalOf(eb))}</b></td></tr>
      ${ACC_KEYS.map((k) => `<tr><td class="muted">　うち ${ACCOUNTS[k]}</td><td class="n muted">${yen(eb[k])}</td></tr>`).join("")}</table>
      ${months.length ? `<details id="mon" style="margin-top:8px"><summary>月ごと</summary><table><tr><th>月</th><th class="n">収入</th><th class="n">支出</th></tr>
        ${months.map((r) => `<tr><td>${r.m}月</td><td class="n inc">${r.inc ? yen(r.inc) : ""}</td><td class="n exp">${r.exp ? yen(r.exp) : ""}</td></tr>`).join("")}</table></details>` : ""}
    </div>

    <details class="card" id="dues"><summary>👥 ${DUES}の集金（${state.fy}年）　${ds.per ? `${ds.done}/${ds.count}人 受領済み` : "金額未設定"}</summary>
      <p>1人あたり <b>${ds.per ? yen(ds.per) : "未設定"}</b>${ds.per && ds.perFrom !== state.fy ? `<span class="muted">（${ds.perFrom}年と同じ）</span>` : ""}　集まった額 <b>${yen(ds.got)}</b>${ds.per ? `（予定 ${yen(ds.per * ds.count)}）` : ""}</p>
      ${acct ? `<div class="row"><input id="duea" data-keep="no" inputmode="numeric" placeholder="1人あたりの金額（例：5000）" value="${ds.per || ""}" style="flex:1"><button class="btn sub small" id="dueset">${ds.per ? "変更" : "決める"}</button></div>
        <p class="muted">「受け取った」を押すと${ds.per ? "、残りの金額を手元の現金で受け取ったことになり、その人の欄が緑色の「受領済み」に変わります" : "、金額を入れる画面が出ます"}。収支簿にも収入として入ります。${ds.per ? "一部だけ・金庫に入れた・銀行振込・別の日のときは「金額など」から。" : ""}<br>毎年1月1日に、全員が「未受領」に戻ります。前の年の記録は消えず、上の「収支」の年を切り替えると見られます。</p>
        ${ds.unknown.length ? `<div class="duewarn"><b>だれの分か決まっていない${DUES}が${ds.unknown.length}件あります</b><div class="muted">団員を選ぶと、その人が「受領済み」になります。</div>
          ${ds.unknown.map((x) => `<div style="margin-top:8px">${esc(x.date)}　${yen(x.amount)}　${esc(x.memo)}${x.id.startsWith("tmp") ? "" : `<select data-duewho="${esc(x.id)}"><option value="">団員を選ぶ</option>${memberOptions()}</select>`}</div>`).join("")}</div>` : ""}` : ""}
      ${ds.rows.map((r) => { const saving = r.list.some((x) => x.id.startsWith("tmp")), can = acct && !saving && D.members.some((m) => m.id === r.id); return `<div class="duerow ${r.state}"><div class="spread"><div><b>${label(r.id)}</b>${r.got ? `<div class="muted">${yen(r.got)}　${esc(r.list.map((x) => x.date.slice(5).replace("-", "/")).sort().join("、"))}</div>` : ""}${ds.per && r.got > ds.per ? `<div class="exp">1人分より多く記録されています（${r.list.length}件）。二重なら、「記録を見る」でよぶんな記録を「削除」してください。</div>` : ""}</div><div>${stateTag[r.state]}</div></div>
        ${acct ? `<div class="row">${can && r.state !== "done" ? `<button class="btn small" data-due="${r.id}">受け取った</button>${ds.per ? `<button class="btn sub small" data-due2="${r.id}">金額など</button>` : ""}` : ""}${saving ? '<span class="muted">保存中…</span>' : r.list.length ? `<button class="btn sub small" data-undue="${r.id}">取り消す</button>` : ""}</div>` : ""}</div>`; }).join("")}
    </details>

    ${acct ? `<div class="card"><h3>📄 ${state.fy}年のまとめを出力</h3>
      <p class="muted">1年分（${state.fy}年1月〜12月）の収入・支出の一覧、合計、お金の場所（手元・金庫・銀行）ごとの残高、${DUES}の集金状況を1つのファイルにします。印刷や総会の資料に使えます。</p>
      <label class="row" style="gap:6px"><input type="checkbox" id="rpph" checked style="width:auto;margin:0"> レシートの写真もPDFに入れる</label>
      <p class="row"><button class="btn small" id="rppdf">PDFで保存</button><button class="btn sub small" id="rpcsv">Excel用（CSV）で保存</button></p>
      <div id="rpout"></div></div>` : `<p class="muted">収支の記録・修正、活動費の受け取り、まとめの出力は会計の人と管理者だけができます。ほかの人はレシートを送れます。</p>`}

    <details class="card" id="ledlist" ${state.ledOpen ? "open" : ""}><summary>📋 ${state.fy}年の記録（${inFy.length}件）</summary></details>
    ${!state.ledOpen ? "" : `${acct && inFy.length ? '<p class="muted">まちがえたときは、その記録の「✏️ 修正」を押すと直せます。</p>' : ""}
    ${inFy.map((x) => edInList && x.id === ed.id ? formHtml() : `<div class="card" id="led_${esc(x.id)}">
      <div class="spread"><div><span class="muted">${esc(x.date)}</span>　${esc(catOf(x))} <span class="tag">${placeName(x)}</span></div><b class="${x.type === "income" ? "inc" : x.type === "expense" ? "exp" : ""}">${x.type === "income" ? "+" : x.type === "expense" ? "−" : "⇄ "}${yen(x.amount)}</b></div>
      ${x.member_id ? `<div class="muted" style="margin-top:4px">${label(x.member_id)}さんの${DUES}</div>` : ""}
      ${x.memo ? `<div style="margin-top:4px">${esc(x.memo)}</div>` : ""}
      ${x.receipt_ids.length ? `<div class="thumbs">${x.receipt_ids.map((id) => { const r = rcpById(id); return r ? thumb(r.file_id) : ""; }).join("")}</div>` : ""}
      ${acct && !x.id.startsWith("tmp") ? `<p class="row"><button class="btn sub small" data-edl="${x.id}">✏️ 修正</button><button class="btn sub small" data-dell="${x.id}">削除</button></p>` : x.id.startsWith("tmp") ? '<p class="muted">保存中…</p>' : ""}
    </div>`).join("") || `<p class="muted">${state.fy}年の記録はまだありません。${ledger.length ? "ほかの年の記録は、上の「収支」の横で年を切り替えると見られます。" : acct ? "「＋ 収支を記録」から登録すると、ここに出て、あとから修正できます。" : ""}</p>`}
    <p><button class="btn sub" id="ledclose" style="width:100%">記録を閉じる</button></p>`}`;

  // --- 記録の一覧（ふだんは閉じておき、開いたときだけ中身を出す）
  const showList = () => $("#ledlist").scrollIntoView({ block: "start" });
  $("#golist").onclick = () => { state.ledOpen = true; render(); showList(); };
  $("#ledlist").ontoggle = (e) => { if (e.target.open === !!state.ledOpen) return; state.ledOpen = e.target.open; render(); };
  if ($("#ledclose")) $("#ledclose").onclick = () => { state.ledOpen = false; $("#ledlist").open = false; render(); showList(); };
  // --- レシート一覧（開いたときだけ写真を読み込む）
  $("#rclist").ontoggle = (e) => { if (e.target.open === !!state.rcOpen) return; state.rcOpen = e.target.open; if (state.rcOpen) fillReceipts(); };
  if (state.rcOpen) fillReceipts();
  // --- レシートを送る（だれでも）
  $("#rf").onchange = async (e) => { await addPhotos(receiptDraft, [...e.target.files]); $("#sendr").open = true; render(); };
  document.querySelectorAll("[data-rmr]").forEach((b) => (b.onclick = (e) => { e.preventDefault(); receiptDraft.splice(Number(b.dataset.rmr), 1); render(); }));
  $("#rbtn").onclick = () => {
    if (!receiptDraft.length) return toast("レシートの写真を選んでください");
    const body = { images: receiptDraft.map((d) => ({ data: d })), amount: $("#ra").value, memo: $("#rm").value };
    receiptDraft = []; $("#ra").value = $("#rm").value = ""; $("#sendr").open = false;
    mutate("receipts.add", body).then(() => toast("会計の人に送りました（レシートは下の一覧で見られます）")).catch(ignore);
    toast("送信中…");
  };
  document.querySelectorAll("[data-delr]").forEach((b) => (b.onclick = async () => {
    if (!(await askYes("このレシートを取り消しますか？"))) return;
    const id = b.dataset.delr; mutate("receipts.delete", { id }, (d) => (d.receipts = d.receipts.filter((r) => r.id !== id))).catch(ignore);
  }));
  $("#fy").onchange = (e) => { state.fy = Number(e.target.value); render(); };
  if (acct) {
    // --- 年間まとめ（会計・管理者だけ）
    $("#rppdf").onclick = () => exportLedgerPdf(state.fy, $("#rpph").checked);
    $("#rpcsv").onclick = () => exportLedgerCsv(state.fy);
    let type = edType, acc = edAcc, to = edTo;
    const showAcc = () => [["#lacc", acc], ["#lto", to]].forEach(([s, v]) => document.querySelectorAll(s + " button").forEach((x) => x.classList.toggle("on", x.dataset.a === v)));
    // 移動で「どこから」と「どこへ」が同じ場所になったら、もう片方を入れ替える
    document.querySelectorAll("#lacc button").forEach((b) => (b.onclick = (e) => { e.preventDefault(); const old = acc; acc = b.dataset.a; if (to === acc) to = old === acc ? accToOf({ account: acc }) : old; showAcc(); keepForm(); }));
    document.querySelectorAll("#lto button").forEach((b) => (b.onclick = (e) => { e.preventDefault(); const old = to; to = b.dataset.a; if (acc === to && old !== to) acc = old; showAcc(); keepForm(); }));
    document.querySelectorAll("#ltype button").forEach((b) => (b.onclick = (e) => {
      e.preventDefault(); type = b.dataset.t; document.querySelectorAll("#ltype button").forEach((x) => x.classList.toggle("on", x === b));
      if (to === acc) to = accToOf({ account: acc });
      showAcc(); $("#lacclabel").textContent = accLabel(type); $("#ltowrap").hidden = type !== "transfer";
      showPayer(); keepForm();
    }));
    // 入力した内容はその都度覚えておく（裏の自動更新で画面が書き直されても、入力が元に戻らないように）
    const keepForm = () => { editing = { ...(editing || {}), date: $("#ld").value, type, account: acc, account_to: type === "transfer" ? to : "", amount: $("#la").value, category: $("#lc").value, memo: $("#lm").value, member_id: $("#lmem").value, receipt_ids: editing?.receipt_ids || [] }; };
    const showPayer = () => ($("#lmemwrap").hidden = !(type === "income" && $("#lc").value.trim() === DUES)); // だれの分かは、活動費の収入のときだけ
    $("#newl").oninput = (e) => { if (["ld", "la", "lm"].includes(e.target.id)) keepForm(); };
    $("#lc").onchange = async (e) => {
      if (e.target.value !== NEW_CAT) { showPayer(); return keepForm(); }
      e.target.value = editing?.category || ""; showPayer(); keepForm(); // 追加をやめたときは、元の項目のまま
      const v = await askText("新しい項目の名前（次からリストに出ます）"), name = v === null ? null : readCat(v);
      if (!name) return;
      const had = findCat(name);
      editing = { ...editing, category: had || name };
      if (had) render(); else addCat(name).then(() => toast("「" + name + "」をリストに追加しました")).catch(ignore);
    };
    // --- 項目の設定
    const addToList = (v) => {
      const name = readCat(v); if (!name) return;
      if (findCat(name)) return toast("同じ名前の項目がすでにあります");
      $("#catn").value = "";
      addCat(name).then(() => toast("「" + name + "」を追加しました")).catch(ignore);
    };
    $("#catadd").onclick = () => addToList($("#catn").value);
    $("#catn").onkeydown = (e) => { if (e.key === "Enter" && !e.isComposing) addToList(e.target.value); };
    const bindMove = (sel, key, up) => document.querySelectorAll(sel).forEach((b) => (b.onclick = () => { const name = b.dataset[key]; mutate("cats.move", { name, up }, editCats((l) => moveCat(l, name, up))).catch(ignore); }));
    bindMove("[data-catup]", "catup", true); bindMove("[data-catdown]", "catdown", false);
    document.querySelectorAll("[data-catren]").forEach((b) => (b.onclick = async () => {
      const name = b.dataset.catren, n = ledger.filter((x) => normName(x.category) === normName(name)).length;
      const v = await dialog(`${msgHtml("「" + name + "」の新しい名前")}<input id="dlgv" maxlength="${CAT_MAX}" value="${esc(name)}">${n ? `<label class="row" style="gap:6px;flex-wrap:nowrap"><input type="checkbox" id="dlgp" checked style="width:auto;margin:0"> これまでの記録（${n}件）の項目名も変える</label><p class="muted">チェックを外すと、これまでの記録は「${OTHER}」として扱います。</p>` : ""}`,
        [[null, "やめる", "sub"], ["ok", "決定"]], (box) => {
          const to = readCat(box.querySelector("#dlgv").value); if (!to) return;
          const same = findCat(to); if (same && same !== name) return void toast("同じ名前の項目がすでにあります");
          return { to, past: !!box.querySelector("#dlgp")?.checked };
        });
      if (!v || v.to === name) return;
      if (editing?.category === name && (v.past || !editing.id)) editing.category = v.to; // 入力中の収支にも反映
      mutate("cats.rename", { name, ...v }, (d) => renameCat(d, name, v.to, v.past)).then(() => toast("「" + v.to + "」に直しました")).catch(ignore);
    }));
    document.querySelectorAll("[data-catdel]").forEach((b) => (b.onclick = async () => {
      const name = b.dataset.catdel;
      if (!(await askYes("「" + name + "」をリストから削除しますか？\n（これまでの記録は消えず、「" + OTHER + "」として表示・集計します。同じ名前をもう一度追加すると、元に戻ります）"))) return;
      mutate("cats.delete", { name }, editCats((l) => l.filter((c) => c !== name))).then(() => toast("「" + name + "」を削除しました")).catch(ignore);
    }));
    $("#lmem").onchange = (e) => {
      const old = editing?.member_id, now = e.target.value;
      if (old && now && $("#lm").value === nameOf(old) + "さん") $("#lm").value = nameOf(now) + "さん"; // 自動で入った名前もそろえる
      keepForm();
    };
    $("#lf").onchange = async (e) => { if (!editing) keepForm(); await addPhotos(entryDraft, [...e.target.files]); render(); };
    document.querySelectorAll("[data-rme]").forEach((b) => (b.onclick = (e) => { e.preventDefault(); keepForm(); entryDraft.splice(Number(b.dataset.rme), 1); render(); }));
    document.querySelectorAll("[data-unlink]").forEach((b) => (b.onclick = (e) => { e.preventDefault(); e.stopPropagation(); keepForm(); editing.receipt_ids = editing.receipt_ids.filter((x) => x !== b.dataset.unlink); render(); }));
    document.querySelectorAll("[data-use]").forEach((b) => (b.onclick = () => {
      const r = rcpById(b.dataset.use);
      editing = { date: new Date().toLocaleDateString("sv-SE"), type: "expense", account: "cash", amount: r.amount || "", category: "", memo: [r.memo, "（" + nameOf(r.sent_by) + "）"].filter(Boolean).join(" "), receipt_ids: [r.id] };
      entryDraft = []; render(); $("#newl").scrollIntoView({ block: "start" }); $("#la").focus();
    }));
    document.querySelectorAll("[data-dis]").forEach((b) => (b.onclick = () => {
      const id = b.dataset.dis; mutate("receipts.dismiss", { id }, (d) => (d.receipts.find((r) => r.id === id).status = "done")).then(() => toast("処理済みにしました（レシート一覧で見られます）")).catch(ignore);
    }));
    document.querySelectorAll("[data-edl]").forEach((b) => (b.onclick = () => {
      const x = ledger.find((y) => y.id === b.dataset.edl); editing = { ...x, amount: String(x.amount), receipt_ids: x.receipt_ids.slice() }; entryDraft = []; render(); $("#newl").scrollIntoView({ block: "start" });
    }));
    const delEntry = (id) => mutate("ledger.delete", { id }, (d) => { d.ledger = d.ledger.filter((x) => x.id !== id); d.receipts.forEach((r) => { if (r.entry_id === id) { r.status = "pending"; r.entry_id = ""; } }); }).catch(ignore);
    document.querySelectorAll("[data-dell]").forEach((b) => (b.onclick = async () => {
      if (!(await askYes("この収支を削除しますか？（付いていたレシートは「未処理」に戻ります）"))) return;
      delEntry(b.dataset.dell);
    }));
    if ($("#lcancel")) $("#lcancel").onclick = () => { const id = editing?.id; editing = null; entryDraft = []; $("#newl").open = false; render(); showEntry(id); };
    const showEntry = (id) => id && document.getElementById("led_" + id)?.scrollIntoView({ block: "center" });
    const newEntryId = () => Array.from({ length: 12 }, () => Math.floor(Math.random() * 36).toString(36)).join("");
    const saveEntry = (body, isUpdate) => {
      state.fy = fyOf(body.date);
      if (!isUpdate && !body.new_id) body.new_id = newEntryId();
      return mutate(isUpdate ? "ledger.update" : "ledger.add", body, (d) => {
        d.ledger = d.ledger || [];
        const row = { id: isUpdate ? body.id : tmpId(), date: body.date, type: body.type, account: body.account, account_to: body.account_to || "", member_id: body.member_id || "", amount: Number(body.amount), category: body.category, memo: body.memo, receipt_ids: body.receipt_ids, updated_at: new Date().toISOString() };
        if (!isUpdate) row.created_at = row.updated_at;
        if (isUpdate) d.ledger = d.ledger.map((x) => (x.id === body.id ? { ...x, ...row } : x)); else d.ledger.push(row);
        d.receipts.forEach((r) => { if (body.receipt_ids.includes(r.id)) r.status = "linked"; else if (isUpdate && r.entry_id === body.id) { r.status = "pending"; r.entry_id = ""; } });
      }).then((res) => { // 保存した記録が、読み直したデータに正しく入っているか確かめる
        const id = isUpdate ? body.id : res && res.id, x = state.data.ledger.find((y) => y.id === id);
        if (!writing && (!x || x.date !== body.date || x.amount !== Number(body.amount))) throw new Error("保存した記録を読み直せませんでした（" + (x ? "日付 " + x.date + "・金額 " + x.amount : "記録が見つかりません") + "）");
        return res;
      }).catch((e) => { // 下に小さく出るだけだと気づきにくいので、画面の真ん中に出す
        dialog(msgHtml("収支を保存できませんでした。\n" + yen(body.amount) + "　" + (body.category || "") + "\n\n理由：" + e.message + "\n\n「記録を見る」を開いて確認し、出ていなければもう一度登録してください。続くときは、この画面の写真を送ってください。"), [[null, "閉じる"]]);
        throw e;
      });
    };
    $("#lbtn").onclick = () => {
      if (!$("#ld").value) return toast("日付を入れてください");
      const amount = readYen($("#la").value);
      if (!amount) return toast("金額を数字で入れてください");
      const body = { id: editing?.id, date: $("#ld").value, type, account: acc, account_to: type === "transfer" ? to : "", member_id: type === "income" && $("#lc").value.trim() === DUES ? $("#lmem").value : "", amount, category: $("#lc").value.trim(), memo: $("#lm").value, receipt_ids: editing?.receipt_ids || [], images: entryDraft.map((d) => ({ data: d })) };
      const isUpdate = !!editing?.id;
      const photos = entryDraft.slice();
      if (!isUpdate) body.new_id = editing?.new_id || newEntryId();
      editing = null; entryDraft = []; $("#newl").open = false;
      saveEntry(body, isUpdate).then(() => toast(isUpdate ? "修正しました" : "記録しました")).catch(() => {
        if (editing || entryDraft.length) return; // 失敗したら、入力した内容を欄に戻す（別の入力を始めていたら戻さない）
        const { images, ...form } = body; editing = form; entryDraft = photos; render();
      });
      if (isUpdate) showEntry(body.id);
    };
    // --- 活動費の集金
    $("#dueset").onclick = () => {
      const amount = readYen($("#duea").value);
      if (!amount) return toast("金額を数字で入れてください");
      const fy = state.fy;
      mutate("dues.set", { fy, amount }, (d) => { d.dues = (d.dues || []).filter((x) => x.fy !== fy).concat({ fy, amount: Number(amount) }); }).then(() => toast(DUES + "を " + yen(amount) + " にしました")).catch(ignore);
    };
    /** 受け取った活動費を収入として記録する（画面はすぐ緑色の「受領済み」になる） */
    const receiveDues = (id, { amount, account, date }) => {
      const wait = saveEntry({ date, type: "income", account, member_id: id, amount, category: DUES, memo: nameOf(id) + "さん", receipt_ids: [], images: [] }, false);
      $("#dues").open = true;
      wait.then(() => { const r = duesStatus(fyOf(date)).rows.find((x) => x.id === id); toast(nameOf(id) + "さん：" + yen(amount) + (r && r.state === "part" ? "を記録しました（あと" + yen(ds.per - r.got) + "）" : "を受領済みにしました")); }).catch(ignore);
    };
    const today = new Date().toLocaleDateString("sv-SE");
    const dueDate = fyOf(today) === state.fy ? today : state.fy + "-12-31"; // 前の年を選んでいるときは、その年の最後の日にする
    const restOf = (id) => (ds.per ? Math.max(0, ds.per - ds.rows.find((r) => r.id === id).got) : 0);
    /** 金額・お金の場所・日付を決めて受け取る */
    const receiveDetail = async (id) => {
      const fy = state.fy;
      const v = await dialog(`<h3>${esc(nameOf(id))}さんの${DUES}</h3><label>受け取った金額（円）</label><input id="dva" inputmode="numeric" value="${restOf(id) || ""}">
        <label>お金の場所</label><select id="dvc">${ACC_KEYS.map((k) => `<option value="${k}">${ACCOUNTS[k]}${k === "bank" ? "（振込）" : ""}</option>`).join("")}</select>
        <label>受け取った日</label><input type="date" id="dvd" value="${dueDate}" min="${fy}-01-01" max="${fy}-12-31">`, [[null, "やめる", "sub"], ["ok", "記録する"]], (box) => {
        const amount = readYen(box.querySelector("#dva").value), date = box.querySelector("#dvd").value;
        if (!amount) return void toast("金額を数字で入れてください");
        if (!date || fyOf(date) !== fy) return void toast(fy + "年の日付を入れてください");
        return { amount, account: box.querySelector("#dvc").value, date };
      });
      if (v) receiveDues(id, v);
    };
    document.querySelectorAll("[data-due]").forEach((b) => (b.onclick = () => {
      const id = b.dataset.due, rest = restOf(id);
      if (rest) receiveDues(id, { amount: String(rest), account: "cash", date: dueDate }); else receiveDetail(id);
    }));
    document.querySelectorAll("[data-due2]").forEach((b) => (b.onclick = () => receiveDetail(b.dataset.due2)));
    // だれの分か決まっていない活動費に、団員を付ける
    document.querySelectorAll("[data-duewho]").forEach((s) => (s.onchange = () => {
      const x = state.data.ledger.find((y) => y.id === s.dataset.duewho), id = s.value; if (!x || !id) return;
      saveEntry({ ...x, member_id: id, amount: String(x.amount), images: [] }, true).then(() => toast(nameOf(id) + "さんの" + DUES + "にしました")).catch(ignore);
      $("#dues").open = true;
    }));
    document.querySelectorAll("[data-undue]").forEach((b) => (b.onclick = async () => {
      const row = ds.rows.find((r) => r.id === b.dataset.undue);
      if (!(await askYes(nameOf(row.id) + "さんの" + DUES + "の記録（" + row.list.length + "件・" + yen(row.got) + "）を収支簿から消しますか？"))) return;
      row.list.forEach((x) => delEntry(x.id));
    }));
  }
  document.querySelectorAll(".thumb:not([data-fid]) img").forEach((im) => (im.onclick = () => im.src && showImage(im.src)));
  loadImages();
}

// ---------- 収支簿の年間まとめ（PDF・CSV） ----------
/** その年の明細（日付の古い順）と、1行ごとの残高 */
function fyReport(fy) {
  const all = (state.data.ledger || []).slice().sort(byDateAsc);
  const inFy = all.filter((x) => fyOf(x.date) === fy);
  const start = balances(all.filter((x) => fyOf(x.date) < fy));
  let run = start;
  const rows = inFy.map((x, i) => { run = addBal(run, moves(x)); return { no: i + 1, x, bal: run }; });
  return { inFy, start, end: run, rows };
}
function ledgerReportHtml(fy, withPhotos, imgSrc) {
  const D = state.data, R = fyReport(fy), ds = duesStatus(fy);
  const team = D.team_name || CFG.TEAM_NAME || "消防団", treasurer = D.members.find((m) => m.role === "会計");
  const inc = (list, a) => list.filter((x) => x.type === "income" && (!a || accOf(x) === a)).reduce((s, x) => s + x.amount, 0);
  const exp = (list, a) => list.filter((x) => x.type === "expense" && (!a || accOf(x) === a)).reduce((s, x) => s + x.amount, 0);
  const tr = (list, a) => list.filter((x) => x.type === "transfer").reduce((s, x) => s + moves(x)[a], 0);
  const accCells = (fn, tag = "td", cls = "") => ACC_KEYS.map((k) => `<${tag} class="n ${cls}">${fn(k)}</${tag}>`).join("");
  const sign = (n) => (n > 0 ? "+" : n < 0 ? "−" : "") + yen(Math.abs(n));
  const cats = (t) => { const m = {}; R.inFy.filter((x) => x.type === t).forEach((x) => (m[catOf(x) || "（項目なし）"] = (m[catOf(x) || "（項目なし）"] || 0) + x.amount)); return Object.entries(m).sort((a, b) => b[1] - a[1]); };
  const months = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((m) => { const ms = R.inFy.filter((x) => Number(x.date.slice(5, 7)) === m); return [m, inc(ms), exp(ms)]; });
  const rcp = (id) => (D.receipts || []).find((r) => r.id === id);
  const today = new Date().toLocaleDateString("ja-JP");
  const catTable = (t, title) => { const c = cats(t); return `<h3>${title}</h3><table><tr><th>項目</th><th class="n">金額</th></tr>${c.map(([k, v]) => `<tr><td>${esc(k)}</td><td class="n">${yen(v)}</td></tr>`).join("") || '<tr><td colspan="2">なし</td></tr>'}</table>`; };
  const photos = withPhotos ? R.rows.filter((r) => r.x.receipt_ids.length) : [];
  return `<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><title>${esc(team)} 収支簿 ${fy}年</title><style>
body{font-family:"Noto Sans JP","Hiragino Sans","Yu Gothic",sans-serif;font-size:10pt;color:#000;margin:16px}
h1{font-size:16pt;margin:0 0 4px}h2{font-size:12pt;margin:18px 0 6px;border-bottom:2px solid #c62828;padding-bottom:2px}h3{font-size:10.5pt;margin:10px 0 4px}
table{border-collapse:collapse;width:100%;margin-bottom:6px}th,td{border:1px solid #888;padding:3px 5px;vertical-align:top}th{background:#eee;font-weight:bold}
.n{text-align:right;white-space:nowrap}.muted{color:#555;font-size:9pt}.inc{color:#1b5e20}.exp{color:#b71c1c}.tot td{font-weight:bold;background:#f6f6f6}
.half{width:48%;display:inline-block;vertical-align:top;margin-right:2%}.ph{page-break-inside:avoid;margin:8px 0}.ph img{width:210px;margin:2px 4px 2px 0;vertical-align:top;border:1px solid #ccc}
.sign td{height:40px;width:25%}</style></head><body>
<h1>${esc(team)}　収支簿　${fy}年</h1>
<div class="muted">期間：${fy}年1月1日〜${fy}年12月31日　／　作成日：${today}　／　会計：${treasurer ? esc(treasurer.name) : "（未設定）"}</div>

<h2>1. 収支のまとめ</h2>
<table><tr><th></th>${accCells((k) => ACCOUNTS[k], "th")}<th class="n">合計</th></tr>
<tr><td>前年からの繰越</td>${accCells((k) => yen(R.start[k]))}<td class="n">${yen(totalOf(R.start))}</td></tr>
<tr><td>収入</td>${accCells((k) => yen(inc(R.inFy, k)), "td", "inc")}<td class="n inc">${yen(inc(R.inFy))}</td></tr>
<tr><td>支出</td>${accCells((k) => yen(exp(R.inFy, k)), "td", "exp")}<td class="n exp">${yen(exp(R.inFy))}</td></tr>
<tr><td>移動（預け入れ・引き出しなど）</td>${accCells((k) => sign(tr(R.inFy, k)))}<td class="n">—</td></tr>
<tr class="tot"><td>年末の残高（次の年へ繰越）</td>${accCells((k) => yen(R.end[k]))}<td class="n">${yen(totalOf(R.end))}</td></tr></table>
<div class="muted">「移動」は手元・金庫・銀行のあいだでお金を動かしたもので、収入・支出には含めません。</div>

<div class="half">${catTable("income", "収入の内訳（項目別）")}</div><div class="half">${catTable("expense", "支出の内訳（項目別）")}</div>
<h3>月ごと</h3>
<table><tr><th>月</th>${months.map(([m]) => `<th class="n">${m}月</th>`).join("")}</tr>
<tr><td>収入</td>${months.map(([, i]) => `<td class="n">${i ? i.toLocaleString("ja-JP") : ""}</td>`).join("")}</tr>
<tr><td>支出</td>${months.map(([, , e]) => `<td class="n">${e ? e.toLocaleString("ja-JP") : ""}</td>`).join("")}</tr></table>

<h2>2. ${DUES}の集金状況</h2>
<div>1人あたり ${ds.per ? yen(ds.per) : "（未設定）"}　／　受領済み ${ds.done}人（団員${ds.count}人）　／　集まった額 ${yen(ds.got)}${ds.per ? `（予定 ${yen(ds.per * ds.count)}）` : ""}</div>
<table><tr><th>団員</th><th>状況</th><th class="n">金額</th><th>受け取った日</th></tr>
${ds.rows.map((r) => `<tr><td>${esc(nameOf(r.id))}</td><td>${{ done: "受領済み", part: "一部", none: "未受領" }[r.state]}</td><td class="n">${r.got ? yen(r.got) : ""}</td><td>${r.list.map((x) => esc(x.date)).join("、")}</td></tr>`).join("")}</table>

<h2>3. 明細（${R.rows.length}件）</h2>
<table><tr><th>No</th><th>日付</th><th>区分</th><th>場所</th><th>項目・内容</th><th class="n">収入</th><th class="n">支出</th>${accCells((k) => ACC_SHORT[k] + "残高", "th")}<th>領収</th></tr>
<tr><td></td><td></td><td colspan="5">前年からの繰越</td>${accCells((k) => yen(R.start[k]))}<td></td></tr>
${R.rows.map(({ no, x, bal }) => `<tr><td class="n">${no}</td><td class="n">${esc(x.date.slice(5).replace("-", "/"))}</td><td style="white-space:nowrap">${typeName(x)}</td><td style="white-space:nowrap">${x.type === "transfer" ? placeName(x) : ACC_SHORT[accOf(x)]}</td>
<td>${esc(catOf(x))}${catOf(x) && x.memo ? "：" : ""}${esc(x.memo)}${x.type === "transfer" ? `（${yen(x.amount)}）` : ""}</td>
<td class="n inc">${x.type === "income" ? yen(x.amount) : ""}</td><td class="n exp">${x.type === "expense" ? yen(x.amount) : ""}</td>
${accCells((k) => yen(bal[k]))}<td class="n">${x.receipt_ids.length ? x.receipt_ids.length + "枚" : ""}</td></tr>`).join("")}
<tr class="tot"><td></td><td></td><td colspan="3">合計・年末残高</td><td class="n">${yen(inc(R.inFy))}</td><td class="n">${yen(exp(R.inFy))}</td>${accCells((k) => yen(R.end[k]))}<td></td></tr></table>

<h2>確認欄</h2>
<table class="sign"><tr><th>会計</th><th>監査</th><th>監査</th><th>団長・部長</th></tr><tr><td></td><td></td><td></td><td></td></tr></table>
${photos.length ? `<h2 style="page-break-before:always">4. レシート・領収書の写真</h2>
${photos.map(({ no, x }) => `<div class="ph"><div><b>No.${no}</b>　${esc(x.date)}　${esc(catOf(x))} ${esc(x.memo)}　${x.type === "income" ? "+" : x.type === "expense" ? "−" : ""}${yen(x.amount)}</div>
${x.receipt_ids.map((id) => { const r = rcp(id); const src = r && imgSrc(r.file_id); return src ? `<img src="${src}">` : ""; }).join("")}</div>`).join("")}` : ""}
</body></html>`;
}
const reportName = (fy, ext) => `収支簿_${fy}年_${new Date().toLocaleDateString("sv-SE")}.${ext}`;
/** ファイルを保存する。うまく保存が始まらない端末のために「開く」リンクも出しておく */
function offerFile(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a"); a.href = url; a.download = name; a.target = "_blank"; document.body.append(a); a.click(); a.remove();
  const out = $("#rpout");
  if (out) out.innerHTML = `<p class="muted">保存が始まらないときは <a href="${url}" download="${esc(name)}" target="_blank">ここをタップ</a>してください（${esc(name)}）。</p>`;
}
let exporting = false;
async function exportLedgerPdf(fy, withPhotos) {
  if (exporting) return;
  if (DEMO) { // お試し版はサーバーが無いので、印刷画面から「PDFに保存」を選んでもらう
    const html = ledgerReportHtml(fy, withPhotos, (fid) => (fid.startsWith("data:") ? fid : (mock("image", { file_id: fid }) || {}).data || ""));
    const w = window.open("", "_blank"); if (!w) return toast("新しい画面を開けませんでした");
    w.document.write(html); w.document.close(); setTimeout(() => w.print(), 600); return;
  }
  const html = ledgerReportHtml(fy, withPhotos, (fid) => "{{IMG:" + fid + "}}");
  const btn = $("#rppdf"); exporting = true;
  if (btn) { btn.disabled = true; btn.textContent = "作成中…"; }
  toast("PDFを作っています（写真が多いと1分ほどかかります）");
  try {
    const r = await callWithTimeout("ledger.pdf", { html, name: reportName(fy, "pdf") }, 300000);
    const bin = atob(r.data), bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    offerFile(new Blob([bytes], { type: "application/pdf" }), r.name);
    toast("PDFを作りました");
  } catch (e) { toast("PDFを作れませんでした：" + e.message); }
  finally { exporting = false; const b = $("#rppdf"); if (b) { b.disabled = false; b.textContent = "PDFで保存"; } }
}
function exportLedgerCsv(fy) {
  const R = fyReport(fy), q = (v) => '"' + String(v ?? "").replace(/"/g, '""') + '"';
  const lines = [["No", "日付", "区分", "お金の場所", "項目", "内容", "団員", "収入", "支出", ...ACC_KEYS.map((k) => ACCOUNTS[k] + "残高"), "合計残高", "レシート枚数"]];
  lines.push(["", "", "繰越", "", "", "前年からの繰越", "", "", "", ...ACC_KEYS.map((k) => R.start[k]), totalOf(R.start), ""]);
  R.rows.forEach(({ no, x, bal }) => lines.push([no, x.date, typeName(x), placeName(x), catOf(x), x.memo, x.member_id ? nameOf(x.member_id) : "",
    x.type === "income" ? x.amount : "", x.type === "expense" ? x.amount : "", ...ACC_KEYS.map((k) => bal[k]), totalOf(bal), x.receipt_ids.length || ""]));
  lines.push(["", "", "合計", "", "", "年末の残高", "", sumType(R.inFy, "income"), sumType(R.inFy, "expense"), ...ACC_KEYS.map((k) => R.end[k]), totalOf(R.end), ""]);
  const csv = "﻿" + lines.map((l) => l.map(q).join(",")).join("\r\n"); // 先頭の印（BOM）があるとExcelで文字化けしない
  offerFile(new Blob([csv], { type: "text/csv" }), reportName(fy, "csv"));
}

// ---------- 団員 ----------
function renderMembers() {
  const ms = state.data.members.slice().sort((a, b) => roleOrder(a) - roleOrder(b));
  $("#app").innerHTML = `
    <div class="card"><h3>自分の表示名</h3><div class="row"><input id="mn" value="${esc(me().name)}" style="flex:1"><button class="btn small" id="mb">変更</button></div></div>
    ${DEMO ? "" : `<div class="card"><h3>毎回コードを聞かれるときは</h3><p class="muted">この画面をホーム画面に追加（ブックマーク）すると、次から入力不要になります。</p><button class="btn sub small" id="savebtn">保存のしかたを見る</button></div>`}
    ${me().is_admin ? `<details class="card" id="addm" ${ms.length === 1 ? "open" : ""}><summary>＋ 団員を登録する（管理者）</summary>
      <p class="muted">名前だけで登録できます。1行に1人ずつ書くと、まとめて登録できます。本人のアプリ登録や参加コードは要りません。</p>
      <textarea id="an" rows="5" placeholder="山田 太郎&#10;鈴木 一郎"></textarea>
      <p><button class="btn" id="anb">登録する</button></p></details>` : ""}
    <h2>団員一覧（${ms.length}人）</h2>
    <div class="card"><table>${ms.map((m) => `<tr><td>${label(m)}${m.is_admin ? ' <span class="tag">管理者</span>' : ""}${me().is_admin && noApp(m) ? ' <span class="tag">名前のみ</span>' : ""}</td>
      <td class="n">${me().is_admin && m.id !== me().id ? `<button class="btn sub small" data-ren="${m.id}">名前を直す</button> ${noApp(m) && !m.is_admin ? "" : `<button class="btn sub small" data-adm="${m.id}" data-v="${m.is_admin ? "" : "1"}">${m.is_admin ? "管理者を外す" : "管理者にする"}</button> `}<button class="btn sub small" data-rm="${m.id}">外す</button>` : ""}</td></tr>`).join("")}</table></div>
    <p class="muted">${me().is_admin ? "「名前のみ」は、本人がまだアプリに入っていない団員です。出欠や出動は管理者が代わりに入力できます。<br>あとで本人にも使ってもらうときは、URLと参加コードを伝え、<b>一覧と同じ名前</b>で登録してもらってください。それまでの記録がそのまま引き継がれます。<br>" : ""}知らない名前があれば、管理者が「外す」で削除できます。</p>
    ${me().is_admin ? `<div class="card"><h3>参加コード（管理者だけに表示）</h3>
      <p class="muted">今のコード：<b>${esc(state.data.join_code)}</b><br>URLが団の外に漏れたときは変更してください。登録済みの団員はそのまま使えます。</p>
      <div class="row"><input id="nc" placeholder="新しい参加コード（4文字以上）" style="flex:1"><button class="btn small" id="ncb">変更</button></div></div>
    <div class="card"><h3>役職（管理者だけが変更できます）</h3>
      <p class="muted">各役職は1人だけです。別の人を選ぶと、前の人からは外れます。管理者の権限とは別です。</p>
      ${ROLES.map((r) => { const cur = ms.find((m) => m.role === r); return `<div class="row" style="margin:4px 0"><span style="width:4.5em">${r}</span>
        <select data-role="${r}" data-keep="no" style="flex:1"><option value="">（なし）</option>${ms.map((m) => `<option value="${m.id}" ${cur && cur.id === m.id ? "selected" : ""}>${esc(m.name)}${m.role && m.role !== r ? `（今は${esc(m.role)}）` : ""}</option>`).join("")}</select></div>`; }).join("")}
    </div>
    <div class="card"><h3>管理者を引き継ぐ（管理者だけに表示）</h3>
      <p class="muted">選んだ人が管理者になり、<b>あなたは一般の団員</b>になります。記録はそのまま残ります。本人がアプリに登録している人だけ選べます。<br>
      管理者を増やしたいだけなら、上の一覧の「管理者にする」を使ってください。<br>
      団専用Googleアカウントの引き継ぎは、手順書（SETUP.md）のチェックリストも一緒に行ってください。</p>
      <div class="row"><select id="tsel" style="flex:1"><option value="">次の管理者を選ぶ</option>${ms.filter((m) => m.id !== me().id && !noApp(m)).map((m) => `<option value="${m.id}">${esc(m.name)}</option>`).join("")}</select>
      <button class="btn small" id="tbtn">引き継ぐ</button></div></div>` : ""}`;
  if (!DEMO) $("#savebtn").onclick = () => showSaveTip(false);
  $("#mb").onclick = () => {
    const name = $("#mn").value.trim(); if (!name) return;
    mutate("members.rename", { name }, (d) => { d.me.name = name; d.members.find((m) => m.id === d.me.id).name = name; }).then(() => toast("変更しました")).catch(ignore);
  };
  if (me().is_admin) $("#anb").onclick = async () => {
    const names = $("#an").value.split(/[\n,、，]/).map((s) => s.trim()).filter(Boolean);
    if (!names.length) return toast("名前を入れてください");
    const text = $("#an").value;
    $("#an").value = ""; $("#addm").open = false; toast("登録中…");
    try {
      const r = await mutate("members.add", { names });
      toast((r.added.length ? r.added.length + "人を登録しました" : "") + (r.skipped.length ? (r.added.length ? "。" : "") + "すでにいる名前：" + r.skipped.join("、") : ""));
    } catch { if ($("#an")) { $("#an").value = text; $("#addm").open = true; } } // 失敗したら入力した名前を戻す
  };
  document.querySelectorAll("[data-ren]").forEach((b) => (b.onclick = async () => {
    const id = b.dataset.ren, name = ((await askText("新しい名前", nameOf(id))) || "").trim();
    if (!name || name === nameOf(id)) return;
    mutate("members.rename", { id, name }, (d) => (d.members.find((m) => m.id === id).name = name)).then(() => toast("変更しました")).catch(ignore);
  }));
  if (me().is_admin) $("#ncb").onclick = () => {
    const code = $("#nc").value.trim(); if (code.length < 4) return toast("参加コードは4文字以上にしてください");
    $("#nc").value = "";
    mutate("settings.setJoinCode", { code }, (d) => (d.join_code = code)).catch(ignore);
    toast("参加コードを変更しました");
  };
  document.querySelectorAll("[data-role]").forEach((s) => (s.onchange = () => {
    const role = s.dataset.role, id = s.value;
    mutate("members.setRole", { role, id }, (d) => d.members.forEach((m) => {
      if (m.role === role && m.id !== id) m.role = "";
      if (m.id === id) m.role = role;
      if (m.id === d.me.id) d.me.role = m.role;
    })).then(() => toast(id ? `${nameOf(id)} さんを${role}にしました` : `${role}を空席にしました`)).catch(ignore);
  }));
  if (me().is_admin) $("#tbtn").onclick = async () => {
    const id = $("#tsel").value; if (!id) return toast("次の管理者を選んでください");
    if (!(await askYes(`${nameOf(id)} さんに管理者を引き継ぎます。\nあなたは一般の団員になり、管理者の画面は見えなくなります。よろしいですか？`))) return;
    mutate("members.transferAdmin", { id }, (d) => { d.members.forEach((m) => { if (m.id === id) m.is_admin = true; if (m.id === d.me.id) m.is_admin = false; }); d.me.is_admin = false; })
      .then(() => toast(`${nameOf(id)} さんに引き継ぎました`)).catch(ignore);
  };
  document.querySelectorAll("[data-adm]").forEach((b) => (b.onclick = () => {
    const id = b.dataset.adm, v = !!b.dataset.v;
    mutate("members.setAdmin", { id, is_admin: v }, (d) => (d.members.find((m) => m.id === id).is_admin = v)).catch(ignore);
  }));
  document.querySelectorAll("[data-rm]").forEach((b) => (b.onclick = async () => {
    const id = b.dataset.rm;
    if (!(await askYes(nameOf(id) + " さんを団員から外しますか？"))) return;
    mutate("members.remove", { id }, (d) => (d.members = d.members.filter((m) => m.id !== id))).catch(ignore);
  }));
  if (CFG.VERSION) $("#app").insertAdjacentHTML("beforeend", `<p class="muted" style="text-align:center">画面の版：${esc(CFG.VERSION)}</p>`);
}

window.addEventListener("unhandledrejection", (ev) => {
  const m = ev.reason && ev.reason.message || String(ev.reason);
  if (!state.data) showError("エラー：" + m); else toast("エラー：" + m);
});
window.__stage = "本体読込完了";
try { boot(); window.__booted = true; } catch (e) { console.error(e); showError("起動でエラー：" + e.message); }
