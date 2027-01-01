"use strict";

importScripts("shared.js");

// ツールバーのアイコンをクリックしたら、新着チェッカーを
// 新しいタブでフル画面表示する。すでに開いていればそのタブへ移動する。
chrome.action.onClicked.addListener(async () => {
  const urls = [chrome.runtime.getURL("app.html")];
  const tabs = await chrome.tabs.query({ url: urls });
  const target = tabs[0];
  if (target && target.id !== undefined) {
    await chrome.tabs.update(target.id, { active: true });
    if (target.windowId !== undefined) {
      await chrome.windows.update(target.windowId, { focused: true });
    }
  } else {
    await chrome.tabs.create({ url: chrome.runtime.getURL("app.html"), active: true });
  }
});

// ブックマークが変更されたら、拡張機能側のブックマーク一覧を
// 自動で同期する。連続した変更はまとめて処理する。
let syncTimer = null;
function scheduleBookmarkSync(reason) {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    BookmarkSync.syncBookmarks(reason).catch(async error => {
      console.error("bookmark sync failed", error);
      // 開いている画面のブックマーク状態表示に失敗を出す
      try {
        await BookmarkSync.withStorageWriteLock(async () => {
          const { bookmarkSync } = await chrome.storage.local.get(["bookmarkSync"]);
          const prev = (bookmarkSync && typeof bookmarkSync === "object" && !Array.isArray(bookmarkSync))
            ? bookmarkSync : {};
          await chrome.storage.local.set({
            bookmarkSync: { ...prev, syncError: String(error?.message || error) }
          });
        });
      } catch { /* 表示できなくても同期自体の失敗として扱う */ }
    });
  }, 1500);
}

chrome.bookmarks.onCreated.addListener(() => scheduleBookmarkSync("bookmark-created"));
chrome.bookmarks.onRemoved.addListener(() => scheduleBookmarkSync("bookmark-removed"));
chrome.bookmarks.onChanged.addListener(() => scheduleBookmarkSync("bookmark-changed"));
chrome.bookmarks.onMoved.addListener(() => scheduleBookmarkSync("bookmark-moved"));
chrome.bookmarks.onChildrenReordered.addListener(() => scheduleBookmarkSync("bookmark-reordered"));
chrome.bookmarks.onImportEnded.addListener(() => scheduleBookmarkSync("bookmark-imported"));


// アイコンの件数表示。件数は画面側が選択中プリセット分
// （「全て」は合計、保留中を除く）をbadgeCountへ書き、保留中の期限一覧を
// badgeHeldExpiriesへ書く。画面を閉じている間に期限が来たら、過ぎた分だけ
// 件数を増やして表示し、次回期限にアラームを仕掛け直す。
// badgeCountがまだ書かれていない場合だけ全件で代用する。
const BADGE_HOLD_ALARM = "badge-hold-expiry";
function badgeCountAt(badgeCount, expiries, now = Date.now()) {
  if (!Number.isInteger(badgeCount) || badgeCount < 0) return null;
  const list = Array.isArray(expiries) ? expiries : [];
  return badgeCount + list.filter(time =>
    Number.isFinite(time) && time <= now).length;
}
function nextBadgeExpiry(expiries, now = Date.now()) {
  const list = (Array.isArray(expiries) ? expiries : [])
    .filter(time => Number.isFinite(time) && time > now);
  return list.length ? Math.min(...list) : null;
}
// 旧版から更新して一度も画面を開いていない場合、badgeHeldExpiriesが
// まだ書かれていない。その場合はqueueの保留期限から組み立てる。
function heldExpiriesFromQueue(queue) {
  return (Array.isArray(queue) ? queue : [])
    .map(item => Date.parse(item?.held_until))
    .filter(time => Number.isFinite(time))
    .sort((a, b) => a - b);
}
async function updateActionBadge() {
  const { queue, badgeCount, badgeHeldExpiries } =
    await chrome.storage.local.get(["queue", "badgeCount", "badgeHeldExpiries"]);
  const now = Date.now();
  const expiries = Array.isArray(badgeHeldExpiries)
    ? badgeHeldExpiries : heldExpiriesFromQueue(queue);
  const fromScreen = Array.isArray(badgeHeldExpiries)
    ? badgeCountAt(badgeCount, expiries, now) : null;
  const count = fromScreen !== null ? fromScreen
    : (Array.isArray(queue) ? queue : []).filter(item => {
      const held = item?.held_until;
      if (!held) return true;
      if (held === "next-check" || held === "indefinite") return false;
      const time = Date.parse(held);
      return !Number.isFinite(time) || time <= now;
    }).length;
  await chrome.action.setBadgeBackgroundColor({ color: "#3a3a3c" });
  if (chrome.action.setBadgeTextColor) {
    await chrome.action.setBadgeTextColor({ color: "#fd7e14" });
  }
  await chrome.action.setBadgeText({ text: count ? String(Math.min(count, 999)) : "" });
  // 次回保留期限に起きて件数を直す。期限が無ければアラームは消す。
  if (chrome.alarms) {
    const next = nextBadgeExpiry(expiries, now);
    if (next) await chrome.alarms.create(BADGE_HOLD_ALARM, { when: next + 50 });
    else await chrome.alarms.clear(BADGE_HOLD_ALARM);
  }
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.queue || changes.badgeCount || changes.badgeHeldExpiries) {
    updateActionBadge().catch(error => console.error(error));
  }
});
if (chrome.alarms) {
  chrome.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === BADGE_HOLD_ALARM) {
      updateActionBadge().catch(error => console.error(error));
    }
  });
}
chrome.runtime.onInstalled.addListener(() => {
  scheduleBookmarkSync("installed");
  updateActionBadge().catch(error => console.error(error));
});
chrome.runtime.onStartup.addListener(() => {
  scheduleBookmarkSync("startup");
  updateActionBadge().catch(error => console.error(error));
});
updateActionBadge().catch(error => console.error(error));
