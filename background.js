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

chrome.runtime.onInstalled.addListener(() => scheduleBookmarkSync("installed"));
chrome.runtime.onStartup.addListener(() => scheduleBookmarkSync("startup"));
