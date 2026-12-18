"use strict";

const $ = id => document.getElementById(id);
let queue = [];
let processed = [];
let lastBatch = [];
let batchSize = 10;
let batchSizeMigratedTo10 = false;
let uiHidden = false;
let includeShorts = false;
let registeredChannels = []; // 登録チャンネルCSV由来 {channelId, title, url}
function formatDuration(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n <= 0) return "";
  const s = Math.round(n), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  const mm = h ? String(m).padStart(2, "0") : String(m);
  return `${h ? h + ":" : ""}${mm}:${String(r).padStart(2, "0")}`;
}
function normalizeRegisteredChannels(v) {
  const seen = new Set(); const out = [];
  for (const item of asArray(v)) {
    if (!item || typeof item !== "object") continue;
    const channelId = asString(item.channelId);
    if (!/^UC[A-Za-z0-9_-]{22}$/.test(channelId) || seen.has(channelId)) continue;
    seen.add(channelId);
    out.push({ channelId, title: asString(item.title) || channelId,
      url: `https://www.youtube.com/channel/${channelId}` });
  }
  return out;
}
let stopRequested = false;
let loaded = false;        // load()完了前は保存・主要操作をしない
let batchRunning = false;  // バッチ実行中の二重実行防止
let busyTask = null;       // "check" | "backfill" | "restore" | "batch" | "import" | "export" | "sync" の排他
let statusMessage = "";    // 状態表示の下段（再描画で古い文に戻さない）
// 中断は作業ごとに分ける（新着チェックの作業再開でbackfillを止めない等）
const abortScopes = { check: new Set(), backfill: new Set() };
let currentAbortScope = "check";
function abortScope(scope) {
  for (const controller of abortScopes[scope] || []) controller.abort();
}
async function fetchAbortable(url, options = {}, { scope = currentAbortScope, timeoutMs = 0 } = {}) {
  const controller = new AbortController();
  const set = abortScopes[scope] || abortScopes.check;
  set.add(controller);
  let timedOut = false;
  const timer = timeoutMs > 0
    ? setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs)
    : null;
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (e) {
    if (e?.name === "AbortError") {
      if (timedOut) throw new Error("取得がタイムアウトしました");
      const error = new Error("作業再開のため飛ばしました");
      error.isAbort = true; // 中断は候補の失敗として数えない
      throw error;
    }
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
    set.delete(controller);
  }
}
let lastAddedMessage = "0件を追加しました";
// 状態表示の下段を短縮表記へそろえる。何度適用しても同じ結果になる形にし、
// 旧版で「新着チェック済：チェック済：…」と蓄積した保存値も開いた時に直す。
function normalizeLastAddedMessage(message) {
  let body = String(message || "").trim();
  if (!body) return "新着チェック済：0件を追加しました";
  // 旧形式「新着 ○件を追加しました」
  const legacy = body.match(/^新着\s*(\d+件を追加しました)$/);
  if (legacy) return `新着チェック済：${legacy[1]}`;
  // 蓄積した接頭辞（新着チェック済：チェック済：…）を繰り返し剥がす。冪等。
  let stripped = false;
  for (;;) {
    const m = body.match(/^(?:新着チェック済|チェック済)[：:]\s*(.*)$/);
    if (!m) break;
    body = m[1].trim();
    stripped = true;
  }
  if (!body) return "新着チェック済：0件を追加しました";
  if (/^\d+件を追加しました$/.test(body)) return `新着チェック済：${body}`;
  if (stripped) return `新着チェック済：${body}`;
  // 「新着チェックに失敗しました」等は接頭辞ではないのでそのまま返す
  return body;
}
let bookmarkSources = [];
let bookmarkSync = null;
let channelIds = {};
let seenVideoIds = new Set();
let checkedChannelIds = new Set();
let feedUrls = {};
let pendingFeedOrigins = {}; // source URL -> 追加許可が必要なフィードoriginパターン[]
const MAX_DATA_THUMBNAIL_LENGTH = 256 * 1024;
const MAX_FEED_RESPONSE_BYTES = 8 * 1024 * 1024;
function prunePendingFeedOrigins(sources = bookmarkSources) {
  const current = new Set((sources || [])
    .filter(src => src && src.type === "non_youtube" && typeof src.url === "string")
    .map(src => src.url));
  let changed = false;
  for (const sourceUrl of Object.keys(pendingFeedOrigins)) {
    if (!current.has(sourceUrl)) { delete pendingFeedOrigins[sourceUrl]; changed = true; }
  }
  return changed;
}
async function readResponseTextLimited(response, maxBytes = MAX_FEED_RESPONSE_BYTES) {
  const declared = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error("応答が大きすぎます");
  }
  if (!response.body?.getReader) {
    const text = await response.text();
    if (new TextEncoder().encode(text).length > maxBytes) throw new Error("応答が大きすぎます");
    return text;
  }
  const reader = response.body.getReader();
  const chunks = []; let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error("応答が大きすぎます");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(bytes);
}
let checkedWebSources = new Set();
let backfillState = {};
const selectionState = new Map();
let queueSearchText = "";      // 未確認の検索（保存しない）
let queueChannelFilter = "";   // チャンネル絞り込み（保存しない）
let channelFilterOptionsKey = null;
const isYouTubeVideo = v => Boolean(v && /^[A-Za-z0-9_-]{11}$/.test(v.video_id || "") && v.source_type !== "web");
const isShort = v => (v.url || "").includes("/shorts/");

// 同じチャンネルの動画を連続させ、その中では新しい順に並べる。
// チャンネル同士は、そのチャンネルの最新動画が新しい順に並べる。
function sortQueue(items) {
  const channelKey = v => v.channel_id || v.channel_title || "";
  const latestByChannel = new Map();
  for (const v of items) {
    const key = channelKey(v);
    const published = String(v.published || "");
    if (!latestByChannel.has(key) || published > latestByChannel.get(key)) {
      latestByChannel.set(key, published);
    }
  }
  return [...items].sort((a, b) =>
    String(latestByChannel.get(channelKey(b))).localeCompare(String(latestByChannel.get(channelKey(a)))) ||
    String(a.channel_title || "").localeCompare(String(b.channel_title || ""), "ja") ||
    String(b.published || "").localeCompare(String(a.published || ""))
  );
}
const keyOf = v => v.video_id || v.url;

// ---- 保存データの正規化（壊れた値で真っ白にならないようにする） ----
const asArray = v => (Array.isArray(v) ? v : []);
const asObject = v => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
const asString = v => (typeof v === "string" ? v : v == null ? "" : String(v));
const asStringArray = v => asArray(v).filter(x => typeof x === "string");
function normalizeItem(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const item = { ...v };
  for (const key of ["video_id", "title", "url", "channel_id", "channel_title",
                     "published", "thumbnail", "status", "source_type",
                     "found_at", "processed_at"]) {
    item[key] = asString(v[key]);
  }
  if (/^data:image\//i.test(item.thumbnail) && item.thumbnail.length > MAX_DATA_THUMBNAIL_LENGTH) {
    item.thumbnail = "";
  }
  item.categories = Array.isArray(v.categories)
    ? v.categories.map(asString).filter(Boolean)
    : (typeof v.categories === "string" && v.categories ? [v.categories] : []);
  item.bookmark_titles = asStringArray(v.bookmark_titles);
  if ("checked" in v) item.checked = Boolean(v.checked);
  const lenSec = Number(v.lengthSeconds);
  if (Number.isFinite(lenSec) && lenSec > 0) item.lengthSeconds = lenSec;
  else delete item.lengthSeconds;
  if (!item.url && !item.video_id) return null;
  return item;
}
function normalizeItems(list) {
  const seen = new Set();
  const items = [];
  for (const raw of asArray(list)) {
    const item = normalizeItem(raw);
    if (!item || seen.has(keyOf(item))) continue;
    seen.add(keyOf(item));
    items.push(item);
  }
  return items;
}
function normalizeStringMap(v) {
  const out = {};
  for (const [key, value] of Object.entries(asObject(v))) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
}
function normalizePendingFeedOrigins(v) {
  const out = {};
  for (const [sourceUrl, origins] of Object.entries(asObject(v))) {
    try {
      const source = new URL(sourceUrl);
      if (!["http:", "https:"].includes(source.protocol)) continue;
    } catch { continue; }
    const valid = [...new Set(asStringArray(origins).filter(pattern => {
      try {
        const url = new URL(pattern.replace(/\/\*$/, ""));
        return ["http:", "https:"].includes(url.protocol) &&
          pattern === `${url.origin}/*`;
      } catch { return false; }
    }))];
    if (valid.length) out[sourceUrl] = valid;
  }
  return out;
}
// 選択状態を未確認キューに合わせて整える。
// 選択キーはkeyOf（video_idがあれば従来どおりvideo_id、無ければURL）。
function pruneSelection(state) {
  const queueKeys = new Set(state.queue.map(keyOf));
  const selection = {};
  for (const [key, value] of Object.entries(asObject(state.updateSelection))) {
    if (queueKeys.has(key)) selection[key] = Boolean(value);
  }
  state.updateSelection = selection;
  return state;
}
// 保存・復元・読み込みで共通の正規化。欠落キーは初期値で埋める。
function normalizeStateObject(raw) {
  const data = asObject(raw);
  const state = {};
  state.processed = normalizeItems(data.processed);
  const processedKeys = new Set(state.processed.map(keyOf));
  state.includeShorts = Boolean(data.includeShorts);
  // includeShortsは取得可否の設定。既に未確認にあるShortsは、オフでも残す
  state.queue = sortQueue(normalizeItems(data.queue)
    .filter(v => !processedKeys.has(keyOf(v))));
  state.lastBatch = normalizeItems(data.lastBatch);
  state.batchSize = Number(data.batchSize) === 20 ? 30 : [10, 30, 50].includes(Number(data.batchSize)) ? Number(data.batchSize) : 10;
  state.uiHidden = Boolean(data.uiHidden);
  state.lastAddedMessage = normalizeLastAddedMessage(asString(data.lastAddedMessage));
  state.channelIds = normalizeStringMap(data.channelIds);
  state.seenVideoIds = asStringArray(data.seenVideoIds);
  state.checkedChannelIds = asStringArray(data.checkedChannelIds);
  state.feedUrls = normalizeStringMap(data.feedUrls);
  state.pendingFeedOrigins = normalizePendingFeedOrigins(data.pendingFeedOrigins);
  state.checkedWebSources = asStringArray(data.checkedWebSources);
  state.batchSizeMigratedTo10 = Boolean(data.batchSizeMigratedTo10);
  state.backfillState = {};
  for (const [key, value] of Object.entries(asObject(data.backfillState))) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      state.backfillState[key] = value;
    }
  }
  state.targetFolderId = asString(data.targetFolderId);
  state.targetFolderName = asString(data.targetFolderName);
  state.targetFolderIds = asStringArray(data.targetFolderIds);
  // 旧単体targetFolderIdだけの記録は複数フォルダ形式へ変換する
  if (!Array.isArray(data.targetFolderIds) && state.targetFolderId) {
    state.targetFolderIds = [state.targetFolderId];
  }
  state.knownFolderIds = asStringArray(data.knownFolderIds);
  state.updateSelection = asObject(data.updateSelection);
  state.groupTabs = typeof data.groupTabs === "boolean" ? data.groupTabs : true;
  state.registeredChannels = normalizeRegisteredChannels(data.registeredChannels);
  return pruneSelection(state);
}

async function save() {
  if (!loaded) return; // 読み込み完了前に空データで上書きしない
  // 未確認に無い選択状態は残さない（記録の肥大化と古い選択の復活を防ぐ）
  const queueKeys = new Set(queue.map(keyOf));
  for (const key of selectionState.keys()) {
    if (!queueKeys.has(key)) selectionState.delete(key);
  }
  await chrome.storage.local.set({
    queue, processed, lastBatch, batchSize, uiHidden, lastAddedMessage,
    channelIds, seenVideoIds: [...seenVideoIds],
    checkedChannelIds: [...checkedChannelIds],
    feedUrls, pendingFeedOrigins, checkedWebSources: [...checkedWebSources], batchSizeMigratedTo10, backfillState,
    updateSelection: Object.fromEntries(selectionState),
    groupTabs: $("groupTabs") ? $("groupTabs").checked : true,
    includeShorts, registeredChannels
  });
}

// 設定1つだけの保存は全記録を書き直さない（他作業の保存と競合しにくくする）
async function savePartial(values) {
  if (!loaded) return;
  await chrome.storage.local.set(values);
}

async function saveSelection(previousSelection) {
  try {
    await savePartial({ updateSelection: Object.fromEntries(selectionState) });
  } catch (error) {
    selectionState.clear();
    for (const [key, value] of previousSelection) selectionState.set(key, value);
    render(`選択状態を保存できませんでした: ${error.message}`);
  }
}

// 実行中・読み込み中は関係するボタンを無効化する
function refreshBusyButtons(batch) {
  const busy = !loaded || Boolean(busyTask);
  for (const id of ["checkUpdates", "checkUpdatesTop", "openBackfillDialog", "restoreState",
                    "exportState", "syncBookmarks", "openFolderDialog",
                    "allowWebAccess", "groupTabs", "importSubscriptions", "includeShorts",
                    "firstRunFolderButton"]) {
    const el = $(id);
    if (el) el.disabled = busy;
  }
  for (const button of document.querySelectorAll("[data-batch-size]")) {
    button.disabled = !loaded || batchRunning || Boolean(busyTask);
  }
  for (const id of ["queueSearch", "channelFilter"]) {
    const el = $(id);
    if (el) el.disabled = busy || batchRunning;
  }
  for (const box of document.querySelectorAll("#list input[type=checkbox]")) {
    box.disabled = busy || batchRunning;
  }
  const clearFilter = $("clearFilter");
  if (clearFilter) clearFilter.disabled = busy || batchRunning || !isFilterActive();
  renderRegisteredChannels(busy);
  const checkLabel = busyTask === "check" ? "チェック中…" : "新着チェック";
  $("checkUpdates").textContent = checkLabel;
  $("checkUpdatesTop").textContent = checkLabel;
  $("checkAll").disabled = !loaded || batchRunning || Boolean(busyTask);
  $("uncheckAll").disabled = !loaded || batchRunning || Boolean(busyTask);
  $("undo").disabled = !loaded || batchRunning || Boolean(busyTask) || lastBatch.length === 0;
  refreshExecuteButton(batch);
}
function acquireBusy(task) {
  if (!loaded || busyTask) return false;
  busyTask = task;
  refreshBusyButtons();
  return true;
}
function releaseBusy(task) {
  if (busyTask === task) busyTask = null;
  refreshBusyButtons();
}

async function load() {
  loaded = false;
  refreshBusyButtons();
  try {
    const data = await chrome.storage.local.get([
      "queue", "processed", "lastBatch", "batchSize", "uiHidden", "lastAddedMessage",
      "bookmarkSources", "bookmarkSync", "channelIds",
      "seenVideoIds", "checkedChannelIds", "feedUrls", "pendingFeedOrigins", "checkedWebSources", "backfillState",
      "batchSizeMigratedTo10", "updateSelection", "groupTabs", "includeShorts",
      "registeredChannels"
    ]);
    const state = normalizeStateObject(data);
    queue = state.queue;
    processed = state.processed;
    lastBatch = state.lastBatch;
    batchSizeMigratedTo10 = state.batchSizeMigratedTo10;
    // v2.3で既定を30件から10件へ変更（既存の保存値にも一度だけ反映する）
    batchSize = batchSizeMigratedTo10 ? state.batchSize : 10;
    batchSizeMigratedTo10 = true;
    if (![10, 30, 50].includes(batchSize)) batchSize = 10;
    uiHidden = state.uiHidden;
    lastAddedMessage = state.lastAddedMessage || lastAddedMessage;
    bookmarkSources = asArray(data.bookmarkSources)
      .filter(src => src && typeof src === "object" && typeof src.url === "string")
      .map(src => ({
        ...src,
        title: asString(src.title),
        category: asString(src.category),
        type: asString(src.type)
      }));
    bookmarkSync = (data.bookmarkSync && typeof data.bookmarkSync === "object"
      && !Array.isArray(data.bookmarkSync)) ? data.bookmarkSync : null;
    channelIds = state.channelIds;
    seenVideoIds = new Set(state.seenVideoIds);
    checkedChannelIds = new Set(state.checkedChannelIds);
    feedUrls = state.feedUrls;
    pendingFeedOrigins = state.pendingFeedOrigins;
    checkedWebSources = new Set(state.checkedWebSources);
    backfillState = state.backfillState;
    selectionState.clear();
    for (const [id, v] of Object.entries(state.updateSelection)) selectionState.set(id, v);
    // 旧形式の「新着 ○件を追加しました」を短縮表記へそろえる（冪等。蓄積した保存値も直す）
    lastAddedMessage = normalizeLastAddedMessage(lastAddedMessage);
    if ($("groupTabs")) $("groupTabs").checked = state.groupTabs;
    includeShorts = state.includeShorts;
    registeredChannels = state.registeredChannels;
    if ($("includeShorts")) $("includeShorts").checked = includeShorts;
    applyUiVisibility();
    renderBookmarkStatus();
    statusMessage = ""; // 読み込んだ lastAddedMessage を古い状態文で隠さない
    loaded = true;
    refreshBusyButtons();
    save().catch(error => console.error(error));
    // 旧版が入れた無限定のヘッダールールを、拡張機能限定のルールへ置き換える
    installInnertubePlayerRule();
    // ページを開いた時点で、ブックマークフォルダの最新状態に同期しておく
    syncBookmarksFromFolder("page-open")
      .then(() => render()) // 初回（対象フォルダ未選択）の案内を一覧にも反映する
      .catch(error =>
        renderBookmarkStatus(`ブックマーク同期に失敗しました: ${error.message}`));
    render();
  } catch (error) {
    console.error(error);
    loaded = false;
    render(`読み込みに失敗しました: ${error.message}（ページを再読み込みしてください）`);
    renderBookmarkStatus(`読み込みに失敗しました: ${error.message}`);
    refreshBusyButtons();
  }
}

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[c]));
}

function isFilterActive() {
  return Boolean(queueSearchText.trim() || queueChannelFilter);
}
function filteredQueue() {
  const query = queueSearchText.trim().toLocaleLowerCase(window.I18N?.locale() || "ja-JP");
  return queue.filter(v => {
    if (queueChannelFilter && (v.channel_title || "") !== queueChannelFilter) return false;
    if (!query) return true;
    return `${v.title || ""} ${v.channel_title || ""}`.toLocaleLowerCase(window.I18N?.locale() || "ja-JP").includes(query);
  });
}
function refreshChannelFilterOptions() {
  const select = $("channelFilter");
  if (!select) return;
  const channels = [...new Set(queue.map(v => v.channel_title || "").filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, "ja"));
  if (queueChannelFilter && !channels.includes(queueChannelFilter)) queueChannelFilter = "";
  const key = channels.join("\u0000");
  if (key !== channelFilterOptionsKey) {
    channelFilterOptionsKey = key;
    select.innerHTML = '<option value="">全ての対象</option>' +
      channels.map(name => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`).join("");
  }
  if (select.value !== queueChannelFilter) select.value = queueChannelFilter;
}
function currentBatch() {
  return filteredQueue().slice(0, batchSize);
}

function refreshExecuteButton(batch = currentBatch()) {
  const btn = $("openBatch");
  btn.disabled = !loaded || batchRunning || Boolean(busyTask) || batch.length === 0;
  btn.textContent = !batch.length
    ? "未確認はありません"
    : `チェックした内容を開いて、この${batch.length}件を確認済みにする`;
  btn.title = btn.textContent;
}

function render(message = "") {
  refreshChannelFilterOptions();
  const filtered = filteredQueue();
  const batch = filtered.slice(0, batchSize);
  const batches = Math.ceil(filtered.length / batchSize);
  const statusLine = isFilterActive()
    ? `<span class="status-line"><span class="status-count">未確認${queue.length}件中${filtered.length}件</span> <span class="status-batches">(絞り込み中・残り${batches}バッチ)</span></span>`
    : `<span class="status-line"><span class="status-count">未確認${queue.length}件</span> <span class="status-batches">(残り${batches}バッチ)</span></span>`;
  if (message.startsWith("新着チェック済")) {
    lastAddedMessage = normalizeLastAddedMessage(message);
    statusMessage = lastAddedMessage; // 古い状態文に隠れないようにする
  } else if (message) statusMessage = message;
  const shownMessage = statusMessage || lastAddedMessage;
  $("status").innerHTML = statusLine +
    `<span class="status-message" title="${escapeHtml(shownMessage)}">${escapeHtml(shownMessage)}</span>`;
  for (const button of document.querySelectorAll("[data-batch-size]")) {
    button.classList.toggle("active", Number(button.dataset.batchSize) === batchSize);
  }
  refreshBusyButtons(batch);

  $("list").innerHTML = batch.length ? batch.map((v, i) => {
    const channel = v.channel_title || "";
    const key = keyOf(v);
    const listUrl = listPageUrl(v);
    const duration = formatDuration(v.lengthSeconds);
    let hue = 210;
    if (channel) { let h = 0; for (const ch of channel) h = (h * 31 + ch.codePointAt(0)) % 360; hue = h; }
    const initial = channel.slice(0, 1) || "?";
    return `
    <label class="item" tabindex="0">
      <div class="thumb-wrap">${v.thumbnail ? `<img src="${escapeHtml(v.thumbnail)}" alt="" loading="lazy" decoding="async">` : ""}
        <input class="pick" type="checkbox" data-index="${i}" data-key="${escapeHtml(key)}" data-video-id="${escapeHtml(v.video_id || "")}" aria-label="この動画を開く対象にする" ${!loaded || batchRunning || busyTask ? "disabled" : ""} ${selectionState.get(key) === false ? "" : "checked"}>
      <div class="card-foot">${isShort(v) ? `<span class="shorts-chip">Shorts</span>` : ""}</div>
        ${duration ? `<span class="duration-badge">${duration}</span>` : ""}
      </div>
      <div class="published-date"><span class="channel"><span class="avatar" style="background:hsl(${hue},45%,42%)" aria-hidden="true">${escapeHtml(initial)}</span><span class="channel-name">${escapeHtml(channel)}</span></span><span class="date">${escapeHtml(window.I18N ? I18N.formatCardDate(v.published) : (v.published || "").slice(0, 10).replaceAll("-", "/"))}</span></div>
      <div class="title-wrap${listUrl ? " has-list" : ""}"><span class="title" title="${escapeHtml(v.title)}"><a href="${escapeHtml(v.url)}" target="_blank" rel="noopener">${escapeHtml(v.title)}</a></span>${listUrl ? `<a class="source-link" href="${escapeHtml(listUrl)}" target="_blank" rel="noopener" title="チャンネルの動画一覧ページを開く">一覧</a>` : ""}</div>
    </label>`;
  }).join("") : (isFilterActive() && queue.length
    ? '<div class="empty"><strong>絞り込みに合う未確認はありません</strong>検索条件を変えるか、「クリア」で絞り込みを解除してください。</div>'
    : bookmarkSync && !bookmarkSync.folderFound && !registeredChannels.length
    ? '<div class="empty"><strong>対象フォルダが選択されていません</strong>「対象フォルダ」ボタンから、チェックしたいチャンネル・サイトのブックマークが入ったフォルダを選んでください。フォルダがまだない場合は、ブックマークにフォルダを作り、チャンネルの動画一覧ページやサイトをブックマークしてから指定してください。</div>'
    : '<div class="empty"><strong>未確認の動画はありません</strong>「新着チェック」で最新の動画を取得できます。</div>');
}

function listPageUrl(v) {
  const id = String(v.channel_id || "");
  if (/^UC[A-Za-z0-9_-]{22}$/.test(id)) return `https://www.youtube.com/channel/${id}/videos`;
  if (id.startsWith("web:")) return id.slice(4);
  return "";
}

async function openBatch() {
  if (!loaded || batchRunning || busyTask) return;
  const batch = currentBatch();
  if (!batch.length) return;
  if (!acquireBusy("batch")) return;
  batchRunning = true;
  refreshBusyButtons();
  // 保存に失敗したらメモリ上の変更を戻すための控え
  const snapshot = {
    queue, processed: [...processed], lastBatch,
    selection: new Map(selectionState)
  };
  try {
    const checked = new Set(
      [...document.querySelectorAll("#list input[type=checkbox]:checked")]
        .map(el => Number(el.dataset.index))
    );
    const checkedItems = batch.filter((v, i) => checked.has(i));
    render(); // 実行中はチェック・件数切替を無効化した表示にする
    // タブはチャンネルごとに、古い順に開いて右へ並べる
    const groups = new Map();
    for (const v of checkedItems) {
      const key = v.channel_id || v.channel_title || "";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(v);
    }
    const toOpen = [...groups.values()].flatMap((items) =>
      [...items].sort((a, b) => String(a.published || "").localeCompare(String(b.published || "")))
    );

    // 途中失敗でも、開いたタブと記録がずれて再実行で重複しないよう、
    // 失敗を記録したうえで確認済み化と保存まで進める
    const failures = [];
    const tabIds = [];
    let openedCount = 0;
    for (const video of toOpen) {
      try {
        const tab = await chrome.tabs.create({ url: video.url, active: false });
        openedCount++;
        if (tab.id !== undefined) tabIds.push(tab.id);
      } catch (error) {
        console.error(error);
        failures.push(`タブを開けませんでした（${video.title || video.url}）: ${error.message}`);
      }
    }
    if ($("groupTabs").checked && tabIds.length) {
      try {
        const groupId = await chrome.tabs.group({ tabIds });
        const now = new Date();
        await chrome.tabGroups.update(groupId, {
          title: `YouTube確認 ${now.getMonth() + 1}/${now.getDate()} ${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`,
          color: "red",
          collapsed: false
        });
      } catch (error) {
        console.error(error);
        failures.push(`タブをグループ化できませんでした: ${error.message}`);
      }
    }

    const now = new Date().toISOString();
    lastBatch = batch.map((video, i) => ({
      ...video,
      status: checked.has(i) ? "opened" : "skipped",
      checked: checked.has(i),
      processed_at: now
    }));
    processed.push(...lastBatch);
    const batchKeys = new Set(batch.map(keyOf));
    queue = queue.filter(v => !batchKeys.has(keyOf(v))); // 絞り込みで隠れている分は未確認に残す
    for (const video of batch) {
      selectionState.delete(keyOf(video));
    }
    try {
      await save();
    } catch (error) {
      console.error(error);
      queue = snapshot.queue;
      processed = snapshot.processed;
      lastBatch = snapshot.lastBatch;
      selectionState.clear();
      for (const [key, value] of snapshot.selection) selectionState.set(key, value);
      render(`保存に失敗しました: ${error.message}（タブ${openedCount}件は開き済みです。再実行すると重複するので注意してください）` +
        (failures.length ? `／失敗: ${failures.join("、")}` : ""));
      return;
    }
    render(`${openedCount}件を開きました。この${batch.length}件を確認済みにしました` +
      (failures.length ? `／失敗${failures.length}件: ${failures.join("、")}` : ""));
  } finally {
    batchRunning = false;
    releaseBusy("batch");
    render(); // 無効化を解いた表示に戻す（状態文は保持される）
  }
}

async function undo() {
  if (!loaded || batchRunning || !lastBatch.length || !acquireBusy("batch")) return;
  try { await undoInner(); } finally { releaseBusy("batch"); }
}
async function undoInner() {
  const batch = lastBatch;
  const snapshot = {
    queue, processed, lastBatch, selection: new Map(selectionState)
  };
  const ids = new Set(batch.map(keyOf));
  processed = processed.filter(v => !ids.has(keyOf(v)));
  queue = sortQueue([...batch.map(({ status, processed_at, checked, ...v }) => ({ ...v, status: "new" })), ...queue]);
  for (const v of batch) {
    selectionState.set(keyOf(v),
      v.checked !== undefined ? Boolean(v.checked) : v.status === "opened");
  }
  lastBatch = [];
  try {
    await save();
  } catch (error) {
    console.error(error);
    queue = snapshot.queue;
    processed = snapshot.processed;
    lastBatch = snapshot.lastBatch;
    selectionState.clear();
    for (const [key, value] of snapshot.selection) selectionState.set(key, value);
    render(`直前のバッチを戻せませんでした: ${error.message}`);
    return;
  }
  render("直前のバッチを未確認に戻しました（開いたタブは閉じていません）");
}

// ---- 記録の書き出し・復元 ----
const BACKUP_KEYS = [
  "queue", "processed", "lastBatch", "batchSize", "uiHidden", "lastAddedMessage",
  "channelIds", "seenVideoIds", "checkedChannelIds",
  "feedUrls", "pendingFeedOrigins", "checkedWebSources", "batchSizeMigratedTo10", "backfillState",
  "targetFolderId", "targetFolderName", "targetFolderIds", "knownFolderIds",
  "updateSelection", "groupTabs", "includeShorts", "registeredChannels"
];

function folderPathsFromTree(tree) {
  // 最上位フォルダ（ブックマーク バー等）もbyIdに登録する。
  // 配下のパスは従来どおり最上位名を除いた形にし、旧バックアップのパスと一致させる。
  const byId = new Map();
  const byPath = new Map();
  const walk = (node, path, depth) => {
    if (!node || node.url) return;
    if (depth > 0 && path) {
      byId.set(node.id, path);
      if (!byPath.has(path)) byPath.set(path, node.id);
    }
    for (const child of node.children || []) {
      const childPath = depth === 0 ? (child.title || "")
        : depth === 1 ? (child.title || "")
        : `${path} / ${child.title}`;
      walk(child, childPath, depth + 1);
    }
  };
  for (const root of tree || []) walk(root, "", 0);
  return { byId, byPath };
}

async function exportState() {
  if (!acquireBusy("export")) return;
  try {
    await save();
    const state = await chrome.storage.local.get(BACKUP_KEYS);
    const tree = await chrome.bookmarks.getTree();
    const { byId } = folderPathsFromTree(tree);
    const targetFolders = asStringArray(state.targetFolderIds).map(id => ({ id, path: byId.get(id) || "" }));
    const payload = {
      app: "update-checker",
      formatVersion: 1,
      exportedAt: new Date().toISOString(),
      targetFolders,
      state
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "");
    a.href = URL.createObjectURL(blob);
    a.download = `update-checker-backup-${stamp}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    render("記録を書き出しました");
  } finally {
    releaseBusy("export");
  }
}

function normalizeBackup(data) {
  if (Array.isArray(data)) {
    return { state: { queue: data }, exportedAt: "", targetFolders: [], legacy: true };
  }
  if (!data || typeof data !== "object") return null;
  if (data.app === "update-checker" && data.state && typeof data.state === "object") {
    return {
      state: data.state,
      exportedAt: data.exportedAt || "",
      targetFolders: Array.isArray(data.targetFolders) ? data.targetFolders : [],
      legacy: false
    };
  }
  if (Array.isArray(data.queue) || Array.isArray(data.processed)) {
    // 旧形式（未確認と確認済みだけの書き出し）も読めるようにする
    return {
      state: { queue: data.queue || [], processed: data.processed || [] },
      exportedAt: data.exportedAt || "",
      targetFolders: [],
      legacy: true
    };
  }
  if (Array.isArray(data.bookmarks)) {
    return { state: { queue: data.bookmarks }, exportedAt: "", targetFolders: [], legacy: true };
  }
  return null;
}

function mergeBackupState(currentRaw, incomingRaw) {
  const current = normalizeStateObject(currentRaw);
  const incoming = normalizeStateObject(incomingRaw);
  const merged = { ...current };
  const processedByKey = new Map();
  for (const item of [...current.processed, ...incoming.processed]) {
    processedByKey.set(keyOf(item), item);
  }
  merged.processed = [...processedByKey.values()];
  const queueByKey = new Map();
  for (const item of [...current.queue, ...incoming.queue]) {
    if (processedByKey.has(keyOf(item))) continue; // 確認済みを優先する
    if (!queueByKey.has(keyOf(item))) queueByKey.set(keyOf(item), item);
  }
  merged.queue = sortQueue([...queueByKey.values()]);
  const union = (a, b) => [...new Set([...a, ...b])];
  merged.seenVideoIds = union(current.seenVideoIds, incoming.seenVideoIds);
  merged.checkedChannelIds = union(current.checkedChannelIds, incoming.checkedChannelIds);
  merged.checkedWebSources = union(current.checkedWebSources, incoming.checkedWebSources);
  merged.targetFolderIds = union(current.targetFolderIds, incoming.targetFolderIds);
  merged.knownFolderIds = union(current.knownFolderIds, incoming.knownFolderIds);
  merged.channelIds = { ...incoming.channelIds, ...current.channelIds };
  merged.feedUrls = { ...incoming.feedUrls, ...current.feedUrls };
  merged.pendingFeedOrigins = {};
  for (const sourceUrl of new Set([
    ...Object.keys(incoming.pendingFeedOrigins),
    ...Object.keys(current.pendingFeedOrigins)
  ])) {
    merged.pendingFeedOrigins[sourceUrl] = union(
      incoming.pendingFeedOrigins[sourceUrl] || [],
      current.pendingFeedOrigins[sourceUrl] || []);
  }
  merged.backfillState = { ...incoming.backfillState, ...current.backfillState };
  merged.updateSelection = { ...incoming.updateSelection, ...current.updateSelection };
  merged.lastBatch = current.lastBatch;
  merged.includeShorts = current.includeShorts;
  // 登録チャンネルは和集合（同じチャンネルは今の方を優先）
  const regById = new Map();
  for (const c of [...incoming.registeredChannels, ...current.registeredChannels]) {
    regById.set(c.channelId, c);
  }
  merged.registeredChannels = [...regById.values()];
  return pruneSelection(merged);
}

function replaceBackupState(currentRaw, incomingRaw) {
  const current = normalizeStateObject(currentRaw);
  const incoming = normalizeStateObject(incomingRaw);
  // 欠落キーは初期値で初期化する（normalizeStateObjectが埋める）。
  // ただしファイルに対象フォルダ設定が無い（旧形式）場合は今の設定を残す。
  // 復元で入る件数は移行済みとして扱う（20→30・30→30・50→50のまま。読み込み時の一度だけの10件化を再適用しない）
  const replaced = { ...incoming, lastBatch: [], batchSizeMigratedTo10: true };
  const raw = asObject(incomingRaw);
  // 旧形式など、ファイルに無いキーは今の値を残す（初期化しない）
  for (const key of ["channelIds", "seenVideoIds", "checkedChannelIds", "feedUrls",
                     "pendingFeedOrigins", "checkedWebSources", "backfillState", "batchSize", "uiHidden",
                     "lastAddedMessage", "groupTabs", "includeShorts", "updateSelection"]) {
    if (!(key in raw)) replaced[key] = current[key];
  }
  if (!("registeredChannels" in raw)) {
    replaced.registeredChannels = current.registeredChannels; // 旧記録では今の登録を残す
  }
  if (!("targetFolderIds" in raw) && !("targetFolderId" in raw)) {
    replaced.targetFolderId = current.targetFolderId;
    replaced.targetFolderName = current.targetFolderName;
    replaced.targetFolderIds = current.targetFolderIds;
    replaced.knownFolderIds = current.knownFolderIds;
  }
  return pruneSelection(replaced);
}

async function resolveBackupFolders(backup) {
  // 別プロフィールではブックマークIDが変わるため、IDが無ければパスで探し直す
  const state = normalizeStateObject(backup.state);
  // 正規化で初期値が入るため、元ファイルに無いキーは不在のまま渡し、
  // 置き換え復元で現在値を残せるようにする。
  const rawState = asObject(backup.state);
  for (const key of ["channelIds", "seenVideoIds", "checkedChannelIds", "feedUrls",
                     "pendingFeedOrigins", "checkedWebSources", "backfillState", "batchSize",
                     "uiHidden", "lastAddedMessage", "groupTabs", "includeShorts",
                     "updateSelection", "registeredChannels"]) {
    if (!(key in rawState)) delete state[key];
  }
  if (!state.targetFolderIds.length) return { state, missing: 0 };
  const tree = await chrome.bookmarks.getTree();
  const { byId, byPath } = folderPathsFromTree(tree);
  const pathByOldId = new Map(asArray(backup.targetFolders)
    .filter(f => f && typeof f === "object")
    .map(f => [f.id, f.path]));
  const resolved = [];
  let missing = 0;
  let pathResolved = false;
  for (const id of state.targetFolderIds) {
    // パスが一致するフォルダを優先する（別プロフィールでIDが衝突してもパス側に解決する）
    const path = pathByOldId.get(id);
    const found = path ? byPath.get(path) : null;
    if (found) {
      resolved.push(found);
      if (found !== id) pathResolved = true;
      continue;
    }
    if (byId.has(id)) { resolved.push(id); continue; }
    missing++;
  }
  state.targetFolderIds = [...new Set(resolved)];
  const knownValid = state.knownFolderIds.every(id => byId.has(id));
  if (pathResolved || missing || !knownValid) {
    // 別プロフィール等でパス解決した場合は、今ある全フォルダを既知として扱い、
    // 対象フォルダ配下全体へ自動で広がらないようにする
    state.knownFolderIds = [...byId.keys()];
  } else {
    state.knownFolderIds = [...new Set([
      ...state.knownFolderIds.filter(id => byId.has(id)), ...state.targetFolderIds])];
  }
  return { state, missing };
}

let pendingRestore = null;

async function onRestoreFile(file) {
  if (!loaded || busyTask) return;
  let backup = null;
  try {
    backup = normalizeBackup(JSON.parse(await file.text()));
  } catch (error) {
    backup = null;
  }
  if (!backup) {
    render("復元できませんでした: 記録ファイルとして読めません");
    return;
  }
  let resolved;
  try {
    resolved = await resolveBackupFolders(backup);
  } catch (error) {
    render(`復元できませんでした: ${error.message}`);
    return;
  }
  const { state, missing } = resolved;
  pendingRestore = { ...backup, state, missing,
    hasFolderSetting: "targetFolderIds" in asObject(backup.state)
      || "targetFolderId" in asObject(backup.state),
    // stateは正規化済みで常にキーを持つため、元ファイルにあったかを別に覚える
    hasRegisteredChannels: "registeredChannels" in asObject(backup.state),
    hasPendingFeedOrigins: "pendingFeedOrigins" in asObject(backup.state) };
  const when = backup.exportedAt
    ? new Date(backup.exportedAt).toLocaleString(window.I18N?.locale() || "ja-JP") : "不明";
  // 件数は正規化後（Shorts・重複・確認済みとの重複を除いた後）で出す
  $("restoreSummary").innerHTML =
    `書き出し日時: ${escapeHtml(when)}<br>` +
    `未確認 ${state.queue.length}件／確認済み ${state.processed.length}件` +
    `／既知記録 ${state.seenVideoIds.length}件` +
    `／対象フォルダ ${state.targetFolderIds.length}件` +
    `／登録チャンネル ${state.registeredChannels.length}件` +
    (missing ? `<br>見つからなかった対象フォルダが${missing}件あります（その分は復元されません）` : "") +
    (backup.legacy ? "<br>旧形式のファイルのため、未確認と確認済みだけを復元します" : "");
  const mergeRadio = document.querySelector('input[name="restoreMode"][value="merge"]');
  if (mergeRadio) mergeRadio.checked = true; // 開くたび統合選択へ戻す
  if (!$("restoreDialog").open) $("restoreDialog").showModal();
}

async function applyRestore() {
  if (!pendingRestore) return;
  if (!acquireBusy("restore")) {
    $("restoreSummary").innerHTML += "<br>他の作業が終わってから、もう一度「復元する」を押してください";
    return;
  }
  try {
    const mode = document.querySelector('input[name="restoreMode"]:checked')?.value || "merge";
    const current = await chrome.storage.local.get(BACKUP_KEYS);
    const next = mode === "replace"
      ? replaceBackupState(current, pendingRestore.state)
      : mergeBackupState(current, pendingRestore.state);
    if (mode === "replace" &&
        (!pendingRestore.hasFolderSetting || !pendingRestore.hasRegisteredChannels ||
         !pendingRestore.hasPendingFeedOrigins)) {
      // 旧形式（対象フォルダ設定・登録チャンネルなし）は今の設定を残す
      const cur = normalizeStateObject(current);
      if (!pendingRestore.hasFolderSetting) {
        next.targetFolderId = cur.targetFolderId;
        next.targetFolderName = cur.targetFolderName;
        next.targetFolderIds = cur.targetFolderIds;
        next.knownFolderIds = cur.knownFolderIds;
      }
      if (!pendingRestore.hasRegisteredChannels) {
        next.registeredChannels = cur.registeredChannels;
      }
      if (!pendingRestore.hasPendingFeedOrigins) {
        next.pendingFeedOrigins = cur.pendingFeedOrigins;
      }
    }
    // 保存前に必ず同じ正規化を通す
    await chrome.storage.local.set(normalizeStateObject(next));
    pendingRestore = null;
    $("restoreDialog").close();
    await load();
    render(mode === "replace" ? "記録を置き換えて復元しました" : "記録を統合して復元しました");
  } finally {
    releaseBusy("restore");
  }
}

function applyUiVisibility() {
  document.body.classList.toggle("ui-hidden", uiHidden);
  $("toggleUi").textContent = uiHidden ? "UIを表示" : "UIを隠す";
}
async function toggleUi() {
  if (!loaded) return;
  uiHidden = !uiHidden;
  applyUiVisibility();
  await savePartial({ uiHidden });
}
$("toggleUi").addEventListener("click", toggleUi);
document.addEventListener("keydown", e => {
  if (e.metaKey || e.ctrlKey || e.altKey || e.repeat || e.isComposing) return;
  if ((e.key || "").toLowerCase() !== "h") return;
  const el = document.activeElement;
  const tag = el?.tagName || "";
  const type = (el?.type || "").toLowerCase();
  // テキスト入力・セレクト・テキストエリア・contentEditable・ダイアログ表示中は無効。
  // チェックボックス／ラジオ／ボタンにフォーカスがある場合は切り替えできる。
  if (el?.isContentEditable || tag === "SELECT" || tag === "TEXTAREA") return;
  if (tag === "INPUT" && !["checkbox", "radio", "button", "submit", "reset"].includes(type)) return;
  if (document.querySelector("dialog[open]")) return;
  toggleUi().catch(() => {});
});
$("list").addEventListener("change", e => {
  if (!loaded || batchRunning || busyTask) return;
  if (e.target.matches("input[type=checkbox][data-key]")) {
    const previousSelection = new Map(selectionState);
    const key = e.target.dataset.key;
    selectionState.set(key, e.target.checked);
    refreshExecuteButton();
    saveSelection(previousSelection);
  }
});
$("openBatch").addEventListener("click", openBatch);
$("undo").addEventListener("click", undo);
$("exportState").addEventListener("click", () =>
  exportState().catch(error => render(`記録を書き出せませんでした: ${error.message}`)));
$("queueSearch").addEventListener("input", e => {
  queueSearchText = e.target.value;
  render();
});
$("channelFilter").addEventListener("change", e => {
  queueChannelFilter = e.target.value;
  render();
});
$("clearFilter").addEventListener("click", () => {
  queueSearchText = "";
  queueChannelFilter = "";
  $("queueSearch").value = "";
  render();
});
$("groupTabs").addEventListener("change", async () => {
  const box = $("groupTabs");
  if (!loaded || busyTask) { box.checked = !box.checked; return; }
  try {
    await savePartial({ groupTabs: box.checked });
  } catch (error) {
    box.checked = !box.checked;
    render(`設定を保存できませんでした: ${error.message}`);
  }
});
$("includeShorts").addEventListener("change", async () => {
  if (!loaded || busyTask) { $("includeShorts").checked = includeShorts; return; }
  const previous = includeShorts;
  includeShorts = $("includeShorts").checked;
  // オフにしても既存のShortsカードは残し、バッチ実行で確認済みにするまで表示する
  render();
  try {
    await savePartial({ includeShorts });
  } catch (error) {
    includeShorts = previous;
    $("includeShorts").checked = previous;
    render(`設定を保存できませんでした: ${error.message}`);
  }
});
$("checkAll").addEventListener("click", () => {
  if (!loaded || batchRunning || busyTask) return;
  const previousSelection = new Map(selectionState);
  document.querySelectorAll("#list input[type=checkbox]").forEach(el => {
    el.checked = true;
    if (el.dataset.key) selectionState.set(el.dataset.key, true);
  });
  saveSelection(previousSelection);
  refreshExecuteButton();
});
$("uncheckAll").addEventListener("click", () => {
  if (!loaded || batchRunning || busyTask) return;
  const previousSelection = new Map(selectionState);
  document.querySelectorAll("#list input[type=checkbox]").forEach(el => {
    el.checked = false;
    if (el.dataset.key) selectionState.set(el.dataset.key, false);
  });
  saveSelection(previousSelection);
  refreshExecuteButton();
});
for (const button of document.querySelectorAll("[data-batch-size]")) {
  button.addEventListener("click", async () => {
    if (!loaded || batchRunning || busyTask) return;
    const previous = batchSize;
    batchSize = Number(button.dataset.batchSize);
    render();
    try {
      await savePartial({ batchSize });
    } catch (error) {
      batchSize = previous;
      render(`設定を保存できませんでした: ${error.message}`);
    }
  });
}
$("restoreState").addEventListener("click", () => {
  if (loaded && !busyTask) $("restoreFile").click();
});
$("restoreFile").addEventListener("change", async e => {
  const file = e.target.files[0];
  e.target.value = "";
  if (file) await onRestoreFile(file);
});
$("restoreCancel").addEventListener("click", () => { pendingRestore = null; $("restoreDialog").close(); });
// ---- 登録チャンネルCSV（Google Takeout）取り込み ----
function parseCsvRows(text) {
  const rows = []; let row = [], field = "", inQuotes = false;
  const src = String(text || "").replace(/^\uFEFF/, "");
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inQuotes) {
      if (c === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += c;
    } else if (c === '"' && field === "") inQuotes = true; // 引用符はフィールド先頭のときだけ（タイトル途中の " で後続行を失わない）
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some(cell => cell.trim())) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some(cell => cell.trim())) rows.push(row);
  return rows;
}
function parseSubscriptionsCsv(text) {
  const rows = parseCsvRows(text);
  if (!rows.length) return [];
  const header = rows[0].map(h => h.trim().toLowerCase());
  const findCol = names => header.findIndex(h => names.some(n => h.includes(n)));
  let idCol = findCol(["channel id", "チャンネルid", "チャンネル id"]);
  let urlCol = findCol(["channel url", "チャンネルurl", "チャンネル url", "url"]);
  let titleCol = findCol(["channel title", "チャンネル名", "チャンネルタイトル", "title", "名前"]);
  const hasHeader = idCol >= 0 || urlCol >= 0 || titleCol >= 0;
  if (!hasHeader) { idCol = 0; urlCol = 1; titleCol = 2; }
  const out = [];
  for (const row of rows.slice(hasHeader ? 1 : 0)) {
    const idText = (idCol >= 0 ? row[idCol] : "") || "";
    const urlText = (urlCol >= 0 ? row[urlCol] : "") || "";
    const m = `${idText} ${urlText}`.match(/UC[A-Za-z0-9_-]{22}/);
    if (!m) continue;
    out.push({ channelId: m[0],
      title: ((titleCol >= 0 ? row[titleCol] : "") || "").trim() || m[0],
      url: urlText.trim() || `https://www.youtube.com/channel/${m[0]}` });
  }
  return normalizeRegisteredChannels(out);
}
async function importSubscriptionsCsv(file) {
  if (!acquireBusy("import")) return;
  try {
    const parsed = parseSubscriptionsCsv(await file.text());
    if (!parsed.length) {
      render("登録チャンネルCSVとして読めませんでした（チャンネルIDが見つかりません）");
      return;
    }
    const oldIds = new Set(registeredChannels.map(c => c.channelId));
    const newIds = new Set(parsed.map(c => c.channelId));
    const added = parsed.filter(c => !oldIds.has(c.channelId));
    const removed = registeredChannels.filter(c => !newIds.has(c.channelId));
    const prevRegistered = registeredChannels;
    const prevChecked = new Set(checkedChannelIds);
    registeredChannels = parsed;
    // 増えた分だけ初回扱い（過去1ヶ月分だけ未確認）にする
    for (const c of added) checkedChannelIds.delete(c.channelId);
    try {
      await save();
    } catch (error) {
      registeredChannels = prevRegistered; // 保存できなければ表示と記録を元に戻す
      checkedChannelIds = prevChecked;
      throw error;
    }
    render(`登録チャンネルを取り込みました: ${parsed.length}件（新規${added.length}件・除外${removed.length}件）。次回の新着チェックから対象になります`);
    renderBookmarkStatus();
  } finally {
    releaseBusy("import");
  }
}
function renderRegisteredChannels(busy = !loaded || Boolean(busyTask)) {
  const count = registeredChannels.length;
  const el = $("registeredChannelsCount");
  if (el) el.textContent = `登録チャンネル ${count}件`;
  const btn = $("clearSubscriptions");
  if (btn) btn.disabled = busy || count === 0;
}
$("importSubscriptions").addEventListener("click", () => {
  if (loaded && !busyTask) $("subscriptionsFile").click();
});
$("clearSubscriptions").addEventListener("click", async () => {
  if (!loaded || busyTask || !registeredChannels.length) return;
  const count = registeredChannels.length;
  if (!confirm(`登録チャンネル${count}件の巡回を解除しますか？\n次回の新着チェックから対象外になります。すでにある未確認は残ります。`)) return;
  if (!acquireBusy("import")) return;
  try {
    const prevRegistered = registeredChannels;
    registeredChannels = [];
    try {
      await save();
    } catch (error) {
      registeredChannels = prevRegistered;
      render(`登録チャンネルの巡回を解除できませんでした: ${error.message}`);
      return;
    }
    render(`登録チャンネル${count}件の巡回を解除しました`);
    renderBookmarkStatus();
  } finally {
    releaseBusy("import");
  }
});
$("subscriptionsFile").addEventListener("change", async e => {
  const file = e.target.files[0];
  e.target.value = "";
  if (file) await importSubscriptionsCsv(file).catch(error =>
    render(`登録チャンネルCSVを取り込めませんでした: ${error.message}`));
});

// ---- キーボード操作: 矢印キーでカード移動、スペースでチェック切り替え ----
document.addEventListener("keydown", e => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
  if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", " "].includes(e.key)) return;
  const el = document.activeElement;
  const tag = el?.tagName || "";
  if (el?.isContentEditable || tag === "SELECT" || tag === "TEXTAREA") return;
  if (tag === "INPUT" && el.type !== "checkbox") return;
  if (document.querySelector("dialog[open]")) return;
  const cards = [...document.querySelectorAll("#list .item")];
  if (!cards.length) return;
  const current = el?.closest?.(".item");
  if (e.key === " ") {
    // リンク・ボタン上のスペースは本来の動作に任せ、長押しの連打でも切り替えない
    if (!current || tag === "INPUT" || tag === "A" || tag === "BUTTON" ||
        e.repeat || batchRunning) return;
    const box = current.querySelector("input[type=checkbox]");
    if (!box || box.disabled) return;
    e.preventDefault();
    box.checked = !box.checked;
    box.dispatchEvent(new Event("change", { bubbles: true }));
    return;
  }
  e.preventDefault();
  if (!current || !cards.includes(current)) { cards[0].focus(); return; }
  const idx = cards.indexOf(current);
  const cols = Math.max(1, cards.filter(c => c.offsetTop === cards[0].offsetTop).length);
  let next = idx;
  if (e.key === "ArrowRight") next = Math.min(cards.length - 1, idx + 1);
  if (e.key === "ArrowLeft") next = Math.max(0, idx - 1);
  if (e.key === "ArrowDown") next = Math.min(cards.length - 1, idx + cols);
  if (e.key === "ArrowUp") next = Math.max(0, idx - cols);
  cards[next].focus();
  cards[next].scrollIntoView({ block: "nearest" });
});
$("restoreOk").addEventListener("click", () => applyRestore().catch(error => render(`復元できませんでした: ${error.message}`)));

function renderBookmarkStatus(message = "") {
  const guide = $("firstRunGuide");
  if (guide) guide.hidden =
    !(loaded && bookmarkSync && !bookmarkSync.folderFound && !registeredChannels.length);
  const el = $("bookmarkStatus");
  if (!el) return;
  if (message) { el.textContent = message; return; }
  if (!bookmarkSync) { el.textContent = "ブックマーク未同期"; updateTargetFolderSummary(); return; }
  updateTargetFolderSummary();
  if (bookmarkSync.syncError) {
    el.textContent = `ブックマーク同期に失敗しました: ${bookmarkSync.syncError}`;
    return;
  }
  if (!bookmarkSync.folderFound) {
    el.textContent = registeredChannels.length
      ? `対象フォルダは未選択です。登録チャンネル${registeredChannels.length}件が新着チェックの対象です`
      : "対象フォルダが選択されていません。「対象フォルダ」ボタンから選んでください";
    return;
  }
  const when = bookmarkSync.lastSyncedAt
    ? new Date(bookmarkSync.lastSyncedAt).toLocaleString(window.I18N?.locale() || "ja-JP") : "";
  el.textContent =
    `対象「${bookmarkSync.folderName}」同期済み: YouTube ${bookmarkSync.youtubeTotal}件・Web ${bookmarkSync.webTotal || 0}件` +
    (bookmarkSync.addedCount ? `／追加 ${bookmarkSync.addedCount}件` : "") +
    (bookmarkSync.removedCount ? `／削除 ${bookmarkSync.removedCount}件` : "") +
    (when ? `／${when}` : "");
}

async function syncBookmarksFromFolder(reason = "manual") {
  const { sources, summary } = await BookmarkSync.syncBookmarks(reason);
  bookmarkSources = sources;
  bookmarkSync = summary;
  if (loaded && prunePendingFeedOrigins(sources)) {
    savePartial({ pendingFeedOrigins }).catch(error => console.error(error));
  }
  renderBookmarkStatus();
  return summary;
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let index = 0;
  async function worker() {
    while (index < items.length) {
      const i = index++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function channelIdFromUrl(url) {
  const match = new URL(url).pathname.match(/^\/channel\/(UC[A-Za-z0-9_-]{22})/);
  return match ? match[1] : null;
}

async function resolveChannelId(source) {
  const direct = channelIdFromUrl(source.url);
  if (direct) return direct;
  if (channelIds[source.url]) return channelIds[source.url];
  const parsed = new URL(source.url);
  const channelUrl = `${parsed.origin}${parsed.pathname.replace(/\/videos\/?$/, "")}`;
  const response = await fetchAbortable(channelUrl, { credentials: "omit" }, { timeoutMs: 30000 });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const html = await response.text();
  const patterns = [
    /"externalId"\s*:\s*"(UC[A-Za-z0-9_-]{22})"/,
    /feeds\/videos\.xml\?channel_id=(UC[A-Za-z0-9_-]{22})/,
    /"channelId"\s*:\s*"(UC[A-Za-z0-9_-]{22})"/
  ];
  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match) {
      channelIds[source.url] = match[1];
      return match[1];
    }
  }
  throw new Error("チャンネルIDを特定できませんでした");
}

function parseRss(xmlText) {
  const doc = new DOMParser().parseFromString(xmlText, "text/xml");
  if (doc.querySelector("parsererror") || doc.documentElement?.localName !== "feed") {
    throw new Error("RSSの解析に失敗しました");
  }
  const videos = [];
  for (const entry of doc.querySelectorAll("entry")) {
    const childText = name => {
      for (const child of entry.children) {
        if (child.localName === name) return child.textContent || "";
      }
      return "";
    };
    const videoId = childText("videoId");
    if (!videoId) continue;
    let link = `https://www.youtube.com/watch?v=${videoId}`;
    let thumbnail = "";
    for (const el of entry.getElementsByTagName("*")) {
      if (el.localName === "link" && el.getAttribute("href")) link = el.getAttribute("href");
      if (el.localName === "thumbnail" && el.getAttribute("url")) thumbnail = el.getAttribute("url");
      if (el.localName === "name" && el.parentNode?.localName === "author") {
        entry._author = el.textContent || "";
      }
    }
    videos.push({
      video_id: videoId,
      title: childText("title"),
      published: childText("published"),
      channel_title: entry._author || "",
      url: link,
      thumbnail
    });
  }
  return videos;
}

// ---------- YouTube以外のWebサイト（RSS/Atom） ----------
const IMAGE_URL_PATTERN = /\.(?:avif|bmp|gif|jpe?g|png|svg|webp)$/i;

function decodeHtmlEntities(text) {
  return String(text || "")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

// サムネイル候補を絶対URLへそろえ、プレースホルダーや画像でないURLを除く。
function normalizeThumbnailUrl(raw, baseUrl) {
  let value = decodeHtmlEntities(raw).trim().replace(/^["']|["']$/g, "").trim();
  if (!value || /\{\{|\}\}|\$\{/.test(value)) return "";
  if (/^data:image\//i.test(value)) {
    return value.length <= MAX_DATA_THUMBNAIL_LENGTH ? value : "";
  }
  if (value.startsWith("//")) value = `https:${value}`;
  try {
    const url = new URL(value, baseUrl);
    if (!["http:", "https:"].includes(url.protocol)) return "";
    return url.href;
  } catch {
    return "";
  }
}

function looksLikeImageUrl(raw, baseUrl) {
  const normalized = normalizeThumbnailUrl(raw, baseUrl);
  if (!normalized) return false;
  if (/^data:image\//i.test(normalized)) return true;
  try {
    return IMAGE_URL_PATTERN.test(new URL(normalized).pathname);
  } catch {
    return false;
  }
}

function srcsetCandidates(srcset) {
  const candidates = [];
  const tokens = String(srcset || "").trim().split(/\s+/).filter(Boolean);
  // URL内のカンマ（data URI含む）を区切りと誤認しないよう、空白区切りで読む。
  for (let i = 0; i < tokens.length; i++) {
    let url = tokens[i];
    let descriptor = "";
    if (url.endsWith(",")) {
      url = url.replace(/,+$/, "");
    } else if (/^\d+(?:\.\d+)?[wx],?$/.test(tokens[i + 1] || "")) {
      descriptor = tokens[++i].replace(/,+$/, "");
    }
    if (!url) continue;
    const width = descriptor.endsWith("w") ? Number.parseFloat(descriptor) : 0;
    const density = descriptor.endsWith("x") ? Number.parseFloat(descriptor) : 0;
    candidates.push({ url, score: width || density * 1000 });
  }
  return candidates.sort((a, b) => b.score - a.score).map(candidate => candidate.url);
}
function bodyImageCandidates(html) {
  const candidates = [];
  const imgPattern = /<img\b[^>]*>/gi;
  let match;
  while ((match = imgPattern.exec(String(html || ""))) !== null) {
    const tag = match[0];
    const attr = name => {
      const found = tag.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
      return found ? (found[1] ?? found[2] ?? found[3] ?? "") : "";
    };
    // 遅延読み込みではsrcがプレースホルダーで、実画像がdata-*側にあることがある
    candidates.push(
      attr("data-src"), attr("data-original"), attr("data-lazy-src"),
      attr("src"), ...srcsetCandidates(attr("srcset"))
    );
  }
  return candidates.filter(Boolean);
}

// 専用欄を本文画像より優先し、各段階ではXML内の出現順に有効な候補を探す。
function extractWebThumbnail(entry, source, feedUrl = "", articleUrl = "") {
  const baseUrl = articleUrl || feedUrl || source.url;
  const elements = [...entry.getElementsByTagName("*")];
  const tiers = [[], [], [], [], [], []];
  for (const el of elements) {
    const type = (el.getAttribute("type") || "").toLowerCase();
    const medium = (el.getAttribute("medium") || "").toLowerCase();
    const url = el.getAttribute("url") || "";
    if (el.localName === "thumbnail" && url) {
      tiers[0].push(url);
    } else if (el.localName === "content" && url &&
               (type.startsWith("image/") || medium === "image" ||
                (!type && !medium && looksLikeImageUrl(url, baseUrl)))) {
      tiers[1].push(url);
    } else if (el.localName === "enclosure" && url && type.startsWith("image/")) {
      tiers[2].push(url);
    } else if (el.localName === "enclosure" && url && !type &&
               looksLikeImageUrl(url, baseUrl)) {
      tiers[3].push(url);
    } else if (el.localName === "img") {
      tiers[4].push(
        el.getAttribute("data-src") || "",
        el.getAttribute("data-original") || "",
        el.getAttribute("data-lazy-src") || "",
        el.getAttribute("src") || "",
        ...srcsetCandidates(el.getAttribute("srcset") || ""),
        (el.textContent || "").trim()
      );
    }
  }
  // 専用欄・img要素で見つかれば、大きい本文HTMLは解析しない。
  for (const tier of tiers.slice(0, 5)) {
    for (const candidate of tier) {
      const thumbnail = normalizeThumbnailUrl(candidate, baseUrl);
      if (thumbnail) return thumbnail;
    }
  }
  for (const name of ["encoded", "description", "summary", "content"]) {
    for (const child of entry.children) {
      if (child.localName === name) {
        tiers[5].push(...bodyImageCandidates(child.textContent || ""));
      }
    }
  }
  for (const candidate of tiers[5]) {
    const thumbnail = normalizeThumbnailUrl(candidate, baseUrl);
    if (thumbnail) return thumbnail;
  }
  return "";
}

function parseWebFeed(xmlText, source, feedUrl = "") {
  const doc = new DOMParser().parseFromString(xmlText, "text/xml");
  if (doc.querySelector("parsererror")) throw new Error("フィードの解析に失敗しました");
  const rootName = doc.documentElement?.localName;
  if (!["rss", "feed", "RDF"].includes(rootName) && !doc.querySelector("channel")) {
    throw new Error("フィードの形式ではありません");
  }
  const feedTitle =
    doc.querySelector("channel > title")?.textContent?.trim() ||
    doc.querySelector("feed > title")?.textContent?.trim() || "";
  const entries = [...doc.querySelectorAll("item, entry")];
  if (!entries.length) return []; // 空のフィードは取得失敗ではなく空結果
  const items = entries.map(entry => {
    const childText = names => {
      for (const child of entry.children) {
        if (names.includes(child.localName)) return (child.textContent || "").trim();
      }
      return "";
    };
    let link = childText(["link"]);
    if (!link) {
      for (const el of entry.getElementsByTagName("*")) {
        if (el.localName === "link" && el.getAttribute("href")) {
          link = el.getAttribute("href");
          break;
        }
      }
    }
    if (link) {
      try { link = new URL(link, feedUrl || source.url).href; } catch { /* そのまま使う */ }
    }
    const guid = childText(["guid", "id"]) || link;
    const dateText = childText(["pubDate", "published", "updated", "date"]);
    const date = Date.parse(dateText);
    const categories = [...entry.children]
      .filter(c => c.localName === "category" || c.localName === "subject")
      .map(c => (c.textContent || c.getAttribute("term") || "").trim())
      .filter(Boolean);
    return {
      video_id: `web:${guid}`,
      title: childText(["title"]),
      published: Number.isNaN(date) ? "" : new Date(date).toISOString(),
      channel_title: feedTitle || source.title,
      url: link,
      thumbnail: extractWebThumbnail(entry, source, feedUrl, link),
      feedCategories: categories
    };
  }).filter(item => item.title && item.url);

  // カテゴリページのブックマークでサイト全体のフィードしか無い場合は、
  // フィード内のカテゴリ表記がURLのカテゴリ名と一致する記事だけに絞る。
  // 一致する記事が無ければ、カテゴリ専用フィードとみなして全件使う。
  const slugMatch = new URL(source.url).pathname.match(/\/category\/([^/]+)/i);
  if (slugMatch) {
    const slug = decodeURIComponent(slugMatch[1]).toLowerCase();
    const filtered = items.filter(item =>
      item.feedCategories.some(c => c.toLowerCase() === slug));
    if (filtered.length) return filtered;
  }
  return items;
}

async function unpermittedFeedOrigin(url, source) {
  try {
    const candidate = new URL(url);
    const sourceUrl = new URL(source.url);
    if (candidate.origin === sourceUrl.origin) return "";
    const pattern = `${candidate.origin}/*`;
    const granted = await chrome.permissions.contains({ origins: [pattern] });
    return granted ? "" : pattern;
  } catch {
    return "";
  }
}

async function fetchWebFeed(source) {
  const candidates = [];
  const triedUrls = new Set();
  const addCandidate = (url, kind = "guessed") => {
    if (url && !triedUrls.has(url) && !candidates.some(c => c.url === url)) {
      candidates.push({ url, kind });
    }
  };
  const permissionOrigins = new Set();
  const rememberPermissionOrigin = async (url, error) => {
    if (!error || error.isAbort || error.name !== "TypeError") return;
    const pattern = await unpermittedFeedOrigin(url, source);
    if (pattern) permissionOrigins.add(pattern);
  };
  const succeed = items => {
    delete pendingFeedOrigins[source.url];
    return items;
  };
  if (feedUrls[source.url]) {
    try {
      const cached = feedUrls[source.url];
      triedUrls.add(cached);
      const response = await fetchAbortable(cached, { credentials: "omit" }, { timeoutMs: 30000 });
      if (response.ok) {
        const items = parseWebFeed(await readResponseTextLimited(response), source, cached);
        if (items.length) return succeed(items);
      }
    } catch (error) {
      if (error.isAbort) throw error;
      await rememberPermissionOrigin(feedUrls[source.url], error);
    }
  }
  const explorationDeadline = Date.now() + 45000;
  const remainingMs = () => explorationDeadline - Date.now();
  const parsed = new URL(source.url);
  const basePath = parsed.pathname.replace(/\/?$/, "/");
  addCandidate(`${parsed.origin}${basePath}feed/`);
  addCandidate(`${parsed.origin}${basePath}feed`);
  try {
    const timeoutMs = Math.min(15000, remainingMs());
    if (timeoutMs > 0) {
      const pageResponse = await fetchAbortable(source.url, { credentials: "omit" }, { timeoutMs });
      if (pageResponse.ok) {
        const doc = new DOMParser().parseFromString(
          await readResponseTextLimited(pageResponse), "text/html");
        for (const link of doc.querySelectorAll('link[rel~="alternate"]')) {
          const type = (link.getAttribute("type") || "").toLowerCase();
          const href = link.getAttribute("href");
          if (!href || !(type.includes("rss") || type.includes("atom"))) continue;
          try { addCandidate(new URL(href, source.url).href, "alternate"); }
          catch { /* 不正なhrefだけ飛ばし、残りの候補収集を続ける */ }
        }
      }
    }
  } catch (error) {
    if (error.isAbort) throw error;
  }
  addCandidate(`${parsed.origin}/feed/`);
  addCandidate(`${parsed.origin}/feed/index.xml`);
  addCandidate(`${parsed.origin}/feed`);
  addCandidate(`${parsed.origin}${parsed.pathname}?feed=rss2`);
  addCandidate(`${parsed.origin}/rss.xml`);
  addCandidate(`${parsed.origin}/rss/index`);

  let lastError = null;
  for (const candidate of candidates) {
    if (stopRequested) {
      const error = new Error("作業を停止しました");
      error.isAbort = true;
      throw error;
    }
    const timeoutMs = Math.min(candidate.kind === "alternate" ? 15000 : 5000, remainingMs());
    if (timeoutMs <= 0) {
      lastError = new Error("取得がタイムアウトしました");
      break;
    }
    try {
      const response = await fetchAbortable(
        candidate.url, { credentials: "omit" }, { timeoutMs });
      if (!response.ok) { lastError = new Error(`HTTP ${response.status}`); continue; }
      const items = parseWebFeed(
        await readResponseTextLimited(response), source, candidate.url);
      if (!items.length) {
        lastError = new Error("フィードが空でした");
        continue;
      }
      feedUrls[source.url] = candidate.url;
      return succeed(items);
    } catch (error) {
      if (error.isAbort) throw error;
      await rememberPermissionOrigin(candidate.url, error);
      lastError = error;
    }
  }
  if (permissionOrigins.size) {
    pendingFeedOrigins[source.url] = [...permissionOrigins];
    throw new Error("フィードの取得に失敗しました（「対象サイトへのアクセスを許可」を押してから再チェックしてください）");
  }
  throw new Error(`RSSフィードが見つかりませんでした${lastError ? `（${lastError.message}）` : ""}`);
}
// pending: queue追加と保存が成功するまで既知化を確定しないための受け皿
async function checkWebSources(webSources, newVideos, errors, warnings, cutoff, pending) {
  if (!webSources.length) return;
  const permitted = [];
  for (const source of webSources) {
    if (stopRequested) return;
    try {
      const origin = `${new URL(source.url).origin}/*`;
      const ok = await chrome.permissions.contains({ origins: [origin] });
      if (ok) permitted.push(source);
      else errors.push(`${source.title}: Webサイトへのアクセスが未許可です（「対象サイトへのアクセスを許可」を押してください）`);
    } catch (error) {
      errors.push(`${source.title}: アクセス許可を確認できませんでした（${error.message}）`);
    }
  }
  const queueByKey = new Map(queue.map(item => [keyOf(item), item]));
  let done = 0;
  await mapLimit(permitted, 3, async source => {
    if (stopRequested) return;
    try {
      const items = await fetchWebFeed(source);
      const latest = Math.max(...items.map(item => Date.parse(item.published) || 0));
      if (latest > 0 && latest < Date.now() - 90 * 24 * 60 * 60 * 1000) {
        const date = new Date(latest);
        warnings.push(
          `${source.title}: 最新記事が90日以上前のフィードです（最新記事は${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日）`);
      }
      const isNewSource = !checkedWebSources.has(source.url) && !pending.checkedWeb.has(source.url);
      for (const item of items) {
        const alreadySeen = seenVideoIds.has(item.video_id) || pending.seen.has(item.video_id);
        pending.seen.add(item.video_id);
        if (alreadySeen) {
          const existing = queueByKey.get(item.video_id);
          const existingThumbnail = String(existing?.thumbnail || "").trim();
          const existingUsable = /^(?:https?:\/\/|data:image\/)/i.test(existingThumbnail) &&
            Boolean(normalizeThumbnailUrl(existingThumbnail, existing.url || source.url));
          if (existing && item.thumbnail && !existingUsable) {
            pending.thumbnailUpdates.set(item.video_id, item.thumbnail);
          }
          continue;
        }
        if (isNewSource && Date.parse(item.published) < cutoff) continue;
        const { feedCategories, ...rest } = item;
        newVideos.push({
          ...rest,
          channel_id: `web:${source.url}`,
          categories: [source.category],
          bookmark_titles: [source.title],
          source_type: "web",
          status: "new",
          found_at: new Date().toISOString()
        });
      }
      pending.checkedWeb.add(source.url);
    } catch (error) {
      if (!error.isAbort) errors.push(`${source.title}: ${error.message}`);
    } finally {
      done++;
      renderBookmarkStatus(`Webサイトの新着チェック中… ${done} / ${permitted.length} サイト`);
    }
  });
}

async function installInnertubePlayerRule() {
  if (!chrome.declarativeNetRequest?.updateDynamicRules) return;
  try {
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: [9101],
      addRules: [{
        id: 9101, priority: 1,
        action: { type: "modifyHeaders", requestHeaders: [
          { header: "origin", operation: "remove" },
          { header: "referer", operation: "remove" },
          { header: "sec-fetch-dest", operation: "remove" },
          { header: "sec-fetch-mode", operation: "remove" },
          { header: "sec-fetch-site", operation: "remove" },
          { header: "user-agent", operation: "set", value: "com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip" },
        ] },
        // 拡張機能自身のリクエストだけに限定する（YouTubeサイト側の再生リクエストに
        // Android用UA等を付けない。旧版の無限定ルールもこの上書きで置き換わる）
        condition: { urlFilter: "||youtube.com/youtubei/v1/player", resourceTypes: ["xmlhttprequest"],
                     initiatorDomains: [chrome.runtime.id] },
      }],
    });
  } catch {}
}
// InnerTube player応答を取得する共通処理。HTTP失敗時はnull。
async function fetchPlayerData(videoId) {
  const response = await fetchAbortable(
    "https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
      method: "POST", credentials: "omit",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        context: { client: { clientName: "ANDROID", clientVersion: "20.10.38", hl: "ja", gl: "JP", androidSdkVersion: 34 } },
        videoId,
      }),
    }, { timeoutMs: 30000 });
  if (!response.ok) return null;
  return response.json();
}

// InnerTube player経路で動画の長さ（秒）だけを取得する。失敗時は0。
async function fetchVideoLengthSeconds(videoId) {
  const data = await fetchPlayerData(videoId);
  const sec = Number(data?.videoDetails?.lengthSeconds);
  return Number.isFinite(sec) && sec > 0 ? sec : 0;
}

function formatCheckErrorCount(errors) {
  const unique = [...new Set(errors)];
  if (!unique.length) return "";
  return `／取得に失敗した対象が${unique.length}件あります（次回チェックで再取得します）`;
}

function formatCheckErrorDetail(errors) {
  const unique = [...new Set(errors)];
  if (!unique.length) return "";
  const shown = unique.slice(0, 3).join("、");
  const rest = unique.length > 3 ? `、ほか${unique.length - 3}件` : "";
  return `取得失敗の詳細: ${shown}${rest}`;
}

function formatCheckWarningDetail(warnings) {
  const unique = [...new Set(warnings)];
  if (!unique.length) return "";
  const shown = unique.slice(0, 3).join("、");
  const rest = unique.length > 3 ? `、ほか${unique.length - 3}件` : "";
  return `最新記事が90日以上前のフィード: ${shown}${rest}`;
}

function renderCheckErrors(errors, warnings = []) {
  const el = $("checkErrors");
  if (!el) return;
  const detail = [formatCheckErrorDetail(errors), formatCheckWarningDetail(warnings)]
    .filter(Boolean).join("\n");
  el.textContent = detail;
  el.hidden = !detail;
}

async function checkUpdates() {
  if (!acquireBusy("check")) return;
  currentAbortScope = "check";
  stopRequested = false;
  renderCheckErrors([]);
  $("stopWork").disabled = false;
  $("resumeWork").disabled = false;
  // 既知化はqueue追加と保存が成功してから確定する（失敗時は巻き戻す）
  const pending = { seen: new Set(), checkedChannels: new Set(), checkedWeb: new Set(), thumbnailUpdates: new Map() };
  const queueBefore = queue;
  const seenBefore = new Set(seenVideoIds);
  const checkedChannelsBefore = new Set(checkedChannelIds);
  const checkedWebBefore = new Set(checkedWebSources);
  const channelIdsBefore = { ...channelIds };
  const feedUrlsBefore = { ...feedUrls };
  const pendingFeedOriginsBefore = structuredClone(pendingFeedOrigins);
  const lastAddedBefore = lastAddedMessage;
  let applied = false;
  try {
    await syncBookmarksFromFolder("before-check");
    const sources = [
      ...bookmarkSources.filter(src => src.type !== "non_youtube" && src.type !== "invalid"),
      // 登録チャンネルCSV由来（分類は「登録チャンネル」。重複はチャンネル単位で1回だけ取得）
      ...registeredChannels.map(c => ({
        title: c.title, url: c.url, category: "登録チャンネル", type: "youtube",
      })),
    ];
    const webSources = bookmarkSources.filter(src => src.type === "non_youtube");
    if (!sources.length && !webSources.length) {
      renderBookmarkStatus("対象のブックマークがありません");
      render("対象のブックマークがありません");
      return;
    }
    for (const v of [...queue, ...processed]) if (v.video_id) pending.seen.add(v.video_id);

    renderBookmarkStatus(`チャンネルIDを確認中…（${sources.length}件）`);
    const errors = [];
    const warnings = [];
    const resolved = await mapLimit(sources, 6, async source => {
      if (stopRequested) return null;
      try {
        return { source, channelId: await resolveChannelId(source) };
      } catch (error) {
        if (!error.isAbort) errors.push(`${source.title}: ${error.message}`);
        return null;
      }
    });

    // 同じチャンネルが複数カテゴリにあっても1回だけ取得する
    const byChannel = new Map();
    for (const item of resolved.filter(Boolean)) {
      if (!byChannel.has(item.channelId)) byChannel.set(item.channelId, []);
      byChannel.get(item.channelId).push(item.source);
    }

    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
    const newVideos = [];
    let done = 0;
    await mapLimit([...byChannel.entries()], 6, async ([channelId, channelSources]) => {
      if (stopRequested) return;
      try {
        const response = await fetchAbortable(
          `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`,
          { credentials: "omit" },
          { timeoutMs: 30000 }
        );
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const videos = parseRss(await response.text());
        const isNewChannel = !checkedChannelIds.has(channelId) && !pending.checkedChannels.has(channelId);
        for (const video of videos) {
          // Shorts除外中は既知化しない（オンにした次のチェックで拾えるように）
          if (!includeShorts && isShort(video)) continue;
          const alreadySeen = seenVideoIds.has(video.video_id) || pending.seen.has(video.video_id);
          pending.seen.add(video.video_id);
          if (alreadySeen) continue;
          // 初めてチェックするチャンネルは過去30日分だけを未確認にする
          if (isNewChannel && Date.parse(video.published) < cutoff) continue;
          newVideos.push({
            ...video,
            channel_id: channelId,
            categories: [channelSources[0].category],
            bookmark_titles: [...new Set(channelSources.map(src => src.title))].sort(),
            status: "new",
            found_at: new Date().toISOString()
          });
        }
        pending.checkedChannels.add(channelId);
      } catch (error) {
        if (!error.isAbort) errors.push(`${channelSources[0].title}: ${error.message}`);
      } finally {
        done++;
        renderBookmarkStatus(`新着チェック中… ${done} / ${byChannel.size} チャンネル`);
      }
    });

    if (!stopRequested) await checkWebSources(webSources, newVideos, errors, warnings, cutoff, pending);
    // 新規追加分（YouTubeのみ）の動画の長さを取得する。失敗しても空欄のまま進める
    if (!stopRequested) {
      const ytNew = newVideos.filter(v => isYouTubeVideo(v) && !v.lengthSeconds);
      if (ytNew.length) {
        await installInnertubePlayerRule();
        let lengthDone = 0;
        renderBookmarkStatus(`動画の長さを取得中… 0 / ${ytNew.length}件`);
        await mapLimit(ytNew, 6, async v => {
          if (stopRequested) return; // 作業停止後は残りを取得しない
          const sec = await fetchVideoLengthSeconds(v.video_id).catch(() => 0);
          if (sec > 0) v.lengthSeconds = sec;
          lengthDone++;
          renderBookmarkStatus(`動画の長さを取得中… ${lengthDone} / ${ytNew.length}件`);
        });
      }
    }
    // 既存queueとの重複は除いて追加する
    const knownKeys = new Set([...queue, ...processed].map(keyOf));
    const additions = newVideos.filter(v => !knownKeys.has(keyOf(v)));
    const queueWithThumbnails = pending.thumbnailUpdates.size
      ? queue.map(item => pending.thumbnailUpdates.has(keyOf(item))
          ? { ...item, thumbnail: pending.thumbnailUpdates.get(keyOf(item)) }
          : item)
      : queue;
    queue = sortQueue([...queueWithThumbnails, ...additions]);
    for (const id of pending.seen) seenVideoIds.add(id);
    for (const id of pending.checkedChannels) checkedChannelIds.add(id);
    for (const url of pending.checkedWeb) checkedWebSources.add(url);
    applied = true;
    lastAddedMessage = normalizeLastAddedMessage(
      `新着チェック済：${additions.length}件を追加しました`);
    await save();
    const summaryText =
      (stopRequested ? `作業を停止しました: ${additions.length}件追加` : `新着チェック済: ${additions.length}件追加`) +
      formatCheckErrorCount(errors);
    statusMessage = summaryText;
    render();
    renderBookmarkStatus(summaryText);
    renderCheckErrors(errors, warnings);
  } catch (error) {
    console.error(error);
    if (applied) {
      // 保存に失敗したら既知化とqueue追加を巻き戻す（次回また拾えるように）
      queue = queueBefore;
      seenVideoIds = seenBefore;
      checkedChannelIds = checkedChannelsBefore;
      checkedWebSources = checkedWebBefore;
      channelIds = channelIdsBefore;
      feedUrls = feedUrlsBefore;
      pendingFeedOrigins = pendingFeedOriginsBefore;
      lastAddedMessage = lastAddedBefore;
    }
    render(`新着チェックに失敗しました: ${error.message}`);
    renderBookmarkStatus(`新着チェックに失敗しました: ${error.message}`);
  } finally {
    $("stopWork").disabled = true;
    $("resumeWork").disabled = true;
    releaseBusy("check");
  }
}

function updateTargetFolderSummary() {
  const el = $("targetFolderSummary");
  if (!el) return;
  if (!bookmarkSync) { el.textContent = "読み込み中…"; return; }
  el.textContent = bookmarkSync.folderFound
    ? `対象: ${bookmarkSync.folderName}`
    : "対象フォルダが選択されていません";
}

// ---------- 対象フォルダ選択ダイアログ ----------
let folderDialogRoots = [];
let folderDialogDraft = new Set();
let folderDialogStaleIds = [];
const folderDialogExpanded = new Set();
const folderNodeById = new Map();
const folderParentById = new Map();

function indexFolderTree(roots) {
  folderNodeById.clear();
  folderParentById.clear();
  const walk = (node, parentId) => {
    folderNodeById.set(node.id, node);
    folderParentById.set(node.id, parentId);
    for (const child of node.children) walk(child, node.id);
  };
  for (const root of roots) walk(root, null);
}

function folderSubtreeIds(node) {
  return BookmarkSync.subtreeIds(node);
}

// checked: 自分と配下すべて対象 / partial: 一部だけ対象 / unchecked: 対象なし
function folderCheckState(node) {
  const ids = folderSubtreeIds(node);
  const count = ids.filter(id => folderDialogDraft.has(id)).length;
  if (count === 0) return "unchecked";
  if (count === ids.length) return "checked";
  return "partial";
}

function renderFolderTree() {
  const query = $("folderSearch").value.trim().toLowerCase();
  const matches = node =>
    !query || node.title.toLowerCase().includes(query) || node.children.some(matches);
  const renderNode = (node, isRoot) => {
    if (!matches(node)) return "";
    const state = folderCheckState(node);
    const expanded = query ? true : folderDialogExpanded.has(node.id);
    const children = node.children.map(child => renderNode(child, false)).join("");
    return `<div class="folder-node${isRoot ? " root" : ""}">
      <div class="folder-row">
        ${node.children.length
          ? `<button type="button" class="folder-toggle" data-toggle="${escapeHtml(node.id)}" aria-label="開閉">${expanded ? "▼" : "▶"}</button>`
          : '<span class="folder-toggle"></span>'}
        <input type="checkbox" data-folder="${escapeHtml(node.id)}" ${state === "checked" ? "checked" : ""} data-state="${state}">
        <span class="folder-name" data-name="${escapeHtml(node.id)}">${escapeHtml(node.title)}</span>
      </div>
      <div class="folder-children" ${expanded ? "" : "hidden"}>${children}</div>
    </div>`;
  };
  $("folderTree").innerHTML =
    folderDialogRoots.map(root => renderNode(root, true)).join("") ||
    '<div class="muted">該当するフォルダがありません</div>';
  for (const box of document.querySelectorAll("#folderTree input[data-folder]")) {
    box.indeterminate = box.dataset.state === "partial";
  }
}

async function openFolderDialog() {
  if ($("folderDialog").open || !acquireBusy("sync")) return;
  try {
    const { roots, checkedIds } = await BookmarkSync.getFolderSelection();
    folderDialogRoots = roots;
    indexFolderTree(roots);
    folderDialogDraft = new Set(checkedIds.filter(id => folderNodeById.has(id)));
    // 消えたフォルダのIDは、決定時にも保持しておく（同名で作り直した場合の復旧用）
    folderDialogStaleIds = checkedIds.filter(id => !folderNodeById.has(id));
    folderDialogExpanded.clear();
    for (const root of roots) folderDialogExpanded.add(root.id);
    // 対象フォルダが見えるよう、祖先を開いておく
    for (const id of folderDialogDraft) {
      let parent = folderParentById.get(id);
      while (parent) {
        folderDialogExpanded.add(parent);
        parent = folderParentById.get(parent);
      }
    }
    $("folderSearch").value = "";
    $("folderDialogError").textContent = "";
    renderFolderTree();
    if (!$("folderDialog").open) $("folderDialog").showModal();
  } finally {
    releaseBusy("sync");
  }
}

$("openFolderDialog").addEventListener("click", () =>
  openFolderDialog().catch(error => renderBookmarkStatus(`対象フォルダを開けませんでした: ${error.message}`)));
$("firstRunFolderButton").addEventListener("click", () =>
  openFolderDialog().catch(error => renderBookmarkStatus(`対象フォルダを開けませんでした: ${error.message}`)));
$("folderSearch").addEventListener("input", renderFolderTree);
$("folderTree").addEventListener("click", e => {
  const toggle = e.target.closest("[data-toggle]");
  if (toggle) {
    const id = toggle.dataset.toggle;
    if (folderDialogExpanded.has(id)) folderDialogExpanded.delete(id);
    else folderDialogExpanded.add(id);
    renderFolderTree();
    return;
  }
  const name = e.target.closest("[data-name]");
  if (name) {
    const box = document.querySelector(`#folderTree input[data-folder="${CSS.escape(name.dataset.name)}"]`);
    if (box) { box.checked = !box.checked; box.dispatchEvent(new Event("change", { bubbles: true })); }
  }
});
$("folderTree").addEventListener("change", e => {
  const box = e.target.closest("input[data-folder]");
  if (!box) return;
  const node = folderNodeById.get(box.dataset.folder);
  if (!node) return;
  if (folderCheckState(node) === "checked") {
    for (const id of folderSubtreeIds(node)) folderDialogDraft.delete(id);
  } else {
    for (const id of folderSubtreeIds(node)) folderDialogDraft.add(id);
    // 子フォルダがすべて対象になった親は、親自体も対象にする
    let parentId = folderParentById.get(node.id);
    while (parentId) {
      const parent = folderNodeById.get(parentId);
      const childFolders = parent.children;
      if (childFolders.length && childFolders.every(child => folderCheckState(child) === "checked")) {
        folderDialogDraft.add(parentId);
      }
      parentId = folderParentById.get(parentId);
    }
  }
  renderFolderTree();
});
$("folderDialogCancel").addEventListener("click", () => $("folderDialog").close());
$("folderDialogOk").addEventListener("click", async () => {
  if (!acquireBusy("sync")) return;
  let summary;
  try {
    ({ summary } = await BookmarkSync.setTargetFolders(
      [...folderDialogDraft, ...folderDialogStaleIds]
    ));
  } catch (error) {
    console.error(error);
    $("folderDialogError").textContent = `対象フォルダを決定できませんでした: ${error.message}`;
    renderBookmarkStatus(`対象フォルダを決定できませんでした: ${error.message}`);
    return; // ダイアログは閉じず、選び直せるようにする
  } finally {
    releaseBusy("sync");
  }
  bookmarkSync = summary;
  $("folderDialog").close();
  renderBookmarkStatus();
  render(summary.folderFound
    ? `対象フォルダを変更しました（${summary.folderName}／YouTube ${summary.youtubeTotal}件・Web ${summary.webTotal || 0}件）`
    : "対象フォルダをすべて外しました（すでにある未確認は残ります）");
});

$("syncBookmarks").addEventListener("click", async () => {
  if (!acquireBusy("sync")) return;
  let summary;
  try {
    summary = await syncBookmarksFromFolder("manual");
  } catch (error) {
    renderBookmarkStatus(`ブックマーク同期に失敗しました: ${error.message}`);
    render(`ブックマーク同期に失敗しました: ${error.message}`);
    return;
  } finally {
    releaseBusy("sync");
  }
  render(summary.folderFound
    ? `ブックマークを同期しました（YouTube ${summary.youtubeTotal}件）`
    : "対象フォルダが選択されていません");
});
$("checkUpdates").addEventListener("click", checkUpdates);
$("checkUpdatesTop").addEventListener("click", checkUpdates);
$("allowWebAccess").addEventListener("click", async () => {
  if (!acquireBusy("sync")) return;
  try {
    const currentWebUrls = new Set(bookmarkSources
      .filter(src => src.type === "non_youtube")
      .map(src => src.url));
    const origins = [...new Set([
      ...bookmarkSources
        .filter(src => src.type === "non_youtube")
        .map(src => { try { return `${new URL(src.url).origin}/*`; } catch { return null; } })
        .filter(Boolean),
      // 前回チェックで別オリジンのフィードが読めなかった分もまとめて許可する
      ...Object.entries(pendingFeedOrigins)
        .filter(([sourceUrl]) => currentWebUrls.has(sourceUrl))
        .flatMap(([, patterns]) => patterns)
    ])];
    if (!origins.length) {
      renderBookmarkStatus("対象のWebサイトがありません。先にブックマークを同期してください");
      return;
    }
    let granted = false;
    try {
      granted = await chrome.permissions.request({ origins });
    } catch (error) {
      renderBookmarkStatus(`アクセス許可を要求できませんでした: ${error.message}`);
      return;
    }
    if (granted) {
      const pendingBefore = structuredClone(pendingFeedOrigins);
      prunePendingFeedOrigins();
      const grantedOrigins = new Set(origins);
      for (const [sourceUrl, patterns] of Object.entries(pendingFeedOrigins)) {
        const remaining = patterns.filter(pattern => !grantedOrigins.has(pattern));
        if (remaining.length) pendingFeedOrigins[sourceUrl] = remaining;
        else delete pendingFeedOrigins[sourceUrl];
      }
      try {
        await savePartial({ pendingFeedOrigins });
      } catch (error) {
        pendingFeedOrigins = pendingBefore;
        renderBookmarkStatus(
          `アクセス許可は完了しましたが、記録を保存できませんでした: ${error.message}`);
        return;
      }
    }
    renderBookmarkStatus(granted
      ? `アクセス許可しました（${origins.length}サイト）`
      : "Webサイトへのアクセスは許可されませんでした");
  } finally {
    releaseBusy("sync");
  }
});

// バックグラウンドで自動同期されたら、開いているページの表示も更新する
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.bookmarkSources) {
    bookmarkSources = asArray(changes.bookmarkSources.newValue)
      .filter(src => src && typeof src === "object" && typeof src.url === "string");
    if (loaded) prunePendingFeedOrigins(bookmarkSources);
  }
  if (changes.bookmarkSync) {
    const value = changes.bookmarkSync.newValue;
    bookmarkSync = (value && typeof value === "object" && !Array.isArray(value)) ? value : null;
    renderBookmarkStatus();
  }
  if (!loaded) return;

  // 記録系の単独・設定系だけの変更は、未確認全体を正規化・再ソートしない。
  // メモリだけ同期し、古いタブの全保存で新しい値を上書きしないようにする。
  if (changes.feedUrls) feedUrls = normalizeStringMap(changes.feedUrls.newValue);
  if (changes.pendingFeedOrigins) {
    pendingFeedOrigins = normalizePendingFeedOrigins(changes.pendingFeedOrigins.newValue);
    prunePendingFeedOrigins();
  }
  if (changes.channelIds) channelIds = normalizeStringMap(changes.channelIds.newValue);
  if (changes.backfillState) {
    backfillState = {};
    for (const [key, value] of Object.entries(asObject(changes.backfillState.newValue))) {
      if (value && typeof value === "object" && !Array.isArray(value)) backfillState[key] = value;
    }
  }
  if (changes.checkedChannelIds) {
    checkedChannelIds = new Set(asStringArray(changes.checkedChannelIds.newValue));
  }
  if (changes.checkedWebSources) {
    checkedWebSources = new Set(asStringArray(changes.checkedWebSources.newValue));
  }
  if (changes.seenVideoIds && !busyTask) {
    seenVideoIds = new Set(asStringArray(changes.seenVideoIds.newValue));
  }

  if (changes.lastAddedMessage && !busyTask) {
    const nextAdded = normalizeLastAddedMessage(changes.lastAddedMessage.newValue);
    if (nextAdded !== lastAddedMessage) {
      lastAddedMessage = nextAdded;
      statusMessage = lastAddedMessage;
      render();
    }
  }
  if (busyTask) return;

  const lightKeys = ["feedUrls", "pendingFeedOrigins", "channelIds", "backfillState",
    "checkedChannelIds", "checkedWebSources", "seenVideoIds",
    "targetFolderId", "targetFolderName", "targetFolderIds", "knownFolderIds",
    "bookmarkSources", "bookmarkSync", "lastAddedMessage"];
  const settingKeys = ["groupTabs", "includeShorts", "uiHidden", "batchSize",
    "batchSizeMigratedTo10"];
  const changedKeys = Object.keys(changes);
  const onlyLightOrSettings = changedKeys.every(key =>
    lightKeys.includes(key) || settingKeys.includes(key) || key === "updateSelection");
  if (onlyLightOrSettings) {
    let needsRender = false;
    if (changes.groupTabs) $("groupTabs").checked = Boolean(changes.groupTabs.newValue);
    if (changes.includeShorts) {
      includeShorts = Boolean(changes.includeShorts.newValue);
      $("includeShorts").checked = includeShorts;
    }
    if (changes.uiHidden) {
      uiHidden = Boolean(changes.uiHidden.newValue);
      applyUiVisibility();
    }
    if (changes.batchSize) {
      const nextBatchSize = Number(changes.batchSize.newValue) === 20 ? 30
        : [10, 30, 50].includes(Number(changes.batchSize.newValue))
          ? Number(changes.batchSize.newValue) : 10;
      if (nextBatchSize !== batchSize) { batchSize = nextBatchSize; needsRender = true; }
    }
    if (changes.batchSizeMigratedTo10) {
      batchSizeMigratedTo10 = Boolean(changes.batchSizeMigratedTo10.newValue);
    }
    if (changes.updateSelection) {
      const queueKeys = new Set(queue.map(keyOf));
      selectionState.clear();
      for (const [key, value] of Object.entries(asObject(changes.updateSelection.newValue))) {
        if (queueKeys.has(key)) selectionState.set(key, Boolean(value));
      }
      for (const box of document.querySelectorAll("#list input[type=checkbox][data-key]")) {
        box.checked = selectionState.get(box.dataset.key) !== false;
      }
      refreshExecuteButton();
    }
    if (needsRender) render();
    return;
  }

  const recordKeys = ["queue", "processed", "lastBatch", "seenVideoIds",
    "checkedChannelIds", "checkedWebSources", "registeredChannels",
    "includeShorts", "groupTabs", "batchSize", "uiHidden", "updateSelection"];
  const changedRecordKeys = recordKeys.filter(key => changes[key]);
  if (!changedRecordKeys.length) return;
  const raw = {};
  for (const key of recordKeys) {
    if (changes[key]) raw[key] = changes[key].newValue;
  }
  const next = normalizeStateObject({
    queue, processed, lastBatch,
    seenVideoIds: [...seenVideoIds],
    checkedChannelIds: [...checkedChannelIds],
    checkedWebSources: [...checkedWebSources],
    registeredChannels, includeShorts,
    groupTabs: $("groupTabs").checked, batchSize, uiHidden,
    updateSelection: Object.fromEntries(selectionState),
    ...raw
  });
  const changed =
    JSON.stringify(next.queue) !== JSON.stringify(queue) ||
    JSON.stringify(next.processed) !== JSON.stringify(processed) ||
    JSON.stringify(next.registeredChannels) !== JSON.stringify(registeredChannels) ||
    next.includeShorts !== includeShorts || next.batchSize !== batchSize ||
    next.uiHidden !== uiHidden;
  queue = next.queue;
  processed = next.processed;
  lastBatch = next.lastBatch;
  seenVideoIds = new Set(next.seenVideoIds);
  checkedChannelIds = new Set(next.checkedChannelIds);
  checkedWebSources = new Set(next.checkedWebSources);
  registeredChannels = next.registeredChannels;
  includeShorts = next.includeShorts;
  $("includeShorts").checked = includeShorts;
  $("groupTabs").checked = next.groupTabs;
  batchSize = next.batchSize;
  uiHidden = next.uiHidden;
  applyUiVisibility();
  selectionState.clear();
  for (const [key, value] of Object.entries(next.updateSelection)) {
    selectionState.set(key, value);
  }
  if (changed) {
    render();
    renderBookmarkStatus();
  }
});
// ---------- 過去の動画を追加（さかのぼり取得） ----------
// RSSは最新15件までしか返らないため、チャンネルの動画一覧を
// InnerTube browse の継続トークンでページ送りして読む（1回約30件）。
let backfillEntries = [];
const backfillSelected = new Set();
let backfillPreviewItems = null;
let backfillPreviewMeta = null;
let backfillStopRequested = false;
let backfillRunning = false;
let backfillGeneration = 0; // 条件変更・開閉で古いプレビュー結果を捨てるための世代

async function ensureBrowseHeaderRule() {
  // 拡張機能由来のヘッダーで弾かれないよう、通常のページ遷移に近づける
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [9201],
      addRules: [{
        id: 9201,
        priority: 1,
        action: {
          type: "modifyHeaders",
          requestHeaders: [
            { header: "origin", operation: "remove" },
            { header: "referer", operation: "remove" },
            { header: "sec-fetch-dest", operation: "remove" },
            { header: "sec-fetch-mode", operation: "remove" },
            { header: "sec-fetch-site", operation: "remove" },
            { header: "sec-fetch-user", operation: "remove" }
          ]
        },
        condition: {
          urlFilter: "||youtube.com/youtubei/v1/browse",
          resourceTypes: ["xmlhttprequest"],
          initiatorDomains: [chrome.runtime.id]
        }
      }]
    });
  } catch (error) {
    console.error("header rule failed", error);
  }
}

// 「3 か月前」「2 weeks ago」等の相対表記を概算の日時へ変換する。
// 変換できない場合（配信予定など）は null。
function parseRelativeDateText(text, now = Date.now()) {
  const t = String(text || "").trim();
  if (/ライブ配信中|配信中/.test(t)) return new Date(now);
  const ja = t.match(/(\d+)\s*(秒|分|時間|日|週間|か月|ヶ月|ヵ月|年)前/);
  const en = t.match(/(\d+)\s*(second|minute|hour|day|week|month|year)s?\s+ago/i);
  const m = ja || en;
  if (!m) return null;
  const n = Number(m[1]);
  const unitMs = {
    "秒": 1000, "分": 60e3, "時間": 3600e3, "日": 86400e3, "週間": 7 * 86400e3,
    "か月": 30.44 * 86400e3, "ヶ月": 30.44 * 86400e3, "ヵ月": 30.44 * 86400e3,
    "年": 365.25 * 86400e3,
    second: 1000, minute: 60e3, hour: 3600e3, day: 86400e3, week: 7 * 86400e3,
    month: 30.44 * 86400e3, year: 365.25 * 86400e3
  }[ja ? m[2] : m[2].toLowerCase()];
  return new Date(now - n * unitMs);
}

function lockupToVideo(lockup, channelId, channelTitle, index) {
  if (!lockup || lockup.contentType !== "LOCKUP_CONTENT_TYPE_VIDEO") return null;
  const videoId = lockup.contentId;
  if (!videoId) return null;
  const meta = lockup.metadata?.lockupMetadataViewModel || {};
  const title = meta.title?.content || "";
  const parts = [];
  for (const row of meta.metadata?.contentMetadataViewModel?.metadataRows || []) {
    for (const part of row.metadataParts || []) {
      if (part.text?.content) parts.push(part.text.content);
    }
  }
  const dateText = parts.find(p => /前$|ago$|ライブ|配信/.test(p)) || "";
  const approx = parseRelativeDateText(dateText);
  if (!approx) return null; // 配信予定などは対象にしない
  // 同じ相対表記の中では一覧の並び順を保つため、秒単位でずらす
  const published = new Date(approx.getTime() - index * 1000).toISOString();
  return {
    video_id: videoId,
    title,
    published,
    channel_id: channelId,
    channel_title: channelTitle,
    url: `https://www.youtube.com/watch?v=${videoId}`,
    thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    status: "new"
  };
}

function shortsLockupToVideo(lockup, channelId, channelTitle, index) {
  if (!lockup) return null;
  const videoId = lockup.onTap?.innertubeCommand?.reelWatchEndpoint?.videoId ||
    String(lockup.entityId || "").replace(/^shorts-?shelf-?item-?/, "") || "";
  if (!/^[A-Za-z0-9_-]{6,}$/.test(videoId)) return null;
  const title = lockup.overlayMetadata?.primaryText?.content ||
    String(lockup.accessibilityText || "").replace(/,\s*[\d,.]+\s*(?:thousand|million|billion|万|億)?\s*(?:views?|回視聴).*$/i, "") || "";
  const thumb = lockup.thumbnail?.sources?.[0]?.url ||
    lockup.thumbnailViewModel?.thumbnailViewModel?.image?.sources?.[0]?.url ||
    `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  return {
    video_id: videoId,
    title,
    // Shortsタブの一覧には公開日がないため、後段で個別取得して埋める
    published: null,
    channel_id: channelId,
    channel_title: channelTitle,
    url: `https://www.youtube.com/shorts/${videoId}`,
    thumbnail: thumb,
    status: "new",
    _shortIndex: index
  };
}

function reelItemToVideo(item, channelId, channelTitle, index) {
  const videoId = item?.videoId;
  if (!videoId) return null;
  const title = item.headline?.simpleText ||
    (item.headline?.runs || []).map(r => r.text || "").join("") || "";
  return {
    video_id: videoId,
    title,
    published: null,
    channel_id: channelId,
    channel_title: channelTitle,
    url: `https://www.youtube.com/shorts/${videoId}`,
    thumbnail: item.thumbnail?.thumbnails?.[0]?.url ||
      `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    status: "new",
    _shortIndex: index
  };
}

// browse応答から動画一覧と次ページの継続トークンを取り出す
function parseBrowsePage(data, channelId, fallbackTitle, startIndex, kind = "videos") {
  let items = [];
  const tabs = data?.contents?.twoColumnBrowseResultsRenderer?.tabs || [];
  for (const tab of tabs) {
    const grid = tab?.tabRenderer?.content?.richGridRenderer?.contents;
    if (Array.isArray(grid)) { items = grid; break; }
  }
  if (!items.length) {
    for (const action of data?.onResponseReceivedActions || []) {
      const appended = action?.appendContinuationItemsAction?.continuationItems;
      if (Array.isArray(appended)) { items = appended; break; }
    }
  }
  const channelTitle =
    data?.metadata?.channelMetadataRenderer?.title || fallbackTitle || "";
  const videos = [];
  let continuation = null;
  items.forEach((item, i) => {
    const content = item?.richItemRenderer?.content || item;
    const video = kind === "shorts"
      ? (shortsLockupToVideo(content?.shortsLockupViewModel, channelId, channelTitle, startIndex + i) ||
         reelItemToVideo(content?.reelItemRenderer, channelId, channelTitle, startIndex + i))
      : lockupToVideo(content?.lockupViewModel, channelId, channelTitle, startIndex + i);
    if (video) videos.push(video);
    const token = item?.continuationItemRenderer?.continuationEndpoint
      ?.continuationCommand?.token;
    if (token) continuation = token;
  });
  return { videos, continuation, channelTitle };
}

async function fetchBrowsePage(channelId, continuation, kind = "videos") {
  const body = {
    context: { client: { clientName: "WEB", clientVersion: "2.20241201.00.00", hl: "ja", gl: "JP" } }
  };
  if (continuation) body.continuation = continuation;
  else {
    body.browseId = channelId;
    body.params = kind === "shorts"
      ? "EgZzaG9ydHPyBgUKA5oBAA==" // Shortsタブ
      : "EgZ2aWRlb3PyBgQKAjoA"; // 動画タブ
  }
  const response = await fetchAbortable(
    "https://www.youtube.com/youtubei/v1/browse?prettyPrint=false",
    {
      method: "POST",
      credentials: "omit",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    },
    { timeoutMs: 30000 }
  );
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

// Shortsの公開日は一覧にないため、player応答のmicroformatから取る。失敗時はnull。
async function fetchVideoPublishDate(videoId) {
  const data = await fetchPlayerData(videoId);
  if (!data) return null;
  const date = data?.microformat?.playerMicroformatRenderer?.publishDate ||
    data?.microformat?.playerMicroformatRenderer?.uploadDate || "";
  const ms = Date.parse(date);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

// Shorts分に公開日を埋める。取れなかった分は前後の既知日付から概算する。
async function fillShortPublishDates(shorts) {
  if (!shorts.length) return;
  await installInnertubePlayerRule();
  await mapLimit(shorts, 6, async video => {
    if (backfillStopRequested || video.published) return;
    video.published = await fetchVideoPublishDate(video.video_id).catch(() => null);
  });
  let lastKnown = null;
  for (const video of shorts) {
    if (video.published) lastKnown = Date.parse(video.published);
    else if (lastKnown !== null) video.published = new Date(lastKnown - 1000).toISOString();
  }
  let nextKnown = null;
  for (let i = shorts.length - 1; i >= 0; i--) {
    const video = shorts[i];
    if (video.published) nextKnown = Date.parse(video.published);
    else if (nextKnown !== null) video.published = new Date(nextKnown + 1000).toISOString();
  }
  const now = Date.now();
  shorts.forEach((video, i) => {
    if (!video.published) video.published = new Date(now - i * 1000).toISOString();
    delete video._shortIndex;
  });
}

// 1タブ分（動画／Shorts）を、期間の境目を過ぎるか一覧の終わりまで読む
async function fetchBackfillTab(entry, channelId, channelTitle, cutoffMs, onProgress, kind, baseCount) {
  const videos = [];
  let continuation = null;
  let fetchedAll = false;
  const maxPages = 200; // 約6000件で打ち切る安全上限
  for (let page = 0; page < maxPages; page++) {
    if (backfillStopRequested) break;
    const data = await fetchBrowsePage(channelId, continuation, kind);
    const parsed = parseBrowsePage(data, channelId, channelTitle, videos.length, kind);
    if (kind === "videos" && page === 0 && !parsed.videos.length && !parsed.continuation) {
      throw new Error("動画一覧を取得できませんでした");
    }
    if (parsed.channelTitle) channelTitle = parsed.channelTitle;
    for (const video of parsed.videos) {
      video.channel_title = channelTitle;
      video.categories = [entry.category];
      video.bookmark_titles = [entry.title];
      videos.push(video);
    }
    onProgress(baseCount + videos.length);
    continuation = parsed.continuation;
    if (!continuation) { fetchedAll = true; break; }
    if (cutoffMs !== null && parsed.videos.length) {
      if (kind === "shorts") {
        // 公開日がないため、ページ末尾の1件だけ日付を取り、境目を過ぎたら止める
        const oldest = parsed.videos[parsed.videos.length - 1];
        if (!oldest.published) {
          await installInnertubePlayerRule();
          oldest.published = await fetchVideoPublishDate(oldest.video_id).catch(() => null);
        }
        if (oldest.published && Date.parse(oldest.published) < cutoffMs) break;
      } else {
        const oldest = Date.parse(parsed.videos[parsed.videos.length - 1].published);
        // 相対表記の概算誤差を見て、境目より31日以上古くなったら止める
        if (oldest < cutoffMs - 31 * 86400e3) break;
      }
    }
    await new Promise(r => setTimeout(r, 200));
  }
  return { videos, fetchedAll, channelTitle };
}

// 1チャンネル分を、期間の境目を過ぎるか一覧の終わりまで読む
async function fetchChannelBackfill(entry, cutoffMs, onProgress) {
  const channelId = await resolveChannelId(entry.source);
  let channelTitle = entry.title;
  const main = await fetchBackfillTab(entry, channelId, channelTitle, cutoffMs, onProgress, "videos", 0);
  channelTitle = main.channelTitle;
  let videos = main.videos;
  let fetchedAll = main.fetchedAll;
  let fetchedCount = main.videos.length;
  if (includeShorts && !backfillStopRequested) {
    // Shortsタブは設定オンのときだけ読む（取得を重くしないため）
    const shortsTab = await fetchBackfillTab(
      entry, channelId, channelTitle, cutoffMs, onProgress, "shorts", fetchedCount);
    channelTitle = shortsTab.channelTitle;
    fetchedCount += shortsTab.videos.length;
    fetchedAll = fetchedAll && shortsTab.fetchedAll;
    const knownIds = new Set(videos.map(v => v.video_id));
    const shorts = shortsTab.videos.filter(v => !knownIds.has(v.video_id));
    await fillShortPublishDates(shorts);
    videos = [...videos, ...shorts]
      .sort((a, b) => Date.parse(b.published) - Date.parse(a.published));
  }
  const inPeriod = cutoffMs === null
    ? videos
    : videos.filter(v => Date.parse(v.published) >= cutoffMs);
  return { channelId, channelTitle, videos: inPeriod, fetchedCount, fetchedAll };
}

function buildBackfillEntries() {
  const byKey = new Map();
  for (const source of bookmarkSources) {
    if (source.type === "non_youtube" || source.type === "invalid") continue;
    const channelId = channelIdFromUrl(source.url) || channelIds[source.url] || null;
    const key = channelId || source.url;
    if (!byKey.has(key)) {
      byKey.set(key, { key, title: source.title, category: source.category, source, channelId });
    }
  }
  // 登録チャンネルCSV由来も対象にする（ブックマークと重なる分は1件だけ）
  for (const c of registeredChannels) {
    if (byKey.has(c.channelId)) continue;
    byKey.set(c.channelId, {
      key: c.channelId, title: c.title, category: "登録チャンネル",
      source: { title: c.title, url: c.url, category: "登録チャンネル", type: "youtube" },
      channelId: c.channelId
    });
  }
  return [...byKey.values()];
}

function renderBackfillTree() {
  const query = $("backfillSearch").value.trim().toLowerCase();
  const visible = backfillEntries.filter(e =>
    !query || e.title.toLowerCase().includes(query) || e.category.toLowerCase().includes(query));
  const groups = new Map();
  for (const entry of visible) {
    if (!groups.has(entry.category)) groups.set(entry.category, []);
    groups.get(entry.category).push(entry);
  }
  $("backfillTree").innerHTML = [...groups.entries()].map(([category, entries]) => {
    const allChecked = entries.every(e => backfillSelected.has(e.key));
    const someChecked = entries.some(e => backfillSelected.has(e.key));
    return `<div class="backfill-category">
        <input type="checkbox" data-backfill-category="${escapeHtml(category)}" ${allChecked ? "checked" : ""} data-partial="${someChecked && !allChecked}">
        ${escapeHtml(category)}
      </div>` +
      entries.map(entry => {
        const state = entry.channelId ? backfillState[entry.channelId] : null;
        const note = state
          ? (state.fetchedAll ? "（全て取得済み）" : `（${(window.I18N ? I18N.formatCardDate(state.oldestFetchedAt) : String(state.oldestFetchedAt || "").slice(0, 10).replaceAll("-", "/"))}頃まで取得済み）`)
          : "";
        return `<label class="backfill-channel">
          <input type="checkbox" data-backfill-channel="${escapeHtml(entry.key)}" ${backfillSelected.has(entry.key) ? "checked" : ""}>
          <span><span class="backfill-channel-name">${escapeHtml(entry.title)}</span> <span class="backfill-note">${escapeHtml(note)}</span></span>
        </label>`;
      }).join("");
  }).join("") || '<div class="muted">該当するチャンネルがありません</div>';
  for (const box of document.querySelectorAll("#backfillTree input[data-backfill-category]")) {
    box.indeterminate = box.dataset.partial === "true";
  }
}

function invalidateBackfillPreview(message = "") {
  backfillGeneration++;
  backfillPreviewItems = null;
  backfillPreviewMeta = null;
  $("backfillAdd").disabled = true;
  if (backfillRunning) {
    backfillStopRequested = true;
    abortScope("backfill");
  }
  if (message !== null) $("backfillResult").textContent = message;
}

async function openBackfillDialog() {
  if ($("backfillDialog").open || !acquireBusy("backfill")) return;
  try {
    await syncBookmarksFromFolder("before-backfill");
    backfillEntries = buildBackfillEntries();
    backfillSelected.clear();
    $("backfillSearch").value = "";
    invalidateBackfillPreview("");
    renderBackfillTree();
    if (!$("backfillDialog").open) $("backfillDialog").showModal();
  } finally {
    releaseBusy("backfill");
  }
}

function backfillCutoffMs() {
  const period = $("backfillPeriod").value;
  if (period === "all") return null;
  if (period === "date") {
    const value = $("backfillDate").value;
    if (!value) throw new Error("日付を指定してください");
    return Date.parse(`${value}T00:00:00+09:00`);
  }
  return Date.now() - Number(period) * 86400e3;
}

async function previewBackfill() {
  if (backfillRunning || !acquireBusy("backfill")) return;
  currentAbortScope = "backfill";
  const generation = backfillGeneration;
  const selected = backfillEntries.filter(e => backfillSelected.has(e.key));
  if (!selected.length) {
    $("backfillResult").textContent = "チャンネルを選んでください";
    releaseBusy("backfill");
    return;
  }
  let cutoffMs;
  try { cutoffMs = backfillCutoffMs(); }
  catch (error) {
    $("backfillResult").textContent = error.message;
    releaseBusy("backfill");
    return;
  }
  const includeProcessed = $("backfillIncludeProcessed").checked;
  backfillRunning = true;
  backfillStopRequested = false;
  $("backfillPreview").disabled = true;
  $("backfillAdd").disabled = true;
  $("backfillStop").hidden = false;
  await ensureBrowseHeaderRule();
  const queueIds = new Set(queue.map(v => v.video_id));
  const processedById = new Map(processed.map(v => [v.video_id, v]));
  const items = [];
  const itemIds = new Set();
  const errors = [];
  const channelResults = [];
  let fetchedTotal = 0;
  let processedCount = 0;
  try {
    for (let i = 0; i < selected.length; i++) {
      if (backfillStopRequested) break;
      const entry = selected[i];
      $("backfillResult").textContent =
        `取得中… ${entry.title}（${i + 1} / ${selected.length} チャンネル）`;
      try {
        const result = await fetchChannelBackfill(entry, cutoffMs, count => {
          $("backfillResult").textContent =
            `取得中… ${entry.title}（${i + 1} / ${selected.length} チャンネル、${count}件）`;
        });
        fetchedTotal += result.fetchedCount;
        channelResults.push(result);
        for (const video of result.videos) {
          if (itemIds.has(video.video_id) || queueIds.has(video.video_id)) continue;
          const wasProcessed = processedById.has(video.video_id);
          const wasSeen = seenVideoIds.has(video.video_id);
          if (!includeProcessed && (wasProcessed || wasSeen)) continue;
          itemIds.add(video.video_id);
          if (wasProcessed) {
            processedCount++;
            // 確認済み側の正確な公開日などを優先して戻す
            const old = processedById.get(video.video_id);
            items.push({ ...video, ...old, categories: video.categories, status: "new" });
          } else {
            items.push({ ...video, found_at: new Date().toISOString() });
          }
        }
      } catch (error) {
        if (backfillStopRequested || error.isAbort) break;
        errors.push(`${entry.title}: ${error.message}`);
      }
    }
  } finally {
    backfillRunning = false;
    $("backfillPreview").disabled = false;
    $("backfillStop").hidden = true;
    releaseBusy("backfill");
  }
  if (generation !== backfillGeneration || !$("backfillDialog").open) {
    // 条件変更・ダイアログを閉じた等で古くなった結果は捨てる
    backfillPreviewItems = null;
    backfillPreviewMeta = null;
    $("backfillAdd").disabled = true;
    if ($("backfillDialog").open) {
      $("backfillResult").textContent =
        "条件が変わったため、取得結果を破棄しました。もう一度「取得して件数を確認」を押してください";
    }
    return;
  }
  backfillPreviewItems = items;
  backfillPreviewMeta = { channelResults, processedCount };
  $("backfillAdd").disabled = items.length === 0;
  $("backfillResult").textContent =
    (backfillStopRequested ? "取得を止めました。" : "") +
    `取得 ${fetchedTotal}件のうち、未確認に追加できるのは ${items.length}件` +
    (processedCount ? `（うち確認済みから戻す ${processedCount}件）` : "") +
    (errors.length ? `／エラー ${errors.length}件（${errors.slice(0, 3).join("、")}）` : "");
}

async function addBackfillPreview() {
  if (!backfillPreviewItems?.length || !acquireBusy("backfill")) return;
  try {
    // 取得後に増えた未確認と重複する分は追加しない
    const queueKeys = new Set(queue.map(keyOf));
    const seenKeys = new Set();
    const items = backfillPreviewItems.filter(v => {
      const key = keyOf(v);
      if (queueKeys.has(key) || seenKeys.has(key)) return false;
      seenKeys.add(key);
      return true;
    });
    if (items.length > 300 &&
        !confirm(`${items.length}件を追加します。動画の長さの取得に数分かかる場合があります。続けますか？`)) {
      return;
    }
    // 過去分にも動画の長さを付ける。制限リスクを減らすため並列化せず1件ずつ取得し、
    // 「取得を止める」で中断できる。取得できなかった分は空欄のまま進める
    const generation = backfillGeneration;
    const ytItems = items.filter(v => isYouTubeVideo(v) && !v.lengthSeconds);
    if (ytItems.length) {
      currentAbortScope = "backfill";
      backfillStopRequested = false;
      backfillRunning = true;
      $("backfillAdd").disabled = true;
      $("backfillPreview").disabled = true;
      $("backfillStop").hidden = false;
      try {
        await installInnertubePlayerRule();
        let lengthDone = 0;
        $("backfillResult").textContent = `動画の長さを取得中… 0 / ${ytItems.length}件`;
        renderBookmarkStatus(`動画の長さを取得中… 0 / ${ytItems.length}件`);
        for (const v of ytItems) {
          if (backfillStopRequested) break;
          const sec = await fetchVideoLengthSeconds(v.video_id).catch(() => 0);
          if (sec > 0) v.lengthSeconds = sec;
          lengthDone++;
          $("backfillResult").textContent =
            `動画の長さを取得中… ${lengthDone} / ${ytItems.length}件`;
          renderBookmarkStatus(`動画の長さを取得中… ${lengthDone} / ${ytItems.length}件`);
        }
      } finally {
        backfillRunning = false;
        $("backfillStop").hidden = true;
        $("backfillPreview").disabled = false;
        $("backfillAdd").disabled = false;
      }
      // 取得中にダイアログを閉じた・キャンセルした場合は追加自体を行わない
      if (generation !== backfillGeneration || !$("backfillDialog").open) return;
    }
    const ids = new Set(items.map(v => v.video_id));
    const snapshot = {
      queue, processed,
      seen: new Set(seenVideoIds),
      checked: new Set(checkedChannelIds),
      backfillState: { ...backfillState }
    };
    processed = processed.filter(v => !ids.has(v.video_id));
    for (const video of items) {
      seenVideoIds.add(video.video_id);
      if (video.channel_id) checkedChannelIds.add(video.channel_id);
    }
    queue = sortQueue([...queue, ...items]);
    for (const result of backfillPreviewMeta?.channelResults || []) {
      const oldest = result.videos.length
        ? result.videos[result.videos.length - 1].published : null;
      const previous = backfillState[result.channelId];
      backfillState[result.channelId] = {
        fetchedAll: Boolean(previous?.fetchedAll || result.fetchedAll),
        oldestFetchedAt: [previous?.oldestFetchedAt, oldest].filter(Boolean).sort()[0] || null,
        updatedAt: new Date().toISOString()
      };
    }
    try {
      await save();
    } catch (error) {
      queue = snapshot.queue;
      processed = snapshot.processed;
      seenVideoIds = snapshot.seen;
      checkedChannelIds = snapshot.checked;
      backfillState = snapshot.backfillState;
      $("backfillResult").textContent = `追加できませんでした: ${error.message}`;
      return;
    }
    backfillPreviewItems = null;
    backfillPreviewMeta = null;
    $("backfillDialog").close();
    render(`${items.length}件を追加しました`);
    renderBookmarkStatus(`過去の動画を ${items.length}件、未確認に追加しました`);
  } finally {
    releaseBusy("backfill");
  }
}

$("openBackfillDialog").addEventListener("click", () =>
  openBackfillDialog().catch(error =>
    renderBookmarkStatus(`過去の動画を追加を開けませんでした: ${error.message}`)));
$("backfillSearch").addEventListener("input", renderBackfillTree);
$("backfillTree").addEventListener("change", e => {
  const channelBox = e.target.closest("input[data-backfill-channel]");
  const categoryBox = e.target.closest("input[data-backfill-category]");
  if (channelBox) {
    if (channelBox.checked) backfillSelected.add(channelBox.dataset.backfillChannel);
    else backfillSelected.delete(channelBox.dataset.backfillChannel);
  } else if (categoryBox) {
    const query = $("backfillSearch").value.trim().toLowerCase();
    for (const entry of backfillEntries) {
      if (entry.category !== categoryBox.dataset.backfillCategory) continue;
      if (query && !entry.title.toLowerCase().includes(query) &&
          !entry.category.toLowerCase().includes(query)) continue;
      if (categoryBox.checked) backfillSelected.add(entry.key);
      else backfillSelected.delete(entry.key);
    }
  } else return;
  invalidateBackfillPreview("");
  renderBackfillTree();
});
$("backfillCheckAll").addEventListener("click", () => {
  const query = $("backfillSearch").value.trim().toLowerCase();
  for (const entry of backfillEntries) {
    if (!query || entry.title.toLowerCase().includes(query) ||
        entry.category.toLowerCase().includes(query)) backfillSelected.add(entry.key);
  }
  invalidateBackfillPreview("");
  renderBackfillTree();
});
$("backfillUncheckAll").addEventListener("click", () => {
  const query = $("backfillSearch").value.trim().toLowerCase();
  for (const entry of backfillEntries) {
    if (!query || entry.title.toLowerCase().includes(query) ||
        entry.category.toLowerCase().includes(query)) backfillSelected.delete(entry.key);
  }
  invalidateBackfillPreview("");
  renderBackfillTree();
});
$("backfillPeriod").addEventListener("change", () => {
  $("backfillDate").hidden = $("backfillPeriod").value !== "date";
  invalidateBackfillPreview("");
});
$("backfillDate").addEventListener("change", () => invalidateBackfillPreview(""));
$("backfillIncludeProcessed").addEventListener("change", () => invalidateBackfillPreview(""));
$("backfillPreview").addEventListener("click", previewBackfill);
$("backfillAdd").addEventListener("click", addBackfillPreview);
$("backfillStop").addEventListener("click", () => {
  backfillStopRequested = true;
  abortScope("backfill");
});
$("backfillCancel").addEventListener("click", () => {
  invalidateBackfillPreview("");
  $("backfillDialog").close();
});
// Esc・閉じる操作でも取得を中断し、古いプレビューを捨てる
$("backfillDialog").addEventListener("cancel", () => invalidateBackfillPreview(""));
$("backfillDialog").addEventListener("close", () => {
  backfillGeneration++;
  backfillPreviewItems = null;
  backfillPreviewMeta = null;
  if (backfillRunning) {
    backfillStopRequested = true;
    abortScope("backfill");
  }
});

refreshBusyButtons();
load();

$("resumeWork").addEventListener("click", () => {
  // 取得中のチャンネル・サイトを飛ばして、残りのチェックを続ける
  abortScope("check");
});
$("stopWork").addEventListener("click", () => {
  stopRequested = true;
  $("stopWork").disabled = true;
  renderBookmarkStatus("作業を停止しています…");
  render("作業を停止しています…");
});

// ライト／ダーク切り替え（選択は保存される）
function applyTheme() {
  const dark = localStorage.getItem("theme") === "dark";
  document.body.classList.toggle("dark", dark);
  const btn = document.getElementById("toggleTheme");
  if (btn) btn.textContent = dark ? "ライトモード" : "ダークモード";
}
document.getElementById("toggleTheme")?.addEventListener("click", () => {
  localStorage.setItem("theme", document.body.classList.contains("dark") ? "light" : "dark");
  applyTheme();
});
applyTheme();
