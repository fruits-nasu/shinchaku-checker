"use strict";

const $ = id => document.getElementById(id);
const t = (text, options) => (window.I18N ? I18N.t(text, options) : text);
let queue = [];
let processed = [];
let lastBatch = [];
let batchSize = 10;
let batchSizeMigratedTo10 = false;
let uiHidden = false;
let includeShorts = false; // 旧版互換用。実際の種別はプリセット側で持つ
let presets = [];
let selectedPresetId = ""; // プリセットID | "__all__" | ""（プリセットなし）
let holdDuration = "24h"; // 次に保留するカードへ適用する期間
let tabOpenOrder = "oldest"; // oldest | newest（タブを開く順番。表示順とは独立）
let displayDensity = "standard"; // standard | compact | list
let displayDensitySaveGeneration = 0; // 連続切替で古い保存の反映・エラーが新しい値を上書きしないようにする
const displayDensitySavesInFlight = []; // {generation, value, rollbackValue}
let displayDensityErrorMessage = "";
let showHeld = false;     // 保留中だけを表示するか（保存しない）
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
let pendingExternalRefresh = false; // busy中に他タブ変更を受けたら、終了時に再読込する
let feedUrlSaving = false;
let feedDialogBaseManual = {};
let feedCandidateSearchToken = 0;
let feedCandidateSearchingUrl = "";
let feedCandidateResults = new Map(); // ダイアログを開いている間、同じ候補を再表示する
let presetMigrationPending = false; // プリセット移行完了前は仮プリセットを保存・操作しない
let restoreApplying = false; // 復元実行中はキャンセル・モード変更・再クリックを止める
let folderDialogSaving = false; // 対象フォルダ決定の保存中は入力・キャンセルを止める
// storageBaseline は「今のメモリが土台にしている保存値」。保存直前に現在の
// 保存値を読み直し、土台→メモリの変更と土台→保存値の変更（他タブ分）を
// 三者マージしてから書くことで、古いタブの全上書きで記録を巻き戻さない。
let storageBaseline = {};
let storageWriteChain = Promise.resolve();
// 中断は作業ごとに分ける（新着チェックの「飛ばして続ける」でbackfillを止めない等）
const abortScopes = { check: new Set(), backfill: new Set() };
let currentAbortScope = "check";
function abortScope(scope) {
  for (const controller of abortScopes[scope] || []) controller.abort();
}
// 本文読み込み中のabortはfetchAbortableを通らずAbortErrorのまま届くため、両方を中断として扱う
const isAbortError = error => Boolean(error?.isAbort || error?.name === "AbortError");
async function fetchAbortable(url, options = {}, { scope = currentAbortScope, timeoutMs = 0 } = {}) {
  const controller = new AbortController();
  const set = abortScopes[scope] || abortScopes.check;
  set.add(controller);
  let timedOut = false;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    if (timer) clearTimeout(timer);
    set.delete(controller);
  };
  const timer = timeoutMs > 0
    ? setTimeout(() => { timedOut = true; controller.abort(); finish(); }, timeoutMs)
    : null;
  const abortError = () => {
    if (timedOut) return new Error("取得がタイムアウトしました");
    const error = new Error("この対象を飛ばしました");
    error.isAbort = true; // 中断は候補の失敗として数えない
    return error;
  };
  let response;
  try {
    response = await fetch(url, { ...options, signal: controller.signal });
  } catch (e) {
    finish();
    if (e?.name === "AbortError") throw abortError();
    throw e;
  }
  // ヘッダー受信後も本文読み込みが終わるまでcontrollerを保持し、
  // 作業停止・「飛ばして続ける」で本文の取得も中断できるようにする。
  // 本文を読まない経路ではタイムアウト時に掃除される。
  for (const method of ["text", "json", "arrayBuffer", "blob", "formData"]) {
    if (typeof response[method] !== "function") continue;
    const original = response[method].bind(response);
    try {
      Object.defineProperty(response, method, {
        configurable: true, writable: true,
        value: async (...args) => {
          try { return await original(...args); }
          catch (e) {
            if (e?.name === "AbortError") throw abortError();
            throw e;
          } finally { finish(); }
        }
      });
    } catch { /* 書き換えられない場合はタイムアウト掃除に任せる */ }
  }
  if (response.body?.getReader) {
    const originalBody = response.body;
    try {
      Object.defineProperty(response, "body", {
        configurable: true,
        value: {
          getReader: (...args) => {
            const reader = originalBody.getReader(...args);
            return {
              read: async () => {
                try {
                  const result = await reader.read();
                  if (result.done) finish();
                  return result;
                } catch (e) {
                  finish();
                  if (e?.name === "AbortError") throw abortError();
                  throw e;
                }
              },
              cancel: async (...args) => {
                try { return await reader.cancel(...args); }
                finally { finish(); }
              },
              releaseLock: () => reader.releaseLock?.()
            };
          }
        }
      });
    } catch { /* 同上 */ }
  }
  return response;
}
let lastAddedMessage = "0件を追加しました";
// 状態表示の下段を短縮表記へそろえる。何度適用しても同じ結果になる形にし、
// 旧版で「新着チェック済: チェック済：…」と蓄積した保存値も開いた時に直す。
function normalizeLastAddedMessage(message) {
  let body = String(message || "").trim();
  if (!body) return "新着チェック済み: 0件を追加しました";
  // 途中停止の保存文は完了文へ寄せない。再読み込み後も停止したことが分かるようにする
  const stopped = body.match(/^作業を停止しました[：:]\s*(\d+件を追加しました)$/);
  if (stopped) return `作業を停止しました: ${stopped[1]}`;
  // 旧形式「新着 ○件を追加しました」
  const legacy = body.match(/^新着\s*(\d+件を追加しました)$/);
  if (legacy) return `新着チェック済み: ${legacy[1]}`;
  // 蓄積した接頭辞（新着チェック済: チェック済：…）を繰り返し剥がす。冪等。
  let stripped = false;
  for (;;) {
    const m = body.match(/^(?:新着チェック済み?|チェック済み?)[：:]\s*(.*)$/);
    if (!m) break;
    body = m[1].trim();
    stripped = true;
  }
  if (!body) return "新着チェック済み: 0件を追加しました";
  if (/^\d+件を追加しました$/.test(body)) return `新着チェック済み: ${body}`;
  if (stripped) return `新着チェック済み: ${body}`;
  // 「新着チェックに失敗しました」等は接頭辞ではないのでそのまま返す
  return body;
}
let bookmarkSources = [];
let bookmarkSync = null;
let channelIds = {};
let seenVideoIds = new Set();
let checkedChannelIds = new Set();
let feedUrls = {};
let manualFeedUrls = {}; // source URL -> 利用者が手動指定したフィードURL
let pendingFeedOrigins = {}; // source URL -> 追加許可が必要なフィードoriginパターン[]
let permissionDialogShownOrigins = {}; // source URL -> 許可不足ダイアログで案内済みのoriginパターン[]
const MAX_DATA_THUMBNAIL_LENGTH = 256 * 1024;
const MAX_FEED_RESPONSE_BYTES = 8 * 1024 * 1024;
function pruneOriginMap(map, sources = bookmarkSources) {
  const current = new Set((sources || [])
    .filter(src => src && src.type === "non_youtube" && typeof src.url === "string")
    .map(src => src.url));
  let changed = false;
  for (const sourceUrl of Object.keys(map)) {
    if (!current.has(sourceUrl)) { delete map[sourceUrl]; changed = true; }
  }
  return changed;
}
function prunePermissionOriginMaps(sources = bookmarkSources) {
  const pendingChanged = pruneOriginMap(pendingFeedOrigins, sources);
  const shownChanged = pruneOriginMap(permissionDialogShownOrigins, sources);
  return pendingChanged || shownChanged;
}
// 許可不足issueは {sourceUrl, title, origins[]}。同じサイト分はoriginを合流させる。
function addPermissionIssue(issues, source, origins) {
  const valid = [...new Set((origins || []).filter(pattern =>
    typeof pattern === "string" && /^https?:\/\/[^/]+\/\*$/.test(pattern)))];
  if (!source?.url || !valid.length) return issues;
  const existing = issues.find(issue => issue.sourceUrl === source.url);
  if (existing) {
    existing.origins = [...new Set([...existing.origins, ...valid])];
  } else {
    issues.push({ sourceUrl: source.url, title: source.title || source.url, origins: valid });
  }
  return issues;
}
function dedupePermissionIssues(issues) {
  const out = [];
  for (const issue of issues || []) {
    addPermissionIssue(out, { url: issue.sourceUrl, title: issue.title }, issue.origins);
  }
  return out;
}
// 案内済みoriginを除き、新しく許可不足が見つかった分だけを返す。
function newPermissionIssues(issues, shownOrigins) {
  return dedupePermissionIssues(issues)
    .map(issue => ({
      ...issue,
      origins: issue.origins.filter(pattern =>
        !(shownOrigins[issue.sourceUrl] || []).includes(pattern))
    }))
    .filter(issue => issue.origins.length);
}
function markPermissionIssuesShown(shownOrigins, issues) {
  for (const issue of dedupePermissionIssues(issues)) {
    shownOrigins[issue.sourceUrl] = [...new Set([
      ...(shownOrigins[issue.sourceUrl] || []), ...issue.origins])];
  }
  return shownOrigins;
}
function removeOriginsFromMap(map, patterns) {
  const remove = new Set(patterns || []);
  if (!remove.size) return false;
  let changed = false;
  for (const [sourceUrl, values] of Object.entries(map)) {
    const remaining = values.filter(pattern => !remove.has(pattern));
    if (remaining.length !== values.length) changed = true;
    if (remaining.length) map[sourceUrl] = remaining;
    else delete map[sourceUrl];
  }
  return changed;
}
// チャンネル形式でないYouTubeブックマーク（動画ページ・再生リスト・
// トップ等）は対象外。ページ内から拾ったチャンネルIDで購読すると
// 無関係なチャンネルを掴む恐れがあるため、取得も件数にも含めない。
function isExcludedYoutubeSource(source) {
  return source?.type === "youtube_other";
}
function excludedYoutubeSources(presetList = activePresets()) {
  return bookmarkSources.filter(source =>
    isExcludedYoutubeSource(source) &&
    presetList.some(preset => sourceMatchesPreset(source, preset) &&
      (preset.types.video || preset.types.shorts)));
}
// 対象外になったブックマークの誤解決分は、解決済みIDの記録から破棄する
function purgeExcludedChannelIds(sources = bookmarkSources) {
  let changed = false;
  for (const source of sources || []) {
    if (isExcludedYoutubeSource(source) && channelIds[source.url]) {
      delete channelIds[source.url];
      changed = true;
    }
  }
  return changed;
}
// 未許可サイト数（状態行表示用）。起動時・同期時・許可操作後・
// プリセット切替や種別変更で対象範囲が変わったときに数え直す。
let unpermittedSiteCount = 0;
let permissionStatusGeneration = 0;
async function refreshPermissionStatus() {
  const generation = ++permissionStatusGeneration;
  const targets = [];
  const seenUrls = new Set();
  for (const source of bookmarkSources) {
    if (!source || source.type !== "non_youtube" || seenUrls.has(source.url)) continue;
    if (!allowedTypesForSource(source).web) continue;
    seenUrls.add(source.url);
    // 実際に読む先（手動指定・発見済みフィード）と、前回チェックで
    // 許可不足が分かった別origin分も数える。どれか1つでも未許可なら
    // そのサイトは取得できないため、未許可として数える。
    const origins = [...new Set([
      manualFeedUrls[source.url]
        ? originPatternFor(manualFeedUrls[source.url])
        : originPatternFor(source.url),
      feedUrls[source.url] ? originPatternFor(feedUrls[source.url]) : "",
      ...(pendingFeedOrigins[source.url] || [])
    ].filter(Boolean))];
    if (origins.length) targets.push({ source, origins });
  }
  let count = 0;
  await Promise.all(targets.map(async ({ origins }) => {
    const granted = await Promise.all(origins.map(origin =>
      chrome.permissions.contains({ origins: [origin] }).catch(() => false)));
    if (!granted.every(Boolean)) count++;
  }));
  if (generation !== permissionStatusGeneration) return;
  if (count !== unpermittedSiteCount) {
    unpermittedSiteCount = count;
    renderBookmarkStatus();
  }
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
let queueTypeFilter = "all";   // all | youtube | web（保存しない）
// 対象の選択は種別×保留中表示の組み合わせごとに覚え、切り替えで戻す（保存しない）
const channelFilterByView = new Map();
function channelFilterViewKey(type = queueTypeFilter, held = showHeld) {
  return `${type}|${held ? "held" : "unreviewed"}`;
}
function rememberChannelFilter() {
  channelFilterByView.set(channelFilterViewKey(), queueChannelFilter);
}
function restoreChannelFilter() {
  queueChannelFilter = channelFilterByView.get(channelFilterViewKey()) || "";
}
let channelFilterOptionsKey = null;
const isYouTubeVideo = v => Boolean(v && /^[A-Za-z0-9_-]{11}$/.test(v.video_id || "") && v.source_type !== "web");
const isShort = v => (v.url || "").includes("/shorts/");
// Web記事は source_type:"web"、video_id:"web:<origin>:<guid>"、channel_id:"web:<source URL>"。
// Web判定を優先し、旧記録で動画ID等が欠けていても、YouTube由来の手がかり
// （source_type:"youtube"、UC形式channel_id、YouTubeホストのURL）があれば
// Web記事へ落とさない。手がかりが何もないものだけWeb記事として扱う。
function itemType(v) {
  if (!v) return "web";
  if (v.source_type === "web" ||
      String(v.video_id || "").startsWith("web:") ||
      String(v.channel_id || "").startsWith("web:")) return "web";
  if (v.source_type === "youtube" || isYouTubeVideo(v) ||
      /^UC[A-Za-z0-9_-]{22}$/.test(String(v.channel_id || ""))) return "youtube";
  try {
    const host = new URL(v.url || "").hostname.toLowerCase();
    if (host === "youtube.com" || host.endsWith(".youtube.com") ||
        host === "youtu.be" || host === "www.youtu.be") return "youtube";
  } catch { /* URLでなければWeb記事として扱う */ }
  return "web";
}
const DISPLAY_DENSITIES = ["standard", "compact", "list"];
function normalizeDisplayDensity(value) {
  return DISPLAY_DENSITIES.includes(value) ? value : "standard";
}
const TAB_OPEN_ORDERS = ["oldest", "newest"];
function normalizeTabOpenOrder(value) {
  return TAB_OPEN_ORDERS.includes(value) ? value : "oldest";
}
// タブを開く順番。チャンネルごとにまとめ、古い順ではチャンネルの並びは
// 表示順のまま・中は古い順、新しい順ではチャンネルの並びも中も反転する。
// 日付不明（空文字）は古い順では先頭、新しい順では末尾。同日時・日付不明
// 同士は表示順（入力順）を保つ。表示順自体は変えない。
function orderItemsForTabOpening(items, order) {
  const groups = new Map();
  for (const v of items) {
    const key = v.channel_id || v.channel_title || "";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(v);
  }
  const newest = normalizeTabOpenOrder(order) === "newest";
  const groupList = [...groups.values()];
  if (newest) groupList.reverse();
  return groupList.flatMap(group =>
    [...group].sort((a, b) => newest
      ? String(b.published || "").localeCompare(String(a.published || ""))
      : String(a.published || "").localeCompare(String(b.published || ""))));
}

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

// ---- 保留 ----
// 保留期間の設定は「次に保留するカード」へだけ適用し、押した瞬間の
// 解除条件を各アイテムの held_until に固定する。設定変更で既存分は変わらない。
const HOLD_DURATIONS = ["next-check", "24h", "3d", "7d", "indefinite"];
function normalizeHoldDuration(value) {
  return HOLD_DURATIONS.includes(value) ? value : "24h";
}
function normalizeHeldUntil(value) {
  if (value === "next-check" || value === "indefinite") return value;
  if (typeof value !== "string" || !value) return "";
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : "";
}
const heldParseCache = new WeakMap();
function parsedHeldUntil(item) {
  if (!item || typeof item !== "object") return { heldUntil: "", time: NaN };
  const cached = heldParseCache.get(item);
  if (cached && cached.raw === item.held_until) return cached;
  const heldUntil = normalizeHeldUntil(item.held_until);
  const entry = { raw: item.held_until, heldUntil, time: Date.parse(heldUntil) };
  heldParseCache.set(item, entry);
  return entry;
}
function isHeld(item, now = Date.now()) {
  const { heldUntil, time } = parsedHeldUntil(item);
  if (!heldUntil) return false;
  if (heldUntil === "next-check" || heldUntil === "indefinite") return true;
  return time > now;
}
function heldUntilForDuration(duration, now = Date.now()) {
  switch (normalizeHoldDuration(duration)) {
    case "next-check": return "next-check";
    case "3d": return new Date(now + 3 * 24 * 60 * 60 * 1000).toISOString();
    case "7d": return new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString();
    case "indefinite": return "indefinite";
    default: return new Date(now + 24 * 60 * 60 * 1000).toISOString();
  }
}
function holdDurationLabel(duration) {
  return {
    "next-check": "次の新着チェックまで",
    "24h": "24時間",
    "3d": "3日",
    "7d": "1週間",
    "indefinite": "無期限"
  }[normalizeHoldDuration(duration)];
}
function formatHeldLabel(item, now = Date.now()) {
  const { heldUntil, time } = parsedHeldUntil(item);
  if (heldUntil === "next-check") return "次のチェックまで";
  if (heldUntil === "indefinite") return "無期限";
  const diff = time - now;
  if (!Number.isFinite(diff) || diff <= 0) return "";
  const minutes = Math.ceil(diff / 60000);
  if (minutes < 60) return `あと${minutes}分`;
  const hours = Math.ceil(diff / 3600000);
  if (hours < 48) return `あと${hours}時間`;
  return `あと${Math.ceil(diff / 86400000)}日`;
}
// 保留中表示の並び: 次のチェックまで → 日時が近い順 → 無期限。
// 同順位は元の並びを安定維持する。
function sortHeldItems(items) {
  const rank = item => {
    const { heldUntil, time } = parsedHeldUntil(item);
    if (heldUntil === "next-check") return [0, 0];
    if (heldUntil === "indefinite") return [2, 0];
    return [1, time || 0];
  };
  return items.map((item, index) => ({ item, index, rank: rank(item) }))
    .sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || a.index - b.index)
    .map(entry => entry.item);
}
// 統合復元で同じカードの保留が両方にある場合は、勝手に短くならない方を残す。
// 無期限が最優先、次に日時が遅い方。日時と「次のチェックまで」では日時を優先する。
function laterHeldUntil(a, b, now = Date.now()) {
  const active = value => {
    const heldUntil = normalizeHeldUntil(value);
    return heldUntil && heldUntil !== "next-check" && heldUntil !== "indefinite" &&
      Date.parse(heldUntil) <= now ? "" : heldUntil;
  };
  const left = active(a);
  const right = active(b);
  if (!left) return right;
  if (!right) return left;
  if (left === "indefinite" || right === "indefinite") return "indefinite";
  const leftTime = Date.parse(left);
  const rightTime = Date.parse(right);
  if (Number.isFinite(leftTime) && Number.isFinite(rightTime)) {
    return leftTime >= rightTime ? left : right;
  }
  if (Number.isFinite(leftTime)) return left;
  if (Number.isFinite(rightTime)) return right;
  return left;
}
// 期限切れは表示判定から外す。永続記録の掃除は次回の保存に任せ、
// 保存失敗で表示が壊れないようにする（常駐タイマーは置かない）。
let pruneCacheQueue = null;
let pruneNextExpiry = Infinity;
let pruneVersion = 0;
function pruneExpiredHolds(now = Date.now()) {
  // 次の期限が来るまでは同じqueueを走査し直さない
  if (queue === pruneCacheQueue && now < pruneNextExpiry) return false;
  let changed = false;
  let nextExpiry = Infinity;
  for (const item of queue) {
    const { heldUntil, time } = parsedHeldUntil(item);
    if (heldUntil && heldUntil !== "next-check" && heldUntil !== "indefinite") {
      if (time <= now) {
        delete item.held_until;
        changed = true;
      } else if (time < nextExpiry) {
        nextExpiry = time;
      }
    }
  }
  pruneCacheQueue = queue;
  pruneNextExpiry = nextExpiry;
  if (changed) pruneVersion++;
  return changed;
}
// 「次の新着チェックまで」の解除は、チェックしたプリセット所属分だけ。
// 「全て」表示中のチェックでは全分を解除する。所属不明の救済カードは、
// プリセットが1つだけのときに限り、そのプリセット分として扱う。
function releaseNextCheckHolds(items, presetList = activePresets(),
    { releaseAll = selectedPresetId === "__all__",
      rescueSinglePreset = presets.length === 1 } = {}) {
  return items.map(item => {
    if (normalizeHeldUntil(item.held_until) !== "next-check") return item;
    const belongs = releaseAll ||
      presetList.some(preset => itemMatchesPreset(item, preset)) ||
      (rescueSinglePreset && presetList.length === 1 &&
        itemMatchesActivePreset(item));
    if (!belongs) return item;
    const { held_until, ...rest } = item;
    return rest;
  });
}

// ---- 保存データの正規化（壊れた値で真っ白にならないようにする） ----
const asArray = v => (Array.isArray(v) ? v : []);
const asObject = v => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
const asString = v => (typeof v === "string" ? v : v == null ? "" : String(v));
const asStringArray = v => asArray(v).filter(x => typeof x === "string");
const ITEM_STRING_KEYS = ["video_id", "title", "url", "channel_id", "channel_title",
  "published", "thumbnail", "status", "source_type", "found_at", "processed_at"];
const MAX_ITEM_STRING_LENGTH = 16384;
// Web記事IDはサイトのoriginを含める（guidだけだと連番guidのサイト同士で
// 衝突し、別記事が既知扱いになって出てこないため）。
// 旧形式 web:<guid> のカードは、channel_id・source_urls・記事URLから
// originを特定して新形式へ移行する（normalizeItem）。
function webOriginOf(url) {
  try {
    const parsed = new URL(url);
    return ["http:", "https:"].includes(parsed.protocol) ? parsed.origin : "";
  } catch { return ""; }
}
function webItemId(sourceUrl, guid) {
  const origin = webOriginOf(sourceUrl);
  return origin ? `web:${origin}:${guid}` : `web:${guid}`;
}
// 新形式IDから旧形式ID（web:<guid>）を取り出す。新形式でなければ空文字。
// 旧guidがURL（https://example.com/article）でも、origin直後は「/」で
// 「:」ではないため新形式と誤認しない。
function legacyWebItemId(videoId) {
  const match = /^web:(https?:\/\/[^/:]+(?::\d+)?):([\s\S]*)$/.exec(videoId || "");
  return match ? `web:${match[2]}` : "";
}
function migrateWebItemId(item) {
  if (!item.video_id.startsWith("web:") || legacyWebItemId(item.video_id)) return;
  const guid = item.video_id.slice(4);
  const origin = webOriginOf(item.channel_id.startsWith("web:")
      ? item.channel_id.slice(4) : "") ||
    webOriginOf(item.source_urls?.[0] || "") || webOriginOf(item.url);
  if (origin) item.video_id = `web:${origin}:${guid}`;
}
function isHttpUrl(value) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
  } catch { return false; }
}
// アイテムは既知フィールドだけを持ち回る。未知の巨大フィールドや
// http/https以外のURL（javascript:等）を記録へ残さない。
function normalizeItem(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const item = {};
  for (const key of ITEM_STRING_KEYS) {
    item[key] = asString(v[key]).slice(0, key === "thumbnail"
      ? MAX_DATA_THUMBNAIL_LENGTH : MAX_ITEM_STRING_LENGTH);
  }
  if (item.url && !isHttpUrl(item.url)) return null;
  if (item.channel_id.startsWith("web:") && !isHttpUrl(item.channel_id.slice(4))) {
    item.channel_id = "";
  }
  if (/^data:image\//i.test(item.thumbnail)) {
    if (asString(v.thumbnail).length > MAX_DATA_THUMBNAIL_LENGTH) item.thumbnail = "";
  } else if (item.thumbnail && !isHttpUrl(item.thumbnail)) {
    item.thumbnail = "";
  }
  const capList = list => asArray(list).map(asString)
    .map(text => text.slice(0, 1024)).filter(Boolean).slice(0, 100);
  item.categories = Array.isArray(v.categories)
    ? capList(v.categories)
    : (typeof v.categories === "string" && v.categories ? [v.categories.slice(0, 1024)] : []);
  item.bookmark_titles = capList(v.bookmark_titles);
  item.source_folder_ids = [...new Set(capList(v.source_folder_ids))];
  const sourceUrls = [...new Set(capList(v.source_urls).filter(isHttpUrl))];
  if (sourceUrls.length) item.source_urls = sourceUrls;
  if (v.source_registered) item.source_registered = true;
  const legacyPresetId = asString(v.legacy_preset_id).slice(0, 128);
  if (legacyPresetId) item.legacy_preset_id = legacyPresetId;
  if ("checked" in v) item.checked = Boolean(v.checked);
  const heldUntil = normalizeHeldUntil(v.held_until);
  if (heldUntil) item.held_until = heldUntil;
  const lenSec = Number(v.lengthSeconds);
  if (Number.isFinite(lenSec) && lenSec > 0) item.lengthSeconds = lenSec;
  if (!item.url && !item.video_id) return null;
  migrateWebItemId(item);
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
function sanitizeBackfillStateEntry(value) {
  const entry = { fetchedAll: Boolean(value?.fetchedAll) };
  const oldest = asString(value?.oldestFetchedAt);
  entry.oldestFetchedAt = oldest && Number.isFinite(Date.parse(oldest)) ? oldest : null;
  const updated = asString(value?.updatedAt);
  if (updated && Number.isFinite(Date.parse(updated))) entry.updatedAt = updated;
  return entry;
}
function normalizeBackfillState(v) {
  const out = {};
  for (const [key, value] of Object.entries(asObject(v))) {
    if (!/^UC[A-Za-z0-9_-]{22}$/.test(key)) continue;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      out[key] = sanitizeBackfillStateEntry(value);
    }
  }
  return out;
}
function normalizeChannelIdMap(v) {
  const out = {};
  for (const [key, value] of Object.entries(asObject(v))) {
    if (typeof value === "string" && /^UC[A-Za-z0-9_-]{22}$/.test(value) &&
        key.length <= MAX_ITEM_STRING_LENGTH) out[key] = value;
  }
  return out;
}
function normalizeFeedUrlMap(v) {
  const out = {};
  for (const [key, value] of Object.entries(asObject(v))) {
    if (typeof value === "string" && isHttpUrl(value) && isHttpUrl(key)) out[key] = value;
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
function validateManualFeedUrl(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return { url: "" };
  let url;
  try { url = new URL(text); }
  catch { return { error: "URLの形式が正しくありません" }; }
  if (!["http:", "https:"].includes(url.protocol)) {
    return { error: "http:// または https:// で始まるURLを入力してください" };
  }
  if (url.username || url.password) {
    return { error: "ユーザー名・パスワード入りのURLは指定できません" };
  }
  return { url: url.href };
}
function normalizeManualFeedUrls(v) {
  const out = {};
  for (const [sourceUrl, feedUrl] of Object.entries(asObject(v))) {
    try {
      const source = new URL(sourceUrl);
      if (!["http:", "https:"].includes(source.protocol) || source.username || source.password) continue;
    } catch { continue; }
    if (typeof feedUrl !== "string") continue;
    const result = validateManualFeedUrl(feedUrl);
    if (result.url) out[sourceUrl] = result.url;
  }
  return out;
}
function originPatternFor(url) {
  try {
    const parsed = new URL(url);
    return ["http:", "https:"].includes(parsed.protocol) ? `${parsed.origin}/*` : "";
  } catch { return ""; }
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

const MAX_PRESETS = 50;
function normalizePresetTypes(value) {
  const types = asObject(value);
  const normalized = {
    video: Boolean(types.video),
    shorts: Boolean(types.shorts),
    web: Boolean(types.web)
  };
  if (!normalized.video && !normalized.shorts && !normalized.web) {
    normalized.video = true;
    normalized.web = true;
  }
  return normalized;
}
function normalizePresets(value, legacyFolderIds = [], legacyIncludeShorts = false) {
  if (!Array.isArray(value)) {
    return [{
      id: "preset-1",
      name: "プリセット1",
      folderIds: [...new Set(asStringArray(legacyFolderIds))],
      types: { video: true, shorts: Boolean(legacyIncludeShorts), web: true },
      includeRegistered: true
    }];
  }
  const seen = new Set();
  const normalized = [];
  for (const raw of value.filter(item =>
      item && typeof item === "object" && !Array.isArray(item)).slice(0, MAX_PRESETS)) {
    const preset = asObject(raw);
    let id = asString(preset.id).trim().slice(0, 128);
    if (!id || id === "__all__" || seen.has(id)) {
      id = `preset-${normalized.length + 1}`;
      while (seen.has(id)) id = `${id}-2`;
    }
    seen.add(id);
    normalized.push({
      id,
      name: asString(preset.name).trim().slice(0, 80) || `プリセット${normalized.length + 1}`,
      folderIds: [...new Set(asStringArray(preset.folderIds))].slice(0, 5000),
      types: normalizePresetTypes(preset.types),
      includeRegistered: Boolean(preset.includeRegistered)
    });
  }
  return normalized;
}
function normalizeSelectedPresetId(value, presetList) {
  if (!presetList.length) return "";
  if (value === "__all__" && presetList.length >= 2) return "__all__";
  return presetList.some(preset => preset.id === value) ? value : presetList[0].id;
}
function displayPresetName(preset) {
  if (!document.body.classList.contains("lang-en")) return preset.name;
  // 保存名は言語によらず「○○のコピー」で持ち、英語表示では
  // 末尾の「のコピー」だけを " (copy)" に置き換える
  let name = preset.name;
  let copies = 0;
  while (name.endsWith("のコピー")) {
    name = name.slice(0, -"のコピー".length);
    copies++;
  }
  const match = name.match(/^プリセット(\d+)$/);
  const base = match ? `Preset ${match[1]}` : name;
  return base + " (copy)".repeat(copies);
}
const isEnglishUi = () => document.body.classList.contains("lang-en");
// 合成分類名だけを英語表示にし、利用者のフォルダ名はそのまま残す
function displayCategoryName(category) {
  if (!isEnglishUi()) return category;
  return String(category || "").split(" / ").map(part =>
    part === "登録チャンネル" ? "Monitored channels"
    : part === "(無名フォルダ)" ? "(Unnamed folder)"
    : part === "(直下)" ? "(Top level)"
    : part).join(" / ");
}
function selectedPreset() {
  return presets.find(preset => preset.id === selectedPresetId) || null;
}
function activePresets() {
  if (selectedPresetId === "__all__") return presets;
  const preset = selectedPreset();
  return preset ? [preset] : [];
}
function sourceFolderIds(source) {
  if (Array.isArray(source?.categoryFolderIds) && source.categoryFolderIds.length) {
    return source.categoryFolderIds;
  }
  return source?.categoryFolderId ? [source.categoryFolderId] : [];
}
function sourceMatchesPreset(source, preset) {
  const folders = presetFolderSet(preset);
  return sourceFolderIds(source).some(id => folders.has(id));
}
// 実在する対象フォルダ数。削除済みフォルダのIDは記録に残るが
// 件数表示には含めない（同期結果の実在ID集合と突き合わせる）。
function existingFolderCount(preset) {
  const existing = bookmarkSync?.targetFolderIds;
  if (!Array.isArray(existing)) return preset.folderIds.length;
  const existingSet = new Set(existing);
  return preset.folderIds.filter(id => existingSet.has(id)).length;
}
// 選択した対象フォルダが全て削除済み（ブックマークに実在しない）か。
// 同期結果が無い間は判定できないため false（未選択と区別しない）。
function selectedFoldersAllDeleted(presetList = activePresets()) {
  if (!bookmarkSync || !Array.isArray(bookmarkSync.targetFolderIds)) return false;
  const selected = presetList.flatMap(preset => preset.folderIds || []);
  if (!selected.length) return false;
  const existing = new Set(bookmarkSync.targetFolderIds);
  return !selected.some(id => existing.has(id));
}
function allowedTypesForSource(source, presetList = activePresets()) {
  const allowed = { video: false, shorts: false, web: false };
  for (const preset of presetList) {
    if (!sourceMatchesPreset(source, preset)) continue;
    for (const type of Object.keys(allowed)) {
      if (preset.types[type]) allowed[type] = true;
    }
  }
  return allowed;
}
function itemContentType(item) {
  if (itemType(item) === "web") return "web";
  return isShort(item) ? "shorts" : "video";
}
let itemSourceInfoCache = null;
function currentItemSourceInfo(item) {
  if (!itemSourceInfoCache || itemSourceInfoCache.sources !== bookmarkSources ||
      itemSourceInfoCache.channelIds !== channelIds ||
      itemSourceInfoCache.channelIdCount !== Object.keys(channelIds).length ||
      itemSourceInfoCache.registered !== registeredChannels) {
    const byWebUrl = new Map();
    const byChannelId = new Map();
    for (const source of bookmarkSources) {
      if (source.type === "non_youtube") {
        const folders = byWebUrl.get(source.url) || [];
        for (const id of sourceFolderIds(source)) {
          if (!folders.includes(id)) folders.push(id);
        }
        byWebUrl.set(source.url, folders);
      } else {
        const channelId = channelIdFromUrl(source.url) || channelIds[source.url];
        if (channelId) {
          const folders = byChannelId.get(channelId) || [];
          for (const id of sourceFolderIds(source)) {
            if (!folders.includes(id)) folders.push(id);
          }
          byChannelId.set(channelId, folders);
        }
      }
    }
    itemSourceInfoCache = {
      sources: bookmarkSources,
      channelIds,
      channelIdCount: Object.keys(channelIds).length,
      registered: registeredChannels,
      byWebUrl,
      byChannelId,
      registeredIds: new Set(registeredChannels.map(channel => channel.channelId))
    };
  }
  if (!bookmarkSync || bookmarkSync.syncError) {
    const folderIds = Array.isArray(item.source_folder_ids)
      ? item.source_folder_ids : [];
    const registered = Boolean(item.source_registered);
    return {
      folderIds,
      registered,
      legacyPresetId: folderIds.length || registered ? "" : "__orphan__"
    };
  }
  if (itemType(item) === "web") {
    const sourceUrl = String(item.channel_id || "").startsWith("web:")
      ? String(item.channel_id).slice(4) : "";
    const folderIds = [...new Set([sourceUrl, ...(item.source_urls || [])]
      .flatMap(url => itemSourceInfoCache.byWebUrl.get(url) || []))];
    return {
      folderIds,
      registered: false,
      legacyPresetId: folderIds.length ? "" : "__orphan__"
    };
  }
  const folderIds = itemSourceInfoCache.byChannelId.get(item.channel_id) || [];
  const registered = itemSourceInfoCache.registeredIds.has(item.channel_id);
  return {
    folderIds,
    registered,
    legacyPresetId: folderIds.length || registered ? "" : "__orphan__"
  };
}
const presetFolderSetCache = new WeakMap();
function presetFolderSet(preset) {
  let folders = presetFolderSetCache.get(preset);
  if (!folders) {
    folders = new Set(preset.folderIds);
    presetFolderSetCache.set(preset, folders);
  }
  return folders;
}
function itemMatchesPreset(item, preset, { ignoreType = false } = {}) {
  if (!ignoreType && !preset.types[itemContentType(item)]) return false;
  const info = currentItemSourceInfo(item);
  if (info.legacyPresetId && info.legacyPresetId === preset.id) return true;
  if (info.registered && preset.includeRegistered) return true;
  const folders = presetFolderSet(preset);
  return info.folderIds.some(id => folders.has(id));
}
// 保存された所属情報を持つか。孤児印（__orphan__）は所属情報ではなく
// 「所属不明」の印なので含めない（復元で所属不明になったカードを
// 「全て」表示で救済するため）。
function hasStoredAffiliation(item) {
  return Boolean(
    (Array.isArray(item.source_folder_ids) && item.source_folder_ids.length) ||
    item.source_registered ||
    (item.legacy_preset_id && item.legacy_preset_id !== "__orphan__"));
}
function itemMatchesActivePreset(item, { ignoreType = false } = {}) {
  if (activePresets().some(preset =>
      itemMatchesPreset(item, preset, { ignoreType }))) return true;
  const info = currentItemSourceInfo(item);
  if (!info.legacyPresetId || presets.some(preset => preset.id === info.legacyPresetId)) {
    return false;
  }
  // 所属情報を持つカードが対象外になった場合は、削除せず非表示にする。
  // 所属情報のない旧カードだけ、「全て」かプリセットが1つだけのときに救済する。
  if (hasStoredAffiliation(item)) return false;
  return (selectedPresetId === "__all__" || presets.length === 1) &&
    (ignoreType ||
      activePresets().some(preset => preset.types[itemContentType(item)]));
}
// 対象範囲には入っているが、種別設定がオフのため表示されていない件数。
// 対象外・所属不明で見えない分は数えない。
function typeHiddenQueueCount(items) {
  return items.filter(item =>
    !itemMatchesActivePreset(item) &&
    itemMatchesActivePreset(item, { ignoreType: true })).length;
}
// 旧記録移行時のShortsチェック済み印は、Shortsが有効なプリセットの
// 対象チャンネルだけに付ける。対象はブックマーク同期結果、カードの
// 所属情報、登録チャンネルCSVから特定する。
function shortsMigrationChannelIds(presetList, sources, channelIdMap,
    registered, items) {
  const shortsPresets = asArray(presetList)
    .filter(preset => preset?.types?.shorts);
  const ids = new Set();
  if (!shortsPresets.length) return ids;
  const folderIds = new Set(shortsPresets.flatMap(preset => preset.folderIds || []));
  const includeRegistered = shortsPresets.some(preset => preset.includeRegistered);
  if (includeRegistered) {
    for (const channel of asArray(registered)) {
      if (channel?.channelId) ids.add(channel.channelId);
    }
  }
  for (const source of asArray(sources)) {
    if (!source || source.type === "non_youtube" || source.type === "invalid" ||
        source.type === "youtube_other") {
      continue;
    }
    if (!sourceFolderIds(source).some(id => folderIds.has(id))) continue;
    let channelId = "";
    try { channelId = channelIdFromUrl(source.url) || ""; } catch { /* URL不正は飛ばす */ }
    channelId ||= asObject(channelIdMap)[source.url] || "";
    if (channelId) ids.add(channelId);
  }
  for (const item of asArray(items)) {
    const channelId = item?.channel_id;
    if (!/^UC[A-Za-z0-9_-]{22}$/.test(channelId || "")) continue;
    const folders = Array.isArray(item.source_folder_ids)
      ? item.source_folder_ids : [];
    if (folders.some(id => folderIds.has(id)) ||
        (includeRegistered && item.source_registered)) {
      ids.add(channelId);
    }
  }
  return ids;
}
function migrateShortsCheckedIds(checkedIds, presetList, sources,
    channelIdMap, registered, items) {
  const checked = [...new Set(asStringArray(checkedIds))];
  if (checked.includes("__shorts_checked_migrated__")) return checked;
  const baseIds = checked.filter(id => !id.endsWith("#shorts"));
  const hasShortsPreset = asArray(presetList)
    .some(preset => preset?.types?.shorts);
  if (!hasShortsPreset || !baseIds.length) {
    return [...checked, "__shorts_checked_migrated__"];
  }
  // 同期結果が無い段階では対象を特定できないため、移行済みにせず
  // 同期後の読み込み・同期完了時に改めて判定する。
  if (!Array.isArray(sources)) return checked;
  const targets = shortsMigrationChannelIds(
    presetList, sources, channelIdMap, registered, items);
  const migrated = [...checked];
  for (const id of baseIds) {
    if (targets.has(id) && !migrated.includes(`${id}#shorts`)) {
      migrated.push(`${id}#shorts`);
    }
  }
  migrated.push("__shorts_checked_migrated__");
  return migrated;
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
  // 直前バッチは確認済みにあって未確認に無い分だけ残す（重複・復活防止の掃除）
  const queueKeysForBatch = new Set(state.queue.map(keyOf));
  state.lastBatch = normalizeItems(data.lastBatch)
    .filter(v => processedKeys.has(keyOf(v)) && !queueKeysForBatch.has(keyOf(v)));
  state.batchSize = Number(data.batchSize) === 20 ? 30 : [10, 30, 50].includes(Number(data.batchSize)) ? Number(data.batchSize) : 10;
  state.uiHidden = Boolean(data.uiHidden);
  state.lastAddedMessage = normalizeLastAddedMessage(asString(data.lastAddedMessage));
  state.channelIds = normalizeChannelIdMap(data.channelIds);
  state.seenVideoIds = asStringArray(data.seenVideoIds)
    .filter(id => id.length <= MAX_ITEM_STRING_LENGTH);
  // Web記事ID移行に合わせ、カードに対応する旧既知キーは新キーへ付け替える。
  // カードの無い旧キーは、捨てた記事の既知記録として残す
  // （チェック時の旧キー照合で復活を防ぐ。checkWebSources参照）。
  {
    const seenSet = new Set(state.seenVideoIds);
    let seenChanged = false;
    for (const item of [...state.queue, ...state.processed, ...state.lastBatch]) {
      const legacyId = legacyWebItemId(item.video_id);
      if (legacyId && seenSet.has(legacyId)) {
        seenSet.delete(legacyId);
        seenSet.add(item.video_id);
        seenChanged = true;
      }
    }
    if (seenChanged) state.seenVideoIds = [...seenSet];
  }
  state.checkedChannelIds = asStringArray(data.checkedChannelIds)
    .filter(id => id.length <= MAX_ITEM_STRING_LENGTH);
  state.feedUrls = normalizeFeedUrlMap(data.feedUrls);
  state.manualFeedUrls = normalizeManualFeedUrls(data.manualFeedUrls);
  state.pendingFeedOrigins = normalizePendingFeedOrigins(data.pendingFeedOrigins);
  state.permissionDialogShownOrigins = normalizePendingFeedOrigins(data.permissionDialogShownOrigins);
  state.checkedWebSources = asStringArray(data.checkedWebSources)
    .filter(url => url.length <= MAX_ITEM_STRING_LENGTH);
  state.batchSizeMigratedTo10 = Boolean(data.batchSizeMigratedTo10);
  state.backfillState = normalizeBackfillState(data.backfillState);
  state.targetFolderId = asString(data.targetFolderId);
  state.targetFolderName = asString(data.targetFolderName);
  state.targetFolderIds = asStringArray(data.targetFolderIds);
  // 旧単体targetFolderIdだけの記録は複数フォルダ形式へ変換する
  if (!Array.isArray(data.targetFolderIds) && state.targetFolderId) {
    state.targetFolderIds = [state.targetFolderId];
  }
  state.knownFolderIds = asStringArray(data.knownFolderIds);
  state.presets = normalizePresets(data.presets, state.targetFolderIds, state.includeShorts);
  state.selectedPresetId = normalizeSelectedPresetId(data.selectedPresetId, state.presets);
  // 旧版互換キーは全プリセットの和集合へそろえる
  state.targetFolderIds = [...new Set(state.presets.flatMap(preset => preset.folderIds))];
  state.includeShorts = state.presets.some(preset => preset.types.shorts);
  state.registeredChannels = normalizeRegisteredChannels(data.registeredChannels);
  state.checkedChannelIds = migrateShortsCheckedIds(
    state.checkedChannelIds, state.presets,
    Array.isArray(data.presets) && Array.isArray(data.bookmarkSources) &&
        isPlainObject(data.bookmarkSync) && !data.bookmarkSync.syncError
      ? data.bookmarkSources : null,
    state.channelIds, state.registeredChannels,
    [...state.queue, ...state.processed, ...state.lastBatch]);
  state.updateSelection = asObject(data.updateSelection);
  // Web記事ID移行に合わせて選択状態のキーも付け替える
  for (const item of state.queue) {
    const legacyId = legacyWebItemId(item.video_id);
    if (legacyId && legacyId in state.updateSelection &&
        !(item.video_id in state.updateSelection)) {
      state.updateSelection[item.video_id] = state.updateSelection[legacyId];
      delete state.updateSelection[legacyId];
    }
  }
  state.groupTabs = typeof data.groupTabs === "boolean" ? data.groupTabs : true;
  state.holdDuration = normalizeHoldDuration(data.holdDuration);
  state.tabOpenOrder = normalizeTabOpenOrder(data.tabOpenOrder);
  state.displayDensity = normalizeDisplayDensity(data.displayDensity);
  state.theme = ["light", "dark"].includes(data.theme) ? data.theme : "";
  return pruneSelection(state);
}

// ---- 保存の直列化と三者マージ（他タブ・バックグラウンドとの競合対策） ----
// 記録を書く経路はすべてこのロックを通す。Web Locksが使える環境では
// タブ間・バックグラウンド間でも直列化され、使えない環境ではこのタブ内だけ直列化する。
const STORAGE_WRITE_LOCK = "shinchaku-checker-storage-write";
const SAVE_KEYS = [
  "queue", "processed", "lastBatch", "batchSize", "uiHidden", "lastAddedMessage",
  "channelIds", "seenVideoIds", "checkedChannelIds", "feedUrls", "manualFeedUrls",
  "pendingFeedOrigins", "permissionDialogShownOrigins", "checkedWebSources",
  "batchSizeMigratedTo10", "backfillState", "updateSelection", "groupTabs",
  "includeShorts", "registeredChannels", "holdDuration", "tabOpenOrder", "displayDensity",
  "presets", "selectedPresetId", "targetFolderIds"
];
const cloneValue = v => (v === undefined ? undefined : structuredClone(v));
function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort()
      .map(k => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}
const deepEqual = (a, b) => a === b || stableStringify(a) === stableStringify(b);
const isPlainObject = v => Boolean(v) && typeof v === "object" && !Array.isArray(v);

function withStorageWriteLock(fn) {
  if (globalThis.navigator?.locks?.request) {
    return navigator.locks.request(STORAGE_WRITE_LOCK, fn);
  }
  const result = storageWriteChain.then(fn, fn);
  storageWriteChain = result.catch(() => {});
  return result;
}

// バッチ実行・直前バッチを戻す・復元は、タブ間でも同時に走らせない。
// 同じバッチを2タブで実行するとタブが二重に開き、同時復元は後勝ちになるため。
// ロックが取れなければ実行せず知らせる。Web Locksが使えない環境では
// 従来どおりこのタブ内の排他（busyTask）だけで動く。
const OPERATION_LOCK = "shinchaku-checker-operation";
let operationStarting = false; // 同じタブの二重クリックを「別のタブ」と誤表示しない
async function withOperationLock(fn) {
  if (!globalThis.navigator?.locks?.request) {
    return { acquired: true, result: await fn() };
  }
  let acquired = false;
  const result = await navigator.locks.request(
    OPERATION_LOCK, { ifAvailable: true }, async lock => {
      if (!lock) return undefined;
      acquired = true;
      return fn();
    });
  return { acquired, result };
}

function currentSavePayload() {
  return cloneValue({
    queue, processed, lastBatch, batchSize, uiHidden, lastAddedMessage,
    channelIds, seenVideoIds: [...seenVideoIds],
    checkedChannelIds: [...checkedChannelIds],
    feedUrls, manualFeedUrls, pendingFeedOrigins, permissionDialogShownOrigins,
    checkedWebSources: [...checkedWebSources], batchSizeMigratedTo10, backfillState,
    updateSelection: Object.fromEntries(selectionState),
    groupTabs: $("groupTabs") ? $("groupTabs").checked : true,
    includeShorts, registeredChannels, holdDuration, tabOpenOrder, displayDensity,
    presets, selectedPresetId,
    targetFolderIds: [...new Set(presets.flatMap(preset => preset.folderIds))]
  });
}
// 全記録をクローンせず、キー1つ分の現在値だけを返す（Set/Map/DOM値は保存形式へ変換する）
function currentValueForKey(key) {
  switch (key) {
    case "queue": return cloneValue(queue);
    case "processed": return cloneValue(processed);
    case "lastBatch": return cloneValue(lastBatch);
    case "batchSize": return batchSize;
    case "uiHidden": return uiHidden;
    case "lastAddedMessage": return lastAddedMessage;
    case "channelIds": return cloneValue(channelIds);
    case "seenVideoIds": return [...seenVideoIds];
    case "checkedChannelIds": return [...checkedChannelIds];
    case "feedUrls": return cloneValue(feedUrls);
    case "manualFeedUrls": return cloneValue(manualFeedUrls);
    case "pendingFeedOrigins": return cloneValue(pendingFeedOrigins);
    case "permissionDialogShownOrigins": return cloneValue(permissionDialogShownOrigins);
    case "checkedWebSources": return [...checkedWebSources];
    case "batchSizeMigratedTo10": return batchSizeMigratedTo10;
    case "backfillState": return cloneValue(backfillState);
    case "updateSelection": return Object.fromEntries(selectionState);
    case "groupTabs": return $("groupTabs") ? $("groupTabs").checked : true;
    case "includeShorts": return includeShorts;
    case "registeredChannels": return cloneValue(registeredChannels);
    case "holdDuration": return holdDuration;
    case "tabOpenOrder": return tabOpenOrder;
    case "displayDensity": return displayDensity;
    case "presets": return cloneValue(presets);
    case "selectedPresetId": return selectedPresetId;
    case "targetFolderIds":
      return [...new Set(presets.flatMap(preset => preset.folderIds))];
    default: return undefined;
  }
}

// アイテム同士の三者マージ。片方だけが変えたフィールドはそちらを採用し、
// 両方が変えた場合はこのタブ（local）を優先する。保留だけは短くならない方を残す。
function mergeItemFields(base, local, stored) {
  const out = {};
  const keys = new Set([...Object.keys(base || {}), ...Object.keys(local || {}),
    ...Object.keys(stored || {})]);
  for (const key of keys) {
    if (key === "held_until") continue;
    if (deepEqual(local?.[key], base?.[key])) {
      if (stored && key in stored) out[key] = cloneValue(stored[key]);
    } else if (local && key in local) {
      out[key] = cloneValue(local[key]);
    }
  }
  const baseHeld = normalizeHeldUntil(base?.held_until);
  const localHeld = normalizeHeldUntil(local?.held_until);
  const storedHeld = normalizeHeldUntil(stored?.held_until);
  const heldUntil = localHeld === baseHeld ? storedHeld
    : storedHeld === baseHeld ? localHeld
    : laterHeldUntil(localHeld, storedHeld);
  if (heldUntil) out.held_until = heldUntil;
  return out;
}

function mergeArrayByKey(base, local, stored, keyFn) {
  const baseMap = new Map(asArray(base).map(item => [keyFn(item), item]));
  const localMap = new Map(asArray(local).map(item => [keyFn(item), item]));
  const out = [];
  const seen = new Set();
  for (const item of asArray(stored)) {
    const key = keyFn(item);
    if (seen.has(key)) continue;
    seen.add(key);
    if (baseMap.has(key) && !localMap.has(key)) continue; // このタブで削除した分
    if (localMap.has(key) && !deepEqual(localMap.get(key), baseMap.get(key))) {
      out.push(deepEqual(item, baseMap.get(key))
        ? cloneValue(localMap.get(key))
        : mergeItemFields(baseMap.get(key), localMap.get(key), item));
    } else {
      out.push(cloneValue(item));
    }
  }
  for (const item of asArray(local)) {
    const key = keyFn(item);
    if (seen.has(key) || baseMap.has(key)) continue; // 他タブで削除された分は復活させない
    seen.add(key);
    out.push(cloneValue(item));
  }
  return out;
}

function mergeStringArray(base, local, stored) {
  const baseSet = new Set(asArray(base));
  const localSet = new Set(asArray(local));
  const out = [];
  const outSet = new Set();
  for (const value of asArray(stored)) {
    if (baseSet.has(value) && !localSet.has(value)) continue;
    if (!outSet.has(value)) { outSet.add(value); out.push(value); }
  }
  for (const value of asArray(local)) {
    if (!baseSet.has(value) && !outSet.has(value)) { outSet.add(value); out.push(value); }
  }
  return out;
}

function mergeStoredValue(key, base, local, stored) {
  if (deepEqual(local, base)) return cloneValue(stored);
  if (deepEqual(stored, base)) return cloneValue(local);
  if (key === "queue" || key === "processed") {
    return mergeArrayByKey(base, local, stored, keyOf);
  }
  if (key === "lastBatch") return cloneValue(local); // 直前バッチはこのタブの操作を優先
  if (key === "registeredChannels") {
    return mergeArrayByKey(base, local, stored, item => item?.channelId || "");
  }
  if (key === "presets") {
    return mergeArrayByKey(base, local, stored, item => item?.id || "");
  }
  if (Array.isArray(local) && Array.isArray(stored)) {
    return mergeStringArray(base, local, stored);
  }
  if (isPlainObject(local) && isPlainObject(stored)) {
    const baseObj = isPlainObject(base) ? base : {};
    const out = {};
    for (const k of Object.keys(stored)) out[k] = cloneValue(stored[k]);
    for (const k of Object.keys(baseObj)) {
      // このタブで消したキーは、他タブが同じキーを変えていなければ消す
      if (!(k in local) && deepEqual(stored[k], baseObj[k])) delete out[k];
    }
    for (const k of Object.keys(local)) {
      if (!(k in baseObj)) {
        out[k] = k in stored && !deepEqual(stored[k], local[k])
          ? mergeStoredValue(k, undefined, local[k], stored[k])
          : cloneValue(local[k]);
      } else if (!deepEqual(local[k], baseObj[k])) {
        out[k] = mergeStoredValue(k, baseObj[k], local[k], stored[k]);
      }
    }
    return out;
  }
  return cloneValue(local);
}

// マージ結果の整合性掃除。確認済みにある分は未確認へ戻さず、
// 直前バッチは確認済みにあって未確認に無い分だけ残す（重複の安全な掃除）。
function sanitizeMergedRecords(merged, stored, { sortMergedQueue = false } = {}) {
  const processedItems = merged.processed ?? stored.processed;
  const queueItems = merged.queue ?? stored.queue;
  if (Array.isArray(processedItems) && Array.isArray(queueItems) && "queue" in merged) {
    const processedKeys = new Set(normalizeItems(processedItems).map(keyOf));
    const cleaned = normalizeItems(queueItems)
      .filter(item => !processedKeys.has(keyOf(item)));
    // 保留だけの保存等では並びを変えない。両タブの追加を合流した場合だけ整列する。
    merged.queue = sortMergedQueue ? sortQueue(cleaned) : cleaned;
  }
  if (Array.isArray(processedItems) && Array.isArray(merged.queue ?? queueItems) &&
      ("lastBatch" in merged || "queue" in merged)) {
    const processedKeys = new Set(normalizeItems(processedItems).map(keyOf));
    const queueKeys = new Set(normalizeItems(merged.queue ?? queueItems).map(keyOf));
    const lastBatchItems = merged.lastBatch ?? stored.lastBatch;
    if (Array.isArray(lastBatchItems)) {
      merged.lastBatch = normalizeItems(lastBatchItems)
        .filter(item => processedKeys.has(keyOf(item)) && !queueKeys.has(keyOf(item)));
    }
  }
  if (Array.isArray(merged.presets)) {
    // 2タブ同時作成の和集合で51件になっても、保存・書き出しが
    // 復元上限を超えないよう50件へそろえる
    merged.presets = normalizePresets(merged.presets, [], false);
    merged.targetFolderIds = [...new Set(
      merged.presets.flatMap(preset => preset.folderIds))];
    if ("selectedPresetId" in merged) {
      merged.selectedPresetId =
        normalizeSelectedPresetId(merged.selectedPresetId, merged.presets);
    }
  }
  if ((merged.queue || stored.queue) && merged.updateSelection) {
    const queueKeys = new Set(normalizeItems(merged.queue ?? stored.queue).map(keyOf));
    merged.updateSelection = Object.fromEntries(
      Object.entries(asObject(merged.updateSelection))
        .filter(([key]) => queueKeys.has(key))
        .map(([key, value]) => [key, Boolean(value)]));
  }
  return merged;
}

function adoptSavedValues(merged) {
  if ("queue" in merged) queue = normalizeItems(merged.queue);
  if ("processed" in merged) processed = normalizeItems(merged.processed);
  if ("lastBatch" in merged) lastBatch = normalizeItems(merged.lastBatch);
  if ("batchSize" in merged) batchSize = [10, 30, 50].includes(Number(merged.batchSize))
    ? Number(merged.batchSize) : 10;
  if ("uiHidden" in merged) { uiHidden = Boolean(merged.uiHidden); applyUiVisibility(); }
  if ("lastAddedMessage" in merged) {
    lastAddedMessage = normalizeLastAddedMessage(asString(merged.lastAddedMessage));
  }
  if ("channelIds" in merged) channelIds = normalizeChannelIdMap(merged.channelIds);
  if ("seenVideoIds" in merged) seenVideoIds = new Set(asStringArray(merged.seenVideoIds));
  if ("checkedChannelIds" in merged) {
    checkedChannelIds = new Set(asStringArray(merged.checkedChannelIds));
  }
  if ("feedUrls" in merged) feedUrls = normalizeFeedUrlMap(merged.feedUrls);
  if ("manualFeedUrls" in merged) manualFeedUrls = normalizeManualFeedUrls(merged.manualFeedUrls);
  if ("pendingFeedOrigins" in merged) {
    pendingFeedOrigins = normalizePendingFeedOrigins(merged.pendingFeedOrigins);
  }
  if ("permissionDialogShownOrigins" in merged) {
    permissionDialogShownOrigins =
      normalizePendingFeedOrigins(merged.permissionDialogShownOrigins);
  }
  if ("checkedWebSources" in merged) {
    checkedWebSources = new Set(asStringArray(merged.checkedWebSources));
  }
  if ("batchSizeMigratedTo10" in merged) {
    batchSizeMigratedTo10 = Boolean(merged.batchSizeMigratedTo10);
  }
  if ("backfillState" in merged) {
    backfillState = {};
    for (const [key, value] of Object.entries(asObject(merged.backfillState))) {
      if (isPlainObject(value)) backfillState[key] = sanitizeBackfillStateEntry(value);
    }
  }
  if ("updateSelection" in merged) {
    selectionState.clear();
    for (const [key, value] of Object.entries(asObject(merged.updateSelection))) {
      selectionState.set(key, Boolean(value));
    }
  }
  if ("groupTabs" in merged && $("groupTabs")) {
    $("groupTabs").checked = Boolean(merged.groupTabs);
  }
  if ("includeShorts" in merged) includeShorts = Boolean(merged.includeShorts);
  if ("presets" in merged) {
    presets = normalizePresets(merged.presets, [], includeShorts);
    includeShorts = presets.some(preset => preset.types.shorts);
  }
  if ("selectedPresetId" in merged || "presets" in merged) {
    selectedPresetId = normalizeSelectedPresetId(
      "selectedPresetId" in merged ? merged.selectedPresetId : selectedPresetId, presets);
  }
  if ("registeredChannels" in merged) {
    registeredChannels = normalizeRegisteredChannels(merged.registeredChannels);
  }
  if ("holdDuration" in merged) {
    holdDuration = normalizeHoldDuration(merged.holdDuration);
    if ($("holdDuration")) $("holdDuration").value = holdDuration;
  }
  if ("tabOpenOrder" in merged) {
    tabOpenOrder = normalizeTabOpenOrder(merged.tabOpenOrder);
    if ($("tabOpenOrder")) $("tabOpenOrder").value = tabOpenOrder;
  }
  if ("displayDensity" in merged) {
    const mergedDensity = normalizeDisplayDensity(merged.displayDensity);
    // 連続切替で古い保存が先に完了しても、新しいローカル値へ巻き戻さない
    // （土台はwriteMergedValues側で進んでいるため、後続保存のマージは壊れない）
    const superseded = mergedDensity !== displayDensity &&
      displayDensitySavesInFlight.some(entry => entry.value === mergedDensity &&
        displayDensitySavesInFlight.some(later => later.generation > entry.generation));
    if (!superseded) {
      displayDensity = mergedDensity;
      applyDisplayDensity();
    }
  }
}

// 空ガード: 未確認+確認済みが1件以上→0件になる保存は、警告して
// 「保存する／止める」を選べるようにする。見えていない画面では
// ダイアログで止まらないよう、保存を止めて記録を守る。
// 止めた場合は書き込み前に例外にするため、土台もメモリも進まない。
function recordCount(queueValue, processedValue) {
  return (Array.isArray(queueValue) ? queueValue.length : 0) +
    (Array.isArray(processedValue) ? processedValue.length : 0);
}
function isEmptyingRecords(beforeCount, afterCount) {
  return beforeCount >= 1 && afterCount === 0;
}
function confirmEmptyingRecords(beforeCount) {
  if (document.hidden) return false;
  return confirm(t(
    `未確認と確認済みの記録が${beforeCount}件ありますが、この保存で0件になります。\n` +
    "記録がすべて消えますが、保存しますか？"));
}

// 保存使用量の表示（記録パネル内）。unlimitedStorageを付けているため
// 上限はなく、容量だけを表示する（記録の肥大に気づく手がかりとして残す）。
function storageUsageInfo(bytes) {
  const safeBytes = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  const units = ["B", "KB", "MB", "GB"];
  let value = safeBytes;
  let unit = 0;
  // 1024KB／1024.0MBのような境界表示を避け、次の単位へ繰り上げる
  while (unit < units.length - 1 && value >= 1023.5) {
    value /= 1024;
    unit++;
  }
  const sizeText = unit === 0
    ? `${Math.round(value)}B`
    : value < 10 ? `${value.toFixed(1)}${units[unit]}`
    : `${Math.round(value)}${units[unit]}`;
  return { bytes: safeBytes, sizeText, text: `保存容量 ${sizeText}` };
}
let storageUsageTimer = null;
function refreshStorageUsage() {
  const el = $("storageUsage");
  if (!el || typeof chrome?.storage?.local?.getBytesInUse !== "function") return;
  clearTimeout(storageUsageTimer);
  storageUsageTimer = setTimeout(async () => {
    try {
      const info = storageUsageInfo(await chrome.storage.local.getBytesInUse(null));
      el.textContent = t(info.text, { fragments: false });
    } catch { /* 使用量が取れなくても記録の操作は止めない */ }
  }, 300);
}

// ロック内で「読み直し→三者マージ→差分だけ書く→メモリへ反映」を行う。
// 変更が無ければ書き込み自体を省く。保存失敗時は土台もメモリも進めないため、
// 後続の成功を古い巻き戻しで消すことがない。
let pendingSaveCount = 0;
async function writeMergedValues(localValues) {
  pendingSaveCount++;
  refreshBusyButtons();
  try {
    return await writeMergedValuesInner(localValues);
  } finally {
    pendingSaveCount--;
    refreshBusyButtons();
  }
}
async function writeMergedValuesInner(localValues) {
  // 呼び出し時点の値を固定する（ロック待ち中の後続変更を混ぜない）
  const localSnapshot = cloneValue(localValues);
  if (presetMigrationPending) {
    // 移行前の仮プリセット（配下フォルダ未展開）を保存すると移行が失われるため、
    // プリセット関係だけは書かない。他の記録の保存はそのまま行う。
    for (const key of ["presets", "selectedPresetId", "targetFolderIds", "includeShorts"]) {
      delete localSnapshot[key];
    }
    if (!Object.keys(localSnapshot).length) return {};
  }
  const keys = Object.keys(localSnapshot);
  // queueだけの保存でも、確認済みとの重複掃除に必要な分は読み直す
  const companionKeys = [
    ...(keys.includes("queue") ? ["processed", "lastBatch", "updateSelection"] : []),
    ...(keys.includes("processed") && !keys.includes("queue") ? ["queue"] : []),
    ...(keys.includes("updateSelection") ? ["queue"] : []),
    ...(keys.includes("presets") ? ["targetFolderIds", "selectedPresetId"] : [])
  ].filter((k, i, arr) => !keys.includes(k) && arr.indexOf(k) === i);
  // 土台も呼び出し時点で固定する。ロック待ちの間に他タブ変更を取り込んで
  // 土台だけ進むと、古いローカル値が「このタブの削除」として勝ち、
  // 他タブの追加を消してしまうため。
  const baselineSnapshot = {};
  for (const key of [...keys, ...companionKeys]) {
    baselineSnapshot[key] = cloneValue(storageBaseline[key]);
  }
  return withStorageWriteLock(async () => {
    const stored = await chrome.storage.local.get([...keys, ...companionKeys]);
    const merged = {};
    for (const key of keys) {
      merged[key] = mergeStoredValue(
        key, baselineSnapshot[key], localSnapshot[key], stored[key]);
    }
    const bothChangedQueue = keys.includes("queue") &&
      !deepEqual(localSnapshot.queue, baselineSnapshot.queue) &&
      !deepEqual(stored.queue, baselineSnapshot.queue);
    sanitizeMergedRecords(merged, stored, { sortMergedQueue: bothChangedQueue });
    if (keys.includes("queue") || keys.includes("processed")) {
      const beforeCount = recordCount(stored.queue, stored.processed);
      const afterCount = recordCount(
        "queue" in merged ? merged.queue : stored.queue,
        "processed" in merged ? merged.processed : stored.processed);
      if (isEmptyingRecords(beforeCount, afterCount) &&
          !confirmEmptyingRecords(beforeCount)) {
        throw new Error(t("記録が空になる保存を止めました（記録は消えていません）"));
      }
    }
    const toWrite = {};
    for (const key of Object.keys(merged)) {
      if (!deepEqual(merged[key], stored[key])) toWrite[key] = merged[key];
    }
    if (Object.keys(toWrite).length) await chrome.storage.local.set(toWrite);
    for (const key of Object.keys(merged)) storageBaseline[key] = cloneValue(merged[key]);
    // 設定の連続変更で、古い保存の反映が新しい入力を上書きしないようにする。
    // 土台は進んでいるため、後続保存の三者マージで新しい値が書かれる。
    const adoptMerged = { ...merged };
    for (const key of ["batchSize", "uiHidden", "groupTabs", "holdDuration", "tabOpenOrder",
                       "displayDensity", "selectedPresetId"]) {
      if (key in adoptMerged && key in localSnapshot &&
          !deepEqual(currentValueForKey(key), localSnapshot[key]) &&
          !deepEqual(currentValueForKey(key), adoptMerged[key])) {
        delete adoptMerged[key];
      }
    }
    adoptSavedValues(adoptMerged);
    if (Object.keys(toWrite).length) refreshStorageUsage();
    return merged;
  });
}

async function save() {
  if (!loaded) return; // 読み込み完了前に空データで上書きしない
  // 未確認に無い選択状態は残さない（記録の肥大化と古い選択の復活を防ぐ）
  const queueKeys = new Set(queue.map(keyOf));
  for (const key of selectionState.keys()) {
    if (!queueKeys.has(key)) selectionState.delete(key);
  }
  await writeMergedValues(currentSavePayload());
}

// 設定1つだけの保存は全記録を書き直さない（他作業の保存と競合しにくくする）
async function savePartial(values) {
  if (!loaded) return;
  await writeMergedValues(values);
}

async function saveSelection(previousSelection) {
  const attempted = new Map(selectionState);
  try {
    await savePartial({ updateSelection: Object.fromEntries(attempted) });
  } catch (error) {
    // 後続の選択変更を巻き戻さないよう、試行値のままのキーだけ戻す
    for (const [key, value] of attempted) {
      if (selectionState.get(key) === value) {
        if (previousSelection.has(key)) selectionState.set(key, previousSelection.get(key));
        else selectionState.delete(key);
      }
    }
    render(`選択状態を保存できませんでした: ${error.message}`);
  }
}

// 実行中・読み込み中は関係するボタンを無効化する
function refreshBusyButtons(batch) {
  const busy = !loaded || Boolean(busyTask) || presetMigrationPending;
  // 作業中は言語切替を止める（日本語へ戻す再読み込みで作業中の記録を失わない）。
  // 別タブ由来の言語切替も、作業が終わるまでi18n側で遅延させる。
  const languageButton = $("toggleLanguage");
  // 保存中も言語切替を止める（英語→日本語の再読み込みで保存直後の
  // 選択・保留などの変更が失われないようにする）
  const saving = pendingSaveCount > 0;
  if (languageButton) languageButton.disabled = busy || batchRunning || saving;
  window.I18N?.setBusyState?.(busy || batchRunning || saving);
  for (const id of ["checkUpdatesTop", "openBackfillDialog", "restoreState",
                    "exportState", "syncBookmarks",
                    "allowWebAccess", "openFeedUrlDialog", "groupTabs",
                    "openSubscriptionsDialog", "importSubscriptions",
                    "firstRunFolderButton", "checkAppUpdate"]) {
    const el = $(id);
    if (el) el.disabled = busy;
  }
  // 移行失敗後の再試行だけは「読み直す」を使えるようにする
  if ($("syncBookmarks")) {
    $("syncBookmarks").disabled = !loaded || Boolean(busyTask);
  }
  const presetMenuButton = $("presetMenuButton");
  if (presetMenuButton) {
    presetMenuButton.disabled = busy || batchRunning || presetSaving;
    if (presetMenuButton.disabled) closePresetMenu();
  }
  const folderButton = $("openFolderDialog");
  if (folderButton) {
    folderButton.disabled = busy || !selectedPreset();
  }
  if ($("checkUpdatesTop")) {
    $("checkUpdatesTop").disabled = busy || !presets.length;
  }
  for (const button of document.querySelectorAll(
      "[data-batch-size], [data-type-filter], [data-display-density]")) {
    button.disabled = busy || batchRunning;
  }
  for (const id of ["queueSearch", "channelFilter", "toggleHeld", "holdDuration", "tabOpenOrder"]) {
    const el = $(id);
    if (el) el.disabled = busy || batchRunning;
  }
  for (const button of document.querySelectorAll("#list .hold-button")) {
    button.disabled = busy || batchRunning;
  }
  for (const box of document.querySelectorAll("#list input[type=checkbox]")) {
    box.disabled = busy || batchRunning || showHeld;
  }
  const clearFilter = $("clearFilter");
  if (clearFilter) clearFilter.disabled = busy || batchRunning || !isFilterActive();
  renderRegisteredChannels(busy);
  const checkLabel = busyTask === "check" ? "チェック中…" : "新着チェック";
  $("checkUpdatesTop").textContent = t(checkLabel);
  const appUpdateButton = $("checkAppUpdate");
  if (appUpdateButton) {
    appUpdateButton.disabled = busy || batchRunning;
    appUpdateButton.textContent = t(busyTask === "app-update" ? "確認中…" : "アプリの更新を確認");
  }
  $("checkAll").disabled = busy || batchRunning || showHeld;
  $("uncheckAll").disabled = busy || batchRunning || showHeld;
  $("undo").disabled = busy || batchRunning || lastBatch.length === 0;
  refreshExecuteButton(batch);
}
function acquireBusy(task) {
  if (!loaded || busyTask) return false;
  // 移行完了前は同期（移行そのもの・再試行）以外を始めない
  if (presetMigrationPending && task !== "sync") return false;
  busyTask = task;
  refreshBusyButtons();
  return true;
}
function releaseBusy(task) {
  if (busyTask === task) busyTask = null;
  refreshBusyButtons();
  // busy中に破棄した他タブ変更は、終了直後に読み直して取り込む（記録を失わない）
  if (!busyTask && pendingExternalRefresh) {
    pendingExternalRefresh = false;
    setTimeout(() => {
      if (busyTask) { pendingExternalRefresh = true; return; }
      refreshFromStorage().catch(error => console.error(error));
    }, 0);
  }
}

const LOAD_KEYS = [
  "queue", "processed", "lastBatch", "batchSize", "uiHidden", "lastAddedMessage",
  "bookmarkSources", "bookmarkSync", "channelIds",
  "seenVideoIds", "checkedChannelIds", "feedUrls", "manualFeedUrls",
  "pendingFeedOrigins", "permissionDialogShownOrigins", "checkedWebSources",
  "backfillState", "batchSizeMigratedTo10", "updateSelection", "groupTabs",
  "includeShorts", "registeredChannels", "holdDuration", "tabOpenOrder", "displayDensity",
  "presets", "selectedPresetId", "targetFolderIds"
];
// 保存値をメモリへ反映し、三者マージの土台もそろえる。
function applyLoadedData(data, { migrateBatchSize = false } = {}) {
  const state = normalizeStateObject(data);
  queue = state.queue;
  processed = state.processed;
  lastBatch = state.lastBatch;
  batchSizeMigratedTo10 = state.batchSizeMigratedTo10;
  // v2.3で既定を30件から10件へ変更（既存の保存値にも一度だけ反映する）
  batchSize = migrateBatchSize && !batchSizeMigratedTo10 ? 10 : state.batchSize;
  if (migrateBatchSize) batchSizeMigratedTo10 = true;
  if (![10, 30, 50].includes(batchSize)) batchSize = 10;
  uiHidden = state.uiHidden;
  lastAddedMessage = normalizeLastAddedMessage(state.lastAddedMessage || lastAddedMessage);
  bookmarkSources = asArray(data.bookmarkSources)
    .filter(src => src && typeof src === "object" && typeof src.url === "string")
    .map(src => ({
      bookmarkId: asString(src.bookmarkId),
      categoryFolderId: asString(src.categoryFolderId),
      categoryFolderIds: asStringArray(src.categoryFolderIds),
      title: asString(src.title),
      titles: asStringArray(src.titles),
      category: asString(src.category),
      categories: asStringArray(src.categories),
      url: src.url,
      type: asString(src.type)
    }));
  bookmarkSync = (data.bookmarkSync && typeof data.bookmarkSync === "object"
    && !Array.isArray(data.bookmarkSync)) ? data.bookmarkSync : null;
  channelIds = state.channelIds;
  seenVideoIds = new Set(state.seenVideoIds);
  checkedChannelIds = new Set(state.checkedChannelIds);
  feedUrls = state.feedUrls;
  manualFeedUrls = state.manualFeedUrls;
  pendingFeedOrigins = state.pendingFeedOrigins;
  permissionDialogShownOrigins = state.permissionDialogShownOrigins;
  checkedWebSources = new Set(state.checkedWebSources);
  backfillState = state.backfillState;
  selectionState.clear();
  for (const [id, v] of Object.entries(state.updateSelection)) selectionState.set(id, v);
  if ($("groupTabs")) $("groupTabs").checked = state.groupTabs;
  includeShorts = state.includeShorts;
  presetMigrationPending = !Array.isArray(data.presets);
  presets = state.presets;
  selectedPresetId = state.selectedPresetId;
  registeredChannels = state.registeredChannels;
  holdDuration = state.holdDuration;
  tabOpenOrder = state.tabOpenOrder;
  displayDensity = state.displayDensity;
  applyDisplayDensity();
  if ($("holdDuration")) $("holdDuration").value = holdDuration;
  if ($("tabOpenOrder")) $("tabOpenOrder").value = tabOpenOrder;
  applyUiVisibility();
  renderPresetControls();
  // 土台は「読み込んだ保存値そのもの」。正規化や移行による差分は
  // このタブの変更として扱い、次の保存で書き込む。
  storageBaseline = {};
  for (const key of SAVE_KEYS) storageBaseline[key] = cloneValue(data[key]);
}

// 他タブ変更の取り込み・保存失敗時の復旧用。再読込だけを行い、保存はしない。
async function refreshFromStorage({ allowBusy = false, message = "" } = {}) {
  if (!loaded || (busyTask && !allowBusy)) {
    if (busyTask) pendingExternalRefresh = true;
    return false;
  }
  const previousStatus = statusMessage;
  const previousLastAdded = lastAddedMessage;
  const data = await chrome.storage.local.get(LOAD_KEYS);
  if (busyTask && !allowBusy) { pendingExternalRefresh = true; return false; }
  applyLoadedData(data);
  pendingExternalRefresh = false;
  statusMessage = message || (previousStatus && previousStatus !== previousLastAdded
    ? previousStatus : "");
  renderBookmarkStatus();
  render();
  return true;
}

// 保存失敗時は保存済み状態へ戻す。読み直せない場合だけ控えへ戻す。
async function reloadOrRollback(restoreSnapshot, message) {
  const reloaded = await refreshFromStorage({ allowBusy: true, message })
    .catch(() => false);
  if (!reloaded) restoreSnapshot();
  return reloaded;
}

// 起動時の保存は移行に必要なキーだけに絞る。全保存すると、正規化で
// 落ちた分や空・壊れた保存値が、開いただけで「削除」として確定してしまう。
// 移行が要るのは、表示件数の一度だけの変更（batchSizeMigratedTo10）と
// Shortsチェック済み印の移行（checkedChannelIds）の2つ。プリセット移行は
// 同期側（shared.js）が保存する。その他の正規化の差分はメモリ側だけに
// 残し、次の通常保存で書き込む（空になる場合は空ガードで守る）。
function startupMigrationPayload(data) {
  const payload = {};
  if (data.batchSizeMigratedTo10 !== true) {
    payload.batchSize = batchSize;
    payload.batchSizeMigratedTo10 = true;
  }
  if (!(Array.isArray(data.checkedChannelIds) &&
        data.checkedChannelIds.includes("__shorts_checked_migrated__"))) {
    payload.checkedChannelIds = [...checkedChannelIds];
  }
  return payload;
}
async function saveStartupMigration(data) {
  const payload = startupMigrationPayload(data);
  if (Object.keys(payload).length) await savePartial(payload);
}

async function load() {
  loaded = false;
  refreshBusyButtons();
  try {
    const data = await chrome.storage.local.get(LOAD_KEYS);
    applyLoadedData(data, { migrateBatchSize: true });
    renderBookmarkStatus();
    statusMessage = ""; // 読み込んだ lastAddedMessage を古い状態文で隠さない
    loaded = true;
    refreshBusyButtons();
    refreshStorageUsage();
    installInnertubePlayerRule();
    if (!Array.isArray(data.presets)) {
      // プリセット移行は同期側で配下フォルダまで展開してから保存する。
      // 先に画面側の仮プリセットを保存すると、配下が落ちる場合がある。
      try {
        await syncBookmarksFromFolder("migrate-presets");
        saveStartupMigration(data).catch(error => {
          console.error(error);
          render(`起動時の設定保存に失敗しました: ${error.message}`);
        });
      } catch (error) {
        renderBookmarkStatus(`ブックマーク同期に失敗しました: ${error.message}`);
      }
      render();
    } else {
      saveStartupMigration(data).catch(error => {
          console.error(error);
          render(`起動時の設定保存に失敗しました: ${error.message}`);
        });
      syncBookmarksFromFolder("page-open")
        .then(() => render())
        .catch(error =>
          renderBookmarkStatus(`ブックマーク同期に失敗しました: ${error.message}`));
      render();
    }
    return true;
  } catch (error) {
    console.error(error);
    loaded = false;
    render(`読み込みに失敗しました: ${error.message}（ページを再読み込みしてください）`);
    renderBookmarkStatus(`読み込みに失敗しました: ${error.message}`);
    refreshBusyButtons();
    return false;
  }
}

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[c]));
}
function titleHtml(title, latinTitle) {
  const escaped = escapeHtml(title);
  if (!latinTitle) return escaped;
  return escaped.replace(/[A-Za-z]{6,}/g, word => {
    const points = new Set();
    for (let i = 3; i < word.length - 2; i++) {
      if (/[a-z]/.test(word[i - 1]) && /[A-Z]/.test(word[i])) points.add(i);
    }
    const vowels = [...word.matchAll(/[aeiouy]+/gi)].map(m => [m.index, m.index + m[0].length]);
    for (let k = 0; k < vowels.length - 1; k++) {
      const end = vowels[k][1];
      const next = vowels[k + 1][0];
      const point = next - end >= 2 ? next - 1 : end;
      if (point >= 3 && word.length - point >= 3) points.add(point);
    }
    let result = "";
    let last = 0;
    for (const point of [...points].sort((a, b) => a - b)) {
      result += word.slice(last, point) + "\u00ad";
      last = point;
    }
    return result + word.slice(last);
  });
}

function isFilterActive() {
  return Boolean(queueSearchText.trim() || queueChannelFilter || queueTypeFilter !== "all");
}
function refreshFilterControls() {
  for (const button of document.querySelectorAll("[data-type-filter]")) {
    const active = button.dataset.typeFilter === queueTypeFilter;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  }
}
// タイトルが枠（標準・リスト3行／コンパクト2行）からはみ出したカードだけ
// 「…」を表示する。最大50件の読み取りを先にまとめてからクラスを書き換え、
// レイアウトスラッシングを避ける。描画・密度切替・言語切替・幅変更の
// いずれでも、次フレームに1回だけ判定する（連続呼び出しはまとめる）。
let titleTruncationFrame = 0;
let titleTruncationResizeTimer = null;
function updateTitleTruncation() {
  titleTruncationFrame = 0;
  const wraps = [...document.querySelectorAll("#list .title-wrap")];
  const truncated = wraps.map(wrap => wrap.scrollHeight > wrap.clientHeight + 2);
  wraps.forEach((wrap, i) => {
    if (wrap.classList.contains("is-truncated") !== truncated[i]) {
      wrap.classList.toggle("is-truncated", truncated[i]);
    }
  });
}
function scheduleTitleTruncation() {
  if (titleTruncationFrame) return;
  titleTruncationFrame = requestAnimationFrame(updateTitleTruncation);
}
window.addEventListener("resize", () => {
  clearTimeout(titleTruncationResizeTimer);
  titleTruncationResizeTimer = setTimeout(scheduleTitleTruncation, 100);
});
window.addEventListener("i18n:applied", () => {
  renderPresetControls();
  scheduleTitleTruncation();
});
document.fonts?.ready?.then(scheduleTitleTruncation).catch(() => {});
function applyDisplayDensity() {
  displayDensity = normalizeDisplayDensity(displayDensity);
  document.body.classList.toggle("density-compact", displayDensity === "compact");
  document.body.classList.toggle("density-list", displayDensity === "list");
  for (const button of document.querySelectorAll("[data-display-density]")) {
    const active = button.dataset.displayDensity === displayDensity;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  }
  scheduleTitleTruncation();
}
function presetQueue() {
  return queue.filter(item => itemMatchesActivePreset(item));
}

let lastBadgeStateKey = null;
// アイコンの件数は選択中プリセット分（「全て」は合計、保留中を除く）。
// 所属判定は画面側が正なので、画面から背景へ件数と、保留中の期限一覧を渡す。
// 画面を閉じている間に期限が来たら、背景側が期限を過ぎた分だけ件数を増やす。
function badgeStateFor(items, now = Date.now()) {
  let count = 0;
  const expiries = [];
  for (const item of items) {
    if (!isHeld(item, now)) { count++; continue; }
    const { heldUntil, time } = parsedHeldUntil(item);
    if (heldUntil && heldUntil !== "next-check" && heldUntil !== "indefinite" &&
        Number.isFinite(time) && time > now) expiries.push(time);
  }
  expiries.sort((a, b) => a - b);
  return { count, expiries };
}
function syncBadgeCount() {
  if (!loaded) return;
  // プリセットが無いときは未確認全件を出す（残っているのに0と見せない）
  const { count, expiries } = badgeStateFor(
    presets.length ? presetQueue() : queue);
  const key = JSON.stringify([count, expiries]);
  if (key === lastBadgeStateKey) return;
  lastBadgeStateKey = key;
  chrome.storage?.local?.set({ badgeCount: count, badgeHeldExpiries: expiries })
    .catch(() => {
      // 書き込みに失敗したら次回描画で再試行する
      if (lastBadgeStateKey === key) lastBadgeStateKey = null;
    });
}
// 開いている画面では、次回保留期限で1回だけ再描画してカードと残数を戻す。
// 保留期間は最長1週間なので setTimeout の上限には当たらない。
let holdExpiryTimer = null;
function scheduleHoldExpiryRender() {
  clearTimeout(holdExpiryTimer);
  holdExpiryTimer = null;
  if (!loaded || !Number.isFinite(pruneNextExpiry)) return;
  const delay = Math.max(0, pruneNextExpiry - Date.now()) + 50;
  holdExpiryTimer = setTimeout(() => {
    holdExpiryTimer = null;
    if (loaded) render();
  }, delay);
}
function viewQueue() {
  pruneExpiredHolds();
  return presetQueue().filter(v => showHeld ? isHeld(v) : !isHeld(v));
}
function filteredQueue() {
  const query = queueSearchText.trim().toLocaleLowerCase(window.I18N?.locale() || "ja-JP");
  const filtered = viewQueue().filter(v => {
    if (queueTypeFilter !== "all" && itemType(v) !== queueTypeFilter) return false;
    if (queueChannelFilter && (v.channel_title || "") !== queueChannelFilter) return false;
    if (!query) return true;
    return `${v.title || ""} ${v.channel_title || ""}`.toLocaleLowerCase(window.I18N?.locale() || "ja-JP").includes(query);
  });
  return showHeld ? sortHeldItems(filtered) : filtered;
}
let channelFilterCache = { queue: null, showHeld: null, typeFilter: null, pruneVersion: -1, presetKey: "", sources: null, channelIds: null, channelIdCount: -1, registered: null, bookmarkSync: null, lang: "", channels: [] };
function refreshChannelFilterOptions() {
  const select = $("channelFilter");
  if (!select) return;
  pruneExpiredHolds();
  let channels;
  const presetKey = `${selectedPresetId}|${presets.map(preset =>
    `${preset.id}:${preset.folderIds.join(",")}:${preset.types.video}/${preset.types.shorts}/${preset.types.web}/${preset.includeRegistered}`).join("|")}`;
  if (channelFilterCache.queue === queue &&
      channelFilterCache.showHeld === showHeld &&
      channelFilterCache.typeFilter === queueTypeFilter &&
      channelFilterCache.pruneVersion === pruneVersion &&
      channelFilterCache.presetKey === presetKey &&
      channelFilterCache.sources === bookmarkSources &&
      channelFilterCache.channelIds === channelIds &&
      channelFilterCache.channelIdCount === Object.keys(channelIds).length &&
      channelFilterCache.registered === registeredChannels &&
      channelFilterCache.bookmarkSync === bookmarkSync &&
      channelFilterCache.lang === (window.I18N?.lang || "ja")) {
    channels = channelFilterCache.channels;
  } else {
    channels = [...new Set(viewQueue()
      .filter(v => queueTypeFilter === "all" || itemType(v) === queueTypeFilter)
      .map(v => v.channel_title || "").filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, window.I18N?.locale() || "ja-JP"));
    channelFilterCache = { queue, showHeld, typeFilter: queueTypeFilter, pruneVersion, presetKey, sources: bookmarkSources, channelIds, channelIdCount: Object.keys(channelIds).length, registered: registeredChannels, bookmarkSync, lang: window.I18N?.lang || "ja", channels };
  }
  // 選択中の対象が選択肢に無くても黙って消さない。選択肢へ残して表示し、
  // 利用者が「クリア」や別の対象で解除できるようにする。
  const missingSelected = queueChannelFilter && !channels.includes(queueChannelFilter)
    ? queueChannelFilter : "";
  const key = channels.join("\u0000") + "\u0001" + missingSelected;
  if (key !== channelFilterOptionsKey) {
    channelFilterOptionsKey = key;
    const options = missingSelected ? [missingSelected, ...channels] : channels;
    select.innerHTML = `<option value="">${escapeHtml(t("全ての対象"))}</option>` +
      options.map(name => `<option class="channel-filter-option" value="${escapeHtml(name)}">${escapeHtml(name)}</option>`).join("");
  }
  if (select.value !== queueChannelFilter) select.value = queueChannelFilter;
}

// 検索入力直後（再描画待ち）の実行・全てチェック・保留は、検索前の
// 表示分へ作用させない。まず検索結果へ描き替えて、その操作は行わない。
function consumePendingQueueSearch() {
  if (!queueSearchTimer) return false;
  clearTimeout(queueSearchTimer);
  queueSearchTimer = null;
  render();
  return true;
}
// 画面に表示中のカード（DOMのdata-key列）を正とする。検索デバウンス中や
// 保留期限切れ直後でも、見えていないカードを実行対象にしない。
// 表示中カードがqueueに無ければitemsはnull（実行せず再描画する）。
function displayedCards() {
  const boxes = [...document.querySelectorAll("#list input[type=checkbox][data-key]")];
  const byKey = new Map(queue.map(v => [keyOf(v), v]));
  const items = [];
  let missing = false;
  for (const box of boxes) {
    const item = byKey.get(box.dataset.key);
    if (!item) missing = true;
    else items.push(item);
  }
  return { boxes, items: missing ? null : items };
}

function refreshExecuteButton(batch) {
  if (batch === undefined) {
    const displayed = displayedCards();
    batch = displayed.items ??
      Array.from({ length: displayed.boxes.length });
  }
  const btn = $("openBatch");
  btn.disabled = !loaded || batchRunning || Boolean(busyTask) ||
    presetMigrationPending || showHeld || batch.length === 0;
  const open = batch.filter(v => v && selectionState.get(keyOf(v)) !== false).length;
  const label = showHeld
    ? "保留中のカードは開けません"
    : !batch.length
      ? "未確認はありません"
      : `チェックした内容を開いて、この${batch.length}件を確認済みにする`;
  $("openBatchLabel").textContent = t(label, { fragments: false });
  btn.querySelector(".batch-count-badge").textContent = String(open);
  btn.title = t(`開く${open}件`, { fragments: false });
  btn.setAttribute("aria-label", t(`${label}（開く${open}件）`, { fragments: false }));
}

function render(message = "") {
  pruneExpiredHolds();
  scheduleHoldExpiryRender();
  renderPresetControls();
  refreshChannelFilterOptions();
  const filtered = filteredQueue();
  const batch = filtered.slice(0, batchSize);
  const batches = Math.ceil(filtered.length / batchSize);
  const scopedQueue = presetQueue();
  const heldCount = scopedQueue.filter(v => isHeld(v)).length;
  syncBadgeCount();
  const viewCount = showHeld ? heldCount : scopedQueue.length - heldCount;
  const viewLabel = showHeld ? "保留中" : "未確認";
  const typeHiddenCount = typeHiddenQueueCount(
    queue.filter(v => showHeld ? isHeld(v) : !isHeld(v)));
  const typeHiddenText = typeHiddenCount
    ? `<span class="status-type-hidden">${escapeHtml(t(showHeld
        ? `種別設定で非表示の保留中が${typeHiddenCount}件あります`
        : `種別設定で非表示の未確認が${typeHiddenCount}件あります`, { fragments: false }))}</span>`
    : "";
  const statusLine = isFilterActive()
    ? `<span class="status-line"><span class="status-count">${escapeHtml(t(`${viewLabel}${viewCount}件中${filtered.length}件`, { fragments: false }))}</span> <span class="status-batches">${escapeHtml(t(`(絞り込み中・残り${batches}バッチ)`, { fragments: false }))}</span>${typeHiddenText}</span>`
    : `<span class="status-line"><span class="status-count">${escapeHtml(t(`${viewLabel}${viewCount}件`, { fragments: false }))}</span> <span class="status-batches">${escapeHtml(t(`(残り${batches}バッチ)`, { fragments: false }))}</span>${typeHiddenText}</span>`;
  const toggleHeld = $("toggleHeld");
  if (toggleHeld) {
    toggleHeld.textContent = t(`保留中 ${heldCount}件`, { fragments: false });
    toggleHeld.classList.toggle("active", showHeld);
    toggleHeld.setAttribute("aria-pressed", String(showHeld));
  }
  if (message.startsWith("新着チェック済") || message.startsWith("作業を停止しました")) {
    lastAddedMessage = normalizeLastAddedMessage(message);
    statusMessage = lastAddedMessage; // 古い状態文に隠れないようにする
  } else if (message) statusMessage = message;
  const shownMessage = statusMessage || lastAddedMessage;
  const shownMessageText = t(shownMessage, { fragments: false });
  $("status").innerHTML = statusLine +
    `<span class="status-message" title="${escapeHtml(shownMessageText)}">${escapeHtml(shownMessageText)}</span>`;
  for (const button of document.querySelectorAll("[data-batch-size]")) {
    const active = Number(button.dataset.batchSize) === batchSize;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  }
  refreshFilterControls();
  refreshBusyButtons(batch);

  $("list").innerHTML = batch.length ? batch.map((v, i) => {
    const channel = v.channel_title || "";
    const key = keyOf(v);
    const listUrl = listPageUrl(v);
    const duration = formatDuration(v.lengthSeconds);
    let hue = 210;
    if (channel) { let h = 0; for (const ch of channel) h = (h * 31 + ch.codePointAt(0)) % 360; hue = h; }
    const initial = channel.slice(0, 1) || "?";
    const heldLabel = showHeld ? formatHeldLabel(v) : "";
    const latinTitle = /[A-Za-z]+(?:[ '\u2019-][A-Za-z]+)+/.test(v.title || "") || (!/[\u3040-\u30ff\u3400-\u9fff]/.test(v.title || "") && /[A-Za-z]/.test(v.title || ""));
    const holdButton = showHeld
      ? `<button type="button" class="hold-button" data-hold-key="${escapeHtml(key)}" aria-label="保留を解除する" title="保留を解除する" ${!loaded || batchRunning || busyTask || presetMigrationPending ? "disabled" : ""}>解除</button>`
      : `<button type="button" class="hold-button" data-hold-key="${escapeHtml(key)}" aria-label="保留する" title="保留（${escapeHtml(holdDurationLabel(holdDuration))}）" ${!loaded || batchRunning || busyTask || presetMigrationPending ? "disabled" : ""}>保留</button>`;
    return `
    <label class="item" tabindex="0">
      <div class="thumb-wrap">${v.thumbnail ? `<img src="${escapeHtml(v.thumbnail)}" alt="" loading="lazy" decoding="async">` : ""}
        <input class="pick" type="checkbox" data-index="${i}" data-key="${escapeHtml(key)}" data-video-id="${escapeHtml(v.video_id || "")}" aria-label="この項目を開く対象として選択する" ${!loaded || batchRunning || busyTask || presetMigrationPending || showHeld ? "disabled" : ""} ${selectionState.get(key) === false ? "" : "checked"}>
      <div class="card-foot">${isShort(v) ? `<span class="shorts-chip">ショート</span>` : ""}</div>
        ${duration ? `<span class="duration-badge">${duration}</span>` : ""}
      </div>
      <div class="published-date"><span class="channel"><span class="avatar" style="background:hsl(${hue},45%,42%)" aria-hidden="true">${escapeHtml(initial)}</span><span class="channel-name">${escapeHtml(channel)}</span></span><span class="date">${escapeHtml(window.I18N ? I18N.formatCardDate(v.published) : (v.published || "").slice(0, 10).replaceAll("-", "/"))}</span></div>
      <div class="title-wrap${listUrl ? " has-list" : ""}${latinTitle ? " latin-title" : ""}"><span class="title-spacer" aria-hidden="true"></span><span class="card-actions"><span class="title-ellipsis" aria-hidden="true">…</span>${holdButton}${listUrl ? `<a class="source-link" href="${escapeHtml(listUrl)}" target="_blank" rel="noopener" title="一覧ページを開く">一覧</a>` : ""}</span><span class="title" title="${escapeHtml(v.title)}"><a${latinTitle ? ' lang="en"' : ""} href="${escapeHtml(v.url)}" target="_blank" rel="noopener">${titleHtml(v.title, latinTitle)}</a></span></div>${heldLabel ? `<div class="held-until">保留: ${escapeHtml(heldLabel)}</div>` : ""}
    </label>`;
  }).join("") : (viewCount && queueTypeFilter !== "all" && !queueSearchText.trim() && !queueChannelFilter
    ? `<div class="empty"><strong>${showHeld
        ? (queueTypeFilter === "youtube" ? "保留中のYouTube動画はありません" : "保留中のWeb記事はありません")
        : (queueTypeFilter === "youtube" ? "未確認のYouTube動画はありません" : "未確認のWeb記事はありません")}</strong>「クリア」で種別の絞り込みを解除できます。</div>`
    : showHeld && isFilterActive() && heldCount
    ? '<div class="empty"><strong>絞り込みに合う保留はありません</strong>検索条件を変えるか、「クリア」で絞り込みを解除してください。</div>'
    : showHeld
    ? '<div class="empty"><strong>保留中の未確認はありません</strong>カードの「保留」を押すと、ここに集まります。</div>'
    : isFilterActive() && viewCount
    ? '<div class="empty"><strong>絞り込みに合う未確認はありません</strong>検索条件を変えるか、「クリア」で絞り込みを解除してください。</div>'
    : !presets.length
    ? `<div class="empty"><strong>プリセットがありません</strong>「プリセットを管理」からプリセットを作成してください。未確認・確認済み記録は消えていません。${queue.filter(v => !isHeld(v)).length ? `非表示の未確認が${queue.filter(v => !isHeld(v)).length}件あります。` : ""}</div>`
    : selectedPreset() && !selectedPreset().folderIds.length &&
        !(selectedPreset().includeRegistered && registeredChannels.length)
    ? '<div class="empty"><strong>対象フォルダが選択されていません</strong>「対象フォルダ」ボタンから、このプリセットでチェックしたいチャンネル・サイトのブックマークが入ったフォルダを選んでください。</div>'
    : selectedFoldersAllDeleted() &&
        !activePresets().some(item => item.includeRegistered && registeredChannels.length)
    ? (() => {
        const hiddenCount = queue.filter(v =>
          !isHeld(v) && !itemMatchesActivePreset(v)).length;
        return `<div class="empty"><strong>選択中の対象フォルダが見つかりません</strong>ブックマークで削除された可能性があります。「対象フォルダ」ボタンから選び直してください。${hiddenCount ? `非表示の未確認が${hiddenCount}件あります。` : ""}</div>`;
      })()
    : bookmarkSync && !bookmarkSync.folderFound && !registeredChannels.length
    ? '<div class="empty"><strong>対象フォルダが選択されていません</strong>「対象フォルダ」ボタンから、チェックしたいチャンネル・サイトのブックマークが入ったフォルダを選んでください。フォルダがまだない場合は、ブックマークにフォルダを作り、チャンネルの動画一覧ページやサイトをブックマークしてから指定してください。</div>'
    : (() => {
        const hiddenCount = queue.filter(v =>
          !isHeld(v) && !itemMatchesActivePreset(v)).length;
        return `<div class="empty"><strong>未確認の項目はありません</strong>「新着チェック」で最新の動画・記事を取得できます。${hiddenCount ? `対象外・種別設定などで非表示の未確認が${hiddenCount}件あります。` : ""}</div>`;
      })());
  scheduleTitleTruncation();
}

function listPageUrl(v) {
  const id = String(v.channel_id || "");
  if (/^UC[A-Za-z0-9_-]{22}$/.test(id)) return `https://www.youtube.com/channel/${id}/videos`;
  if (id.startsWith("web:")) return id.slice(4);
  return "";
}

async function openBatch() {
  if (!loaded || batchRunning || busyTask || showHeld || operationStarting) return;
  operationStarting = true;
  try {
    const { acquired } = await withOperationLock(openBatchInner);
    if (!acquired) {
      render("別のタブで作業中です。終わってからもう一度実行してください");
    }
  } finally { operationStarting = false; }
}
async function openBatchInner() {
  if (!loaded || batchRunning || busyTask || showHeld) return;
  if (consumePendingQueueSearch()) return;
  // 再計算したバッチではなく、表示中DOMのdata-key列から実行分を構成する。
  // 表示中カードがqueueに無い・保留中になっている場合は実行せず再描画する。
  const { boxes, items: batch } = displayedCards();
  if (!boxes.length) return;
  const displayedKeys = boxes.map(el => el.dataset.key);
  if (!batch || new Set(displayedKeys).size !== displayedKeys.length ||
      batch.some(v => isHeld(v))) {
    render();
    return;
  }
  if (!acquireBusy("batch")) return;
  batchRunning = true;
  clearTimeout(queueSearchTimer); queueSearchTimer = null; // 実行中に検索の再描画で表示を差し替えない
  const checkedKeys = new Set(
    boxes.filter(el => el.checked).map(el => el.dataset.key));
  // 保存に失敗したらメモリ上の変更を戻すための控え
  const snapshot = {
    queue, processed: [...processed], lastBatch,
    selection: new Map(selectionState)
  };
  try {
    const checkedItems = batch.filter(v => checkedKeys.has(keyOf(v)));
    refreshBusyButtons(batch); // 表示は差し替えず、実行中は操作だけ無効化する
    // タブはチャンネルごとにまとめ、設定の順番（古い順／新しい順）で開く
    const toOpen = orderItemsForTabOpening(checkedItems, tabOpenOrder);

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
          title: t(`YouTube確認 ${now.getMonth() + 1}/${now.getDate()} ${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`),
          color: "red",
          collapsed: false
        });
      } catch (error) {
        console.error(error);
        failures.push(`タブをグループ化できませんでした: ${error.message}`);
      }
    }

    const now = new Date().toISOString();
    lastBatch = batch.map(video => ({
      ...video,
      status: checkedKeys.has(keyOf(video)) ? "opened" : "skipped",
      checked: checkedKeys.has(keyOf(video)),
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
      const message = `保存に失敗しました: ${error.message}（タブ${openedCount}件は開き済みです。再実行すると重複するので注意してください）` +
        (failures.length ? `／失敗: ${failures.join("、")}` : "");
      await reloadOrRollback(() => {
        queue = snapshot.queue;
        processed = snapshot.processed;
        lastBatch = snapshot.lastBatch;
        selectionState.clear();
        for (const [key, value] of snapshot.selection) selectionState.set(key, value);
      }, message);
      render(message);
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
  if (!loaded || batchRunning || busyTask || !lastBatch.length || operationStarting) return;
  operationStarting = true;
  try {
    const { acquired } = await withOperationLock(async () => {
      if (!loaded || batchRunning || !lastBatch.length || !acquireBusy("batch")) return;
      try { await undoInner(); } finally { releaseBusy("batch"); }
    });
    if (!acquired) {
      render("別のタブで作業中です。終わってからもう一度実行してください");
    }
  } finally { operationStarting = false; }
}
async function undoInner() {
  const batch = lastBatch;
  const snapshot = {
    queue, processed, lastBatch, selection: new Map(selectionState)
  };
  const ids = new Set(batch.map(keyOf));
  processed = processed.filter(v => !ids.has(keyOf(v)));
  queue = sortQueue([...batch.map(({ status, processed_at, checked, held_until, ...v }) => ({ ...v, status: "new" })), ...queue]);
  for (const v of batch) {
    selectionState.set(keyOf(v),
      v.checked !== undefined ? Boolean(v.checked) : v.status === "opened");
  }
  lastBatch = [];
  try {
    await save();
  } catch (error) {
    console.error(error);
    const message = `直前のバッチを戻せませんでした: ${error.message}`;
    await reloadOrRollback(() => {
      queue = snapshot.queue;
      processed = snapshot.processed;
      lastBatch = snapshot.lastBatch;
      selectionState.clear();
      for (const [key, value] of snapshot.selection) selectionState.set(key, value);
    }, message);
    render(message);
    return;
  }
  render(`直前のバッチ${batch.length}件を未確認に戻しました（開いたタブは閉じていません）`);
}

// ---- 記録の書き出し・復元 ----
const BACKUP_KEYS = [
  "queue", "processed", "lastBatch", "batchSize", "uiHidden", "lastAddedMessage",
  "channelIds", "seenVideoIds", "checkedChannelIds",
  "feedUrls", "manualFeedUrls", "pendingFeedOrigins", "permissionDialogShownOrigins", "checkedWebSources", "batchSizeMigratedTo10", "backfillState",
  "targetFolderId", "targetFolderName", "targetFolderIds", "knownFolderIds",
  "updateSelection", "groupTabs", "includeShorts", "registeredChannels", "holdDuration", "tabOpenOrder", "displayDensity",
  "presets", "selectedPresetId", "theme"
];

function folderPathsFromTree(tree) {
  // パスには最上位フォルダ名（ブックマーク バー等）を含める。
  // 含めないと、バー直下とその他直下の同名フォルダが同じパスになり衝突する。
  // 旧バックアップ（最上位名なしパス）の復元用に、最上位名を除いた
  // パスから候補を引ける表も返す（候補が1件のときだけ使う）。
  const byId = new Map();
  const byPath = new Map();
  const byLegacyPath = new Map();
  const walk = (node, path, depth) => {
    if (!node || node.url) return;
    if (depth > 0 && path) {
      byId.set(node.id, path);
      if (!byPath.has(path)) byPath.set(path, node.id);
      const legacyPath = path.split(" / ").slice(1).join(" / ");
      if (legacyPath) {
        if (!byLegacyPath.has(legacyPath)) byLegacyPath.set(legacyPath, []);
        byLegacyPath.get(legacyPath).push(node.id);
      }
    }
    for (const child of node.children || []) {
      const childPath = depth === 0 ? (child.title || "")
        : `${path} / ${child.title}`;
      walk(child, childPath, depth + 1);
    }
  };
  for (const root of tree || []) walk(root, "", 0);
  return { byId, byPath, byLegacyPath };
}
// 復元時のフォルダ解決。IDが現存すればIDを優先し、無い場合だけパスで探す。
// パスは最上位名ありを先に、旧形式（最上位名なし）は候補が1件のときだけ使う。
function resolveFolderId(id, path, { byId, byPath, byLegacyPath }) {
  if (id && byId.has(id)) return id;
  if (path && byPath.has(path)) return byPath.get(path);
  const legacyCandidates = path ? byLegacyPath.get(path) : null;
  if (legacyCandidates?.length === 1) return legacyCandidates[0];
  return "";
}

async function exportState() {
  if (!loaded || busyTask || operationStarting) return;
  operationStarting = true;
  try {
    // 別タブでバッチ実行・復元中なら、その結果が含まれない場合がある旨を添える。
    // 書き出し自体は止めない（救済経路を塞がない）。
    const { acquired } = await withOperationLock(() => exportStateInner(false));
    if (!acquired) await exportStateInner(true);
  } finally { operationStarting = false; }
}
async function exportStateInner(otherTabBusy) {
  if (!acquireBusy("export")) return;
  try {
    // 事前の保存が失敗しても（容量上限など）、保存済みの状態から書き出す。
    // 救済のための書き出しまで塞がないため。未保存分は含まれない。
    let saveFailed = false;
    try {
      await save();
    } catch (error) {
      saveFailed = true;
      console.error(error);
    }
    const state = await chrome.storage.local.get(BACKUP_KEYS);
    const tree = await chrome.bookmarks.getTree();
    const { byId } = folderPathsFromTree(tree);
    const exportedPresets = normalizePresets(
      state.presets, state.targetFolderIds, state.includeShorts);
    // 保存側に51件以上残っていても、自分の書き出しを復元できる形にする
    state.presets = exportedPresets;
    const cardFolderIds = [...(state.queue || []), ...(state.processed || []),
      ...(state.lastBatch || [])]
      .flatMap(item => Array.isArray(item?.source_folder_ids)
        ? item.source_folder_ids : []);
    const targetFolderIds = [...new Set([
      ...exportedPresets.flatMap(preset => preset.folderIds), ...cardFolderIds])];
    const targetFolders = targetFolderIds.map(id => ({ id, path: byId.get(id) || "" }));
    const presetFolders = exportedPresets
      .map(preset => ({
        presetId: preset.id,
        folders: preset.folderIds.map(id => ({ id, path: byId.get(id) || "" }))
      }));
    // テーマはlocalStorage側が正。書き出しへ含めて復元できるようにする
    const currentTheme = savedTheme();
    if (currentTheme) state.theme = currentTheme;
    else delete state.theme;
    const payload = {
      app: "update-checker",
      formatVersion: 1,
      exportedAt: new Date().toISOString(),
      targetFolders,
      presetFolders,
      state
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "");
    a.href = URL.createObjectURL(blob);
    a.download = `update-checker-backup-${stamp}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    render(saveFailed
      ? "保存できなかったため、保存済みの記録を書き出しました（画面の未保存分は含まれていません）"
      : otherTabBusy
        ? "記録を書き出しました（別のタブで作業中のため、その結果は含まれていない場合があります）"
        : "記録を書き出しました");
    refreshStorageUsage();
  } finally {
    releaseBusy("export");
  }
}

const MAX_RESTORE_FILE_BYTES = 64 * 1024 * 1024;
// 復元ファイルの検証。壊れたファイルで今の記録を消さないよう、
// 型が合わない・http/https以外のアイテムURLを含む場合は全体を拒否する。
// 未知フィールドは正規化のホワイトリストで落とし、持ち回らない。
// nullは欠落として扱う（対象フォルダ等がnullでも全体を拒否しない）
const hasBackupKey = (raw, key) =>
  isPlainObject(raw) && key in raw && raw[key] !== null;
function validateBackupItems(list) {
  if (!Array.isArray(list) || list.length > 200000) return false;
  for (const item of list) {
    if (item === null) continue;
    if (!isPlainObject(item)) return false;
    for (const key of ITEM_STRING_KEYS) {
      if (key in item && item[key] !== null && typeof item[key] !== "string") return false;
      if (typeof item[key] === "string" && item[key].length >
          (key === "thumbnail" ? MAX_DATA_THUMBNAIL_LENGTH : MAX_ITEM_STRING_LENGTH)) {
        return false;
      }
    }
    if (item.url && !isHttpUrl(item.url)) return false;
    if (item.thumbnail && !isHttpUrl(item.thumbnail) &&
        !/^data:image\//i.test(item.thumbnail) && !item.thumbnail.startsWith("//")) {
      return false;
    }
    for (const key of ["categories", "bookmark_titles", "source_folder_ids", "source_urls"]) {
      if (key in item && item[key] !== null && !Array.isArray(item[key]) &&
          typeof item[key] !== "string") {
        return false;
      }
      if (Array.isArray(item[key]) &&
          item[key].some(value => value !== null && typeof value !== "string")) return false;
    }
    if ("lengthSeconds" in item && item.lengthSeconds !== null && typeof item.lengthSeconds !== "number") return false;
    if ("held_until" in item && item.held_until !== null && typeof item.held_until !== "string") return false;
    if ("checked" in item && item.checked !== null && typeof item.checked !== "boolean") return false;
    if ("source_registered" in item && item.source_registered !== null && typeof item.source_registered !== "boolean") return false;
    if ("legacy_preset_id" in item && item.legacy_preset_id !== null && typeof item.legacy_preset_id !== "string") return false;
  }
  return true;
}
function validateBackupState(state) {
  if (!isPlainObject(state)) return false;
  for (const key of ["queue", "processed", "lastBatch"]) {
    if (hasBackupKey(state, key) && !validateBackupItems(state[key])) return false;
  }
  for (const key of ["seenVideoIds", "checkedChannelIds", "checkedWebSources",
                     "targetFolderIds", "knownFolderIds"]) {
    if (hasBackupKey(state, key) && (!Array.isArray(state[key]) || state[key].length > 500000 ||
        state[key].some(value => value !== null && (typeof value !== "string" ||
          value.length > MAX_ITEM_STRING_LENGTH)))) return false;
  }
  if (hasBackupKey(state, "registeredChannels") &&
      (!Array.isArray(state.registeredChannels) ||
       state.registeredChannels.some(item => item !== null &&
         (!isPlainObject(item) ||
          (item.channelId !== null && typeof item.channelId !== "string"))))) return false;
  for (const key of ["channelIds", "feedUrls", "manualFeedUrls"]) {
    if (hasBackupKey(state, key) && (!isPlainObject(state[key]) ||
        Object.keys(state[key]).length > 50000 ||
        Object.values(state[key]).some(value =>
          value !== null && typeof value !== "string"))) return false;
  }
  for (const key of ["pendingFeedOrigins", "permissionDialogShownOrigins"]) {
    if (hasBackupKey(state, key) && (!isPlainObject(state[key]) ||
        Object.values(state[key]).some(value => value !== null &&
          (!Array.isArray(value) ||
           value.some(pattern => pattern !== null && typeof pattern !== "string"))))) return false;
  }
  if (hasBackupKey(state, "backfillState") && (!isPlainObject(state.backfillState) ||
      Object.values(state.backfillState).some(value =>
        value !== null && !isPlainObject(value)))) return false;
  if (hasBackupKey(state, "updateSelection") && (!isPlainObject(state.updateSelection) ||
      Object.values(state.updateSelection).some(value =>
        value !== null && typeof value !== "boolean"))) {
    return false;
  }
  for (const key of ["uiHidden", "groupTabs", "includeShorts", "batchSizeMigratedTo10"]) {
    if (hasBackupKey(state, key) && typeof state[key] !== "boolean") return false;
  }
  for (const key of ["lastAddedMessage", "targetFolderId", "targetFolderName", "holdDuration", "tabOpenOrder", "displayDensity", "theme"]) {
    if (hasBackupKey(state, key) && typeof state[key] !== "string") return false;
  }
  if (hasBackupKey(state, "presets")) {
    if (!Array.isArray(state.presets) || state.presets.length > MAX_PRESETS) return false;
    for (const preset of state.presets) {
      if (preset === null) continue;
      if (!isPlainObject(preset)) return false;
      if (hasBackupKey(preset, "id") && typeof preset.id !== "string") return false;
      if (hasBackupKey(preset, "name") && typeof preset.name !== "string") return false;
      if (hasBackupKey(preset, "folderIds") && (!Array.isArray(preset.folderIds) ||
          preset.folderIds.length > 5000 ||
          preset.folderIds.some(id => id !== null && typeof id !== "string"))) return false;
      if (hasBackupKey(preset, "types") && !isPlainObject(preset.types)) return false;
      if (hasBackupKey(preset, "includeRegistered") &&
          typeof preset.includeRegistered !== "boolean") return false;
    }
  }
  if (hasBackupKey(state, "selectedPresetId") &&
      typeof state.selectedPresetId !== "string") return false;
  if (hasBackupKey(state, "batchSize") && typeof state.batchSize !== "number" &&
      typeof state.batchSize !== "string") return false;
  return true;
}
function normalizeBackup(data) {
  if (Array.isArray(data)) {
    if (!validateBackupItems(data)) return null;
    return { state: { queue: data }, exportedAt: "", targetFolders: [], presetFolders: [], legacy: true };
  }
  if (!isPlainObject(data)) return null;
  if (data.app === "update-checker") {
    if (!validateBackupState(data.state)) return null;
    if (hasBackupKey(data, "targetFolders") && (!Array.isArray(data.targetFolders) ||
        data.targetFolders.some(f => f !== null && (!isPlainObject(f) ||
          (f.id !== null && typeof f.id !== "string") ||
          (f.path !== null && typeof f.path !== "string"))))) return null;
    if (hasBackupKey(data, "presetFolders") && (!Array.isArray(data.presetFolders) ||
        data.presetFolders.some(entry => entry !== null && (!isPlainObject(entry) ||
          (entry.presetId !== null && typeof entry.presetId !== "string") ||
          (entry.folders !== null && !Array.isArray(entry.folders)) ||
          (entry.folders || []).some(f => f !== null && (!isPlainObject(f) ||
            (f.id !== null && typeof f.id !== "string") ||
            (f.path !== null && typeof f.path !== "string"))))))) return null;
    if (hasBackupKey(data, "exportedAt") && typeof data.exportedAt !== "string" &&
        typeof data.exportedAt !== "number") return null;
    if (hasBackupKey(data, "formatVersion") &&
        typeof data.formatVersion !== "number") return null;
    return {
      state: data.state,
      exportedAt: data.exportedAt || "",
      formatVersion: typeof data.formatVersion === "number" ? data.formatVersion : 1,
      targetFolders: Array.isArray(data.targetFolders) ? data.targetFolders : [],
      presetFolders: Array.isArray(data.presetFolders) ? data.presetFolders : [],
      legacy: false
    };
  }
  if (hasBackupKey(data, "queue") || hasBackupKey(data, "processed")) {
    // 旧形式（未確認と確認済みだけの書き出し）も読めるようにする。
    // ファイルに無い側へ空配列を入れると、置き換え復元で今の記録が
    // 消えてしまうため、ある項目だけを入れる。
    const state = {};
    if (hasBackupKey(data, "queue")) state.queue = data.queue;
    if (hasBackupKey(data, "processed")) state.processed = data.processed;
    if (!validateBackupState(state)) return null;
    return {
      state,
      exportedAt: typeof data.exportedAt === "string" ? data.exportedAt : "",
      targetFolders: [],
      presetFolders: [],
      legacy: true
    };
  }
  if (hasBackupKey(data, "bookmarks")) {
    if (!validateBackupItems(data.bookmarks)) return null;
    return { state: { queue: data.bookmarks }, exportedAt: "", targetFolders: [], presetFolders: [], legacy: true };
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
    const existing = queueByKey.get(keyOf(item));
    if (!existing) {
      queueByKey.set(keyOf(item), item);
    } else {
      // 同じカードは今の内容を残し、保留だけ勝手に短くならない方を採用する
      const heldUntil = laterHeldUntil(existing.held_until, item.held_until);
      const mergedItem = { ...existing };
      mergedItem.source_folder_ids = [...new Set([
        ...(existing.source_folder_ids || []), ...(item.source_folder_ids || [])])];
      const sourceUrls = [...new Set([
        ...(existing.source_urls || []), ...(item.source_urls || [])])];
      if (sourceUrls.length) mergedItem.source_urls = sourceUrls;
      if (existing.source_registered || item.source_registered) {
        mergedItem.source_registered = true;
      }
      if (!mergedItem.legacy_preset_id && item.legacy_preset_id) {
        mergedItem.legacy_preset_id = item.legacy_preset_id;
      }
      if (heldUntil) mergedItem.held_until = heldUntil;
      else delete mergedItem.held_until;
      queueByKey.set(keyOf(item), mergedItem);
    }
  }
  merged.queue = sortQueue([...queueByKey.values()]);
  const union = (a, b) => [...new Set([...a, ...b])];
  merged.seenVideoIds = union(current.seenVideoIds, incoming.seenVideoIds);
  merged.checkedChannelIds = union(current.checkedChannelIds, incoming.checkedChannelIds);
  merged.checkedWebSources = union(current.checkedWebSources, incoming.checkedWebSources);
  merged.targetFolderIds = union(current.targetFolderIds, incoming.targetFolderIds);
  // どちらかで既知だったフォルダは既知として残し、明示的に外した
  // 子フォルダが次回同期で勝手に対象へ広がらないようにする
  merged.knownFolderIds = union(current.knownFolderIds, incoming.knownFolderIds);
  merged.channelIds = { ...incoming.channelIds, ...current.channelIds };
  merged.feedUrls = { ...incoming.feedUrls, ...current.feedUrls };
  merged.manualFeedUrls = { ...incoming.manualFeedUrls, ...current.manualFeedUrls };
  merged.pendingFeedOrigins = {};
  for (const sourceUrl of new Set([
    ...Object.keys(incoming.pendingFeedOrigins),
    ...Object.keys(current.pendingFeedOrigins)
  ])) {
    merged.pendingFeedOrigins[sourceUrl] = union(
      incoming.pendingFeedOrigins[sourceUrl] || [],
      current.pendingFeedOrigins[sourceUrl] || []);
  }
  merged.permissionDialogShownOrigins = {};
  for (const sourceUrl of new Set([
    ...Object.keys(incoming.permissionDialogShownOrigins),
    ...Object.keys(current.permissionDialogShownOrigins)
  ])) {
    merged.permissionDialogShownOrigins[sourceUrl] = union(
      incoming.permissionDialogShownOrigins[sourceUrl] || [],
      current.permissionDialogShownOrigins[sourceUrl] || []);
  }
  merged.backfillState = { ...incoming.backfillState, ...current.backfillState };
  merged.updateSelection = { ...incoming.updateSelection, ...current.updateSelection };
  // 直前バッチは今の分を優先し、今が空の場合だけファイル分を採用する。
  // 確認済みが無いファイルでは正規化で直前バッチが空に落ちるため、
  // その場合はファイル分をそのまま取り直してから絞る。
  const incomingLastBatch = hasBackupKey(incomingRaw, "lastBatch") &&
      !hasBackupKey(incomingRaw, "processed")
    ? normalizeItems(asObject(incomingRaw).lastBatch)
    : incoming.lastBatch;
  merged.lastBatch = current.lastBatch.length ? current.lastBatch
    : incomingLastBatch.filter(item =>
        processedByKey.has(keyOf(item)) && !queueByKey.has(keyOf(item)));
  merged.includeShorts = current.includeShorts;
  merged.holdDuration = current.holdDuration;
  merged.tabOpenOrder = current.tabOpenOrder;
  merged.displayDensity = current.displayDensity;
  merged.theme = current.theme;
  // 登録チャンネルは和集合（同じチャンネルは今の方を優先）
  const regById = new Map();
  for (const c of [...incoming.registeredChannels, ...current.registeredChannels]) {
    regById.set(c.channelId, c);
  }
  merged.registeredChannels = [...regById.values()];
  const presetById = new Map();
  for (const preset of current.presets) presetById.set(preset.id, preset);
  const incomingHasPresets = Array.isArray(asObject(incomingRaw).presets);
  for (const preset of incoming.presets) {
    // 旧形式・プリセット欠落ファイルから作られた空の仮プリセット1は追加しない
    if (!incomingHasPresets && !preset.folderIds.length) continue;
    const existing = presetById.get(preset.id);
    if (!existing) {
      if (presetById.size < MAX_PRESETS) presetById.set(preset.id, preset);
    } else {
      // 同じID（旧形式から変換されたpreset-1含む）は今の設定を優先しつつ、
      // 対象フォルダだけ和集合にして黙って落とさない。
      presetById.set(preset.id, {
        ...existing,
        folderIds: [...new Set([...existing.folderIds, ...preset.folderIds])]
      });
    }
  }
  merged.presets = [...presetById.values()];
  merged.selectedPresetId = normalizeSelectedPresetId(current.selectedPresetId, merged.presets);
  merged.targetFolderIds = [...new Set(merged.presets.flatMap(preset => preset.folderIds))];
  merged.includeShorts = merged.presets.some(preset => preset.types.shorts);
  return pruneSelection(merged);
}

function replaceBackupState(currentRaw, incomingRaw) {
  const current = normalizeStateObject(currentRaw);
  const incoming = normalizeStateObject(incomingRaw);
  // 欠落キーは初期値で初期化する（normalizeStateObjectが埋める）。
  // ただしファイルに対象フォルダ設定が無い（旧形式）場合は今の設定を残す。
  // 復元で入る件数は移行済みとして扱う（20→30・30→30・50→50のまま。読み込み時の一度だけの10件化を再適用しない）
  // 置き換えでは直前バッチもファイル分を復元する
  const replaced = { ...incoming, batchSizeMigratedTo10: true };
  const raw = asObject(incomingRaw);
  // 旧形式など、ファイルに無いキーは今の値を残す（初期化しない）
  for (const key of ["queue", "processed", "lastBatch", "channelIds", "seenVideoIds", "checkedChannelIds", "feedUrls", "manualFeedUrls",
                     "pendingFeedOrigins", "permissionDialogShownOrigins", "checkedWebSources", "backfillState", "batchSize", "uiHidden",
                     "lastAddedMessage", "groupTabs", "includeShorts", "updateSelection",
                     "holdDuration", "displayDensity", "theme"]) {
    if (!hasBackupKey(raw, key)) replaced[key] = current[key];
  }
  if (hasBackupKey(raw, "lastBatch") && !hasBackupKey(raw, "processed")) {
    // 確認済みが無いファイルでは正規化で直前バッチが空に落ちるため、
    // ファイル分をそのまま残す（最後の正規化で今の確認済みに合わせて整える）
    replaced.lastBatch = normalizeItems(raw.lastBatch);
  }
  if (!hasBackupKey(raw, "registeredChannels")) {
    replaced.registeredChannels = current.registeredChannels; // 旧記録では今の登録を残す
  }
  if (!hasBackupKey(raw, "presets") && !hasBackupKey(raw, "targetFolderIds") &&
      !hasBackupKey(raw, "targetFolderId")) {
    replaced.presets = current.presets;
    replaced.selectedPresetId = current.selectedPresetId;
    replaced.targetFolderId = current.targetFolderId;
    replaced.targetFolderName = current.targetFolderName;
    replaced.targetFolderIds = current.targetFolderIds;
    replaced.knownFolderIds = current.knownFolderIds;
    replaced.includeShorts = current.includeShorts;
  } else if (!hasBackupKey(raw, "selectedPresetId")) {
    replaced.selectedPresetId = normalizeSelectedPresetId(
      current.selectedPresetId, replaced.presets);
  }
  return pruneSelection(replaced);
}

async function resolveBackupFolders(backup) {
  // 別プロフィールではブックマークIDが変わるため、IDが無ければパスで探し直す
  const state = normalizeStateObject(backup.state);
  const rawState = asObject(backup.state);
  // ファイルに無い項目は削除して「今の値を残す」対象にする。
  // 未確認・確認済み・直前バッチも含める（正規化で埋まった空配列が
  // 残ると、置き換え復元が「ファイルにあった」と誤認して消してしまう）。
  for (const key of ["queue", "processed", "lastBatch",
                     "channelIds", "seenVideoIds", "checkedChannelIds", "feedUrls", "manualFeedUrls",
                     "pendingFeedOrigins", "permissionDialogShownOrigins", "checkedWebSources", "backfillState", "batchSize",
                     "uiHidden", "lastAddedMessage", "groupTabs", "includeShorts",
                     "updateSelection", "registeredChannels", "holdDuration", "tabOpenOrder", "displayDensity", "theme"]) {
    if (!hasBackupKey(rawState, key)) delete state[key];
  }
  if (hasBackupKey(rawState, "lastBatch") && !hasBackupKey(rawState, "processed")) {
    // 確認済みが無いファイルでは、正規化で直前バッチが空に落ちる。
    // ファイル分をそのまま残し、復元先の確認済みと合わせて最後に整える。
    state.lastBatch = normalizeItems(rawState.lastBatch);
  }
  let hasFolderSetting = hasBackupKey(rawState, "presets") ||
    hasBackupKey(rawState, "targetFolderIds") ||
    hasBackupKey(rawState, "targetFolderId");
  if (!hasBackupKey(rawState, "selectedPresetId")) delete state.selectedPresetId;
  const tree = await chrome.bookmarks.getTree();
  const folderPaths = folderPathsFromTree(tree);
  const { byId } = folderPaths;
  const pathByOldId = new Map(asArray(backup.targetFolders)
    .filter(f => f && typeof f === "object")
    .map(f => [f.id, f.path]));
  const presetPathByOldId = new Map();
  for (const entry of asArray(backup.presetFolders)) {
    if (!entry || typeof entry !== "object") continue;
    const paths = new Map(asArray(entry.folders)
      .filter(f => f && typeof f === "object")
      .map(f => [f.id, f.path]));
    presetPathByOldId.set(entry.presetId, paths);
  }
  const missingIds = new Set();
  const resolvedIdByOldId = new Map();
  let pathResolved = false;
  const resolveIds = (ids, paths) => {
    const resolved = [];
    for (const id of ids) {
      const path = paths?.get(id) || pathByOldId.get(id);
      const found = resolveFolderId(id, path, folderPaths);
      if (found) {
        resolved.push(found);
        resolvedIdByOldId.set(id, found);
        if (found !== id) pathResolved = true;
        continue;
      }
      missingIds.add(id);
    }
    return [...new Set(resolved)];
  };
  if (hasFolderSetting) {
    state.presets = state.presets.map(preset => ({
      ...preset,
      folderIds: resolveIds(preset.folderIds, presetPathByOldId.get(preset.id))
    }));
    state.targetFolderIds = [...new Set(state.presets.flatMap(preset => preset.folderIds))];
    if (!Array.isArray(rawState.presets) && state.presets.length === 1 &&
        !state.presets[0].folderIds.length && missingIds.size) {
      // 旧形式の対象フォルダが見つからなかった分は復元せず、
      // 空の仮プリセット1で今の設定を置き換えない
      delete state.presets;
      delete state.selectedPresetId;
      delete state.targetFolderIds;
      delete state.targetFolderId;
      delete state.targetFolderName;
      hasFolderSetting = false;
    }
  } else {
    delete state.presets;
    delete state.selectedPresetId;
    delete state.targetFolderIds;
    delete state.targetFolderId;
    delete state.targetFolderName;
  }
  for (const key of ["queue", "processed", "lastBatch"]) {
    if (!Array.isArray(state[key])) continue;
    state[key] = state[key].map(item => {
      const oldFolderIds = Array.isArray(item.source_folder_ids)
        ? item.source_folder_ids : [];
      if (!oldFolderIds.length) return item;
      const folderIds = [...new Set(oldFolderIds
        .map(id => resolvedIdByOldId.get(id) ||
          resolveFolderId(id, pathByOldId.get(id), folderPaths))
        .filter(Boolean))];
      const next = { ...item, source_folder_ids: folderIds };
      if (!folderIds.length && !next.source_registered && !next.legacy_preset_id) {
        next.legacy_preset_id = "__orphan__";
      }
      return next;
    });
  }
  if (!hasFolderSetting) {
    delete state.knownFolderIds;
  } else if (!hasBackupKey(rawState, "knownFolderIds") ||
      !state.knownFolderIds.length || pathResolved || missingIds.size ||
      !state.knownFolderIds.every(id => byId.has(id))) {
    // knownFolderIds欠落・空では新規と明示的に外した分を区別できないため、
    // 現在の全フォルダを既知にして次回同期で対象が広がらないようにする
    state.knownFolderIds = [...byId.keys()];
  } else {
    state.knownFolderIds = [...new Set([
      ...state.knownFolderIds.filter(id => byId.has(id)), ...(state.targetFolderIds || [])])];
  }
  return { state, missing: missingIds.size, hasFolderSetting };
}

let pendingRestore = null;

// 置き換えで消える今の件数。ファイルに無い項目は残るため、その旨も出す。
// incomingCountsはファイルにある項目だけ件数を持ち、無い項目はnull。
function restoreIncomingCounts(state) {
  return {
    queue: Array.isArray(state?.queue) ? state.queue.length : null,
    processed: Array.isArray(state?.processed) ? state.processed.length : null
  };
}
function replaceRestoreNoteText(currentCounts, incomingCounts) {
  const parts = [];
  const kept = [];
  if (incomingCounts.queue !== null) parts.push(`未確認${currentCounts.queue}件`);
  else kept.push("未確認");
  if (incomingCounts.processed !== null) parts.push(`確認済み${currentCounts.processed}件`);
  else kept.push("確認済み");
  if (!parts.length) return "置き換えても、今の未確認・確認済みは消えません。";
  return `置き換えると、今の${parts.join("・")}が消えます。` +
    (kept.length ? `ファイルに無い${kept.join("・")}は残ります。` : "");
}
function updateRestoreReplaceNote() {
  const el = $("restoreReplaceNote");
  if (!el) return;
  const mode = document.querySelector('input[name="restoreMode"]:checked')?.value;
  if (!pendingRestore) {
    el.hidden = true;
    el.textContent = "";
    return;
  }
  if (mode === "replace") {
    el.textContent = t(replaceRestoreNoteText(
      pendingRestore.previewCurrentCounts, pendingRestore.incomingCounts) +
      "設定はファイルの設定に戻ります。", { fragments: false });
  } else {
    const merged = pendingRestore.mergedCounts;
    el.textContent = t(merged
      ? `統合後の見込み: 未確認${merged.queue}件・確認済み${merged.processed}件・既知記録${merged.seen}件。設定は今のままです（置き換えではファイルの設定に戻ります）。`
      : "設定は今のままです（置き換えではファイルの設定に戻ります）。", { fragments: false });
  }
  el.hidden = false;
}
// 置き換え実行直前の追加確認。プレビュー後に今の件数が変わった場合、
// ファイルが空に近い場合、結果が0件になる場合（空ガード）に文を返す。
// どれにも当てはまらなければ空文字（確認なしで実行する）。
function replaceRestoreConfirmMessage({ previewCounts, currentCounts, incomingCounts, afterCounts }) {
  const lines = [];
  if (previewCounts &&
      (previewCounts.queue !== currentCounts.queue ||
       previewCounts.processed !== currentCounts.processed)) {
    lines.push(
      `プレビュー後に今の記録が変わりました（今の未確認${currentCounts.queue}件・確認済み${currentCounts.processed}件）。`);
  }
  const presentCounts = [incomingCounts.queue, incomingCounts.processed]
    .filter(value => value !== null);
  const presentCurrentTotal =
    (incomingCounts.queue !== null ? currentCounts.queue : 0) +
    (incomingCounts.processed !== null ? currentCounts.processed : 0);
  if (presentCounts.length && presentCounts.every(value => value === 0) &&
      presentCurrentTotal > 0) {
    if (incomingCounts.queue !== null && incomingCounts.processed !== null) {
      lines.push("ファイルの未確認と確認済みはどちらも0件です。");
    } else if (incomingCounts.queue !== null) {
      lines.push("ファイルの未確認は0件です。");
    } else {
      lines.push("ファイルの確認済みは0件です。");
    }
  }
  const beforeTotal = currentCounts.queue + currentCounts.processed;
  const afterTotal = afterCounts.queue + afterCounts.processed;
  if (isEmptyingRecords(beforeTotal, afterTotal)) {
    lines.push(`この復元で未確認と確認済みの記録の合計が${beforeTotal}件から0件になります。`);
  }
  if (!lines.length) return "";
  lines.push("置き換えて復元しますか？");
  return lines.join("\n");
}

// 壊れたファイルの理由を可能な範囲で具体化する
function backupErrorReason(data) {
  if (data === null || data === undefined) return "中身が空です";
  if (Array.isArray(data)) return "未確認カードの形式が正しくありません";
  if (!isPlainObject(data)) return "記録ファイルの形式ではありません";
  if (data.app === "update-checker") {
    if (!isPlainObject(data.state)) return "記録データ（state）がありません";
    for (const key of ["queue", "processed", "lastBatch"]) {
      if (hasBackupKey(data.state, key) && !Array.isArray(data.state[key])) {
        return `${key} の形式が正しくありません`;
      }
      if (hasBackupKey(data.state, key) && !validateBackupItems(data.state[key])) {
        return `${key} の中身が正しくありません（URLや項目の型を確認してください）`;
      }
    }
    if (hasBackupKey(data.state, "presets") &&
        (!Array.isArray(data.state.presets) ||
         data.state.presets.length > MAX_PRESETS)) {
      return "プリセットの形式が正しくありません";
    }
    if (hasBackupKey(data, "formatVersion") &&
        typeof data.formatVersion !== "number") {
      return "形式バージョン（formatVersion）が正しくありません";
    }
    return "記録データの項目形式が正しくありません";
  }
  if (hasBackupKey(data, "queue") || hasBackupKey(data, "processed") ||
      hasBackupKey(data, "bookmarks")) {
    return "旧形式の記録の中身が正しくありません";
  }
  return "このアプリの記録ファイルではありません";
}
async function onRestoreFile(file) {
  if (!loaded || busyTask || restoreApplying || presetMigrationPending ||
      $("restoreDialog").open) return;
  if (file.size > MAX_RESTORE_FILE_BYTES) {
    render("復元できませんでした: ファイルが大きすぎます");
    return;
  }
  let backup = null;
  let parsedBackup = null;
  let parseFailed = false;
  try {
    const text = await file.text();
    if (text.length > MAX_RESTORE_FILE_BYTES) throw new Error("file too large");
    if (!text.trim()) throw new Error("empty");
    parsedBackup = JSON.parse(text);
    backup = normalizeBackup(parsedBackup);
  } catch (error) {
    backup = null;
    parseFailed = true;
  }
  if (!backup) {
    render(`復元できませんでした: ${parseFailed
      ? "JSONとして読めません（ファイルが壊れているか、記録ファイルではありません）"
      : backupErrorReason(parsedBackup)}`);
    return;
  }
  let resolved;
  try {
    resolved = await resolveBackupFolders(backup);
  } catch (error) {
    render(`復元できませんでした: ${error.message}`);
    return;
  }
  const { state, missing, hasFolderSetting } = resolved;
  const rawState = asObject(backup.state);
  pendingRestore = { ...backup, state, missing, hasFolderSetting,
    previewCurrentCounts: { queue: queue.length, processed: processed.length },
    incomingCounts: restoreIncomingCounts(state),
    // 元ファイルにあったか（nullは欠落）を別に覚える
    hasRegisteredChannels: hasBackupKey(rawState, "registeredChannels"),
    hasPendingFeedOrigins: hasBackupKey(rawState, "pendingFeedOrigins"),
    hasPermissionDialogShownOrigins: hasBackupKey(rawState, "permissionDialogShownOrigins"),
    hasHoldDuration: hasBackupKey(rawState, "holdDuration"),
    hasTabOpenOrder: hasBackupKey(rawState, "tabOpenOrder"),
    hasDisplayDensity: hasBackupKey(rawState, "displayDensity"),
    hasManualFeedUrls: hasBackupKey(rawState, "manualFeedUrls"),
    hasTheme: hasBackupKey(rawState, "theme") };
  const exportedDate = backup.exportedAt ? new Date(backup.exportedAt) : null;
  const when = exportedDate && Number.isFinite(exportedDate.getTime())
    ? exportedDate.toLocaleString(window.I18N?.locale() || "ja-JP") : "不明";
  // 件数は正規化後（重複・確認済みとの重複を除いた後）で出す。
  // ファイルに無い項目は0件と誤表示せず、項目自体を出さない。
  const segments = [];
  if (hasBackupKey(rawState, "queue")) segments.push(`未確認 ${state.queue.length}件`);
  if (hasBackupKey(rawState, "processed")) {
    segments.push(`確認済み ${state.processed.length}件`);
  }
  if (hasBackupKey(rawState, "seenVideoIds")) {
    segments.push(`既知記録 ${state.seenVideoIds?.length || 0}件`);
  }
  if (hasFolderSetting) {
    segments.push(`プリセット ${state.presets?.length || 0}件`);
    segments.push(`対象フォルダ ${state.targetFolderIds?.length || 0}件`);
  }
  if (hasBackupKey(rawState, "registeredChannels")) {
    segments.push(`登録チャンネル ${state.registeredChannels?.length || 0}件`);
  }
  // 統合後の見込み件数（重複・確認済み優先を反映した実結果の見積もり）
  const mergedPreview = mergeBackupState(
    { ...currentSavePayload(), theme: savedTheme() || "" }, state);
  pendingRestore.mergedCounts = {
    queue: mergedPreview.queue.length,
    processed: mergedPreview.processed.length,
    seen: mergedPreview.seenVideoIds.length
  };
  const settingKeys = ["batchSize", "uiHidden", "groupTabs", "holdDuration",
    "tabOpenOrder", "displayDensity", "theme", "includeShorts"];
  const hasSettings = settingKeys.some(key => hasBackupKey(rawState, key));
  pendingRestore.hasSettings = hasSettings;
  $("restoreSummary").innerHTML =
    `${escapeHtml(t(`書き出し日時: ${when}`, { fragments: false }))}<br>` +
    (segments.length ? escapeHtml(t(segments.join("／"), { fragments: false }))
      : hasSettings ? escapeHtml(t("設定だけのファイルです（統合では設定は今のまま、置き換えではファイルの設定に戻ります）"))
      : escapeHtml(t("復元できる記録がありません"))) +
    (backup.formatVersion > 1
      ? `<br>${escapeHtml(t(`新しい形式（formatVersion ${backup.formatVersion}）のファイルです。一部の項目は復元されない場合があります`, { fragments: false }))}`
      : "") +
    (missing ? `<br>${escapeHtml(t(`見つからなかった対象フォルダが${missing}件あります（その分は復元されません）`, { fragments: false }))}` : "") +
    (() => {
      const currentIds = new Set(presets.map(preset => preset.id));
      const incomingNew = (state.presets || [])
        .filter(preset => !currentIds.has(preset.id)).length;
      const dropped = Math.max(0, presets.length + incomingNew - MAX_PRESETS);
      return dropped
        ? `<br>${escapeHtml(t(`統合する場合、プリセット上限により${dropped}件は統合されません`, { fragments: false }))}`
        : "";
    })() +
    (backup.legacy ? `<br>${escapeHtml(t("旧形式のファイルのため、未確認と確認済みだけを復元します"))}` : "");
  const mergeRadio = document.querySelector('input[name="restoreMode"][value="merge"]');
  if (mergeRadio) mergeRadio.checked = true; // 開くたび統合選択へ戻す
  delete $("restoreSummary").dataset.restoreError;
  updateRestoreReplaceNote();
  pendingRestore.hasRecords = segments.length > 0 || hasSettings;
  $("restoreOk").disabled = !pendingRestore.hasRecords;
  for (const radio of document.querySelectorAll('input[name="restoreMode"]')) {
    radio.disabled = !pendingRestore.hasRecords;
  }
  if (!$("restoreDialog").open) $("restoreDialog").showModal();
}

function setRestoreApplying(applying) {
  restoreApplying = applying;
  $("restoreOk").disabled = applying;
  $("restoreCancel").disabled = applying;
  for (const radio of document.querySelectorAll('input[name="restoreMode"]')) {
    radio.disabled = applying;
  }
}
async function applyRestore() {
  if (!pendingRestore || !pendingRestore.hasRecords || restoreApplying ||
      operationStarting) return;
  operationStarting = true;
  try {
    const { acquired } = await withOperationLock(applyRestoreInner);
    if (!acquired) {
      const busyNote = "別のタブで作業中です。終わってからもう一度「復元する」を押してください";
      if (!$("restoreSummary").textContent.includes(busyNote)) {
        $("restoreSummary").innerHTML += `<br>${escapeHtml(t(busyNote))}`;
      }
      render(busyNote);
    }
  } finally { operationStarting = false; }
}
async function applyRestoreInner() {
  if (!pendingRestore || !pendingRestore.hasRecords || restoreApplying) return;
  if (!acquireBusy("restore")) {
    const busyNote = "他の作業が終わってから、もう一度「復元する」を押してください";
    if (!$("restoreSummary").textContent.includes(busyNote)) {
      $("restoreSummary").innerHTML += `<br>${escapeHtml(t(busyNote))}`;
    }
    return;
  }
  // 実行開始時点の対象とモードを固定し、実行中の変更を受け付けない
  const restore = pendingRestore;
  const mode = document.querySelector('input[name="restoreMode"]:checked')?.value || "merge";
  setRestoreApplying(true);
  try {
    // 読み取り→統合/置き換え→保存を他タブの保存と直列化する
    await withStorageWriteLock(async () => {
      const current = await chrome.storage.local.get(BACKUP_KEYS);
      if (savedTheme()) current.theme = savedTheme();
      const next = mode === "replace"
        ? replaceBackupState(current, restore.state)
        : mergeBackupState(current, restore.state);
      if (mode === "replace" &&
          (!restore.hasFolderSetting || !restore.hasRegisteredChannels ||
           !restore.hasPendingFeedOrigins || !restore.hasPermissionDialogShownOrigins ||
           !restore.hasHoldDuration ||
           !restore.hasTabOpenOrder ||
           !restore.hasDisplayDensity ||
           !restore.hasManualFeedUrls || !restore.hasTheme)) {
        // 旧形式（対象フォルダ設定・登録チャンネルなし）は今の設定を残す
        const cur = normalizeStateObject(current);
        if (!restore.hasFolderSetting) {
          next.presets = cur.presets;
          next.selectedPresetId = cur.selectedPresetId;
          next.targetFolderId = cur.targetFolderId;
          next.targetFolderName = cur.targetFolderName;
          next.targetFolderIds = cur.targetFolderIds;
          next.knownFolderIds = cur.knownFolderIds;
          next.includeShorts = cur.includeShorts;
        }
        if (!restore.hasRegisteredChannels) {
          next.registeredChannels = cur.registeredChannels;
        }
        if (!restore.hasPendingFeedOrigins) {
          next.pendingFeedOrigins = cur.pendingFeedOrigins;
        }
        if (!restore.hasPermissionDialogShownOrigins) {
          next.permissionDialogShownOrigins = cur.permissionDialogShownOrigins;
        }
        if (!restore.hasHoldDuration) {
          next.holdDuration = cur.holdDuration;
        }
        if (!restore.hasTabOpenOrder) {
          next.tabOpenOrder = cur.tabOpenOrder;
        }
        if (!restore.hasDisplayDensity) {
          next.displayDensity = cur.displayDensity;
        }
        if (!restore.hasManualFeedUrls) {
          next.manualFeedUrls = cur.manualFeedUrls;
        }
        if (!restore.hasTheme) next.theme = cur.theme;
      }
      // 保存前に必ず同じ正規化を通す
      const normalizedNext = normalizeStateObject(next);
      if (mode === "replace") {
        const currentState = normalizeStateObject(current);
        const message = replaceRestoreConfirmMessage({
          previewCounts: restore.previewCurrentCounts,
          currentCounts: {
            queue: currentState.queue.length,
            processed: currentState.processed.length
          },
          incomingCounts: restore.incomingCounts,
          afterCounts: {
            queue: normalizedNext.queue.length,
            processed: normalizedNext.processed.length
          }
        });
        if (message && (document.hidden || !confirm(t(message)))) {
          throw new Error(t("置き換え復元を止めました（記録は消えていません）"));
        }
      }
      await chrome.storage.local.set(normalizedNext);
      if (mode === "replace" && ["light", "dark"].includes(normalizedNext.theme)) {
        themeOverride = normalizedNext.theme;
        try { localStorage.setItem("theme", normalizedNext.theme); } catch {}
        applyTheme();
      }
    });
    if (pendingRestore === restore) pendingRestore = null;
    $("restoreDialog").close();
    const loadedOk = await load();
    if (loadedOk) {
      render(mode === "replace" ? "記録を置き換えて復元しました" : "記録を統合して復元しました");
    } else {
      // 読み込み失敗を成功表示で上書きしない
      render("記録は復元しましたが、読み込みに失敗しました（ページを再読み込みしてください）");
    }
  } catch (error) {
    // 保存に失敗した場合はダイアログを閉じず、今の記録も消さない
    const restoreError = `復元できませんでした: ${error.message}`;
    if ($("restoreSummary").dataset.restoreError !== restoreError) {
      $("restoreSummary").dataset.restoreError = restoreError;
      $("restoreSummary").innerHTML += `<br>${escapeHtml(t(restoreError, { fragments: false }))}`;
    }
    render(`復元できませんでした: ${error.message}`);
  } finally {
    setRestoreApplying(false);
    releaseBusy("restore");
  }
}

function applyUiVisibility() {
  document.body.classList.toggle("ui-hidden", uiHidden);
  $("toggleUi").textContent = t(uiHidden ? "UIを表示" : "UIを隠す");
}
async function toggleUi() {
  if (!loaded) return;
  const previous = uiHidden;
  uiHidden = !uiHidden;
  const attempted = uiHidden;
  applyUiVisibility();
  try {
    await savePartial({ uiHidden });
  } catch (error) {
    if (uiHidden === attempted) {
      uiHidden = previous;
      applyUiVisibility();
    }
    render(`設定を保存できませんでした: ${error.message}`);
  }
}
$("toggleUi").addEventListener("click", () => { toggleUi().catch(() => {}); });
document.addEventListener("keydown", e => {
  if (e.metaKey || e.ctrlKey || e.altKey || e.repeat || e.isComposing) return;
  if ((e.key || "").toLowerCase() !== "h" || presetMenuOpen) return;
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
  if (!loaded || batchRunning || busyTask || showHeld) return;
  if (e.target.matches("input[type=checkbox][data-key]")) {
    const previousSelection = new Map(selectionState);
    const key = e.target.dataset.key;
    selectionState.set(key, e.target.checked);
    refreshExecuteButton();
    saveSelection(previousSelection);
  }
});
// ---- アプリの更新確認 ----
// ボタンを押したときだけ、固定リポジトリの最新安定版をGitHubへ1回問い合わせる。
// 拡張機能自身では上書き・再インストールできないため、ZIPのダウンロードと
// 上書き手順の案内までを行う。記録やブックマークは送らない。
// ---- app-update pure logic start ----
const APP_UPDATE_REPO = "fruits-nasu/shinchaku-checker";
const APP_UPDATE_RELEASES_URL = `https://github.com/${APP_UPDATE_REPO}/releases`;
function parseAppVersion(value, { requireV = false } = {}) {
  const text = String(value || "").trim();
  const match = requireV
    ? text.match(/^v(\d+)\.(\d+)\.(\d+)$/)
    : text.match(/^v?(\d+(?:\.\d+){0,3})$/);
  if (!match) return null;
  const parts = requireV ? match.slice(1) : match[1].split(".");
  const numbers = parts.map(Number);
  return numbers.every(n => Number.isSafeInteger(n) && n >= 0) ? numbers : null;
}
function compareAppVersions(a, b) {
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const diff = (a[i] || 0) - (b[i] || 0);
    if (diff) return diff < 0 ? -1 : 1;
  }
  return 0;
}
function appUpdateAssetName(version) {
  return `shinchaku-checker-v${version}.zip`;
}
// URLのタグ部分は元のタグ文字列（先行ゼロ等を含む）をそのまま使う。
// 資産名は正規化したバージョンから組み立て、selectAppUpdateAssetの照合と揃える。
function buildAppUpdateReleaseUrl(tag) {
  return `${APP_UPDATE_RELEASES_URL}/tag/${encodeURIComponent(tag)}`;
}
function buildAppUpdateDownloadUrl(tag, version) {
  return `${APP_UPDATE_RELEASES_URL}/download/${encodeURIComponent(tag)}/` +
    appUpdateAssetName(version);
}
function selectAppUpdateAsset(assets, version) {
  if (!Array.isArray(assets)) return null;
  const expected = appUpdateAssetName(version);
  return assets.find(asset => asset && asset.name === expected &&
    (asset.state === undefined || asset.state === "uploaded") &&
    // size 0（空のアップロード等）はダウンロード対象にしない。欠落時はstateと同様に許容する
    (asset.size === undefined || Number(asset.size) > 0)) || null;
}
function classifyAppUpdateHttpError(status, rateLimitRemaining, retryAfter) {
  // 二次レート制限は403＋retry-afterで返ることがあるため、利用制限として扱う
  const hasRetryAfter = retryAfter !== null && retryAfter !== undefined &&
    String(retryAfter).trim() !== "";
  if (status === 429 ||
      (status === 403 && (String(rateLimitRemaining) === "0" || hasRetryAfter))) {
    return "rate-limit";
  }
  if (status === 404) return "not-found";
  return "http";
}
function evaluateAppUpdate(currentVersion, release) {
  const current = parseAppVersion(currentVersion);
  if (!current || !release || typeof release !== "object" ||
      release.draft || release.prerelease) {
    return { kind: "invalid" };
  }
  const latest = parseAppVersion(release.tag_name, { requireV: true });
  if (!latest) return { kind: "invalid" };
  const latestVersion = latest.join(".");
  const compared = compareAppVersions(latest, current);
  return {
    kind: compared > 0 ? "newer" : compared < 0 ? "ahead" : "latest",
    latestVersion,
    // 表示・資産名は正規化したlatestVersion、URLのタグ部分は元のタグ文字列を使う
    latestTag: String(release.tag_name).trim(),
    hasAsset: Boolean(selectAppUpdateAsset(release.assets, latestVersion)),
  };
}
function extractAppUpdateNotes(body, lang) {
  let text = String(body || "").replace(/\r\n?/g, "\n").trim();
  if (!text) return "";
  // 日英併記ノート（日本語全文、区切り線、英語全文）では表示言語側を優先する
  const parts = text.split(/\n[ \t]*-{3,}[ \t]*\n/);
  if (parts.length > 1) {
    text = lang === "en" && /[A-Za-z]{3}/.test(parts[1]) ? parts[1] : parts[0];
  }
  const lines = text.split("\n")
    .map(line => line
      .replace(/^\s{0,3}#{1,6}\s+/, "")
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/(\*\*|__)(.+?)\1/g, "$2")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/^\s*>\s?/, "")
      .trimEnd())
    .filter(line => !/^v\d+\.\d+\.\d+$/.test(line.trim()))
    .filter((line, index, all) => line.trim() || (index > 0 && all[index - 1].trim()));
  let excerpt = lines.slice(0, 14).join("\n").trim();
  const truncated = lines.length > 14 || excerpt.length > 700;
  if (excerpt.length > 700) excerpt = excerpt.slice(0, 700).trimEnd();
  if (excerpt && truncated) excerpt += "\n…";
  return excerpt;
}
// ---- app-update pure logic end ----
let appUpdateDownloadUrl = "";
let appUpdateReleaseUrl = APP_UPDATE_RELEASES_URL;
function showAppUpdateDialog({ message, versions = "", notes = "", showSteps = false,
                               // 既定値は前回のタグではなくreleases一覧に固定する（エラー系で前回を指さない）
                               downloadUrl = "", releaseUrl = APP_UPDATE_RELEASES_URL }) {
  appUpdateDownloadUrl = downloadUrl;
  appUpdateReleaseUrl = releaseUrl;
  $("appUpdateMessage").textContent = message;
  $("appUpdateVersions").textContent = versions;
  const notesEl = $("appUpdateNotes");
  notesEl.textContent = notes; // リリースノートはHTMLとして実行せず文字として表示する
  notesEl.hidden = !notes;
  $("appUpdateSteps").hidden = !showSteps;
  $("appUpdateDownload").hidden = !downloadUrl;
  const dialog = $("appUpdateDialog");
  if (!dialog.open) dialog.showModal();
  (downloadUrl ? $("appUpdateDownload") : $("appUpdateClose")).focus();
}
async function checkAppUpdate() {
  if (batchRunning || !acquireBusy("app-update")) return;
  const currentVersion = String(chrome.runtime.getManifest?.().version || "");
  const lang = window.I18N?.lang === "en" ? "en" : "ja";
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    const timeoutMessage =
      "更新の確認がタイムアウトしました。通信環境を確認して、もう一度お試しください。";
    let response;
    let release;
    try {
      // タイムアウトはヘッダー受信後、本文（response.json()）の読み取り完了まで効かせる
      try {
        response = await fetch(
          `https://api.github.com/repos/${APP_UPDATE_REPO}/releases/latest`, {
            headers: { Accept: "application/vnd.github+json" },
            credentials: "omit",
            cache: "no-store",
            signal: controller.signal,
          });
      } catch (error) {
        showAppUpdateDialog({
          message: error?.name === "AbortError"
            ? timeoutMessage
            : "GitHubへ接続できませんでした。通信環境を確認して、もう一度お試しください。",
        });
        return;
      }
      if (!response.ok) {
        const kind = classifyAppUpdateHttpError(
          response.status,
          response.headers.get("x-ratelimit-remaining"),
          response.headers.get("retry-after"));
        showAppUpdateDialog({
          message: kind === "rate-limit"
            ? "GitHubの利用制限に達したため、更新を確認できませんでした。しばらく待ってからもう一度お試しください。"
            : kind === "not-found"
              ? "GitHubで最新リリースが見つかりませんでした。"
              : `GitHubへの問い合わせに失敗しました（HTTP ${response.status}）。`,
        });
        return;
      }
      try {
        release = await response.json();
      } catch (error) {
        // 本文読み取り中のタイムアウト（AbortError）は想定外応答ではなくタイムアウトとして伝える
        showAppUpdateDialog({
          message: error?.name === "AbortError"
            ? timeoutMessage
            : "GitHubから想定外の応答が返ったため、更新を確認できませんでした。",
        });
        return;
      }
    } finally {
      clearTimeout(timer);
    }
    const result = evaluateAppUpdate(currentVersion, release);
    if (result.kind === "invalid") {
      showAppUpdateDialog({ message: "GitHubから想定外の応答が返ったため、更新を確認できませんでした。" });
      return;
    }
    const releaseUrl = buildAppUpdateReleaseUrl(result.latestTag);
    if (result.kind === "latest") {
      showAppUpdateDialog({
        message: "最新バージョンです。",
        versions: `現在のバージョン: v${currentVersion}`,
        releaseUrl,
      });
    } else if (result.kind === "ahead") {
      showAppUpdateDialog({
        message: "手元のバージョンの方が新しいため、更新はありません。",
        versions: `現在のバージョン: v${currentVersion}\n最新バージョン: v${result.latestVersion}`,
        releaseUrl,
      });
    } else {
      showAppUpdateDialog({
        // 想定ZIPが無いときは上書き手順を出さず、リリースページでの確認へ案内する
        message: result.hasAsset
          ? "新しいバージョンがあります。"
          : "新しいバージョンがありますが、想定したZIPファイルが見つかりませんでした。リリースページで確認してください。",
        versions: `現在のバージョン: v${currentVersion}\n新しいバージョン: v${result.latestVersion}`,
        notes: extractAppUpdateNotes(release.body, lang) ||
          "更新内容はリリースページで確認してください。",
        showSteps: result.hasAsset,
        // ダウンロード先は固定リポジトリの想定ZIP名から組み立て、応答内のURLは使わない
        downloadUrl: result.hasAsset
          ? buildAppUpdateDownloadUrl(result.latestTag, result.latestVersion)
          : "",
        releaseUrl,
      });
    }
  } finally {
    releaseBusy("app-update");
  }
}
function openAppUpdateUrl(url) {
  if (!url) return;
  try {
    const created = chrome.tabs.create({ url });
    if (created?.catch) created.catch(() => window.open(url, "_blank", "noopener"));
  } catch {
    window.open(url, "_blank", "noopener");
  }
}
$("checkAppUpdate").addEventListener("click", () => { checkAppUpdate().catch(() => {}); });
$("appUpdateClose").addEventListener("click", () => $("appUpdateDialog").close());
$("appUpdateDownload").addEventListener("click", () => openAppUpdateUrl(appUpdateDownloadUrl));
$("appUpdateReleasePage").addEventListener("click", () => openAppUpdateUrl(appUpdateReleaseUrl));
$("openBatch").addEventListener("click", openBatch);
$("undo").addEventListener("click", undo);
$("exportState").addEventListener("click", () =>
  exportState().catch(error => render(`記録を書き出せませんでした: ${error.message}`)));
let queueSearchTimer = null;
$("queueSearch").addEventListener("input", e => {
  queueSearchText = e.target.value;
  clearTimeout(queueSearchTimer);
  queueSearchTimer = setTimeout(() => { queueSearchTimer = null; render(); }, 100);
});
$("channelFilter").addEventListener("change", e => {
  queueChannelFilter = e.target.value;
  rememberChannelFilter();
  render();
});
for (const button of document.querySelectorAll("[data-type-filter]")) {
  button.addEventListener("click", () => {
    if (!loaded || batchRunning || busyTask) return;
    const nextType = ["all", "youtube", "web"].includes(button.dataset.typeFilter)
      ? button.dataset.typeFilter : "all";
    if (nextType === queueTypeFilter) return; // 同じ種別の再クリックでは再描画しない
    rememberChannelFilter();
    queueTypeFilter = nextType;
    restoreChannelFilter();
    render();
  });
}
async function setDisplayDensity(nextDensity) {
  if (!loaded || batchRunning || busyTask) return;
  const previous = displayDensity;
  displayDensity = normalizeDisplayDensity(nextDensity);
  const attempted = displayDensity;
  applyDisplayDensity();
  // 素早い連続切替では保存が複数並ぶ。世代で見分け、先の保存の完了・失敗で
  // 新しいローカル値や状態文を上書きしない。巻き戻し先は、連続切替の途中で
  // 保存に成功した値があればそれ、無ければ切替前の値にする。
  const generation = ++displayDensitySaveGeneration;
  const entry = {
    generation,
    value: attempted,
    rollbackValue: displayDensitySavesInFlight.length
      ? displayDensitySavesInFlight[0].rollbackValue : previous
  };
  displayDensitySavesInFlight.push(entry);
  try {
    await savePartial({ displayDensity: attempted });
    for (const later of displayDensitySavesInFlight) {
      if (later.generation > generation) later.rollbackValue = attempted;
    }
    if (generation === displayDensitySaveGeneration &&
        displayDensityErrorMessage && statusMessage === displayDensityErrorMessage) {
      statusMessage = ""; // 先の保存だけ失敗した古いエラー文を残さない
      render();
    }
    if (generation === displayDensitySaveGeneration) displayDensityErrorMessage = "";
  } catch (error) {
    if (generation !== displayDensitySaveGeneration) return; // 後続保存の結果に任せる
    if (displayDensity === attempted) {
      displayDensity = entry.rollbackValue;
      applyDisplayDensity();
    }
    displayDensityErrorMessage = `設定を保存できませんでした: ${error.message}`;
    render(displayDensityErrorMessage);
  } finally {
    const index = displayDensitySavesInFlight.indexOf(entry);
    if (index >= 0) displayDensitySavesInFlight.splice(index, 1);
  }
}
for (const button of document.querySelectorAll("[data-display-density]")) {
  button.addEventListener("click", () => {
    setDisplayDensity(button.dataset.displayDensity).catch(() => {});
  });
}
$("toggleHeld").addEventListener("click", () => {
  if (!loaded || batchRunning || busyTask) return;
  rememberChannelFilter();
  showHeld = !showHeld;
  restoreChannelFilter();
  render();
});
$("list").addEventListener("click", async e => {
  const button = e.target.closest(".hold-button");
  if (!button) return;
  if (consumePendingQueueSearch()) { e.preventDefault(); e.stopPropagation(); return; }
  // カード全体がlabelのため、チェック切り替えへ伝播させない
  e.preventDefault();
  e.stopPropagation();
  if (!loaded || batchRunning || busyTask || presetMigrationPending) return;
  const key = button.dataset.holdKey;
  const target = queue.find(v => keyOf(v) === key);
  if (!target) return;
  // 再描画でフォーカスを失わないよう、同じ位置に次に来るカードへ移す
  const cardIndex = [...document.querySelectorAll("#list .item")]
    .indexOf(button.closest(".item"));
  const restoreFocus = () => {
    const cards = [...document.querySelectorAll("#list .item")];
    const next = cards[Math.min(Math.max(cardIndex, 0), cards.length - 1)];
    if (next) {
      next.focus();
      next.scrollIntoView({ block: "nearest" });
    } else {
      $("list").focus({ preventScroll: true });
    }
  };
  const previousHeldUntil = target.held_until;
  // 保留中表示のまま期限が切れたカードの「解除」は再保留にしない。
  // 何も保存せず、期限切れを掃除して再描画だけする。
  if (showHeld && previousHeldUntil && !isHeld(target)) {
    pruneExpiredHolds();
    render();
    restoreFocus();
    return;
  }
  const releasing = showHeld && isHeld(target);
  const duration = holdDuration;
  const attemptedHeldUntil = releasing ? undefined : heldUntilForDuration(duration);
  queue = queue.map(v => {
    if (keyOf(v) !== key) return v;
    const next = { ...v };
    if (releasing) delete next.held_until;
    else next.held_until = attemptedHeldUntil;
    return next;
  });
  render(releasing ? "保留を解除しました" : `保留しました（${holdDurationLabel(duration)}）`);
  restoreFocus();
  try {
    await savePartial({ queue });
    // 他タブとの競合で採用されなかった解除・延長を、画面とバッジへ反映する。
    // マージ結果はsavePartial側でメモリへ取り込み済み。
    const adopted = queue.find(v => keyOf(v) === key);
    if (adopted && (adopted.held_until || undefined) !== attemptedHeldUntil) {
      render("別のタブの変更が優先されました");
    } else {
      render();
    }
    restoreFocus();
  } catch (error) {
    // 後続の変更を巻き戻さないよう、このカードが試行値のままの場合だけ戻す
    queue = queue.map(v => {
      if (keyOf(v) !== key || v.held_until !== attemptedHeldUntil) return v;
      const next = { ...v };
      if (previousHeldUntil) next.held_until = previousHeldUntil;
      else delete next.held_until;
      return next;
    });
    render(`保留を保存できませんでした: ${error.message}`);
    restoreFocus();
  }
});
$("holdDuration").addEventListener("change", async () => {
  const select = $("holdDuration");
  if (!loaded || busyTask) { select.value = holdDuration; return; }
  const previous = holdDuration;
  holdDuration = normalizeHoldDuration(select.value);
  const attempted = holdDuration;
  select.value = holdDuration;
  render(); // カードの保留ボタンのツールチップへ反映する（並びは変えない）
  try {
    await savePartial({ holdDuration });
  } catch (error) {
    if (holdDuration === attempted) {
      holdDuration = previous;
      select.value = previous;
    }
    render(`設定を保存できませんでした: ${error.message}`);
  }
});
$("tabOpenOrder").addEventListener("change", async () => {
  const select = $("tabOpenOrder");
  if (!loaded || busyTask) { select.value = tabOpenOrder; return; }
  const previous = tabOpenOrder;
  tabOpenOrder = normalizeTabOpenOrder(select.value);
  const attempted = tabOpenOrder;
  select.value = tabOpenOrder;
  try {
    await savePartial({ tabOpenOrder });
  } catch (error) {
    if (tabOpenOrder === attempted) {
      tabOpenOrder = previous;
      select.value = previous;
    }
    render(`設定を保存できませんでした: ${error.message}`);
  }
});
$("clearFilter").addEventListener("click", () => {
  clearTimeout(queueSearchTimer); queueSearchTimer = null;
  queueSearchText = "";
  queueChannelFilter = "";
  queueTypeFilter = "all";
  channelFilterByView.clear(); // 全ての種別×保留中表示の対象選択を初期化する
  $("queueSearch").value = "";
  render(); // 保留中表示と表示密度は変えない
});
$("groupTabs").addEventListener("change", async () => {
  const box = $("groupTabs");
  if (!loaded || busyTask) { box.checked = !box.checked; return; }
  const attempted = box.checked;
  try {
    await savePartial({ groupTabs: attempted });
  } catch (error) {
    if (box.checked === attempted) box.checked = !attempted;
    render(`設定を保存できませんでした: ${error.message}`);
  }
});
$("checkAll").addEventListener("click", () => {
  if (!loaded || batchRunning || busyTask || presetMigrationPending || showHeld) return;
  if (consumePendingQueueSearch()) return;
  const previousSelection = new Map(selectionState);
  document.querySelectorAll("#list input[type=checkbox]").forEach(el => {
    el.checked = true;
    if (el.dataset.key) selectionState.set(el.dataset.key, true);
  });
  saveSelection(previousSelection);
  refreshExecuteButton();
});
$("uncheckAll").addEventListener("click", () => {
  if (!loaded || batchRunning || busyTask || presetMigrationPending || showHeld) return;
  if (consumePendingQueueSearch()) return;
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
    const attempted = batchSize;
    render();
    try {
      await savePartial({ batchSize });
    } catch (error) {
      if (batchSize === attempted) batchSize = previous;
      render(`設定を保存できませんでした: ${error.message}`);
    }
  });
}
$("restoreState").addEventListener("click", () => {
  if (loaded && !busyTask && !presetMigrationPending) $("restoreFile").click();
});
$("restoreFile").addEventListener("change", async e => {
  const file = e.target.files[0];
  e.target.value = "";
  if (file) await onRestoreFile(file);
});
for (const radio of document.querySelectorAll('input[name="restoreMode"]')) {
  radio.addEventListener("change", updateRestoreReplaceNote);
}
$("restoreCancel").addEventListener("click", () => {
  if (restoreApplying) return;
  pendingRestore = null;
  updateRestoreReplaceNote();
  $("restoreDialog").close();
});
$("restoreDialog").addEventListener("cancel", event => {
  if (restoreApplying) { event.preventDefault(); return; }
  pendingRestore = null;
  updateRestoreReplaceNote();
});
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
      const message = "登録チャンネルCSVとして読めませんでした（チャンネルIDが見つかりません）";
      if ($("subscriptionsDialogError")) $("subscriptionsDialogError").textContent = t(message, { fragments: false });
      render(message);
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
    for (const c of added) {
      checkedChannelIds.delete(c.channelId);
      checkedChannelIds.delete(`${c.channelId}#shorts`);
    }
    try {
      await save();
    } catch (error) {
      const message = `登録チャンネルCSVを取り込めませんでした: ${error.message}`;
      if ($("subscriptionsDialogError")) $("subscriptionsDialogError").textContent = t(message, { fragments: false });
      await reloadOrRollback(() => {
        registeredChannels = prevRegistered;
        checkedChannelIds = prevChecked;
      }, message);
      throw error;
    }
    if ($("subscriptionsDialog")?.open) $("subscriptionsDialog").close();
    render(`登録チャンネルを取り込みました: ${parsed.length}件（新規${added.length}件・除外${removed.length}件）。次回の新着チェックから対象になります`);
    renderBookmarkStatus();
  } finally {
    releaseBusy("import");
  }
}
function renderRegisteredChannels(busy = !loaded || Boolean(busyTask)) {
  const count = registeredChannels.length;
  renderTargetBreakdown();
  const dialogCount = $("registeredChannelsDialogCount");
  if (dialogCount) dialogCount.textContent = t(`${count}件`, { fragments: false });
  const importButton = $("importSubscriptions");
  if (importButton) importButton.disabled = busy;
  const btn = $("clearSubscriptions");
  if (btn) btn.disabled = busy || count === 0;
}
$("openSubscriptionsDialog").addEventListener("click", () => {
  renderRegisteredChannels();
  if ($("subscriptionsDialogError")) $("subscriptionsDialogError").textContent = "";
  if (!$("subscriptionsDialog").open) $("subscriptionsDialog").showModal();
});
$("subscriptionsDialogClose").addEventListener("click", () => $("subscriptionsDialog").close());
$("importSubscriptions").addEventListener("click", () => {
  if (loaded && !busyTask) $("subscriptionsFile").click();
});
$("clearSubscriptions").addEventListener("click", async () => {
  if (!loaded || busyTask || !registeredChannels.length) return;
  const count = registeredChannels.length;
  if (!confirm(t(`登録チャンネル${count}件の巡回を解除しますか？\n次回の新着チェックから対象外になります。すでにある未確認は残ります。`))) return;
  if (!acquireBusy("import")) return;
  try {
    const prevRegistered = registeredChannels;
    registeredChannels = [];
    try {
      await save();
    } catch (error) {
      const message = `登録チャンネルの巡回を解除できませんでした: ${error.message}`;
      if ($("subscriptionsDialogError")) $("subscriptionsDialogError").textContent = t(message, { fragments: false });
      await reloadOrRollback(() => { registeredChannels = prevRegistered; }, message);
      render(message);
      return;
    }
    if ($("subscriptionsDialog")?.open) $("subscriptionsDialog").close();
    render(`登録チャンネル${count}件の巡回を解除しました`);
    renderBookmarkStatus();
  } finally {
    releaseBusy("import");
  }
});
$("subscriptionsFile").addEventListener("change", async e => {
  const file = e.target.files[0];
  e.target.value = "";
  if (file) await importSubscriptionsCsv(file).catch(error => {
    const message = `登録チャンネルCSVを取り込めませんでした: ${error.message}`;
    if ($("subscriptionsDialogError")) $("subscriptionsDialogError").textContent = t(message, { fragments: false });
    render(message);
  });
});

// ---- キーボード操作: Dキーで表示密度を循環 ----
document.addEventListener("keydown", e => {
  if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.repeat || e.isComposing) return;
  if ((e.key || "").toLowerCase() !== "d" || presetMenuOpen) return;
  if (!loaded || batchRunning || busyTask) return;
  const el = document.activeElement;
  const tag = el?.tagName || "";
  const type = (el?.type || "").toLowerCase();
  if (el?.isContentEditable || tag === "SELECT" || tag === "TEXTAREA") return;
  if (tag === "INPUT" && !["checkbox", "radio", "button", "submit", "reset"].includes(type)) return;
  if (document.querySelector("dialog[open]")) return;
  const index = DISPLAY_DENSITIES.indexOf(normalizeDisplayDensity(displayDensity));
  setDisplayDensity(DISPLAY_DENSITIES[(index + 1) % DISPLAY_DENSITIES.length]).catch(() => {});
});

// ---- キーボード操作: 矢印キーでカード移動、スペースでチェック切り替え ----
document.addEventListener("keydown", e => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
  if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", " "].includes(e.key)) return;
  if (presetMenuOpen) return;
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


// ---- プリセット ----
let presetEditingId = "";
let presetSaving = false;
let presetMenuOpen = false;
function presetMenuItemHtml(id, name) {
  const selected = selectedPresetId === id;
  return `<button type="button" class="preset-menu-item" role="menuitemradio"
    aria-checked="${selected}" data-preset-menu-id="${escapeHtml(id)}">
    <span class="preset-menu-check" aria-hidden="true">${selected ? "✓" : ""}</span>
    <span class="preset-menu-name">${escapeHtml(name)}</span>
  </button>`;
}
function renderPresetControls() {
  const button = $("presetMenuButton");
  const label = $("presetMenuLabel");
  const menu = $("presetMenu");
  if (!button || !label || !menu) return;
  label.textContent = selectedPresetId === "__all__"
    ? (isEnglishUi() ? "All" : "全て")
    : selectedPreset()
      ? displayPresetName(selectedPreset())
      : (isEnglishUi() ? "No presets" : "プリセットなし");
  button.disabled = !loaded || Boolean(busyTask) || batchRunning || presetSaving ||
    presetMigrationPending;
  if (button.disabled) presetMenuOpen = false;
  button.setAttribute("aria-expanded", String(presetMenuOpen));
  button.setAttribute("aria-label", `プリセット: ${label.textContent}`);
  menu.hidden = !presetMenuOpen;
  const focusedId = menu.contains(document.activeElement)
    ? document.activeElement.dataset.presetMenuId || ""
    : "";
  menu.innerHTML =
    (presets.length >= 2
      ? presetMenuItemHtml("__all__", isEnglishUi() ? "All" : "全て") : "") +
    presets.map(preset =>
      presetMenuItemHtml(preset.id, displayPresetName(preset))).join("") +
    `${presets.length ? '<div class="preset-menu-divider" role="separator"></div>' : ""}
     <button type="button" class="preset-menu-item" role="menuitem" data-preset-menu-manage>
       <span class="preset-menu-check" aria-hidden="true"></span>
       <span>プリセットを管理</span>
     </button>`;
  if (presetMenuOpen) {
    positionPresetMenu();
    if (focusedId) {
      menu.querySelector(`[data-preset-menu-id="${CSS.escape(focusedId)}"]`)?.focus({ preventScroll: true });
    }
  }
  const folderButton = $("openFolderDialog");
  if (folderButton) folderButton.disabled = !loaded || Boolean(busyTask) ||
    presetMigrationPending || !selectedPreset();
  const note = $("targetFolderNote");
  if (note) {
    note.textContent = t(selectedPresetId === "__all__"
      ? "「全て」表示中は対象フォルダを変更できません。編集するプリセットを選んでください。"
      : !presets.length
        ? "プリセットを作成すると、対象フォルダを選べるようになります。"
        : "フォルダ名を変更・移動しても同期は続きます。");
  }
  updateTargetFolderSummary();
}
function positionPresetMenu() {
  const button = $("presetMenuButton");
  const menu = $("presetMenu");
  if (!button || !menu || menu.hidden) return;
  const rect = button.getBoundingClientRect();
  const width = menu.offsetWidth;
  const below = window.innerHeight - rect.bottom - 14;
  const above = rect.top - 14;
  const openAbove = below < 180 && above > below;
  menu.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`;
  menu.style.maxHeight = `${Math.max(120, Math.min(420, openAbove ? above : below))}px`;
  menu.style.top = openAbove
    ? `${Math.max(8, rect.top - menu.offsetHeight - 6)}px`
    : `${rect.bottom + 6}px`;
}
function closePresetMenu({ focusButton = false } = {}) {
  if (!presetMenuOpen) return;
  presetMenuOpen = false;
  renderPresetControls();
  if (focusButton) $("presetMenuButton")?.focus();
}
function openPresetMenu({ focus = "selected" } = {}) {
  if (!loaded || busyTask || batchRunning || presetSaving ||
      presetMigrationPending) return;
  presetMenuOpen = true;
  renderPresetControls();
  const items = [...$("presetMenu").querySelectorAll(".preset-menu-item")];
  const target = focus === "last"
    ? items.at(-1)
    : items.find(item => item.dataset.presetMenuId === selectedPresetId) || items[0];
  target?.focus({ preventScroll: true });
}
async function savePresetState(nextPresets, nextSelectedPresetId) {
  if (presetSaving) throw new Error("プリセットを保存しています");
  if (presetMigrationPending) throw new Error("プリセットを保存しています");
  presetSaving = true;
  let saveError = null;
  const previousPresets = presets;
  const previousSelected = selectedPresetId;
  const previousIncludeShorts = includeShorts;
  presets = normalizePresets(nextPresets, [], includeShorts);
  selectedPresetId = normalizeSelectedPresetId(nextSelectedPresetId, presets);
  includeShorts = presets.some(preset => preset.types.shorts);
  renderPresetControls();
  renderBookmarkStatus();
  render();
  if ($("presetDialog")?.open) renderPresetDialog();
  try {
    await savePartial({
      presets, selectedPresetId, includeShorts,
      targetFolderIds: [...new Set(presets.flatMap(preset => preset.folderIds))]
    });
    // 2タブ同時作成で上限を超え、新しく作った分が入らなかった場合は
    // 成功したように見せず、上限であることを知らせる
    if (nextPresets.length > previousPresets.length &&
        nextPresets.some(preset =>
          !previousPresets.some(old => old.id === preset.id) &&
          !presets.some(saved => saved.id === preset.id))) {
      throw new Error("プリセットは最大50件です");
    }
  } catch (error) {
    saveError = error;
    const reloaded = await refreshFromStorage({ allowBusy: true }).catch(() => false);
    if (!reloaded) {
      presets = previousPresets;
      selectedPresetId = previousSelected;
      includeShorts = previousIncludeShorts;
    }
    renderPresetControls();
    renderBookmarkStatus();
    if ($("presetDialog")?.open) {
      render();
      renderPresetDialog();
      $("presetDialogError").textContent = t(`プリセットを保存できませんでした: ${error.message}`, { fragments: false });
    } else {
      // ダイアログを閉じた後の失敗も、巻き戻しを無言にしない
      render(`プリセットを保存できませんでした: ${error.message}`);
    }
    throw error;
  } finally {
    presetSaving = false;
    // プリセット切替・種別変更で対象範囲が変わるため未許可数を数え直す
    refreshPermissionStatus().catch(() => {});
    renderPresetControls();
    if ($("presetDialog")?.open) {
      renderPresetDialog();
      if (saveError) {
        $("presetDialogError").textContent =
          t(`プリセットを保存できませんでした: ${saveError.message}`, { fragments: false });
      }
    }
  }
}
function presetTypeSummary(preset) {
  const labels = [];
  if (preset.types.video) labels.push("通常動画");
  if (preset.types.shorts) labels.push("ショート動画");
  if (preset.types.web) labels.push("Web記事");
  return labels.join("・");
}
function renderPresetDialog() {
  const list = $("presetList");
  if (!list) return;
  if (!presets.some(preset => preset.id === presetEditingId)) {
    presetEditingId = selectedPreset()?.id || presets[0]?.id || "";
  }
  $("presetDialogError").textContent = "";
  const active = document.activeElement;
  const focusState = list.contains(active) ? {
    action: active.dataset?.presetAction || "",
    id: active.dataset?.presetId || active.dataset?.presetName || "",
    create: active.id === "createPreset",
    name: Boolean(active.dataset?.presetName),
    start: active.selectionStart,
    end: active.selectionEnd
  } : null;
  list.innerHTML = (presets.length ? presets.map((preset, index) => {
    const editing = preset.id === presetEditingId;
    return `<div class="preset-item${editing ? " editing" : ""}" data-preset-item="${escapeHtml(preset.id)}">
      <div>
        <input class="preset-name-input" type="text" maxlength="80" value="${escapeHtml(preset.name)}"
          data-preset-name="${escapeHtml(preset.id)}" aria-label="${isEnglishUi() ? "Preset name" : "プリセット名"}: ${escapeHtml(displayPresetName(preset))}">
        <div class="preset-meta">${escapeHtml(t(`対象フォルダ ${existingFolderCount(preset)}件／${presetTypeSummary(preset)}${preset.includeRegistered ? "／登録チャンネルCSVを含む" : ""}`, { fragments: false }))}</div>
      </div>
      <div class="preset-actions">
        <button type="button" data-preset-action="edit" data-preset-id="${escapeHtml(preset.id)}">編集</button>
        <button type="button" data-preset-action="up" data-preset-id="${escapeHtml(preset.id)}" ${index === 0 ? "disabled" : ""}>上へ</button>
        <button type="button" data-preset-action="down" data-preset-id="${escapeHtml(preset.id)}" ${index === presets.length - 1 ? "disabled" : ""}>下へ</button>
        <button type="button" data-preset-action="duplicate" data-preset-id="${escapeHtml(preset.id)}" ${presets.length >= MAX_PRESETS ? 'disabled title="プリセットは最大50件です"' : ""}>複製</button>
        <button type="button" data-preset-action="delete" data-preset-id="${escapeHtml(preset.id)}">削除</button>
      </div>
      ${editing ? `<div class="preset-edit">
        <label><input type="checkbox" data-preset-type="video" ${preset.types.video ? "checked" : ""}> 通常動画</label>
        <label><input type="checkbox" data-preset-type="shorts" ${preset.types.shorts ? "checked" : ""}> ショート動画</label>
        <label><input type="checkbox" data-preset-type="web" ${preset.types.web ? "checked" : ""}> Web記事</label>
        <label><input type="checkbox" data-preset-registered ${preset.includeRegistered ? "checked" : ""}> 登録チャンネルCSVも含める</label>
        <button type="button" data-preset-action="folders" data-preset-id="${escapeHtml(preset.id)}">対象フォルダを選ぶ</button>
      </div>` : ""}
    </div>`;
  }).join("") : '<div class="preset-empty">プリセットがありません。<br>未確認・確認済み記録は消えていません。</div>') +
    '<button id="createPreset" type="button">＋ プリセットを作成</button>';
  $("createPreset").disabled = presetSaving || presets.length >= MAX_PRESETS;
  if (presets.length >= MAX_PRESETS) {
    $("createPreset").title = "プリセットは最大50件です";
  }
  const limitNote = $("presetLimitNote");
  if (limitNote) limitNote.hidden = presets.length < MAX_PRESETS;
  const closeButton = $("presetDialogClose");
  if (closeButton) closeButton.disabled = presetSaving;
  if (presetSaving) {
    for (const control of list.querySelectorAll("button,input")) control.disabled = true;
  }
  if (focusState && $("presetDialog")?.open &&
      (!document.activeElement || document.activeElement === document.body)) {
    const target = focusState.create
      ? $("createPreset")
      : focusState.name
        ? list.querySelector(`[data-preset-name="${CSS.escape(focusState.id)}"]`)
        : list.querySelector(
            `[data-preset-action="${CSS.escape(focusState.action)}"][data-preset-id="${CSS.escape(focusState.id)}"]`);
    if (target && !target.disabled) {
      target.focus({ preventScroll: true });
      if (focusState.name && Number.isInteger(focusState.start)) {
        target.setSelectionRange(focusState.start, focusState.end);
      }
    }
  }
}
function uniquePresetName(base) {
  const names = new Set(presets.map(preset => preset.name));
  if (!names.has(base)) return base;
  for (let i = 2; ; i++) {
    const name = `${base} ${i}`;
    if (!names.has(name)) return name;
  }
}
function newPresetId() {
  let id = `preset-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  while (presets.some(preset => preset.id === id)) id += "-2";
  return id;
}
async function selectPresetFromMenu(next) {
  closePresetMenu({ focusButton: true });
  if (!loaded || busyTask || batchRunning || next === selectedPresetId) return;
  queueChannelFilter = "";
  channelFilterByView.clear();
  await savePresetState(presets, next).catch(error =>
    render(`プリセットを切り替えられませんでした: ${error.message}`));
}
function openPresetDialogFromMenu() {
  closePresetMenu();
  presetEditingId = selectedPreset()?.id || presets[0]?.id || "";
  renderPresetDialog();
  if (!$("presetDialog").open) $("presetDialog").showModal();
}
$("presetMenuButton").addEventListener("click", () => {
  if (presetMenuOpen) closePresetMenu();
  else openPresetMenu();
});
$("presetMenuButton").addEventListener("keydown", event => {
  if (event.key === "ArrowDown") {
    event.preventDefault();
    openPresetMenu();
  } else if (event.key === "ArrowUp") {
    event.preventDefault();
    openPresetMenu({ focus: "last" });
  }
});
$("presetMenu").addEventListener("click", event => {
  const manage = event.target.closest("[data-preset-menu-manage]");
  if (manage) {
    openPresetDialogFromMenu();
    return;
  }
  const item = event.target.closest("[data-preset-menu-id]");
  if (item) selectPresetFromMenu(item.dataset.presetMenuId);
});
$("presetMenu").addEventListener("keydown", event => {
  const items = [...$("presetMenu").querySelectorAll(".preset-menu-item")];
  const index = items.indexOf(document.activeElement);
  if (event.key === "Escape") {
    event.preventDefault();
    closePresetMenu({ focusButton: true });
  } else if (event.key === "ArrowDown") {
    event.preventDefault();
    items[(index + 1) % items.length]?.focus({ preventScroll: true });
  } else if (event.key === "ArrowUp") {
    event.preventDefault();
    items[(index - 1 + items.length) % items.length]?.focus({ preventScroll: true });
  } else if (event.key === "Home") {
    event.preventDefault();
    items[0]?.focus({ preventScroll: true });
  } else if (event.key === "End") {
    event.preventDefault();
    items.at(-1)?.focus({ preventScroll: true });
  } else if (event.key === "Tab") {
    closePresetMenu();
  }
});
document.addEventListener("pointerdown", event => {
  if (!presetMenuOpen) return;
  if (!event.target.closest(".preset-menu-wrap, #presetMenu")) closePresetMenu();
});
window.addEventListener("resize", () => closePresetMenu());
window.addEventListener("scroll", event => {
  if (event.target === $("presetMenu") ||
      event.target?.closest?.("#presetMenu")) return;
  closePresetMenu();
}, true);
$("presetDialogClose").addEventListener("click", () => {
  if (!presetSaving) $("presetDialog").close();
});
$("presetDialog").addEventListener("cancel", event => {
  if (presetSaving) event.preventDefault();
});
$("presetList").addEventListener("click", async event => {
  if (!event.target.closest("#createPreset")) return;
  if (presets.length >= MAX_PRESETS) return;
  let number = presets.length + 1;
  while (presets.some(preset => preset.name === `プリセット${number}`)) number++;
  const preset = {
    id: newPresetId(),
    name: `プリセット${number}`,
    folderIds: [],
    types: { video: true, shorts: false, web: true },
    includeRegistered: false
  };
  presetEditingId = preset.id;
  await savePresetState([...presets, preset], preset.id).catch(() => {});
});
$("presetList").addEventListener("change", async event => {
  const nameInput = event.target.closest("[data-preset-name]");
  if (nameInput) {
    const preset = presets.find(item => item.id === nameInput.dataset.presetName);
    const name = nameInput.value.trim().slice(0, 80);
    if (!preset || !name) {
      renderPresetDialog();
      $("presetDialogError").textContent = t("プリセット名を入力してください");
      return;
    }
    presetEditingId = preset.id;
    await savePresetState(
      presets.map(item => item.id === preset.id ? { ...item, name } : item),
      selectedPresetId).catch(() => {});
    return;
  }
  const typeBox = event.target.closest("[data-preset-type]");
  const registeredBox = event.target.closest("[data-preset-registered]");
  if (!typeBox && !registeredBox) return;
  const preset = presets.find(item => item.id === presetEditingId);
  if (!preset) return;
  const nextPreset = {
    ...preset,
    types: { ...preset.types },
    folderIds: [...preset.folderIds]
  };
  if (typeBox) nextPreset.types[typeBox.dataset.presetType] = typeBox.checked;
  if (registeredBox) nextPreset.includeRegistered = registeredBox.checked;
  if (!nextPreset.types.video && !nextPreset.types.shorts && !nextPreset.types.web) {
    renderPresetDialog();
    $("presetDialogError").textContent = t("種別を1つ以上選んでください");
    return;
  }
  await savePresetState(
    presets.map(item => item.id === preset.id ? nextPreset : item),
    selectedPresetId).catch(() => {});
});
$("presetList").addEventListener("click", async event => {
  const button = event.target.closest("[data-preset-action]");
  if (!button || button.disabled) return;
  const preset = presets.find(item => item.id === button.dataset.presetId);
  if (!preset) return;
  const action = button.dataset.presetAction;
  if (action === "edit") {
    presetEditingId = preset.id;
    renderPresetDialog();
    return;
  }
  if (action === "folders") {
    presetEditingId = preset.id;
    folderDialogReturnToPreset = true;
    $("presetDialog").close();
    if (selectedPresetId !== preset.id) {
      await savePresetState(presets, preset.id).catch(() => {});
      if (selectedPresetId !== preset.id) {
        folderDialogReturnToPreset = false;
        renderPresetDialog();
        $("presetDialog").showModal();
        return;
      }
    }
    await openFolderDialog(preset.id).catch(error => {
      folderDialogReturnToPreset = false;
      renderBookmarkStatus(`対象フォルダを開けませんでした: ${error.message}`);
      renderPresetDialog();
      if (!$("presetDialog").open) $("presetDialog").showModal();
    });
    return;
  }
  if (action === "duplicate") {
    if (presets.length >= MAX_PRESETS) return;
    const copy = {
      ...preset,
      id: newPresetId(),
      name: uniquePresetName(`${preset.name}のコピー`),
      folderIds: [...preset.folderIds],
      types: { ...preset.types }
    };
    presetEditingId = copy.id;
    await savePresetState([...presets, copy], copy.id).catch(() => {});
    return;
  }
  if (action === "delete") {
    if (!confirm(t(`プリセット「${displayPresetName(preset)}」を削除しますか？\n未確認カードや確認済み記録は削除されません。`))) return;
    const nextPresets = presets.filter(item => item.id !== preset.id);
    let nextSelected = selectedPresetId;
    if (selectedPresetId === preset.id) nextSelected = nextPresets[0]?.id || "";
    if (nextSelected === "__all__" && nextPresets.length < 2) {
      nextSelected = nextPresets[0]?.id || "";
    }
    presetEditingId = nextPresets[0]?.id || "";
    await savePresetState(nextPresets, nextSelected).catch(() => {});
    return;
  }
  if (action === "up" || action === "down") {
    const index = presets.findIndex(item => item.id === preset.id);
    const nextIndex = action === "up" ? index - 1 : index + 1;
    if (nextIndex < 0 || nextIndex >= presets.length) return;
    const nextPresets = [...presets];
    [nextPresets[index], nextPresets[nextIndex]] =
      [nextPresets[nextIndex], nextPresets[index]];
    presetEditingId = preset.id;
    await savePresetState(nextPresets, selectedPresetId).catch(() => {});
  }
});

let lastCheckProgressRenderAt = 0;
function renderCheckStatus(message = "") {
  const progress = message.match(/中… (\d+) \/ (\d+)/);
  if (progress && Number(progress[1]) < Number(progress[2])) {
    const now = Date.now();
    if (now - lastCheckProgressRenderAt < 100) return;
    lastCheckProgressRenderAt = now;
  }
  const el = $("checkStatus");
  if (el && message) el.textContent = t(message, { fragments: false });
}
function activeBookmarkSummary() {
  if (!bookmarkSync) return null;
  if (selectedPresetId === "__all__" || !selectedPreset()) return bookmarkSync;
  return bookmarkSync.presetSummaries?.[selectedPresetId] || {
    folderFound: existingFolderCount(selectedPreset()) > 0,
    folderName: "",
    youtubeTotal: bookmarkSources.filter(source =>
      source.type !== "non_youtube" && source.type !== "invalid" &&
      !isExcludedYoutubeSource(source) &&
      sourceMatchesPreset(source, selectedPreset())).length,
    webTotal: bookmarkSources.filter(source =>
      source.type === "non_youtube" && sourceMatchesPreset(source, selectedPreset())).length
  };
}
function renderBookmarkStatus(message = "") {
  const guide = $("firstRunGuide");
  const preset = selectedPreset();
  if (guide) {
    guide.hidden = !(loaded && presets.length === 1 && preset &&
      !preset.folderIds.length &&
      !(preset.includeRegistered && registeredChannels.length));
  }
  const el = $("bookmarkStatus");
  if (!el) return;
  updateTargetFolderSummary();
  if (message) { el.textContent = t(message, { fragments: false }); return; }
  if (!presets.length) {
    el.textContent = t("プリセットがありません。「プリセットを管理」から作成してください");
    return;
  }
  if (!bookmarkSync) { el.textContent = t("ブックマーク未同期"); return; }
  if (bookmarkSync.syncError) {
    el.textContent = t(`ブックマーク同期に失敗しました: ${bookmarkSync.syncError}`, { fragments: false });
    return;
  }
  const summary = activeBookmarkSummary();
  const statusSuffix =
    (unpermittedSiteCount
      ? `／アクセス未許可のサイトが${unpermittedSiteCount}件あります` : "") +
    (excludedYoutubeSources().length
      ? `／チャンネル形式でないYouTubeブックマークが${excludedYoutubeSources().length}件あるため対象外です` : "");
  if (!summary?.folderFound) {
    const registeredIncluded = activePresets().some(item => item.includeRegistered);
    el.textContent = t((registeredIncluded && registeredChannels.length
      ? `対象フォルダは未選択です。登録チャンネル${registeredChannels.length}件が新着チェックの対象です`
      : selectedFoldersAllDeleted()
        ? "選択中の対象フォルダが見つかりません。ブックマークで削除された可能性があります。「対象フォルダ」ボタンから選び直してください"
        : "対象フォルダが選択されていません。「対象フォルダ」ボタンから選んでください") + statusSuffix,
      { fragments: false });
    return;
  }
  const when = bookmarkSync.lastSyncedAt
    ? new Date(bookmarkSync.lastSyncedAt).toLocaleString(window.I18N?.locale() || "ja-JP") : "";
  el.textContent = t(
    `同期済み: YouTube ${summary.youtubeTotal || 0}件・Web ${summary.webTotal || 0}件` +
    (when ? `／${when}` : "") + statusSuffix, { fragments: false });
}

async function syncBookmarksFromFolder(reason = "manual") {
  const result = await BookmarkSync.syncBookmarks(reason);
  presetMigrationPending = false; // 同期側でプリセット移行まで保存済み
  bookmarkSources = result.sources;
  bookmarkSync = result.summary;
  if (Array.isArray(result.presets)) {
    presets = normalizePresets(result.presets, [], includeShorts);
    selectedPresetId = normalizeSelectedPresetId(result.selectedPresetId, presets);
    includeShorts = presets.some(preset => preset.types.shorts);
    storageBaseline.presets = cloneValue(presets);
    storageBaseline.selectedPresetId = selectedPresetId;
    storageBaseline.includeShorts = includeShorts;
    renderPresetControls();
  }
  if (loaded && !checkedChannelIds.has("__shorts_checked_migrated__")) {
    // 読み込み時に同期結果が無く移行を保留していた場合は、同期後の
    // 対象範囲でShortsチェック済み印を付けて保存する。
    const migrated = migrateShortsCheckedIds(
      [...checkedChannelIds], presets, result.sources, channelIds,
      registeredChannels, [...queue, ...processed, ...lastBatch]);
    if (!deepEqual(migrated, [...checkedChannelIds])) {
      checkedChannelIds = new Set(migrated);
      savePartial({ checkedChannelIds: migrated })
        .catch(error => console.error(error));
    }
  }
  if (loaded && prunePermissionOriginMaps(result.sources)) {
    savePartial({ pendingFeedOrigins, permissionDialogShownOrigins })
      .catch(error => console.error(error));
  }
  if (loaded && purgeExcludedChannelIds(result.sources)) {
    savePartial({ channelIds }).catch(error => console.error(error));
  }
  renderBookmarkStatus();
  if (loaded) refreshPermissionStatus().catch(() => {});
  return result.summary;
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
  if (isExcludedYoutubeSource(source)) {
    throw new Error("チャンネル形式でないYouTubeブックマークのため対象外です");
  }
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

function parseWebFeed(xmlText, source, feedUrl = "", options = {}) {
  const doc = new DOMParser().parseFromString(xmlText, "text/xml");
  if (doc.querySelector("parsererror")) throw new Error("フィードの解析に失敗しました");
  const rootName = doc.documentElement?.localName;
  if (!["rss", "feed", "RDF"].includes(rootName) && !doc.querySelector("channel")) {
    throw new Error("フィードとして読み取れる形式ではありません");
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
      video_id: webItemId(source.url, guid),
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
  // 一致する記事が無ければ全件混入を避けるため取得失敗にする。ただし
  // 次の場合はカテゴリ専用フィードとみなして全件使う。
  // - フィードURL自体にカテゴリ名が含まれる（専用フィードの形）
  // - 利用者がフィードURLを手動指定した（options.manual）
  // - どの記事にもカテゴリ表記が無い（絞り込みの要否を判定できない）
  const slugMatch = new URL(source.url).pathname.match(/\/category\/([^/]+)/i);
  if (slugMatch && items.length) {
    let slug = slugMatch[1];
    try { slug = decodeURIComponent(slug); } catch { /* 壊れた%表記はそのまま使う */ }
    slug = slug.toLowerCase();
    const filtered = items.filter(item =>
      item.feedCategories.some(c => c.toLowerCase() === slug));
    if (filtered.length) return filtered;
    const feedPath = (() => {
      try { return decodeURIComponent(new URL(feedUrl || source.url).pathname); }
      catch { return feedUrl || ""; }
    })().toLowerCase();
    const dedicatedFeed = feedPath.split("/").includes(slug);
    const hasCategories = items.some(item => item.feedCategories.length);
    if (!options.manual && !dedicatedFeed && hasCategories) {
      const error = new Error(
        `カテゴリ「${slug}」に一致する記事がフィードにありません（カテゴリ専用フィードを指定してください）`);
      // 探索で他の候補が失敗しても、この具体的な案内文を優先して伝える
      error.isCategoryMismatch = true;
      throw error;
    }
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

// 同じ手動フィードURLを複数サイトで使う場合は、1回のチェック内で取得を共有する
const manualFeedFetchCache = new Map();
async function fetchManualFeedText(manualFeedUrl) {
  if (!manualFeedFetchCache.has(manualFeedUrl)) {
    const promise = (async () => {
      const response = await fetchAbortable(
        manualFeedUrl, { credentials: "omit" }, { timeoutMs: 30000 });
      if (!response.ok) {
        throw new Error(`手動指定フィードの取得に失敗しました（HTTP ${response.status}）`);
      }
      return readResponseTextLimited(response);
    })();
    manualFeedFetchCache.set(manualFeedUrl, promise);
    // 中断・失敗したPromiseを残すと、同じURLを使う別サイトまで
    // 巻き添えで失敗するため、rejectしたらキャッシュから外して再取得可能にする
    promise.catch(() => {
      if (manualFeedFetchCache.get(manualFeedUrl) === promise) {
        manualFeedFetchCache.delete(manualFeedUrl);
      }
    });
  }
  return manualFeedFetchCache.get(manualFeedUrl);
}

async function fetchWebFeed(source, warnings = []) {
  const candidates = [];
  const triedUrls = new Set();
  const addCandidate = (url, kind = "guessed") => {
    if (url && !triedUrls.has(url) && !candidates.some(c => c.url === url)) {
      candidates.push({ url, kind });
    }
  };
  const permissionOrigins = new Set();
  let unknownPermissionFailure = false;
  const rememberPermissionOrigin = async (url, error) => {
    if (!error || isAbortError(error) || error.name !== "TypeError") return;
    const pattern = await unpermittedFeedOrigin(url, source);
    if (pattern) permissionOrigins.add(pattern);
    else unknownPermissionFailure = true;
  };
  const succeed = items => {
    delete pendingFeedOrigins[source.url];
    // 取得できたサイトは案内済みも消し、将来また許可不足になったら案内できるようにする
    delete permissionDialogShownOrigins[source.url];
    return items;
  };
  const manualFeedUrl = manualFeedUrls[source.url];
  if (manualFeedUrl) {
    try {
      const items = parseWebFeed(await fetchManualFeedText(manualFeedUrl), source, manualFeedUrl, { manual: true });
      if (!items.length) {
        warnings.push({ kind: "empty-feed",
          text: `${source.title}: フィードが空でした（新着なしとして扱います）` });
      }
      return succeed(items);
    } catch (error) {
      if (isAbortError(error)) throw error;
      await rememberPermissionOrigin(manualFeedUrl, error);
      if (permissionOrigins.size) {
        pendingFeedOrigins[source.url] = [...new Set([
          ...(pendingFeedOrigins[source.url] || []), ...permissionOrigins])];
        const permissionError = new Error("手動指定フィードの取得に失敗しました（「対象サイトへのアクセスを許可」を押してから再チェックしてください）");
        permissionError.permissionOrigins = [...permissionOrigins];
        throw permissionError;
      }
      if (String(error.message || "").startsWith("手動指定フィード")) throw error;
      if (error.name === "TypeError") {
        // リダイレクト先など、許可が必要なサイトが特定できない失敗
        throw new Error("手動指定フィードの取得に失敗しました（リダイレクト先など、別のサイトへのアクセス許可が必要な可能性があります。「対象サイトへのアクセスを許可」を押すか、手動指定のURLを見直してください）");
      }
      throw new Error(`手動指定フィードの取得に失敗しました（${error.message}）`);
    }
  }
  const cachedFeedUrl = feedUrls[source.url] || "";
  let cachedFeedFailed = false;
  let categoryMismatchError = null;
  if (cachedFeedUrl) {
    try {
      triedUrls.add(cachedFeedUrl);
      const response = await fetchAbortable(cachedFeedUrl, { credentials: "omit" }, { timeoutMs: 30000 });
      if (response.ok) {
        const items = parseWebFeed(await readResponseTextLimited(response), source, cachedFeedUrl);
        if (!items.length) {
          warnings.push({ kind: "empty-feed",
            text: `${source.title}: フィードが空でした（新着なしとして扱います）` });
        }
        return succeed(items);
      }
      cachedFeedFailed = true;
    } catch (error) {
      if (isAbortError(error)) throw error;
      cachedFeedFailed = true;
      if (error.isCategoryMismatch) categoryMismatchError = error;
      await rememberPermissionOrigin(cachedFeedUrl, error);
    }
  }
  const explorationDeadline = Date.now() + 45000;
  const remainingMs = () => explorationDeadline - Date.now();
  const parsed = new URL(source.url);
  const hostParts = parsed.hostname.replace(/^www\./, "").split(".");
  const twoLevelSuffix = /^(?:co|or|ne|ac|go|ed|gr|lg|ad)\.jp$/.test(hostParts.slice(-2).join(".")) ||
    /^(?:co|org|net|ac|gov)\.[a-z]{2}$/.test(hostParts.slice(-2).join(".")) ||
    /\.(?:github\.io|gitlab\.io|pages\.dev|netlify\.app|vercel\.app)$/.test(parsed.hostname);
  const registrableParts = twoLevelSuffix ? 3 : 2;
  const registrableDomain = hostParts.slice(-registrableParts).join(".");
  const isIp = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(parsed.hostname) ||
    parsed.hostname.includes(":");
  if (!isIp && !parsed.hostname.startsWith("rss.") &&
      hostParts.length > registrableParts && registrableDomain.includes(".")) {
    for (const path of ["/", "/latest/", "/feed", "/rss.xml"]) {
      addCandidate(`${parsed.protocol}//rss.${registrableDomain}${path}`);
    }
  }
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
          try {
            const candidateUrl = new URL(href, source.url);
            if (["http:", "https:"].includes(candidateUrl.protocol)) {
              addCandidate(candidateUrl.href, "alternate");
            }
          } catch { /* 不正なhrefだけ飛ばし、残りの候補収集を続ける */ }
        }
      }
    }
  } catch (error) {
    if (isAbortError(error)) throw error;
  }
  addCandidate(`${parsed.origin}/feed/`);
  addCandidate(`${parsed.origin}/feed/index.xml`);
  addCandidate(`${parsed.origin}/feed`);
  addCandidate(`${parsed.origin}${parsed.pathname}?feed=rss2`);
  addCandidate(`${parsed.origin}/rss.xml`);
  addCandidate(`${parsed.origin}/rss/index`);

  let lastError = null;
  let emptyFeedFound = false;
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
        // 空フィードは取得失敗ではない。他候補に記事があればそちらを
        // 優先し、無ければ空の成功として扱う（チェック済みにする）。
        emptyFeedFound = true;
        if (!feedUrls[source.url]) feedUrls[source.url] = candidate.url;
        continue;
      }
      feedUrls[source.url] = candidate.url;
      if (cachedFeedFailed && candidate.url !== cachedFeedUrl) {
        warnings.push({
          kind: "feed-switch",
          text: `${source.title}のフィードが読めなかったため、別のフィードを使いました`
        });
      }
      return succeed(items);
    } catch (error) {
      if (isAbortError(error)) throw error;
      if (error.isCategoryMismatch) categoryMismatchError = error;
      await rememberPermissionOrigin(candidate.url, error);
      lastError = error;
    }
  }
  // カテゴリ不一致の案内文は、汎用エラーや空フィード成功で上書きしない
  if (categoryMismatchError) throw categoryMismatchError;
  if (emptyFeedFound) {
    warnings.push({ kind: "empty-feed",
      text: `${source.title}: フィードが空でした（新着なしとして扱います）` });
    return succeed([]);
  }
  if (permissionOrigins.size) {
    pendingFeedOrigins[source.url] = [...permissionOrigins];
    const permissionError = new Error("フィードの取得に失敗しました（「対象サイトへのアクセスを許可」を押してから再チェックしてください）");
    permissionError.permissionOrigins = [...permissionOrigins];
    throw permissionError;
  }
  if (unknownPermissionFailure) {
    throw new Error("フィードの取得に失敗しました（リダイレクト先など、別のサイトへのアクセス許可が必要な可能性があります。「対象サイトへのアクセスを許可」を押すか、「フィードURLを指定」でフィードURLを直接指定してください）");
  }
  throw new Error(`RSSフィードが見つかりませんでした${lastError ? `（${lastError.message}）` : ""}。「フィードURLを指定」から候補を探せます`);
}
// 日付の足切り判定。初めての対象は過去30日分（cutoff）、チェック済み対象は
// 90日より古いものを捨てる（staleCutoff）。日付不明はNaN比較で素通りさせず、
// 初めての対象ではフィード順で先頭15件までをカード化し、
// チェック済み対象では従来どおり出す。未来日付は従来どおり出す。
function isWithinDateCutoff(published, isNewSource, datelessRank, cutoff, staleCutoff) {
  const publishedTime = Date.parse(published);
  if (!Number.isFinite(publishedTime)) {
    return !isNewSource || datelessRank <= 15;
  }
  return publishedTime >= (isNewSource ? cutoff : staleCutoff);
}
// pending: queue追加と保存が成功するまで既知化を確定しないための受け皿
async function checkWebSources(webSources, newVideos, errors, warnings, cutoff, pending) {
  if (!webSources.length) return;
  const permitted = [];
  for (const source of webSources) {
    if (stopRequested) return;
    try {
      // 手動指定時は実際に読む手動フィードのoriginだけを許可対象にし、
      // ブックマーク先originは要求しない。未指定時はブックマーク先が対象。
      const manualOrigin = originPatternFor(manualFeedUrls[source.url] || "");
      const origins = manualFeedUrls[source.url]
        ? [manualOrigin].filter(Boolean)
        : [originPatternFor(source.url)].filter(Boolean);
      if (!origins.length) {
        errors.push(`${source.title}: http/https以外のURLのため取得できません`);
        continue;
      }
      let ok = false;
      for (const origin of origins) {
        if (await chrome.permissions.contains({ origins: [origin] })) { ok = true; break; }
      }
      if (ok) permitted.push(source);
      else {
        if (manualOrigin && manualOrigin !== originPatternFor(source.url)) {
          pendingFeedOrigins[source.url] = [...new Set([
            ...(pendingFeedOrigins[source.url] || []), manualOrigin])];
        }
        addPermissionIssue(pending.permissionIssues, source, origins);
        errors.push(`${source.title}: Webサイトへのアクセスが未許可です（「対象サイトへのアクセスを許可」を押してください）`);
      }
    } catch (error) {
      errors.push(`${source.title}: アクセス許可を確認できませんでした（${error.message}）`);
    }
  }
  const queueByKey = new Map(queue.map(item => [keyOf(item), item]));
  let done = 0;
  const fetched = await mapLimit(permitted, 3, async source => {
    if (stopRequested) return null;
    try {
      const items = await fetchWebFeed(source, warnings);
      const latest = Math.max(...items.map(item => Date.parse(item.published) || 0));
      if (latest > 0 && latest < Date.now() - 90 * 24 * 60 * 60 * 1000) {
        const date = new Date(latest);
        warnings.push({
          kind: "stale-feed",
          text: `${source.title}: 最新記事が90日以上前のフィードです（最新記事は${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日）`
        });
      }
      return { source, items };
    } catch (error) {
      if (!isAbortError(error)) {
        if (error.permissionOrigins?.length) {
          addPermissionIssue(pending.permissionIssues, source, error.permissionOrigins);
        }
        errors.push(`${source.title}: ${error.message}`);
      }
      return null;
    } finally {
      done++;
      renderCheckStatus(`Webサイトの新着チェック中… ${done} / ${permitted.length} サイト`);
    }
  });
  const occurrences = new Map();
  for (const result of fetched.filter(Boolean)) {
    const isNewSource = !checkedWebSources.has(result.source.url);
    // 日付不明の記事はフィードの並び順で数える（初めてのサイトでは
    // 先頭15件までをカード化し、残りは既知化して捨てるため）
    let datelessRank = 0;
    for (const item of result.items) {
      if (!Number.isFinite(Date.parse(item.published))) datelessRank++;
      if (!occurrences.has(item.video_id)) occurrences.set(item.video_id, []);
      occurrences.get(item.video_id).push({ ...result, item, isNewSource, datelessRank });
    }
    pending.checkedWeb.add(result.source.url);
  }
  for (const [videoId, list] of occurrences) {
    const first = list[0];
    // 旧形式ID（web:<guid>）の既知記録も照合し、移行前から捨てていた
    // 記事が復活しないようにする（新形式IDは下で既知へ追加される）
    const legacyId = legacyWebItemId(videoId);
    const alreadySeen = seenVideoIds.has(videoId) || pending.seen.has(videoId) ||
      Boolean(legacyId && (seenVideoIds.has(legacyId) || pending.seen.has(legacyId)));
    // 初めてのサイトは過去30日分だけ、チェック済みサイトは90日より
    // 古い未既知記事を既知化して捨てる（動画側と同じ足切り）。
    // 日付不明はNaN比較で素通りさせず、初めてのサイトではフィード順で
    // 先頭15件までをカード化し、チェック済みサイトでは従来どおり出す。
    const staleCutoff = Date.now() - 90 * 24 * 60 * 60 * 1000;
    const eligible = alreadySeen || list.some(({ item, isNewSource, datelessRank }) =>
      isWithinDateCutoff(item.published, isNewSource, datelessRank, cutoff, staleCutoff));
    pending.seen.add(videoId);
    const affiliation = {
      folderIds: [], categories: [], titles: [], sourceUrls: []
    };
    for (const { source } of list) {
      for (const id of sourceFolderIds(source)) {
        if (!affiliation.folderIds.includes(id)) affiliation.folderIds.push(id);
      }
      for (const category of Array.isArray(source.categories) && source.categories.length
        ? source.categories : [source.category]) {
        if (category && !affiliation.categories.includes(category)) {
          affiliation.categories.push(category);
        }
      }
      for (const title of Array.isArray(source.titles) && source.titles.length
        ? source.titles : [source.title]) {
        if (title && !affiliation.titles.includes(title)) affiliation.titles.push(title);
      }
      if (!affiliation.sourceUrls.includes(source.url)) {
        affiliation.sourceUrls.push(source.url);
      }
    }
    pending.affiliationUpdates.set(videoId, affiliation);
    if (alreadySeen) {
      const existing = queueByKey.get(videoId);
      const itemWithThumbnail = list.find(({ item }) => item.thumbnail)?.item;
      const existingThumbnail = String(existing?.thumbnail || "").trim();
      const existingUsable = /^(?:https?:\/\/|data:image\/)/i.test(existingThumbnail) &&
        Boolean(normalizeThumbnailUrl(existingThumbnail, existing.url || first.source.url));
      if (existing && itemWithThumbnail && !existingUsable) {
        pending.thumbnailUpdates.set(videoId, itemWithThumbnail.thumbnail);
      }
      continue;
    }
    if (!eligible) continue;
    const { feedCategories, ...rest } = first.item;
    newVideos.push({
      ...rest,
      channel_id: `web:${first.source.url}`,
      categories: [...affiliation.categories],
      bookmark_titles: [...affiliation.titles],
      source_folder_ids: [...affiliation.folderIds],
      source_urls: [...affiliation.sourceUrls],
      source_type: "web",
      status: "new",
      found_at: new Date().toISOString()
    });
  }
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
  // 同名・同文面の失敗も対象ごとに数える（文字列の重複除去で数えない）
  if (!errors.length) return "";
  return `／取得に失敗した対象が${errors.length}件あります（次回チェックで再取得します）`;
}

function formatCheckErrorDetail(errors) {
  const unique = [...new Set(errors)];
  if (!unique.length) return "";
  const shown = unique.slice(0, 3).join("、");
  const rest = unique.length > 3 ? `、ほか${unique.length - 3}件` : "";
  return `取得失敗の詳細: ${shown}${rest}`;
}
// 許可不足は3件制限の詳細とは別枠で全件出す
function formatPermissionDetail(issues) {
  const titles = dedupePermissionIssues(issues).map(issue => issue.title);
  if (!titles.length) return "";
  return `アクセス未許可のサイト: ${titles.join(", ")}（「対象サイトへのアクセスを許可」を押してください）`;
}

function formatCheckWarningDetail(warnings) {
  const normalized = warnings.map(warning =>
    typeof warning === "string"
      ? { kind: "stale-feed", text: warning }
      : warning);
  const lines = [];
  for (const kind of ["feed-switch", "empty-feed", "youtube-other", "stale-feed"]) {
    const unique = [...new Set(normalized
      .filter(warning => warning?.kind === kind)
      .map(warning => warning.text)
      .filter(Boolean))];
    if (!unique.length) continue;
    if (kind === "feed-switch" || kind === "empty-feed" || kind === "youtube-other") {
      lines.push(...unique.slice(0, 3));
      if (unique.length > 3) {
        lines.push(kind === "feed-switch"
          ? `別のフィードを使ったサイトがほか${unique.length - 3}件あります`
          : kind === "empty-feed"
            ? `フィードが空だったサイトがほか${unique.length - 3}件あります`
            : `対象外のYouTubeブックマークがほか${unique.length - 3}件あります`);
      }
      continue;
    }
    const shown = unique.slice(0, 3).join("、");
    const rest = unique.length > 3 ? `、ほか${unique.length - 3}件` : "";
    lines.push(`最新記事が90日以上前のフィード: ${shown}${rest}`);
  }
  return lines.join("\n");
}

function renderCheckErrors(errors, warnings = [], permissionIssues = []) {
  const el = $("checkErrors");
  if (!el) return;
  const genericErrors = permissionIssues.length
    ? errors.filter(error => !/未許可|アクセスを許可/.test(error))
    : errors;
  const detail = [formatPermissionDetail(permissionIssues),
    formatCheckErrorDetail(genericErrors), formatCheckWarningDetail(warnings)]
    .filter(Boolean).join("\n");
  el.textContent = t(detail, { fragments: false });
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
  const pending = { seen: new Set(), checkedChannels: new Set(), checkedWeb: new Set(),
    thumbnailUpdates: new Map(), affiliationUpdates: new Map(), permissionIssues: [] };
  const queueBefore = queue;
  const seenBefore = new Set(seenVideoIds);
  const checkedChannelsBefore = new Set(checkedChannelIds);
  const checkedWebBefore = new Set(checkedWebSources);
  const channelIdsBefore = { ...channelIds };
  const feedUrlsBefore = { ...feedUrls };
  const manualFeedUrlsBefore = { ...manualFeedUrls };
  const pendingFeedOriginsBefore = structuredClone(pendingFeedOrigins);
  const permissionDialogShownOriginsBefore = structuredClone(permissionDialogShownOrigins);
  const lastAddedBefore = lastAddedMessage;
  let applied = false;
  let permissionIssuesToShow = [];
  try {
    await syncBookmarksFromFolder("before-check");
    if (!presets.length) {
      renderCheckStatus("プリセットがありません。「プリセットを管理」から作成してください");
      render("プリセットがありません");
      return;
    }
    const active = activePresets();
    const checkedAllPresets = selectedPresetId === "__all__";
    const excludedYoutube = excludedYoutubeSources(active);
    const sources = bookmarkSources
      .filter(src => src.type !== "non_youtube" && src.type !== "invalid" &&
        !isExcludedYoutubeSource(src))
      .map(src => ({ ...src, allowedTypes: allowedTypesForSource(src, active) }))
      .filter(src => src.allowedTypes.video || src.allowedTypes.shorts);
    if (active.some(preset => preset.includeRegistered)) {
      const registeredTypes = { video: false, shorts: false, web: false };
      for (const preset of active) {
        if (!preset.includeRegistered) continue;
        if (preset.types.video) registeredTypes.video = true;
        if (preset.types.shorts) registeredTypes.shorts = true;
      }
      if (registeredTypes.video || registeredTypes.shorts) {
        sources.push(...registeredChannels.map(c => ({
          title: c.title,
          titles: [c.title],
          url: c.url,
          category: "登録チャンネル",
          categories: ["登録チャンネル"],
          categoryFolderIds: [],
          type: "youtube",
          allowedTypes: { ...registeredTypes },
          sourceRegistered: true
        })));
      }
    }
    const webSources = bookmarkSources
      .filter(src => src.type === "non_youtube" && allowedTypesForSource(src, active).web);
    if (!sources.length && !webSources.length) {
      renderCheckStatus("選択中プリセットの範囲に対象がありません");
      render("選択中プリセットの範囲に対象がありません");
      renderCheckErrors([], excludedYoutube.map(source => ({
        kind: "youtube-other",
        text: `${source.title}: チャンネル形式でないYouTubeブックマークのため対象外です（チャンネルページをブックマークしてください）`
      })));
      return;
    }
    for (const v of [...queue, ...processed]) if (v.video_id) pending.seen.add(v.video_id);

    renderCheckStatus(`チャンネルIDを確認中…（${sources.length}件）`);
    const errors = [];
    const warnings = [];
    for (const source of excludedYoutube) {
      warnings.push({ kind: "youtube-other",
        text: `${source.title}: チャンネル形式でないYouTubeブックマークのため対象外です（チャンネルページをブックマークしてください）` });
    }
    const resolved = await mapLimit(sources, 6, async source => {
      if (stopRequested) return null;
      try {
        return { source, channelId: await resolveChannelId(source) };
      } catch (error) {
        if (!isAbortError(error)) errors.push(`${source.title}: ${error.message}`);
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
    // チェック済みチャンネルでも、公開から90日より古い未既知動画は
    // 非公開からの復帰やRSSの揺れで現れた過去動画として既知化して捨てる
    const staleCutoff = Date.now() - 90 * 24 * 60 * 60 * 1000;
    const newVideos = [];
    let done = 0;
    await mapLimit([...byChannel.entries()], 6, async ([channelId, channelSources]) => {
      if (stopRequested) return;
      const allowedTypes = { video: false, shorts: false };
      const categories = [];
      const bookmarkTitles = [];
      const folderIds = [];
      let sourceRegistered = false;
      for (const source of channelSources) {
        if (source.allowedTypes?.video) allowedTypes.video = true;
        if (source.allowedTypes?.shorts) allowedTypes.shorts = true;
        for (const category of Array.isArray(source.categories) && source.categories.length
          ? source.categories : [source.category]) {
          if (category && !categories.includes(category)) categories.push(category);
        }
        for (const title of Array.isArray(source.titles) && source.titles.length
          ? source.titles : [source.title]) {
          if (title && !bookmarkTitles.includes(title)) bookmarkTitles.push(title);
        }
        for (const id of sourceFolderIds(source)) {
          if (!folderIds.includes(id)) folderIds.push(id);
        }
        if (source.sourceRegistered) sourceRegistered = true;
      }
      try {
        const response = await fetchAbortable(
          `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`,
          { credentials: "omit" },
          { timeoutMs: 30000 }
        );
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const videos = parseRss(await response.text());
        const isNewVideo = !checkedChannelIds.has(channelId) &&
          !pending.checkedChannels.has(channelId);
        const isNewShorts = !checkedChannelIds.has(`${channelId}#shorts`) &&
          !pending.checkedChannels.has(`${channelId}#shorts`);
        // 日付不明の動画はフィードの並び順で数える（初めてのチャンネルでは
        // 先頭15件までをカード化し、残りは既知化して捨てるため）
        const datelessRanks = { video: 0, shorts: 0 };
        for (const video of videos) {
          // プリセットの種別外は既知化しない（種別を広げた次のチェックで拾えるように）
          if (isShort(video) ? !allowedTypes.shorts : !allowedTypes.video) continue;
          const publishedTime = Date.parse(video.published);
          const datelessRank = Number.isFinite(publishedTime)
            ? 0 : ++datelessRanks[isShort(video) ? "shorts" : "video"];
          const alreadySeen = seenVideoIds.has(video.video_id) || pending.seen.has(video.video_id);
          pending.seen.add(video.video_id);
          if (alreadySeen) continue;
          // 初めてチェックするチャンネルは過去30日分だけを未確認にする。
          // チェック済みチャンネルは90日より古いものを捨てる（既知化は済んでいる）。
          // 日付不明はNaN比較で素通りさせず、初めてのチャンネルでは
          // フィード順で先頭15件まで、チェック済みでは従来どおり出す。
          const isNewChannel = isShort(video) ? isNewShorts : isNewVideo;
          if (!isWithinDateCutoff(video.published, isNewChannel, datelessRank,
              cutoff, staleCutoff)) continue;
          newVideos.push({
            ...video,
            channel_id: channelId,
            categories,
            bookmark_titles: [...bookmarkTitles].sort(),
            source_folder_ids: [...folderIds],
            ...(sourceRegistered ? { source_registered: true } : {}),
            status: "new",
            found_at: new Date().toISOString()
          });
        }
        if (allowedTypes.video) pending.checkedChannels.add(channelId);
        if (allowedTypes.shorts) pending.checkedChannels.add(`${channelId}#shorts`);
      } catch (error) {
        if (!isAbortError(error)) errors.push(`${channelSources[0].title}: ${error.message}`);
      } finally {
        done++;
        renderCheckStatus(`新着チェック中… ${done} / ${byChannel.size} チャンネル`);
      }
    });

    if (!stopRequested) await checkWebSources(webSources, newVideos, errors, warnings, cutoff, pending);
    // 新規追加分（YouTubeのみ）の動画の長さを取得する。失敗しても空欄のまま進める。
    // 前回までに長さが取れなかった未確認分も、1回のチェックで30件まで補完する
    // （停止・飛ばすで中断した分が長さなしで確定しないようにする）。
    const lengthUpdates = new Map();
    if (!stopRequested) {
      const ytExisting = queue
        .filter(v => isYouTubeVideo(v) && !v.lengthSeconds)
        .slice(0, 30);
      if (ytExisting.length) {
        await installInnertubePlayerRule();
        await mapLimit(ytExisting, 6, async v => {
          if (stopRequested) return;
          const sec = await fetchVideoLengthSeconds(v.video_id).catch(() => 0);
          if (sec > 0) lengthUpdates.set(keyOf(v), sec);
        });
      }
      const ytNew = newVideos.filter(v => isYouTubeVideo(v) && !v.lengthSeconds);
      if (ytNew.length) {
        await installInnertubePlayerRule();
        let lengthDone = 0;
        renderCheckStatus(`動画の長さを取得中… 0 / ${ytNew.length}件`);
        await mapLimit(ytNew, 6, async v => {
          if (stopRequested) return; // 作業停止後は残りを取得しない
          const sec = await fetchVideoLengthSeconds(v.video_id).catch(() => 0);
          if (sec > 0) v.lengthSeconds = sec;
          lengthDone++;
          renderCheckStatus(`動画の長さを取得中… ${lengthDone} / ${ytNew.length}件`);
        });
      }
    }
    // 既存queueとの重複は除いて追加する
    const knownKeys = new Set([...queue, ...processed].map(keyOf));
    const additions = newVideos.filter(v => !knownKeys.has(keyOf(v)));
    const queueWithThumbnails = (pending.thumbnailUpdates.size || lengthUpdates.size)
      ? queue.map(item => {
          let next = item;
          if (pending.thumbnailUpdates.has(keyOf(item))) {
            next = { ...next, thumbnail: pending.thumbnailUpdates.get(keyOf(item)) };
          }
          if (lengthUpdates.has(keyOf(item))) {
            next = { ...next, lengthSeconds: lengthUpdates.get(keyOf(item)) };
          }
          return next;
        })
      : queue;
    // 「次の新着チェックまで」は、一部取得失敗でも最後まで完了したら、
    // チェックしたプリセット所属分だけ解除する。途中停止時は解除せず、
    // 保存失敗時は下の巻き戻しで解除も戻る。
    const queueForSave = stopRequested
      ? queueWithThumbnails
      : releaseNextCheckHolds(queueWithThumbnails, active, {
          releaseAll: checkedAllPresets
        });
    const applyAffiliation = item => {
      const affiliation = pending.affiliationUpdates.get(keyOf(item));
      if (!affiliation) return item;
      return {
        ...item,
        categories: [...new Set([...(item.categories || []), ...affiliation.categories])],
        bookmark_titles: [...new Set([
          ...(item.bookmark_titles || []), ...affiliation.titles])],
        source_folder_ids: [...new Set([
          ...(item.source_folder_ids || []), ...affiliation.folderIds])],
        source_urls: [...new Set([
          ...(item.source_urls || []), ...affiliation.sourceUrls])]
      };
    };
    queue = sortQueue([
      ...queueForSave.map(applyAffiliation), ...additions.map(applyAffiliation)]);
    for (const id of pending.seen) seenVideoIds.add(id);
    for (const id of pending.checkedChannels) checkedChannelIds.add(id);
    for (const url of pending.checkedWeb) checkedWebSources.add(url);
    // 許可不足ダイアログは、新しく見つかった分だけ、チェック完了時に出す。
    // 案内済み記録は実際に表示できた後にだけ保存する（表示失敗時は次回再表示）。
    const dialogIssues = stopRequested
      ? []
      : newPermissionIssues(pending.permissionIssues, permissionDialogShownOrigins);
    applied = true;
    // 保存直前の停止状態で文言を確定する。保存中に停止を押しても、
    // 完了したチェックが停止表示にならないようにする。
    const stoppedBeforeSave = stopRequested;
    lastAddedMessage = normalizeLastAddedMessage(stoppedBeforeSave
      ? `作業を停止しました: ${additions.length}件を追加しました`
      : `新着チェック済み: ${additions.length}件を追加しました`);
    await save();
    permissionIssuesToShow = dialogIssues;
    const summaryText =
      (stoppedBeforeSave ? `作業を停止しました: ${additions.length}件追加` : `新着チェック済み: ${additions.length}件追加`) +
      formatCheckErrorCount(errors);
    statusMessage = summaryText;
    render();
    renderCheckStatus(summaryText);
    renderCheckErrors(errors, warnings, pending.permissionIssues);
  } catch (error) {
    console.error(error);
    permissionIssuesToShow = [];
    if (applied) {
      // 保存に失敗したら保存済みの状態へ戻す（他タブ分も含め、後続成功を巻き戻さない）
      const reloaded = await refreshFromStorage({
        allowBusy: true,
        message: `新着チェックに失敗しました: ${error.message}`
      }).catch(() => false);
      if (!reloaded) {
        queue = queueBefore;
        seenVideoIds = seenBefore;
        checkedChannelIds = checkedChannelsBefore;
        checkedWebSources = checkedWebBefore;
        channelIds = channelIdsBefore;
        feedUrls = feedUrlsBefore;
        manualFeedUrls = manualFeedUrlsBefore;
        pendingFeedOrigins = pendingFeedOriginsBefore;
        permissionDialogShownOrigins = permissionDialogShownOriginsBefore;
        lastAddedMessage = lastAddedBefore;
      }
    }
    render(`新着チェックに失敗しました: ${error.message}`);
    renderCheckStatus(`新着チェックに失敗しました: ${error.message}`);
  } finally {
    manualFeedFetchCache.clear();
    $("stopWork").disabled = true;
    $("resumeWork").disabled = true;
    releaseBusy("check");
  }
  if (permissionIssuesToShow.length && showPermissionDialog(permissionIssuesToShow)) {
    // 表示できた分だけ案内済みにして保存する。保存に失敗したらメモリも戻し、
    // 次回チェックで再表示できるようにする。
    const shownBefore = structuredClone(permissionDialogShownOrigins);
    markPermissionIssuesShown(permissionDialogShownOrigins, permissionIssuesToShow);
    const attemptedShown = permissionDialogShownOrigins;
    savePartial({ permissionDialogShownOrigins }).catch(error => {
      console.error(error);
      if (permissionDialogShownOrigins === attemptedShown) {
        permissionDialogShownOrigins = shownBefore;
      }
    });
  }
}

function presetFolderTargetKeys(preset) {
  const keys = new Set();
  for (const source of bookmarkSources) {
    if (!sourceMatchesPreset(source, preset)) continue;
    if (source.type === "non_youtube") {
      if (preset.types.web) keys.add(`web:${source.url}`);
    } else if (source.type !== "invalid" && !isExcludedYoutubeSource(source) &&
        (preset.types.video || preset.types.shorts)) {
      keys.add(`youtube:${channelIdFromUrl(source.url) || channelIds[source.url] || source.url}`);
    }
  }
  return keys;
}
function presetCsvTargetKeys(preset) {
  const keys = new Set();
  if (preset.includeRegistered && (preset.types.video || preset.types.shorts)) {
    for (const channel of registeredChannels) keys.add(`youtube:${channel.channelId}`);
  }
  return keys;
}
function presetTargetKeys(preset) {
  const keys = presetFolderTargetKeys(preset);
  for (const key of presetCsvTargetKeys(preset)) keys.add(key);
  return keys;
}
function currentTargetKeys() {
  if (selectedPresetId === "__all__") {
    const keys = new Set();
    for (const preset of presets) for (const key of presetTargetKeys(preset)) keys.add(key);
    return keys;
  }
  const preset = selectedPreset();
  return preset ? presetTargetKeys(preset) : new Set();
}
// 対象数はキャッシュしない。キー生成の方が実計算より重く、
// 所属・解決済みIDの変化を取りこぼす余地もなくなる。
function currentTargetCount() {
  return currentTargetKeys().size;
}
// 対象フォルダパネル右上の内訳。合計は対象数警告と同じキー集合で数え、
// フォルダ分を先に数えてCSV分は重ならない追加分として出すことで、
// 内訳の合計が警告の件数と必ず一致する（未解決分の概算も警告と同じ）。
function currentTargetBreakdown() {
  const folderKeys = new Set();
  const csvKeys = new Set();
  for (const preset of activePresets()) {
    for (const key of presetFolderTargetKeys(preset)) folderKeys.add(key);
    for (const key of presetCsvTargetKeys(preset)) csvKeys.add(key);
  }
  const total = new Set([...folderKeys, ...csvKeys]).size;
  return { total, folder: folderKeys.size, csv: total - folderKeys.size };
}
function targetBreakdownText({ total, folder, csv }) {
  if (folder && csv) return `対象 ${total}件（フォルダ${folder}件・CSV ${csv}件）`;
  if (folder) return `対象 ${total}件（フォルダ${folder}件）`;
  if (csv) return `対象 ${total}件（CSV ${csv}件）`;
  return `対象 ${total}件`;
}
function renderTargetBreakdown() {
  const el = $("registeredChannelsCount");
  if (el) el.textContent = t(targetBreakdownText(currentTargetBreakdown()),
    { fragments: false });
}
function renderTargetCountWarning() {
  const el = $("targetCountWarning");
  if (!el) return;
  if (!bookmarkSync) { el.hidden = true; el.textContent = ""; return; }
  const count = currentTargetCount();
  el.hidden = count <= 300;
  if (el.hidden) { el.textContent = ""; return; }
  el.textContent = t(count > 500
    ? `チェック対象が${count}件あります（未解決分を含む概算です）。短時間に多くのアクセスが発生するため、YouTubeやWebサイトから一時的にブロックされる可能性が高くなります。`
    : `チェック対象が${count}件あります（未解決分を含む概算です）。短時間に多くのアクセスが発生するため、YouTubeやWebサイトから一時的にブロックされる可能性があります。`,
    { fragments: false });
  el.style.color = count > 500 ? "var(--danger)" : "var(--warning)";
}
function updateTargetFolderSummary() {
  renderTargetCountWarning();
  renderTargetBreakdown();
  const el = $("targetFolderSummary");
  if (!el) return;
  if (!presets.length) { el.textContent = t("プリセットがありません"); return; }
  if (selectedPresetId === "__all__") {
    el.textContent = t("全プリセットの対象を表示中");
    return;
  }
  const preset = selectedPreset();
  if (!preset) { el.textContent = t("プリセットがありません"); return; }
  if (!bookmarkSync) { el.textContent = t("読み込み中…"); return; }
  const summary = activeBookmarkSummary();
  el.textContent = t(summary?.folderFound && summary.folderName
    ? `対象: ${summary.folderName}`
    : existingFolderCount(preset)
      ? `対象フォルダ ${existingFolderCount(preset)}件`
      : selectedFoldersAllDeleted([preset])
        ? "選択中の対象フォルダが見つかりません"
        : "対象フォルダが選択されていません", { fragments: false });
}

// ---------- 対象フォルダ選択ダイアログ ----------
let folderDialogRoots = [];
let folderDialogPresetId = "";
let folderDialogReturnToPreset = false;
let folderDialogDraft = new Set();
let folderDialogStaleIds = [];
let folderDialogKnownIds = []; // 表示時点の既知フォルダ（表示中作成分の自動対象化用）
const folderDialogExpanded = new Set();
const folderNodeById = new Map();
const folderParentById = new Map();
const folderSubtreeCache = new Map();

function indexFolderTree(roots) {
  folderNodeById.clear();
  folderParentById.clear();
  folderSubtreeCache.clear();
  const walk = (node, parentId) => {
    folderNodeById.set(node.id, node);
    folderParentById.set(node.id, parentId);
    const ids = [node.id];
    for (const child of node.children) ids.push(...walk(child, node.id));
    folderSubtreeCache.set(node.id, ids);
    return ids;
  };
  for (const root of roots) walk(root, null);
}

function folderSubtreeIds(node) {
  return folderSubtreeCache.get(node.id) || BookmarkSync.subtreeIds(node);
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
  // 一致判定は下から一度だけ計算する（ノードごとの再帰走査を避ける）
  const matchIds = new Set();
  const computeMatches = node => {
    const childMatch = node.children.map(computeMatches).some(Boolean);
    const match = !query || node.title.toLowerCase().includes(query) || childMatch;
    if (match) matchIds.add(node.id);
    return match;
  };
  for (const root of folderDialogRoots) computeMatches(root);
  const renderNode = (node, isRoot) => {
    if (!matchIds.has(node.id)) return "";
    const state = folderCheckState(node);
    const expanded = query ? true : folderDialogExpanded.has(node.id);
    const children = node.children.map(child => renderNode(child, false)).join("");
    return `<div class="folder-node${isRoot ? " root" : ""}">
      <div class="folder-row">
        ${node.children.length
          ? `<button type="button" class="folder-toggle" data-toggle="${escapeHtml(node.id)}" aria-label="開閉" aria-expanded="${expanded}" ${folderDialogSaving ? "disabled" : ""}>${expanded ? "▼" : "▶"}</button>`
          : '<span class="folder-toggle"></span>'}
        <input type="checkbox" data-folder="${escapeHtml(node.id)}" ${state === "checked" ? "checked" : ""} data-state="${state}" aria-label="${escapeHtml(displayCategoryName(node.title))}" ${folderDialogSaving ? "disabled" : ""}>
        <span class="folder-name" data-name="${escapeHtml(node.id)}">${escapeHtml(displayCategoryName(node.title))}</span>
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

async function openFolderDialog(presetId = selectedPresetId) {
  if ($("folderDialog").open || presetMigrationPending) return;
  const preset = presets.find(item => item.id === presetId);
  if (!preset) throw new Error("編集するプリセットを選んでください");
  if (!acquireBusy("sync")) return;
  try {
    const { roots, checkedIds, knownFolderIds } =
      await BookmarkSync.getFolderSelection(preset.id);
    folderDialogPresetId = preset.id;
    $("folderDialogPresetName").textContent = t(`プリセット「${displayPresetName(preset)}」の対象フォルダ`, { fragments: false });
    folderDialogRoots = roots;
    indexFolderTree(roots);
    folderDialogKnownIds = Array.isArray(knownFolderIds)
      ? knownFolderIds : [...folderNodeById.keys()];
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
$("folderSearch").addEventListener("input", () => {
  if (!folderDialogSaving) renderFolderTree();
});
$("folderTree").addEventListener("click", e => {
  if (folderDialogSaving) return;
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
  if (folderDialogSaving) return;
  const box = e.target.closest("input[data-folder]");
  if (!box) return;
  const node = folderNodeById.get(box.dataset.folder);
  if (!node) return;
  if (folderCheckState(node) === "checked") {
    for (const id of folderSubtreeIds(node)) folderDialogDraft.delete(id);
  } else {
    for (const id of folderSubtreeIds(node)) folderDialogDraft.add(id);
    // 親直下のブックマークは、親自体を明示的に選んだ場合だけ対象にする
  }
  renderFolderTree();
});
function returnToPresetDialogIfNeeded() {
  if (!folderDialogReturnToPreset) return;
  folderDialogReturnToPreset = false;
  renderPresetDialog();
  if (!$("presetDialog").open) $("presetDialog").showModal();
}
function setFolderDialogSaving(saving) {
  folderDialogSaving = saving;
  $("folderSearch").disabled = saving;
  $("folderDialogCancel").disabled = saving;
  $("folderDialogOk").disabled = saving;
  renderFolderTree();
}
$("folderDialogCancel").addEventListener("click", () => {
  if (folderDialogSaving) return;
  $("folderDialog").close();
  returnToPresetDialogIfNeeded();
});
$("folderDialog").addEventListener("cancel", event => {
  if (folderDialogSaving) { event.preventDefault(); return; }
  setTimeout(returnToPresetDialogIfNeeded, 0);
});
$("folderDialogOk").addEventListener("click", async () => {
  if (folderDialogSaving || !acquireBusy("sync")) return;
  // 保存中は入力・キャンセル・Escを止め、変更が黙って捨てられないようにする
  setFolderDialogSaving(true);
  let summary;
  try {
    const result = await BookmarkSync.setTargetFolders(
      [...folderDialogDraft, ...folderDialogStaleIds], folderDialogPresetId,
      folderDialogKnownIds);
    summary = result.summary;
    bookmarkSources = result.sources;
    if (Array.isArray(result.presets)) {
      presets = normalizePresets(result.presets, [], includeShorts);
      selectedPresetId = normalizeSelectedPresetId(result.selectedPresetId, presets);
      includeShorts = presets.some(preset => preset.types.shorts);
      storageBaseline.presets = cloneValue(presets);
      storageBaseline.selectedPresetId = selectedPresetId;
      storageBaseline.includeShorts = includeShorts;
    }
  } catch (error) {
    console.error(error);
    $("folderDialogError").textContent = t(`対象フォルダを決定できませんでした: ${error.message}`, { fragments: false });
    renderBookmarkStatus(`対象フォルダを決定できませんでした: ${error.message}`);
    return; // ダイアログは閉じず、選び直せるようにする
  } finally {
    setFolderDialogSaving(false);
    releaseBusy("sync");
  }
  bookmarkSync = summary;
  $("folderDialog").close();
  renderPresetControls();
  renderBookmarkStatus();
  const presetSummary = activeBookmarkSummary();
  render(presetSummary?.folderFound
    ? `対象フォルダを変更しました（YouTube ${presetSummary.youtubeTotal || 0}件・Web ${presetSummary.webTotal || 0}件）`
    : "すべての対象フォルダの選択を外しました（すでにある未確認は残ります）");
  returnToPresetDialogIfNeeded();
});


// ---------- フィードURL手動指定 ----------
function currentWebSources() {
  const byUrl = new Map();
  for (const src of bookmarkSources) {
    if (!src || src.type !== "non_youtube" || typeof src.url !== "string") continue;
    if (!allowedTypesForSource(src).web) continue;
    const titles = Array.isArray(src.titles) && src.titles.length
      ? src.titles : (src.title ? [src.title] : []);
    const categories = Array.isArray(src.categories) && src.categories.length
      ? src.categories : (src.category ? [src.category] : []);
    const existing = byUrl.get(src.url);
    if (!existing) {
      byUrl.set(src.url, {
        url: src.url,
        titles: [...titles],
        categories: [...categories],
        categoryFolderIds: [...sourceFolderIds(src)]
      });
    } else {
      for (const title of titles) {
        if (!existing.titles.includes(title)) existing.titles.push(title);
      }
      for (const category of categories) {
        if (!existing.categories.includes(category)) existing.categories.push(category);
      }
      for (const id of sourceFolderIds(src)) {
        if (!existing.categoryFolderIds.includes(id)) existing.categoryFolderIds.push(id);
      }
    }
  }
  return [...byUrl.values()].map(src => ({
    url: src.url,
    title: src.titles.join(" / ") || src.url,
    category: src.categories.join(" / "),
    categories: src.categories,
    categoryFolderIds: src.categoryFolderIds
  }));
}

function renderFeedUrlDialog() {
  const sources = currentWebSources();
  $("feedUrlDialogError").textContent = "";
  $("feedUrlList").innerHTML = sources.length ? sources.map(source => {
    const autoFeedUrl = feedUrls[source.url] || "";
    const placeholder = autoFeedUrl
      ? `自動発見: ${autoFeedUrl}`
      : "自動発見できていません";
    return `<div class="feed-url-item">
      <div>
        <div class="feed-site-name">${escapeHtml(source.title)}</div>
        <div class="feed-site-meta">${source.category ? `<span class="feed-site-category">${escapeHtml(displayCategoryName(source.category))}</span><br>` : ""}<span class="feed-site-url">${escapeHtml(source.url)}</span></div>
      </div>
      <input class="feed-url-input" type="url" inputmode="url" autocomplete="off" spellcheck="false"
        data-source-url="${escapeHtml(source.url)}" data-source-title="${escapeHtml(source.title)}"
        value="${escapeHtml(manualFeedUrls[source.url] || "")}"
        placeholder="${escapeHtml(placeholder)}"
        aria-label="${escapeHtml(source.title)}のフィードURL">
      ${autoFeedUrl ? "" : `<div class="feed-candidate-row" data-candidate-row="${escapeHtml(source.url)}">
        <div class="feed-candidate-actions">
          <button type="button" class="feed-candidate-button" data-feed-candidates="${escapeHtml(source.url)}" ${feedCandidateSearchingUrl ? "disabled" : ""}>候補を探す</button>
          <span class="feed-candidate-status" data-candidate-status></span>
        </div>
        <div class="feed-candidate-list" data-candidate-list></div>
      </div>`}
    </div>`;
  }).join("") : '<div class="feed-url-empty">選択中プリセットの範囲にWebサイトがありません。<br>プリセットの種別と対象フォルダを確認してください。</div>';
}

async function openFeedUrlDialog() {
  if (!loaded || busyTask || feedUrlSaving || presetMigrationPending) return;
  if (!acquireBusy("sync")) return;
  try {
    await syncBookmarksFromFolder("manual");
  } catch (error) {
    renderBookmarkStatus(`ブックマーク同期に失敗しました: ${error.message}`);
  } finally {
    releaseBusy("sync");
  }
  feedDialogBaseManual = { ...manualFeedUrls };
  feedCandidateResults = new Map();
  renderFeedUrlDialog();
  if (!$("feedUrlDialog").open) $("feedUrlDialog").showModal();
}

function setFeedDialogSaving(saving) {
  feedUrlSaving = saving;
  for (const input of document.querySelectorAll("#feedUrlList .feed-url-input")) {
    input.disabled = saving;
  }
  for (const button of document.querySelectorAll("#feedUrlList [data-feed-candidates], #feedUrlList .feed-candidate")) {
    button.disabled = saving || Boolean(feedCandidateSearchingUrl);
  }
  // 候補探索中の保存で、見つかる候補の選択が失われないよう保存を止める
  $("feedUrlSave").disabled = saving || Boolean(feedCandidateSearchingUrl);
  $("feedUrlCancel").disabled = saving;
}


function parseFeedCandidateMetadata(xmlText, source, feedUrl) {
  const items = parseWebFeed(xmlText, source, feedUrl);
  const doc = new DOMParser().parseFromString(xmlText, "text/xml");
  const title =
    doc.querySelector("channel > title")?.textContent?.trim() ||
    doc.querySelector("feed > title")?.textContent?.trim() || "";
  const latest = items.reduce((max, item) =>
    Math.max(max, Date.parse(item.published) || 0), 0);
  return {
    url: feedUrl,
    title,
    count: items.length,
    latest: latest ? new Date(latest).toISOString() : "",
    verified: true
  };
}
async function searchFeedCandidates(source) {
  const deadline = Date.now() + 20000;
  const candidateUrls = [];
  const seen = new Set();
  const addCandidate = (rawUrl, limit = 16, baseUrl = source.url) => {
    if (candidateUrls.length >= limit) return;
    try {
      const url = new URL(rawUrl, baseUrl);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return;
      url.hash = "";
      if (seen.has(url.href)) return;
      seen.add(url.href);
      candidateUrls.push(url.href);
    } catch { /* 不正な候補だけ飛ばす */ }
  };
  const sourceOrigin = originPatternFor(source.url);
  const sourcePermitted = sourceOrigin
    ? await chrome.permissions.contains({ origins: [sourceOrigin] }).catch(() => false)
    : false;
  if (sourcePermitted) {
    try {
      const timeoutMs = Math.min(5000, Math.max(0, deadline - Date.now()));
      if (timeoutMs > 0) {
        const response = await fetchAbortable(
          source.url, { credentials: "omit" }, { timeoutMs });
        if (response.ok) {
          const doc = new DOMParser().parseFromString(
            await readResponseTextLimited(response), "text/html");
          for (const link of doc.querySelectorAll('link[rel~="alternate"]')) {
            const type = (link.getAttribute("type") || "").toLowerCase();
            const href = link.getAttribute("href") || "";
            if (href && (type.includes("rss") || type.includes("atom") ||
                type.includes("xml") || /(?:feed|rss|atom)/i.test(href))) {
              addCandidate(href, 8);
            }
          }
          for (const link of doc.querySelectorAll("a[href]")) {
            const href = link.getAttribute("href") || "";
            const text = link.textContent || "";
            if (/(?:^|[\/_.-])(?:feed|rss|atom)(?:[\/_.-]|$)/i.test(href) ||
                /\b(?:RSS|Atom)\b/i.test(text)) {
              addCandidate(href, 8);
            }
            if (candidateUrls.length >= 8) break;
          }
        }
      }
    } catch { /* ページが読めなくても、よくあるパスは候補にする */ }
  }
  const parsed = new URL(source.url);
  const hostParts = parsed.hostname.replace(/^www\./, "").split(".");
  const registrableParts = /^(?:co|or|ne|ac|go|ed|gr|lg|ad)\.jp$/.test(hostParts.slice(-2).join("."))
    ? 3 : 2;
  const registrableDomain = hostParts.slice(-registrableParts).join(".");
  if (!parsed.hostname.startsWith("rss.") && registrableDomain.includes(".")) {
    for (const path of ["/", "/latest/", "/feed", "/rss.xml"]) {
      addCandidate(`${parsed.protocol}//rss.${registrableDomain}${path}`);
    }
  }
  addCandidate(`${parsed.origin}${parsed.pathname}?feed=rss2`);
  addCandidate(`${parsed.origin}${parsed.pathname}?format=xml`);
  const basePath = parsed.pathname.replace(/\/?$/, "/");
  for (const path of [
    `${basePath}feed/`, `${basePath}feed`, `${basePath}rss.xml`,
    `${basePath}rss/`, `${basePath}atom.xml`, `${basePath}index.xml`,
    `${basePath}feed.xml`, "/feed/", "/feed", "/rss.xml", "/rss/index",
    "/atom.xml", "/index.xml"
  ]) addCandidate(`${parsed.origin}${path}`);

  const verified = [];
  const unverified = [];
  for (let candidateIndex = 0; candidateIndex < candidateUrls.length; candidateIndex++) {
    const url = candidateUrls[candidateIndex];
    if (Date.now() >= deadline) break;
    const origin = originPatternFor(url);
    const permitted = origin
      ? await chrome.permissions.contains({ origins: [origin] }).catch(() => false)
      : false;
    if (!permitted) {
      unverified.push({ url, title: "", count: null, latest: "", verified: false });
      continue;
    }
    try {
      const timeoutMs = Math.min(4000, Math.max(0, deadline - Date.now()));
      if (timeoutMs <= 0) break;
      const response = await fetchAbortable(url, { credentials: "omit" }, { timeoutMs });
      if (!response.ok) continue;
      const text = await readResponseTextLimited(response);
      const finalUrl = response.url || url;
      let metadata = null;
      try {
        metadata = parseFeedCandidateMetadata(text, source, finalUrl);
      } catch { /* HTMLの一覧ページは下でリンクを拾う */ }
      if (metadata?.count > 0) {
        const duplicate = verified.some(candidate =>
          candidate.url === metadata.url ||
          (candidate.title && candidate.title === metadata.title &&
           candidate.latest === metadata.latest &&
           candidate.count === metadata.count));
        if (!duplicate) verified.push(metadata);
      } else if (/<(?:!doctype\s+html|html[\s>])/i.test(text.slice(0, 1000))) {
        // RSS一覧ページなら、そこから実際のフィードURLを拾う
        const doc = new DOMParser().parseFromString(text, "text/html");
        const links = [...doc.querySelectorAll("a[href], link[href]")]
          .map(link => link.getAttribute("href") || "")
          .filter(href => /(?:latest|feed|rss|atom)/i.test(href))
          .sort((a, b) => {
            const score = href =>
              (/\/latest\/?$/.test(href) ? 0 : /\/latest\//.test(href) ? 1 : 2);
            return score(a) - score(b) || a.length - b.length;
          });
        for (const href of links.slice(0, 8)) addCandidate(href, 24, finalUrl);
      }
    } catch { /* 読めない候補は一覧へ出さない */ }
  }
  verified.sort((a, b) =>
    (Date.parse(b.latest) || 0) - (Date.parse(a.latest) || 0) ||
    b.count - a.count);
  return { verified, unverified, sourcePermitted };
}
function renderFeedCandidates(row, source, result) {
  const status = row.querySelector("[data-candidate-status]");
  const list = row.querySelector("[data-candidate-list]");
  const input = document.querySelector(
    `#feedUrlList .feed-url-input[data-source-url="${CSS.escape(source.url)}"]`);
  const candidates = [...result.verified, ...result.unverified].slice(0, 12);
  if (!candidates.length) {
    status.textContent = t("フィードとして読める候補は見つかりませんでした");
    list.innerHTML = '<div class="feed-candidate-note">目的の候補がない場合は「サイト名 RSS」などで検索し、公式フィードURLを入力してください。</div>';
    return;
  }
  status.textContent = t(candidates.some(candidate => !candidate.verified)
    ? "候補を選ぶと入力欄へ入ります（保存で反映）。未確認の候補は、アクセス許可がないため中身を確認できていません"
    : "候補を選ぶと入力欄へ入ります（保存で反映）", { fragments: false });
  list.innerHTML = candidates.map(candidate => {
    const date = candidate.latest
      ? (window.I18N ? I18N.formatCardDate(candidate.latest)
        : candidate.latest.slice(0, 10).replaceAll("-", "/"))
      : "";
    const meta = candidate.verified
      ? [date ? `最新記事 ${date}` : "最新記事の日付なし", `${candidate.count}件`, candidate.url]
      : ["未確認の候補", candidate.url];
    return `<button type="button" class="feed-candidate${input?.value === candidate.url ? " selected" : ""}"
      data-feed-candidate-url="${escapeHtml(candidate.url)}" data-source-url="${escapeHtml(source.url)}"
      aria-pressed="${input?.value === candidate.url}">
      <span class="feed-candidate-title">${candidate.verified
        ? escapeHtml(candidate.title ||
            (isEnglishUi() ? "Untitled feed" : "フィード名なし"))
        : `<span class="feed-candidate-unverified">${isEnglishUi() ? "Unverified candidate" : "未確認の候補"}</span>`}</span>
      <span class="feed-candidate-meta">${escapeHtml(t(meta.join("／"), { fragments: false }))}</span>
    </button>`;
  }).join("") +
    '<div class="feed-candidate-note">目的の候補がない場合は「サイト名 RSS」などで検索し、公式フィードURLを入力してください。</div>';
}

async function saveFeedUrlDialog() {
  if (feedUrlSaving || feedCandidateSearchingUrl) return;
  const inputs = [...document.querySelectorAll("#feedUrlList .feed-url-input")];
  const entries = [];
  const invalid = [];
  for (const input of inputs) {
    const result = validateManualFeedUrl(input.value);
    input.removeAttribute("aria-invalid");
    if (result.error) {
      input.setAttribute("aria-invalid", "true");
      invalid.push({ input, title: input.dataset.sourceTitle || input.dataset.sourceUrl, error: result.error });
    } else {
      entries.push({ sourceUrl: input.dataset.sourceUrl, feedUrl: result.url });
    }
  }
  if (invalid.length) {
    $("feedUrlDialogError").textContent = t(invalid
      .map(item => `${item.title}: ${item.error}`).join("\n"), { fragments: false });
    invalid[0].input.focus();
    return;
  }

  setFeedDialogSaving(true);
  try {
    // 別タブで変更されていたら、古い入力で黙って上書きせず一度警告する。
    // 警告後に再度「保存」を押した場合だけ、この入力で上書きする。
    const stored = await chrome.storage.local.get(["manualFeedUrls"]);
    const storedManual = normalizeManualFeedUrls(stored.manualFeedUrls);
    const hasConflict = entries.some(({ sourceUrl, feedUrl }) =>
      (storedManual[sourceUrl] || "") !== (feedDialogBaseManual[sourceUrl] || "") &&
      feedUrl !== (storedManual[sourceUrl] || ""));
    if (hasConflict) {
      feedDialogBaseManual = { ...storedManual };
      $("feedUrlDialogError").textContent =
        t("別のタブでフィードURLが変更されました。入力内容を確認して、もう一度「保存」を押すとこの入力で上書きします");
      return;
    }

    const manualBefore = { ...manualFeedUrls };
    const pendingBefore = structuredClone(pendingFeedOrigins);
    const shownBefore = structuredClone(permissionDialogShownOrigins);
    const nextManual = { ...manualFeedUrls };
    const nextPending = structuredClone(pendingFeedOrigins);
    const nextShown = structuredClone(permissionDialogShownOrigins);
    const removeFromMap = (map, sourceUrl, pattern) => {
      if (!pattern || !map[sourceUrl]) return;
      map[sourceUrl] = map[sourceUrl].filter(value => value !== pattern);
      if (!map[sourceUrl].length) delete map[sourceUrl];
    };
    const removePending = (sourceUrl, pattern) => removeFromMap(nextPending, sourceUrl, pattern);

    // 許可確認は変更分だけを並列に行う
    const originsToCheck = [...new Set(entries
      .filter(({ sourceUrl, feedUrl }) => feedUrl && feedUrl !== (manualBefore[sourceUrl] || ""))
      .map(({ feedUrl }) => originPatternFor(feedUrl))
      .filter(Boolean))];
    const grantedByOrigin = new Map(await Promise.all(originsToCheck.map(async origin => [
      origin,
      await chrome.permissions.contains({ origins: [origin] }).catch(() => false)
    ])));

    for (const { sourceUrl, feedUrl } of entries) {
      const oldFeedUrl = manualBefore[sourceUrl] || "";
      const oldOrigin = originPatternFor(oldFeedUrl);
      if (feedUrl) nextManual[sourceUrl] = feedUrl;
      else delete nextManual[sourceUrl];
      if (oldOrigin && oldOrigin !== originPatternFor(feedUrl)) {
        removePending(sourceUrl, oldOrigin);
        removeFromMap(nextShown, sourceUrl, oldOrigin);
      }
      // 指定先を変えた場合は、新しいoriginの案内済みもリセットして
      // 次回チェックで初めて許可不足になったときにダイアログを出せるようにする。
      // 保存時にpendingへ記録しただけでは案内済みにしない。
      if (oldFeedUrl !== feedUrl) {
        removeFromMap(nextShown, sourceUrl, originPatternFor(feedUrl));
      }
      if (!feedUrl || oldFeedUrl === feedUrl) continue;
      const manualOrigin = originPatternFor(feedUrl);
      if (!manualOrigin || manualOrigin === originPatternFor(sourceUrl)) {
        removePending(sourceUrl, manualOrigin);
        continue;
      }
      if (grantedByOrigin.get(manualOrigin)) {
        removePending(sourceUrl, manualOrigin);
        removeFromMap(nextShown, sourceUrl, manualOrigin);
      } else {
        nextPending[sourceUrl] = [...new Set([...(nextPending[sourceUrl] || []), manualOrigin])];
      }
    }

    // 件数はダイアログ外の既存指定も含めた指定済み総数で出す。
    // 0件のときに「指定しました」と言わないよう、解除・未指定と分ける。
    const specifiedTotal = Object.values(nextManual).filter(Boolean).length;
    const feedUrlSaveMessage = specifiedTotal
      ? `フィードURLを指定しました（${specifiedTotal}件）`
      : Object.values(manualBefore).some(Boolean)
        ? "フィードURLの指定を解除しました"
        : "フィードURLは指定されていません";
    if (deepEqual(nextManual, manualFeedUrls) &&
        deepEqual(nextPending, pendingFeedOrigins) &&
        deepEqual(nextShown, permissionDialogShownOrigins)) {
      $("feedUrlDialog").close();
      render(feedUrlSaveMessage);
      renderCheckStatus(feedUrlSaveMessage);
      return;
    }
    manualFeedUrls = nextManual;
    pendingFeedOrigins = nextPending;
    permissionDialogShownOrigins = nextShown;
    try {
      await savePartial({ manualFeedUrls, pendingFeedOrigins, permissionDialogShownOrigins });
    } catch (error) {
      // 後続の成功・別タブ変更を巻き戻さないよう、試行値のままの場合だけ戻す
      if (manualFeedUrls === nextManual) manualFeedUrls = manualBefore;
      if (pendingFeedOrigins === nextPending) pendingFeedOrigins = pendingBefore;
      if (permissionDialogShownOrigins === nextShown) {
        permissionDialogShownOrigins = shownBefore;
      }
      $("feedUrlDialogError").textContent = t(`フィードURLを保存できませんでした: ${error.message}`, { fragments: false });
      return;
    }
    feedDialogBaseManual = { ...manualFeedUrls };
    $("feedUrlDialog").close();
    render(feedUrlSaveMessage);
    renderCheckStatus(feedUrlSaveMessage);
  } finally {
    setFeedDialogSaving(false);
  }
}

$("openFeedUrlDialog").addEventListener("click", () => {
  openFeedUrlDialog().catch(error => render(`フィードURL指定を開けませんでした: ${error.message}`));
});
$("feedUrlCancel").addEventListener("click", () => {
  if (!feedUrlSaving) $("feedUrlDialog").close();
});
$("feedUrlDialog").addEventListener("cancel", event => {
  if (feedUrlSaving) event.preventDefault();
});
$("feedUrlSave").addEventListener("click", () => {
  saveFeedUrlDialog().catch(error => {
    $("feedUrlDialogError").textContent = t(`フィードURLを保存できませんでした: ${error.message}`, { fragments: false });
  });
});
$("feedUrlList").addEventListener("click", async event => {
  const candidateButton = event.target.closest("[data-feed-candidate-url]");
  if (candidateButton) {
    const input = document.querySelector(
      `#feedUrlList .feed-url-input[data-source-url="${CSS.escape(candidateButton.dataset.sourceUrl)}"]`);
    if (input) {
      input.value = candidateButton.dataset.feedCandidateUrl;
      input.removeAttribute("aria-invalid");
      $("feedUrlDialogError").textContent = "";
      const row = candidateButton.closest("[data-candidate-row]");
      for (const button of row?.querySelectorAll(".feed-candidate") || []) {
        button.classList.toggle("selected", button === candidateButton);
        button.setAttribute("aria-pressed", String(button === candidateButton));
      }
      const status = row?.querySelector("[data-candidate-status]");
      if (status) {
        status.textContent = t("入力欄へ入れました。「保存」を押すと反映されます。");
      }
      const list = row?.querySelector("[data-candidate-list]");
      if (list) list.innerHTML = "";
      row?.querySelector("[data-feed-candidates]")?.focus({ preventScroll: true });
    }
    return;
  }
  const searchButton = event.target.closest("[data-feed-candidates]");
  if (!searchButton || feedCandidateSearchingUrl || feedUrlSaving) return;
  const source = currentWebSources().find(item => item.url === searchButton.dataset.feedCandidates);
  const row = searchButton.closest("[data-candidate-row]");
  if (!source || !row) return;
  if (feedCandidateResults.has(source.url)) {
    renderFeedCandidates(row, source, feedCandidateResults.get(source.url));
    return;
  }
  const token = ++feedCandidateSearchToken;
  feedCandidateSearchingUrl = source.url;
  $("feedUrlSave").disabled = true;
  for (const button of document.querySelectorAll("#feedUrlList [data-feed-candidates]")) {
    button.disabled = true;
  }
  searchButton.textContent = t("候補を探しています…");
  row.querySelector("[data-candidate-status]").textContent =
    "ページ内リンクと、よくあるフィード用パスを確認しています";
  row.querySelector("[data-candidate-list]").innerHTML = "";
  try {
    const result = await searchFeedCandidates(source);
    if (token !== feedCandidateSearchToken || !$("feedUrlDialog").open) return;
    feedCandidateResults.set(source.url, result);
    renderFeedCandidates(row, source, result);
  } catch (error) {
    if (token === feedCandidateSearchToken && $("feedUrlDialog").open) {
      row.querySelector("[data-candidate-status]").textContent =
        `候補を探せませんでした: ${error.message}`;
    }
  } finally {
    if (feedCandidateSearchingUrl === source.url) feedCandidateSearchingUrl = "";
    if (!feedCandidateSearchingUrl) {
      $("feedUrlSave").disabled = feedUrlSaving;
      for (const button of document.querySelectorAll("#feedUrlList [data-feed-candidates]")) {
        button.disabled = feedUrlSaving;
        button.textContent = t("候補を探す");
      }
    }
  }
});
$("feedUrlDialog").addEventListener("close", () => {
  // 表示だけ無効化し、取得自体が終わるまでは次の候補探しを始めない
  feedCandidateSearchToken++;
});
$("feedUrlList").addEventListener("input", event => {
  if (event.target.matches(".feed-url-input")) {
    event.target.removeAttribute("aria-invalid");
    $("feedUrlDialogError").textContent = "";
  }
});

// ---- アクセス許可不足ダイアログ ----
// 新着チェック完了後、新しく許可不足が見つかったサイトだけを自動表示する。
// Chrome自体の許可ダイアログは「許可する」ボタン操作から呼ぶ。
let currentPermissionIssues = [];
let permissionRequestRunning = false;

// 実際に表示できた場合だけ true を返す。呼び出し側はその場合だけ案内済みに保存する。
function showPermissionDialog(issues) {
  const incoming = dedupePermissionIssues(issues);
  if (!incoming.length) return false;
  const dialog = $("permissionDialog");
  // すでに開いている場合は一覧へ合流させる（表示できているので案内済みにしてよい）
  currentPermissionIssues = dialog.open
    ? dedupePermissionIssues([...currentPermissionIssues, ...incoming])
    : incoming;
  $("permissionDialogError").textContent = "";
  $("permissionAllow").disabled = false;
  $("permissionLater").disabled = false;
  $("permissionList").innerHTML = currentPermissionIssues.map(issue => {
    const origins = issue.origins
      .map(pattern => pattern.replace(/\/\*$/, ""))
      .join("、");
    return `<div class="permission-item">` +
      `<div class="permission-site-name">${escapeHtml(issue.title)}</div>` +
      `<div class="permission-origin">${escapeHtml(origins)}</div></div>`;
  }).join("");
  if (dialog.open) return true;
  try {
    dialog.showModal();
  } catch (error) {
    console.error(error);
    return false;
  }
  return dialog.open;
}

$("permissionLater").addEventListener("click", () => {
  if (!permissionRequestRunning) $("permissionDialog").close();
});
$("permissionDialog").addEventListener("cancel", event => {
  if (permissionRequestRunning) event.preventDefault();
});
$("permissionAllow").addEventListener("click", () => {
  if (permissionRequestRunning || busyTask) return;
  const origins = [...new Set(currentPermissionIssues.flatMap(issue => issue.origins))]
    .filter(pattern => /^https?:\/\/[^/]+\/\*$/.test(pattern));
  if (!origins.length) { $("permissionDialog").close(); return; }
  permissionRequestRunning = true;
  $("permissionAllow").disabled = true;
  $("permissionLater").disabled = true;
  $("permissionDialogError").textContent = "";
  // ユーザー操作の流れを失わないよう、awaitを挟まずに許可を要求する
  let request;
  try {
    request = chrome.permissions.request({ origins });
  } catch (error) {
    permissionRequestRunning = false;
    $("permissionAllow").disabled = false;
    $("permissionLater").disabled = false;
    $("permissionDialogError").textContent = t(`アクセス許可を要求できませんでした: ${error.message}`, { fragments: false });
    return;
  }
  Promise.resolve(request).then(async granted => {
    permissionRequestRunning = false;
    if (!granted) {
      $("permissionDialog").close();
      renderCheckStatus("Webサイトへのアクセスは許可されませんでした");
      return;
    }
    // 許可されたoriginはpending・案内済みとも消す（保存失敗でも再チェック側で確定する）
    prunePermissionOriginMaps();
    removeOriginsFromMap(pendingFeedOrigins, origins);
    removeOriginsFromMap(permissionDialogShownOrigins, origins);
    try {
      await savePartial({ pendingFeedOrigins, permissionDialogShownOrigins });
    } catch (error) {
      console.error(error);
    }
    $("permissionDialog").close();
    await checkUpdates();
  }).catch(error => {
    permissionRequestRunning = false;
    $("permissionAllow").disabled = false;
    $("permissionLater").disabled = false;
    $("permissionDialogError").textContent = t(`アクセス許可を要求できませんでした: ${error.message}`, { fragments: false });
  });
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
  const activeSummary = activeBookmarkSummary();
  render(activeSummary?.folderFound
    ? `ブックマークを同期しました（YouTube ${activeSummary.youtubeTotal || 0}件・Web ${activeSummary.webTotal || 0}件）`
    : "対象フォルダが選択されていません");
});
$("checkUpdatesTop").addEventListener("click", checkUpdates);
$("allowWebAccess").addEventListener("click", () => {
  if (!loaded || busyTask || presetMigrationPending) return;
  const currentWebUrls = new Set(currentWebSources().map(src => src.url));
  // 手動指定時は手動originだけ、未指定時はブックマーク先originだけを対象にする。
  // http/https以外のブックマークは originPatternFor で除外し、全体を失敗させない。
  const origins = [...new Set([
    ...[...currentWebUrls].map(sourceUrl => manualFeedUrls[sourceUrl]
      ? originPatternFor(manualFeedUrls[sourceUrl])
      : originPatternFor(sourceUrl)),
    // 前回チェックで別オリジンのフィードが読めなかった分もまとめて許可する
    ...Object.entries(pendingFeedOrigins)
      .filter(([sourceUrl]) => currentWebUrls.has(sourceUrl))
      .flatMap(([, patterns]) => patterns)
  ].filter(pattern => /^https?:\/\/[^/]+\/\*$/.test(pattern || "")))];
  if (!origins.length) {
    renderCheckStatus("対象のWebサイトがありません。先にブックマークを同期してください");
    return;
  }
  if (!acquireBusy("sync")) return;
  // ユーザー操作の有効期限を失わないよう、await（許可済み確認を含む）を
  // 挟まずに要求する。許可済みのoriginはChrome側で確認対象にならない。
  let request;
  try {
    request = chrome.permissions.request({ origins });
  } catch (error) {
    releaseBusy("sync");
    renderCheckStatus(`アクセス許可を要求できませんでした: ${error.message}`);
    return;
  }
  Promise.resolve(request).then(async granted => {
    if (granted) {
      const pendingBefore = structuredClone(pendingFeedOrigins);
      const shownBefore = structuredClone(permissionDialogShownOrigins);
      prunePermissionOriginMaps();
      removeOriginsFromMap(pendingFeedOrigins, origins);
      removeOriginsFromMap(permissionDialogShownOrigins, origins);
      try {
        await savePartial({ pendingFeedOrigins, permissionDialogShownOrigins });
      } catch (error) {
        pendingFeedOrigins = pendingBefore;
        permissionDialogShownOrigins = shownBefore;
        renderCheckStatus(
          `アクセス許可は完了しましたが、記録を保存できませんでした: ${error.message}`);
        return;
      }
    }
    // 件数はサイト数ではなく、要求したoriginの数。許可済み分も含むため
    // 「許可しました」ではなく確認済みである旨で出す。
    renderCheckStatus(granted
      ? `アクセス許可を確認しました（アクセス先 ${origins.length}件）`
      : "Webサイトへのアクセスは許可されませんでした");
  }).catch(error => {
    renderCheckStatus(`アクセス許可を要求できませんでした: ${error.message}`);
  }).finally(() => {
    releaseBusy("sync");
    refreshPermissionStatus().catch(() => {});
  });
});

// バックグラウンドで自動同期されたら、開いているページの表示も更新する
function syncBaselineFromMemory(keys) {
  for (const key of keys) {
    if (SAVE_KEYS.includes(key)) storageBaseline[key] = currentValueForKey(key);
  }
}
function itemsVisiblyChanged(a, b) {
  if (a.length !== b.length) return true;
  const fields = ["video_id", "title", "url", "channel_id", "channel_title",
    "published", "thumbnail", "status", "held_until", "lengthSeconds"];
  return a.some((item, i) => fields.some(f => item[f] !== b[i][f]));
}
function sameItemExceptHeld(a, b) {
  const fields = ["video_id", "title", "url", "channel_id", "channel_title",
    "published", "thumbnail", "status", "source_type", "found_at",
    "processed_at", "checked", "lengthSeconds"];
  if (fields.some(f => a[f] !== b[f])) return false;
  const sameList = (x, y) => x.length === y.length && x.every((v, i) => v === y[i]);
  return sameList(a.categories || [], b.categories || []) &&
    sameList(a.bookmark_titles || [], b.bookmark_titles || []) &&
    sameList(a.source_folder_ids || [], b.source_folder_ids || []) &&
    sameList(a.source_urls || [], b.source_urls || []) &&
    Boolean(a.source_registered) === Boolean(b.source_registered) &&
    (a.legacy_preset_id || "") === (b.legacy_preset_id || "");
}
let bookmarkSourcesRenderTimer = null;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  // 他タブ・背景の書き込みにも使用量表示を追随させる
  refreshStorageUsage();
  if (changes.bookmarkSources) {
    bookmarkSources = asArray(changes.bookmarkSources.newValue)
      .filter(src => src && typeof src === "object" && typeof src.url === "string");
    if (loaded && !busyTask) prunePermissionOriginMaps(bookmarkSources);
    // ブックマーク移動・削除でカードの所属表示が変わるため再描画する。
    // 同期は連続して届くことがあるので、短くまとめてから1回だけ描く。
    if (loaded && busyTask) {
      pendingExternalRefresh = true;
    } else if (loaded) {
      clearTimeout(bookmarkSourcesRenderTimer);
      bookmarkSourcesRenderTimer = setTimeout(() => {
        bookmarkSourcesRenderTimer = null;
        if (loaded && !busyTask) render();
        else if (loaded) pendingExternalRefresh = true;
      }, 300);
    }
  }
  if (changes.bookmarkSync) {
    const value = changes.bookmarkSync.newValue;
    bookmarkSync = (value && typeof value === "object" && !Array.isArray(value)) ? value : null;
    if (!busyTask) {
      renderBookmarkStatus();
      // 空フォルダの削除など、対象ソースが変わらない同期でも
      // 空表示の文言（選択なし／削除済み）を追随させる
      if (loaded) render();
      refreshPermissionStatus().catch(() => {});
    } else if (loaded) pendingExternalRefresh = true;
  }
  if (!loaded) return;
  const changedSaveKeys = Object.keys(changes).filter(key => SAVE_KEYS.includes(key));
  // 自分の保存の反響（土台または今のメモリと一致）は取り込み直さない
  const externalKeys = changedSaveKeys.filter(key => {
    if (deepEqual(changes[key].newValue, storageBaseline[key])) return false;
    return !deepEqual(changes[key].newValue, currentValueForKey(key));
  });
  if (externalKeys.some(key => ["presets", "selectedPresetId", "feedUrls",
      "manualFeedUrls", "pendingFeedOrigins"].includes(key))) {
    refreshPermissionStatus().catch(() => {});
  }
  if (!externalKeys.length) return;
  if (busyTask) {
    // busy中はメモリを差し替えず、保存時の三者マージと終了時の再読込で取り込む
    pendingExternalRefresh = true;
    return;
  }

  // 記録系の単独・設定系だけの変更は、未確認全体を正規化・再ソートしない。
  // メモリだけ同期し、古いタブの全保存で新しい値を上書きしないようにする。
  if (changes.feedUrls) feedUrls = normalizeFeedUrlMap(changes.feedUrls.newValue);
  if (changes.manualFeedUrls) {
    // ダイアログ表示中でも入力欄は上書きせず、メモリだけ同期する
    manualFeedUrls = normalizeManualFeedUrls(changes.manualFeedUrls.newValue);
  }
  if (changes.pendingFeedOrigins) {
    pendingFeedOrigins = normalizePendingFeedOrigins(changes.pendingFeedOrigins.newValue);
    pruneOriginMap(pendingFeedOrigins);
  }
  if (changes.permissionDialogShownOrigins) {
    permissionDialogShownOrigins =
      normalizePendingFeedOrigins(changes.permissionDialogShownOrigins.newValue);
    pruneOriginMap(permissionDialogShownOrigins);
  }
  if (changes.channelIds) channelIds = normalizeChannelIdMap(changes.channelIds.newValue);
  if (changes.backfillState) {
    backfillState = normalizeBackfillState(changes.backfillState.newValue);
  }
  if (changes.checkedChannelIds) {
    checkedChannelIds = new Set(asStringArray(changes.checkedChannelIds.newValue));
  }
  if (changes.checkedWebSources) {
    checkedWebSources = new Set(asStringArray(changes.checkedWebSources.newValue));
  }
  if (changes.seenVideoIds) {
    seenVideoIds = new Set(asStringArray(changes.seenVideoIds.newValue));
  }
  const previousHoldDuration = holdDuration;
  if (changes.holdDuration) {
    holdDuration = normalizeHoldDuration(changes.holdDuration.newValue);
    if ($("holdDuration")) $("holdDuration").value = holdDuration;
  }
  if (changes.tabOpenOrder) {
    tabOpenOrder = normalizeTabOpenOrder(changes.tabOpenOrder.newValue);
    if ($("tabOpenOrder")) $("tabOpenOrder").value = tabOpenOrder;
  }
  if (changes.displayDensity) {
    displayDensity = normalizeDisplayDensity(changes.displayDensity.newValue);
    applyDisplayDensity();
  }

  if (changes.lastAddedMessage) {
    const nextAdded = normalizeLastAddedMessage(changes.lastAddedMessage.newValue);
    if (nextAdded !== lastAddedMessage) {
      lastAddedMessage = nextAdded;
      statusMessage = lastAddedMessage;
      render();
    }
  }

  let presetsChanged = false;
  if (changes.presets) {
    if (Array.isArray(changes.presets.newValue)) presetMigrationPending = false;
    presets = normalizePresets(changes.presets.newValue, [], includeShorts);
    includeShorts = presets.some(preset => preset.types.shorts);
    presetsChanged = true;
  }
  if (changes.selectedPresetId || changes.presets) {
    selectedPresetId = normalizeSelectedPresetId(
      changes.selectedPresetId ? changes.selectedPresetId.newValue : selectedPresetId,
      presets);
    presetsChanged = true;
  }
  if (presetsChanged) {
    renderPresetControls();
    if ($("presetDialog")?.open) {
      const active = document.activeElement;
      const editingName = active?.matches?.("[data-preset-name]")
        ? {
            id: active.dataset.presetName,
            value: active.value,
            start: active.selectionStart,
            end: active.selectionEnd
          }
        : null;
      renderPresetDialog();
      if (editingName) {
        const input = document.querySelector(
          `#presetList [data-preset-name="${CSS.escape(editingName.id)}"]`);
        if (input) {
          input.value = editingName.value;
          input.focus();
          try { input.setSelectionRange(editingName.start, editingName.end); } catch {}
        }
      }
    }
  }
  const lightKeys = ["feedUrls", "manualFeedUrls", "pendingFeedOrigins", "permissionDialogShownOrigins",
    "channelIds", "backfillState",
    "checkedChannelIds", "checkedWebSources", "seenVideoIds",
    "targetFolderId", "targetFolderName", "targetFolderIds", "knownFolderIds",
    "bookmarkSources", "bookmarkSync", "lastAddedMessage"];
  const settingKeys = ["groupTabs", "includeShorts", "uiHidden", "batchSize",
    "batchSizeMigratedTo10", "holdDuration", "tabOpenOrder", "displayDensity", "presets", "selectedPresetId"];
  const changedKeys = Object.keys(changes);
  const onlyLightOrSettings = changedKeys.every(key =>
    lightKeys.includes(key) || settingKeys.includes(key) || key === "updateSelection");
  if (onlyLightOrSettings) {
    let needsRender = false;
    if (changes.groupTabs) $("groupTabs").checked = Boolean(changes.groupTabs.newValue);
    if (changes.includeShorts && !changes.presets) {
      includeShorts = Boolean(changes.includeShorts.newValue);
    }
    if (presetsChanged) needsRender = true;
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
    if (changes.holdDuration && holdDuration !== previousHoldDuration) {
      needsRender = true; // 保留ボタンのツールチップだけ更新し、並びは変えない
    }
    // displayDensityは上で適用済みのため、ここでは再適用しない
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
    syncBaselineFromMemory(changedSaveKeys);
    if (needsRender) render();
    return;
  }

  // 保留・解除だけのqueue保存では、未確認全体を再ソートしない。
  // 同じカード・同じ順序で held_until だけ違う場合は、その場で同期する。
  if (changes.queue && Object.keys(changes).every(key =>
      key === "queue" || lightKeys.includes(key) || settingKeys.includes(key) ||
      key === "updateSelection")) {
    const processedKeys = new Set(processed.map(keyOf));
    const incomingQueue = normalizeItems(changes.queue.newValue)
      .filter(v => !processedKeys.has(keyOf(v)));
    const holdOnly = incomingQueue.length === queue.length &&
      incomingQueue.every((item, index) =>
        keyOf(item) === keyOf(queue[index]) && sameItemExceptHeld(item, queue[index]));
    if (holdOnly) {
      const heldByKey = new Map(incomingQueue.map(item => [keyOf(item), item.held_until]));
      queue = queue.map(item => {
        const next = { ...item };
        const heldUntil = heldByKey.get(keyOf(item));
        if (heldUntil) next.held_until = heldUntil;
        else delete next.held_until;
        return next;
      });
      if (changes.updateSelection) {
        const queueKeys = new Set(queue.map(keyOf));
        selectionState.clear();
        for (const [key, value] of Object.entries(asObject(changes.updateSelection.newValue))) {
          if (queueKeys.has(key)) selectionState.set(key, Boolean(value));
        }
      }
      syncBaselineFromMemory(changedSaveKeys);
      render();
      return;
    }
  }

  const recordKeys = ["queue", "processed", "lastBatch", "seenVideoIds",
    "checkedChannelIds", "checkedWebSources", "registeredChannels",
    "includeShorts", "groupTabs", "batchSize", "uiHidden", "updateSelection", "holdDuration",
    "tabOpenOrder", "displayDensity", "presets", "selectedPresetId"];
  const changedRecordKeys = recordKeys.filter(key => changes[key]);
  if (!changedRecordKeys.length) {
    syncBaselineFromMemory(changedSaveKeys);
    return;
  }
  const raw = {};
  for (const key of recordKeys) {
    if (changes[key]) raw[key] = changes[key].newValue;
  }
  const next = normalizeStateObject({
    queue, processed, lastBatch,
    seenVideoIds: [...seenVideoIds],
    checkedChannelIds: [...checkedChannelIds],
    checkedWebSources: [...checkedWebSources],
    registeredChannels, includeShorts, holdDuration, tabOpenOrder, displayDensity, presets, selectedPresetId,
    feedUrls, manualFeedUrls, pendingFeedOrigins,
    permissionDialogShownOrigins,
    groupTabs: $("groupTabs").checked, batchSize, uiHidden,
    updateSelection: Object.fromEntries(selectionState),
    ...raw
  });
  const lastBatchChanged = next.lastBatch.length !== lastBatch.length ||
    next.lastBatch.some((item, i) => keyOf(item) !== keyOf(lastBatch[i] || {}));
  const changed = lastBatchChanged ||
    itemsVisiblyChanged(next.queue, queue) ||
    itemsVisiblyChanged(next.processed, processed) ||
    next.registeredChannels.length !== registeredChannels.length ||
    next.registeredChannels.some((c, i) => c.channelId !== registeredChannels[i]?.channelId) ||
    next.includeShorts !== includeShorts || presetsChanged || next.batchSize !== batchSize ||
    next.uiHidden !== uiHidden || next.holdDuration !== holdDuration ||
    next.tabOpenOrder !== tabOpenOrder ||
    next.displayDensity !== displayDensity;
  queue = next.queue;
  processed = next.processed;
  lastBatch = next.lastBatch;
  seenVideoIds = new Set(next.seenVideoIds);
  checkedChannelIds = new Set(next.checkedChannelIds);
  checkedWebSources = new Set(next.checkedWebSources);
  registeredChannels = next.registeredChannels;
  includeShorts = next.includeShorts;
  presets = next.presets;
  selectedPresetId = next.selectedPresetId;
  holdDuration = next.holdDuration;
  tabOpenOrder = next.tabOpenOrder;
  displayDensity = next.displayDensity; // 適用は上で済んでいる
  if ($("holdDuration")) $("holdDuration").value = holdDuration;
  if ($("tabOpenOrder")) $("tabOpenOrder").value = tabOpenOrder;
  $("groupTabs").checked = next.groupTabs;
  batchSize = next.batchSize;
  uiHidden = next.uiHidden;
  applyUiVisibility();
  selectionState.clear();
  for (const [key, value] of Object.entries(next.updateSelection)) {
    selectionState.set(key, value);
  }
  syncBaselineFromMemory(changedSaveKeys);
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
let backfillBusy = false; // 取得・追加の実行中は条件入力とEscを止める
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
      video.categories = [...entry.categories];
      video.bookmark_titles = [...entry.bookmarkTitles];
      video.source_folder_ids = [...entry.folderIds];
      if (entry.sourceRegistered) video.source_registered = true;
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
  let videos = [];
  let fetchedAll = true;
  let fetchedCount = 0;
  if (entry.allowedTypes.video) {
    const main = await fetchBackfillTab(
      entry, channelId, channelTitle, cutoffMs, onProgress, "videos", 0);
    channelTitle = main.channelTitle;
    videos = main.videos;
    fetchedAll = main.fetchedAll;
    fetchedCount = main.videos.length;
  }
  if (entry.allowedTypes.shorts && !backfillStopRequested) {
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
  const active = activePresets();
  const byKey = new Map();
  const addEntry = ({ key, title, categories, bookmarkTitles, source, channelId,
                      allowedTypes, folderIds, sourceRegistered }) => {
    let entry = byKey.get(key);
    if (!entry) {
      entry = {
        key, title, category: categories[0] || "", categories: [],
        bookmarkTitles: [], source, channelId,
        allowedTypes: { video: false, shorts: false },
        folderIds: [], sourceRegistered: false
      };
      byKey.set(key, entry);
    }
    for (const category of categories) {
      if (category && !entry.categories.includes(category)) entry.categories.push(category);
    }
    entry.category = entry.categories[0] || "";
    for (const bookmarkTitle of bookmarkTitles) {
      if (bookmarkTitle && !entry.bookmarkTitles.includes(bookmarkTitle)) {
        entry.bookmarkTitles.push(bookmarkTitle);
      }
    }
    if (allowedTypes.video) entry.allowedTypes.video = true;
    if (allowedTypes.shorts) entry.allowedTypes.shorts = true;
    for (const id of folderIds) {
      if (!entry.folderIds.includes(id)) entry.folderIds.push(id);
    }
    if (sourceRegistered) entry.sourceRegistered = true;
  };
  for (const source of bookmarkSources) {
    if (source.type === "non_youtube" || source.type === "invalid" ||
        isExcludedYoutubeSource(source)) continue;
    const allowedTypes = allowedTypesForSource(source, active);
    if (!allowedTypes.video && !allowedTypes.shorts) continue;
    const channelId = channelIdFromUrl(source.url) || channelIds[source.url] || null;
    addEntry({
      key: channelId || source.url,
      title: source.title,
      categories: Array.isArray(source.categories) && source.categories.length
        ? source.categories : [source.category],
      bookmarkTitles: Array.isArray(source.titles) && source.titles.length
        ? source.titles : [source.title],
      source,
      channelId,
      allowedTypes,
      folderIds: sourceFolderIds(source),
      sourceRegistered: false
    });
  }
  const registeredTypes = { video: false, shorts: false };
  for (const preset of active) {
    if (!preset.includeRegistered) continue;
    if (preset.types.video) registeredTypes.video = true;
    if (preset.types.shorts) registeredTypes.shorts = true;
  }
  if (registeredTypes.video || registeredTypes.shorts) {
    for (const c of registeredChannels) {
      addEntry({
        key: c.channelId,
        title: c.title,
        categories: ["登録チャンネル"],
        bookmarkTitles: [c.title],
        source: { title: c.title, url: c.url, category: "登録チャンネル", type: "youtube" },
        channelId: c.channelId,
        allowedTypes: registeredTypes,
        folderIds: [],
        sourceRegistered: true
      });
    }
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
        <input type="checkbox" data-backfill-category="${escapeHtml(category)}" ${allChecked ? "checked" : ""} data-partial="${someChecked && !allChecked}" aria-label="${escapeHtml(displayCategoryName(category))}" ${backfillBusy ? "disabled" : ""}>
        <span class="backfill-category-name">${escapeHtml(displayCategoryName(category))}</span>
      </div>` +
      entries.map(entry => {
        const state = entry.channelId ? backfillState[entry.channelId] : null;
        const note = state
          ? (state.fetchedAll ? "（全て取得済み）" : `（${(window.I18N ? I18N.formatCardDate(state.oldestFetchedAt) : String(state.oldestFetchedAt || "").slice(0, 10).replaceAll("-", "/"))}頃まで取得済み）`)
          : "";
        return `<label class="backfill-channel">
          <input type="checkbox" data-backfill-channel="${escapeHtml(entry.key)}" ${backfillSelected.has(entry.key) ? "checked" : ""} ${backfillBusy ? "disabled" : ""}>
          <span><span class="backfill-channel-name">${escapeHtml(entry.title)}</span> <span class="backfill-note">${escapeHtml(t(note, { fragments: false }))}</span></span>
        </label>`;
      }).join("");
  }).join("") || '<div class="muted">該当するチャンネルがありません</div>';
  for (const box of document.querySelectorAll("#backfillTree input[data-backfill-category]")) {
    box.indeterminate = box.dataset.partial === "true";
  }
}

function refreshBackfillControls() {
  for (const id of ["backfillCheckAll", "backfillUncheckAll", "backfillPeriod",
                    "backfillDate", "backfillIncludeProcessed", "backfillCancel",
                    "backfillPreview"]) {
    $(id).disabled = backfillBusy;
  }
  $("backfillAdd").disabled = backfillBusy || !backfillPreviewItems?.length;
  $("backfillStop").hidden = !backfillRunning;
  renderBackfillTree();
}
function setBackfillBusy(busy) {
  backfillBusy = busy;
  refreshBackfillControls();
}
function invalidateBackfillPreview(message = "") {
  if (backfillBusy) return; // 実行中の入力変更でプレビューを消さない
  backfillGeneration++;
  backfillPreviewItems = null;
  backfillPreviewMeta = null;
  $("backfillAdd").disabled = true;
  if (backfillRunning) {
    backfillStopRequested = true;
    abortScope("backfill");
  }
  if (message !== null) $("backfillResult").textContent = t(message, { fragments: false });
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
    $("backfillResult").textContent = t("チャンネルを選んでください");
    releaseBusy("backfill");
    return;
  }
  let cutoffMs;
  try { cutoffMs = backfillCutoffMs(); }
  catch (error) {
    $("backfillResult").textContent = t(error.message, { fragments: false });
    releaseBusy("backfill");
    return;
  }
  const includeProcessed = $("backfillIncludeProcessed").checked;
  backfillRunning = true;
  backfillStopRequested = false;
  setBackfillBusy(true);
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
        t(`取得中… ${entry.title}（${i + 1} / ${selected.length} チャンネル）`, { fragments: false });
      try {
        const result = await fetchChannelBackfill(entry, cutoffMs, count => {
          $("backfillResult").textContent =
            t(`取得中… ${entry.title}（${i + 1} / ${selected.length} チャンネル、${count}件）`, { fragments: false });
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
            // 確認済み側の正確な公開日などを優先して戻す。
            // 古い保留・確認済み情報は持ち込まない。
            const { held_until, processed_at, checked, ...old } =
              processedById.get(video.video_id);
            items.push({
              ...video, ...old,
              categories: video.categories,
              bookmark_titles: video.bookmark_titles,
              source_folder_ids: [...new Set([
                ...(old.source_folder_ids || []), ...(video.source_folder_ids || [])])],
              ...(old.source_registered || video.source_registered
                ? { source_registered: true } : {}),
              status: "new"
            });
          } else {
            items.push({ ...video, found_at: new Date().toISOString() });
          }
        }
      } catch (error) {
        if (backfillStopRequested || isAbortError(error)) break;
        errors.push(`${entry.title}: ${error.message}`);
      }
    }
  } finally {
    backfillRunning = false;
    refreshBackfillControls();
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
    setBackfillBusy(false);
    return;
  }
  backfillPreviewItems = items;
  backfillPreviewMeta = { channelResults, processedCount };
  setBackfillBusy(false);
  $("backfillResult").textContent =
    (backfillStopRequested ? "取得を止めました。" : "") +
    `取得 ${fetchedTotal}件のうち、未確認に追加できるのは ${items.length}件` +
    (processedCount ? `（うち確認済みから戻す ${processedCount}件）` : "") +
    (errors.length ? `／エラー ${errors.length}件（${errors.slice(0, 3).join("、")}）` : "");
}

async function addBackfillPreview() {
  if (backfillBusy || !backfillPreviewItems?.length ||
      !acquireBusy("backfill")) return;
  setBackfillBusy(true);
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
        !confirm(t(`${items.length}件を追加します。動画の長さの取得に数分かかる場合があります。続けますか？`))) {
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
      refreshBackfillControls();
      try {
        await installInnertubePlayerRule();
        let lengthDone = 0;
        $("backfillResult").textContent = t(`動画の長さを取得中… 0 / ${ytItems.length}件`, { fragments: false });
        renderCheckStatus(`動画の長さを取得中… 0 / ${ytItems.length}件`);
        for (const v of ytItems) {
          if (backfillStopRequested) break;
          const sec = await fetchVideoLengthSeconds(v.video_id).catch(() => 0);
          if (sec > 0) v.lengthSeconds = sec;
          lengthDone++;
          $("backfillResult").textContent =
            t(`動画の長さを取得中… ${lengthDone} / ${ytItems.length}件`, { fragments: false });
          renderCheckStatus(`動画の長さを取得中… ${lengthDone} / ${ytItems.length}件`);
        }
      } finally {
        backfillRunning = false;
        refreshBackfillControls();
      }
      // 取得中にダイアログを閉じた・キャンセルした場合は追加自体を行わない
      if (generation !== backfillGeneration || !$("backfillDialog").open) return;
    }
    const ids = new Set(items.map(v => v.video_id));
    const snapshot = {
      queue, processed, lastBatch,
      seen: new Set(seenVideoIds),
      checked: new Set(checkedChannelIds),
      backfillState: { ...backfillState }
    };
    // 追加時点で古い保留・確認済み情報が残っていれば落とす
    for (const item of items) {
      delete item.held_until;
      delete item.processed_at;
      delete item.checked;
      item.status = "new";
    }
    processed = processed.filter(v => !ids.has(v.video_id));
    // 未確認へ戻した分は直前バッチからも外す（戻す操作で重複させない）
    lastBatch = lastBatch.filter(v => !ids.has(v.video_id));
    for (const video of items) {
      seenVideoIds.add(video.video_id);
      if (video.channel_id) {
        checkedChannelIds.add(isShort(video)
          ? `${video.channel_id}#shorts` : video.channel_id);
      }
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
      const message = `追加できませんでした: ${error.message}`;
      await reloadOrRollback(() => {
        queue = snapshot.queue;
        processed = snapshot.processed;
        lastBatch = snapshot.lastBatch;
        seenVideoIds = snapshot.seen;
        checkedChannelIds = snapshot.checked;
        backfillState = snapshot.backfillState;
      }, message);
      $("backfillResult").textContent = t(message, { fragments: false });
      return;
    }
    backfillPreviewItems = null;
    backfillPreviewMeta = null;
    $("backfillDialog").close();
    render(`${items.length}件を追加しました`);
    renderCheckStatus(`過去の動画${items.length}件を未確認に追加しました`);
  } finally {
    setBackfillBusy(false);
    releaseBusy("backfill");
  }
}

$("openBackfillDialog").addEventListener("click", () =>
  openBackfillDialog().catch(error =>
    renderBookmarkStatus(`過去の動画を追加を開けませんでした: ${error.message}`)));
$("backfillSearch").addEventListener("input", renderBackfillTree);
$("backfillTree").addEventListener("change", e => {
  if (backfillBusy) return;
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
  if (backfillBusy) return;
  const query = $("backfillSearch").value.trim().toLowerCase();
  for (const entry of backfillEntries) {
    if (!query || entry.title.toLowerCase().includes(query) ||
        entry.category.toLowerCase().includes(query)) backfillSelected.add(entry.key);
  }
  invalidateBackfillPreview("");
  renderBackfillTree();
});
$("backfillUncheckAll").addEventListener("click", () => {
  if (backfillBusy) return;
  const query = $("backfillSearch").value.trim().toLowerCase();
  for (const entry of backfillEntries) {
    if (!query || entry.title.toLowerCase().includes(query) ||
        entry.category.toLowerCase().includes(query)) backfillSelected.delete(entry.key);
  }
  invalidateBackfillPreview("");
  renderBackfillTree();
});
$("backfillPeriod").addEventListener("change", () => {
  if (backfillBusy) return;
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
  if (backfillBusy) return;
  invalidateBackfillPreview("");
  $("backfillDialog").close();
});
// 実行中のEscでは閉じず、プレビューを保持する（止める場合は「取得を止める」）
$("backfillDialog").addEventListener("cancel", event => {
  if (backfillBusy) { event.preventDefault(); return; }
  invalidateBackfillPreview("");
});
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
  abortScope("check"); // 進行中の取得も中断する（中断は失敗として数えない）
  $("stopWork").disabled = true;
  $("resumeWork").disabled = true;
  renderCheckStatus("作業を停止しています…");
  render("作業を停止しています…");
});

// ライト／ダーク切り替え。
// 手動選択（light/dark）が保存されていればそれを優先し、なければシステム設定に従う。
// 手動選択していない間はシステム側の切り替わりに追随する。
const systemThemeQuery = window.matchMedia("(prefers-color-scheme: dark)");
let themeOverride = null; // 保存に失敗してもこの画面では手動選択を保つ
function savedTheme() {
  if (themeOverride) return themeOverride;
  let saved = null;
  try { saved = localStorage.getItem("theme"); } catch { saved = null; }
  return saved === "dark" || saved === "light" ? saved : null;
}
function applyTheme() {
  const saved = savedTheme();
  const dark = saved ? saved === "dark" : systemThemeQuery.matches;
  document.documentElement.classList.toggle("dark", dark);
  document.body.classList.toggle("dark", dark);
  const btn = document.getElementById("toggleTheme");
  if (btn) btn.textContent = t(dark ? "ライトモード" : "ダークモード");
}
document.getElementById("toggleTheme")?.addEventListener("click", () => {
  themeOverride = document.body.classList.contains("dark") ? "light" : "dark";
  try { localStorage.setItem("theme", themeOverride); } catch { /* 表示切り替えは続ける */ }
  applyTheme();
});
systemThemeQuery.addEventListener("change", () => {
  if (!savedTheme()) applyTheme();
});
// 別タブでテーマを切り替えたら、このタブにも反映する
window.addEventListener("storage", event => {
  if (event.key !== "theme") return;
  themeOverride = null;
  applyTheme();
});
applyTheme();
