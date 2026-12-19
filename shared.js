"use strict";

// 対象ブックマークフォルダを読み取り、フォルダのパスを分類として
// 拡張機能内に保存する共通処理。
// 対象フォルダは複数選べ、IDの集合（targetFolderIds）で追跡するため、
// 名前変更や移動をしても同期が続く。親フォルダを選ぶと子フォルダも
// 対象になり、対象フォルダの配下に新しく作られたフォルダも自動で対象になる。
// 旧方式（targetFolderId 1件）からの移行時は、そのフォルダと配下を
// すべて対象として引き継ぐ。IDで見つからない場合は、最後に知っている
// 名前で探し直す。対象フォルダが未選択の初回は、利用者が選ぶまで対象なし。
// フルタブ表示のページ（app.js）とバックグラウンド（background.js）の両方から使う。
globalThis.BookmarkSync = (() => {

  function classify(url) {
    let parsed;
    try { parsed = new URL(url); } catch { return "invalid"; }
    const host = parsed.hostname.toLowerCase();
    if (!(host === "youtu.be" || host === "youtube.com" || host.endsWith(".youtube.com"))) {
      return "non_youtube";
    }
    if (/^\/channel\/[^/]+/.test(parsed.pathname)) return "channel_id";
    if (/^\/@[^/]+/.test(parsed.pathname)) return "handle";
    if (/^\/user\/[^/]+/.test(parsed.pathname)) return "legacy_user";
    if (/^\/c\/[^/]+/.test(parsed.pathname)) return "custom_c";
    return "youtube_other";
  }

  function walkTree(tree, visit) {
    const roots = Array.isArray(tree) ? tree : [tree];
    const walk = (node, path, inBar) => {
      if (!node) return;
      const nowInBar = inBar || node.id === "1";
      visit(node, path, nowInBar);
      const childPath = node.id === "0" ? path : [...path, node.title || "(無名フォルダ)"];
      for (const child of node.children || []) walk(child, childPath, nowInBar);
    };
    roots.forEach(node => walk(node, [], false));
  }

  function findFolderById(tree, id) {
    if (!id) return null;
    let found = null;
    walkTree(tree, node => {
      if (!found && node.id === id && Array.isArray(node.children)) found = node;
    });
    return found;
  }

  // ブックマークバー配下を優先して、名前で対象フォルダを探す（予備動作）
  function findTargetFolder(tree, name) {
    const inBar = [];
    const elsewhere = [];
    walkTree(tree, (node, path, nowInBar) => {
      if (node.title === name && Array.isArray(node.children)) {
        (nowInBar ? inBar : elsewhere).push(node);
      }
    });
    return inBar[0] || elsewhere[0] || null;
  }

  // フォルダだけの木構造（ダイアログ表示と対象判定に使う）
  // depth 1 は「ブックマーク バー」等の最上位フォルダ。
  function folderTreeFromTree(tree) {
    const roots = [];
    const build = (node, depth, pathTitles) => {
      const title = node.title || "(無名フォルダ)";
      const titles = depth === 0 ? [] : [...pathTitles, title];
      const entry = {
        id: node.id,
        title,
        depth,
        // 分類表示は最上位フォルダ名を除いたパス（例: 動画チェック / ゲーム）
        category: titles.length > 1 ? titles.slice(1).join(" / ") : (titles[0] || title),
        children: []
      };
      for (const child of node.children || []) {
        if (Array.isArray(child.children)) entry.children.push(build(child, depth + 1, titles));
      }
      return entry;
    };
    for (const node of (Array.isArray(tree) ? tree : [tree])) {
      if (node.id === "0") {
        for (const child of node.children || []) {
          if (Array.isArray(child.children)) roots.push(build(child, 1, []));
        }
      } else if (Array.isArray(node.children)) {
        roots.push(build(node, 1, []));
      }
    }
    return roots;
  }

  function flattenFolders(roots) {
    const flat = [];
    const walk = (entry, parentId) => {
      flat.push({ ...entry, parentId });
      for (const child of entry.children) walk(child, entry.id);
    };
    for (const root of roots) walk(root, null);
    return flat;
  }

  function subtreeIds(entry) {
    if (!entry || typeof entry !== "object") return [];
    const ids = [entry.id];
    for (const child of Array.isArray(entry.children) ? entry.children : []) {
      ids.push(...subtreeIds(child));
    }
    return ids;
  }

  const asIdArray = v => (Array.isArray(v) ? v.filter(x => typeof x === "string") : []);
  const asPlainObject = v =>
    (v && typeof v === "object" && !Array.isArray(v) ? v : {});

  // 対象フォルダ（checkedIds）直下のブックマークを集める。
  // 同じURLが複数の対象フォルダにあっても、最初に見つかった分類だけを使う。
  function collectSources(tree, checkedIds) {
    const checked = checkedIds instanceof Set
      ? checkedIds
      : new Set(Array.isArray(checkedIds) ? checkedIds : []);
    const categories = new Map(
      flattenFolders(folderTreeFromTree(tree)).map(f => [f.id, f.category])
    );
    const sources = [];
    const seenUrls = new Set();
    walkTree(tree, node => {
      if (!checked.has(node.id) || !Array.isArray(node.children)) return;
      for (const child of node.children) {
        if (!child.url || seenUrls.has(child.url)) continue;
        seenUrls.add(child.url);
        sources.push({
          bookmarkId: child.id,
          categoryFolderId: node.id,
          category: categories.get(node.id) || "(直下)",
          title: child.title || "",
          url: child.url,
          type: classify(child.url)
        });
      }
    });
    return sources;
  }

  function directChannelId(url) {
    try {
      const match = new URL(url).pathname.match(/^\/channel\/(UC[A-Za-z0-9_-]{22})/);
      return match ? match[1] : null;
    } catch { return null; }
  }

  // 分類フォルダ名の変更やブックマークの移動を、
  // すでに未確認キューに入っている動画の分類表示にも反映する。
  function remapQueueCategories(queue, sources, channelIds) {
    channelIds = asPlainObject(channelIds);
    const categoriesByChannel = new Map();
    for (const source of Array.isArray(sources) ? sources : []) {
      if (!source || typeof source.url !== "string") continue;
      const channelId = directChannelId(source.url) || channelIds[source.url];
      if (!channelId) continue;
      if (!categoriesByChannel.has(channelId)) {
        categoriesByChannel.set(channelId, new Set([source.category]));
      }
    }
    let changed = false;
    const updated = (Array.isArray(queue) ? queue : []).map(video => {
      if (!video || typeof video !== "object") return video;
      const categories = categoriesByChannel.get(video.channel_id);
      if (!categories) return video;
      const next = [...categories].sort();
      if (JSON.stringify(next) === JSON.stringify(video.categories || [])) return video;
      changed = true;
      return { ...video, categories: next };
    });
    return { queue: updated, changed };
  }

  // 対象フォルダの集合を決める。旧方式からの移行と、
  // 対象フォルダ配下に新しく作られたフォルダの自動追加を含む。
  function resolveCheckedIds(tree, stored) {
    const roots = folderTreeFromTree(tree);
    const flat = flattenFolders(roots);
    const byId = new Map(flat.map(f => [f.id, f]));
    stored = asPlainObject(stored);
    let checked;
    if (Array.isArray(stored.targetFolderIds)) {
      checked = new Set(asIdArray(stored.targetFolderIds));
      // 前回知らなかったフォルダは、親が対象なら自動で対象にする
      if (Array.isArray(stored.knownFolderIds)) {
        const known = new Set(asIdArray(stored.knownFolderIds));
        for (const folder of flat) {
          if (!known.has(folder.id) && folder.parentId && checked.has(folder.parentId)) {
            checked.add(folder.id);
          }
        }
      }
    } else {
      // 旧方式（1フォルダ）からの移行: そのフォルダと配下をすべて対象にする
      checked = new Set();
      let folder = findFolderById(tree, stored.targetFolderId);
      if (!folder && stored.targetFolderName) folder = findTargetFolder(tree, stored.targetFolderName);
      if (folder && byId.has(folder.id)) {
        for (const id of subtreeIds(byId.get(folder.id))) checked.add(id);
      }
    }
    return { roots, flat, byId, checked };
  }

  // 対象の要約表示（例:「動画チェック」「動画チェック ほか2フォルダ」）
  function summarizeChecked(flat, checked) {
    const existing = flat.filter(f => checked.has(f.id));
    const roots = existing.filter(f => !f.parentId || !checked.has(f.parentId));
    if (!roots.length) return { folderName: "", rootCount: 0, folderCount: 0 };
    const folderName = roots.length === 1
      ? roots[0].title
      : `${roots[0].title} ほか${roots.length - 1}フォルダ`;
    return { folderName, rootCount: roots.length, folderCount: existing.length };
  }

  // 同期同士が重なると、古い読み取り結果で対象フォルダ設定を上書きし得るため直列化する。
  // 画面とバックグラウンドの間でも効くよう、使える環境ではWeb Locksを使う。
  let syncChain = Promise.resolve();
  function withSyncLock(fn) {
    if (globalThis.navigator?.locks?.request) {
      return navigator.locks.request("shinchaku-checker-bookmark-sync", fn);
    }
    const result = syncChain.then(fn, fn);
    syncChain = result.catch(() => {});
    return result;
  }
  // 画面側の保存（app.js）と同じロック。同期が古いqueueを書き戻したり、
  // 画面の保存と対象フォルダ設定が競合したりしないよう直列化する。
  let storageChain = Promise.resolve();
  function withStorageWriteLock(fn) {
    if (globalThis.navigator?.locks?.request) {
      return navigator.locks.request("shinchaku-checker-storage-write", fn);
    }
    const result = storageChain.then(fn, fn);
    storageChain = result.catch(() => {});
    return result;
  }

  async function syncBookmarksInner(reason = "manual") {
    const stored = await chrome.storage.local.get([
      "bookmarkSources", "targetFolderId", "targetFolderName",
      "targetFolderIds", "knownFolderIds", "queue", "channelIds"
    ]);
    const tree = await chrome.bookmarks.getTree();
    const { flat, checked } = resolveCheckedIds(tree, stored);
    const sources = collectSources(tree, checked);
    const previousSources = (Array.isArray(stored.bookmarkSources)
      ? stored.bookmarkSources : [])
      .filter(src => src && typeof src === "object" && typeof src.url === "string");
    const previousUrls = new Set(previousSources.map(src => src.url));
    const currentUrls = new Set(sources.map(s => s.url));
    const added = sources.filter(s => !previousUrls.has(s.url));
    const removedCount = [...previousUrls].filter(url => !currentUrls.has(url)).length;

    const counts = {};
    for (const s of sources) counts[s.category] = (counts[s.category] || 0) + 1;
    const { folderName, rootCount, folderCount } = summarizeChecked(flat, checked);
    const summary = {
      folderFound: folderCount > 0,
      folderName,
      rootCount,
      folderCount,
      targetFolderIds: flat.filter(f => checked.has(f.id)).map(f => f.id),
      total: sources.length,
      youtubeTotal: sources.filter(s => s.type !== "non_youtube" && s.type !== "invalid").length,
      webTotal: sources.filter(s => s.type === "non_youtube").length,
      counts,
      addedCount: added.length,
      addedTitles: added.slice(0, 20).map(s => s.title),
      removedCount,
      reason,
      lastSyncedAt: new Date().toISOString()
    };

    const toSave = {
      bookmarkSources: sources,
      bookmarkSync: summary,
      targetFolderIds: [...checked],
      knownFolderIds: flat.map(f => f.id)
    };
    // 旧方式のキーも代表フォルダとして残しておく（互換用）
    const firstRoot = flat.find(f => checked.has(f.id) && (!f.parentId || !checked.has(f.parentId)));
    if (firstRoot) {
      toSave.targetFolderId = firstRoot.id;
      toSave.targetFolderName = firstRoot.title;
    } else {
      // 全解除時は旧キーも消す（書き出し・復元で復活させない）
      toSave.targetFolderId = "";
      toSave.targetFolderName = "";
    }
    // queueは書き込み直前に読み直す（同期の途中で画面側が保存した分を巻き戻さない）
    const fresh = await chrome.storage.local.get(["queue", "channelIds"]);
    const remapped = remapQueueCategories(
      Array.isArray(fresh.queue) ? fresh.queue : [],
      sources,
      asPlainObject(fresh.channelIds));
    if (remapped.changed) toSave.queue = remapped.queue;
    await chrome.storage.local.set(toSave);
    return { sources, summary };
  }

  function syncBookmarks(reason = "manual") {
    return withSyncLock(() => withStorageWriteLock(() => syncBookmarksInner(reason)));
  }

  // ダイアログ表示用に、フォルダ木と現在の対象集合を返す
  async function getFolderSelection() {
    let stored = await chrome.storage.local.get(["targetFolderIds", "knownFolderIds"]);
    if (!Array.isArray(stored.targetFolderIds)) {
      await syncBookmarks("migrate-target-folders");
      stored = await chrome.storage.local.get(["targetFolderIds", "knownFolderIds"]);
    }
    const tree = await chrome.bookmarks.getTree();
    return {
      roots: folderTreeFromTree(tree),
      checkedIds: asIdArray(stored.targetFolderIds)
    };
  }

  function setTargetFolders(folderIds) {
    // 設定の書き込みと同期の間へ別同期が割り込まないよう、まとめて直列化する
    return withSyncLock(() => withStorageWriteLock(async () => {
      const tree = await chrome.bookmarks.getTree();
      const flat = flattenFolders(folderTreeFromTree(tree));
      await chrome.storage.local.set({
        targetFolderIds: [...new Set(asIdArray(folderIds))],
        knownFolderIds: flat.map(f => f.id)
      });
      return syncBookmarksInner("target-folders-changed");
    }));
  }


  return {
    subtreeIds,
    syncBookmarks,
    getFolderSelection,
    setTargetFolders,
    withStorageWriteLock
  };
})();
