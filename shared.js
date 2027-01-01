"use strict";

// プリセットごとの対象ブックマークフォルダを読み取り、フォルダのパスを
// 分類として拡張機能内に保存する共通処理。
// 対象フォルダはプリセットごとに複数選べ、IDの集合で追跡するため、
// 名前変更や移動をしても同期が続く。親フォルダを選ぶと子フォルダも
// 対象になり、対象フォルダの配下に新しく作られたフォルダも自動で対象になる。
// プリセット導入前の記録は、今の対象フォルダ設定を「プリセット1」として
// 引き継ぐ。旧方式（targetFolderId 1件）からの移行時は、そのフォルダと
// 配下をすべて対象として引き継ぐ。IDで見つからない場合は、最後に知っている
// 名前で探し直す。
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

  // 全プリセットの対象フォルダ直下のブックマークを集める。
  // 同じURLが複数のフォルダにあれば、取得は1件にまとめつつ所属をすべて残す。
  function collectSources(tree, checkedIds) {
    const checked = checkedIds instanceof Set
      ? checkedIds
      : new Set(Array.isArray(checkedIds) ? checkedIds : []);
    const categories = new Map(
      flattenFolders(folderTreeFromTree(tree)).map(f => [f.id, f.category])
    );
    const sources = [];
    const byUrl = new Map();
    walkTree(tree, node => {
      if (!checked.has(node.id) || !Array.isArray(node.children)) return;
      for (const child of node.children) {
        if (!child.url) continue;
        const category = categories.get(node.id) || "(直下)";
        const existing = byUrl.get(child.url);
        if (existing) {
          if (!existing.categoryFolderIds.includes(node.id)) {
            existing.categoryFolderIds.push(node.id);
          }
          if (!existing.categories.includes(category)) existing.categories.push(category);
          if (child.title && !existing.titles.includes(child.title)) {
            existing.titles.push(child.title);
          }
          continue;
        }
        const source = {
          bookmarkId: child.id,
          categoryFolderId: node.id,
          categoryFolderIds: [node.id],
          category,
          categories: [category],
          title: child.title || "",
          titles: child.title ? [child.title] : [],
          url: child.url,
          type: classify(child.url)
        };
        byUrl.set(child.url, source);
        sources.push(source);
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
    const folderIdsByChannel = new Map();
    const folderIdsByWebUrl = new Map();
    for (const source of Array.isArray(sources) ? sources : []) {
      if (!source || typeof source.url !== "string") continue;
      const folderIds = Array.isArray(source.categoryFolderIds) &&
        source.categoryFolderIds.length
        ? source.categoryFolderIds
        : (source.categoryFolderId ? [source.categoryFolderId] : []);
      if (source.type === "non_youtube") {
        const existing = folderIdsByWebUrl.get(source.url) || [];
        for (const id of folderIds) if (!existing.includes(id)) existing.push(id);
        folderIdsByWebUrl.set(source.url, existing);
      }
      const channelId = directChannelId(source.url) || channelIds[source.url];
      if (!channelId) continue;
      if (!categoriesByChannel.has(channelId)) {
        categoriesByChannel.set(channelId, new Set());
      }
      const categories = categoriesByChannel.get(channelId);
      for (const category of Array.isArray(source.categories) && source.categories.length
        ? source.categories : [source.category]) {
        if (category) categories.add(category);
      }
      const existingFolderIds = folderIdsByChannel.get(channelId) || [];
      for (const id of folderIds) {
        if (!existingFolderIds.includes(id)) existingFolderIds.push(id);
      }
      folderIdsByChannel.set(channelId, existingFolderIds);
    }
    let changed = false;
    const updated = (Array.isArray(queue) ? queue : []).map(video => {
      if (!video || typeof video !== "object") return video;
      const categories = categoriesByChannel.get(video.channel_id);
      const sourceUrl = String(video.channel_id || "").startsWith("web:")
        ? String(video.channel_id).slice(4) : "";
      const folderIds = folderIdsByChannel.get(video.channel_id) ||
        folderIdsByWebUrl.get(sourceUrl) || [];
      if (!categories && !folderIds.length) return video;
      const nextCategories = categories ? [...categories].sort() : (video.categories || []);
      const nextFolderIds = [...new Set([
        ...(Array.isArray(video.source_folder_ids) ? video.source_folder_ids : []),
        ...folderIds
      ])];
      if (JSON.stringify(nextCategories) === JSON.stringify(video.categories || []) &&
          JSON.stringify(nextFolderIds) ===
            JSON.stringify(video.source_folder_ids || [])) return video;
      changed = true;
      return { ...video, categories: nextCategories, source_folder_ids: nextFolderIds };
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
      // 前回知らなかったフォルダは、親が対象なら自動で対象にする。
      // knownFolderIds欠落・空のときは、新規フォルダと明示的に外した
      // フォルダを区別できないため自動で広げない（次回同期で既知になる）。
      if (Array.isArray(stored.knownFolderIds) && stored.knownFolderIds.length) {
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

  const MAX_PRESETS = 50;
  function normalizePresetTypes(value) {
    const types = asPlainObject(value);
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
  function normalizePresets(value, legacyFolderIds = [], includeShorts = false) {
    if (!Array.isArray(value)) {
      return [{
        id: "preset-1",
        name: "プリセット1",
        folderIds: [...new Set(asIdArray(legacyFolderIds))],
        types: { video: true, shorts: Boolean(includeShorts), web: true },
        includeRegistered: true
      }];
    }
    const seen = new Set();
    const presets = [];
    for (const raw of value.filter(item =>
        item && typeof item === "object" && !Array.isArray(item)).slice(0, MAX_PRESETS)) {
      const preset = asPlainObject(raw);
      let id = typeof preset.id === "string" ? preset.id.trim().slice(0, 128) : "";
      if (!id || id === "__all__" || seen.has(id)) {
        id = `preset-${presets.length + 1}`;
        while (seen.has(id)) id = `${id}-2`;
      }
      seen.add(id);
      const name = typeof preset.name === "string" && preset.name.trim()
        ? preset.name.trim().slice(0, 80)
        : `プリセット${presets.length + 1}`;
      presets.push({
        id,
        name,
        folderIds: [...new Set(asIdArray(preset.folderIds))].slice(0, 5000),
        types: normalizePresetTypes(preset.types),
        includeRegistered: Boolean(preset.includeRegistered)
      });
    }
    return presets;
  }
  function normalizeSelectedPresetId(value, presets) {
    if (!presets.length) return "";
    if (value === "__all__" && presets.length >= 2) return "__all__";
    return presets.some(preset => preset.id === value) ? value : presets[0].id;
  }
  // プリセットごとの対象フォルダを解決する。新しく作られた子フォルダは、
  // 親フォルダが対象になっているプリセットへだけ自動で加える。
  function resolvePresets(tree, stored) {
    stored = asPlainObject(stored);
    const legacy = resolveCheckedIds(tree, stored);
    const presets = normalizePresets(
      stored.presets, [...legacy.checked], stored.includeShorts);
    const known = Array.isArray(stored.knownFolderIds) && stored.knownFolderIds.length
      ? new Set(asIdArray(stored.knownFolderIds)) : null;
    for (const preset of presets) {
      const checked = new Set(preset.folderIds);
      if (known) {
        for (const folder of legacy.flat) {
          if (!known.has(folder.id) && folder.parentId && checked.has(folder.parentId)) {
            checked.add(folder.id);
          }
        }
      }
      preset.folderIds = [...checked];
    }
    return {
      ...legacy,
      presets,
      selectedPresetId: normalizeSelectedPresetId(stored.selectedPresetId, presets),
      checked: new Set(presets.flatMap(preset => preset.folderIds))
    };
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

  async function syncBookmarksInner(reason = "manual", overrides = null) {
    const stored = {
      ...await chrome.storage.local.get([
        "bookmarkSources", "targetFolderId", "targetFolderName",
        "targetFolderIds", "knownFolderIds", "queue", "channelIds",
        "presets", "selectedPresetId", "includeShorts"
      ]),
      // 対象フォルダ決定時は、設定の保存と同期結果の保存を1回にまとめる
      // （途中で失敗して選択だけ保存済みになる部分成功を避けるため）
      ...(overrides || {})
    };
    const tree = await chrome.bookmarks.getTree();
    const { flat, checked, presets, selectedPresetId } = resolvePresets(tree, stored);
    const sources = collectSources(tree, checked);
    const previousSources = (Array.isArray(stored.bookmarkSources)
      ? stored.bookmarkSources : [])
      .filter(src => src && typeof src === "object" && typeof src.url === "string");
    const previousUrls = new Set(previousSources.map(src => src.url));
    const currentUrls = new Set(sources.map(s => s.url));
    const added = sources.filter(s => !previousUrls.has(s.url));
    const removedCount = [...previousUrls].filter(url => !currentUrls.has(url)).length;

    const counts = {};
    for (const source of sources) {
      for (const category of source.categories || [source.category]) {
        counts[category] = (counts[category] || 0) + 1;
      }
    }
    const { folderName, rootCount, folderCount } = summarizeChecked(flat, checked);
    const presetSummaries = {};
    for (const preset of presets) {
      const presetChecked = new Set(preset.folderIds);
      const folderSummary = summarizeChecked(flat, presetChecked);
      const presetSources = sources.filter(source =>
        (source.categoryFolderIds || [source.categoryFolderId])
          .some(id => presetChecked.has(id)));
      presetSummaries[preset.id] = {
        ...folderSummary,
        folderFound: folderSummary.folderCount > 0,
        total: presetSources.length,
        youtubeTotal: presetSources.filter(source =>
          source.type !== "non_youtube" && source.type !== "invalid" &&
          source.type !== "youtube_other").length,
        webTotal: presetSources.filter(source => source.type === "non_youtube").length
      };
    }
    const summary = {
      folderFound: folderCount > 0,
      folderName,
      rootCount,
      folderCount,
      targetFolderIds: flat.filter(f => checked.has(f.id)).map(f => f.id),
      total: sources.length,
      youtubeTotal: sources.filter(s => s.type !== "non_youtube" && s.type !== "invalid" &&
        s.type !== "youtube_other").length,
      webTotal: sources.filter(s => s.type === "non_youtube").length,
      counts,
      presetSummaries,
      addedCount: added.length,
      addedTitles: added.slice(0, 20).map(s => s.title),
      removedCount,
      reason,
      lastSyncedAt: new Date().toISOString()
    };

    const toSave = {
      bookmarkSources: sources,
      bookmarkSync: summary,
      presets,
      selectedPresetId,
      // 旧版へ戻した場合にも対象が分かるよう、全プリセットの和集合を残す。
      targetFolderIds: [...checked],
      knownFolderIds: flat.map(f => f.id),
      includeShorts: presets.some(preset => preset.types.shorts)
    };
    const firstRoot = flat.find(f => checked.has(f.id) && (!f.parentId || !checked.has(f.parentId)));
    if (firstRoot) {
      toSave.targetFolderId = firstRoot.id;
      toSave.targetFolderName = firstRoot.title;
    } else {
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
    return { sources, summary, presets, selectedPresetId };
  }

  function syncBookmarks(reason = "manual") {
    return withSyncLock(() => withStorageWriteLock(() => syncBookmarksInner(reason)));
  }

  // ダイアログ表示用に、フォルダ木と指定プリセットの対象集合を返す
  async function getFolderSelection(presetId = "") {
    let stored = await chrome.storage.local.get([
      "presets", "selectedPresetId", "targetFolderIds", "knownFolderIds", "includeShorts"
    ]);
    if (!Array.isArray(stored.presets)) {
      await syncBookmarks("migrate-presets");
      stored = await chrome.storage.local.get([
        "presets", "selectedPresetId", "targetFolderIds", "knownFolderIds", "includeShorts"
      ]);
    }
    const presets = normalizePresets(
      stored.presets, asIdArray(stored.targetFolderIds), stored.includeShorts);
    const targetId = presetId || normalizeSelectedPresetId(stored.selectedPresetId, presets);
    const preset = presets.find(item => item.id === targetId);
    if (!preset) throw new Error("編集するプリセットが見つかりません");
    const tree = await chrome.bookmarks.getTree();
    const roots = folderTreeFromTree(tree);
    return {
      roots,
      checkedIds: [...preset.folderIds],
      presetId: preset.id,
      // ダイアログ表示中に作られた子フォルダを、決定後の同期で
      // 自動対象化できるよう、表示時点の既知フォルダを渡す
      knownFolderIds: flattenFolders(roots).map(folder => folder.id)
    };
  }

  function setTargetFolders(folderIds, presetId = "", knownFolderIds = null) {
    // 設定の書き込みと同期の間へ別同期が割り込まないよう、まとめて直列化する
    return withSyncLock(() => withStorageWriteLock(async () => {
      const stored = await chrome.storage.local.get([
        "presets", "selectedPresetId", "targetFolderIds", "knownFolderIds",
        "targetFolderId", "targetFolderName", "includeShorts"
      ]);
      const tree = await chrome.bookmarks.getTree();
      const resolved = resolvePresets(tree, stored);
      const targetId = presetId || resolved.selectedPresetId;
      const preset = resolved.presets.find(item => item.id === targetId);
      if (!preset) throw new Error("編集するプリセットが見つかりません");
      preset.folderIds = [...new Set(asIdArray(folderIds))];
      // 設定だけ先に保存せず、同期結果とまとめて1回で保存する。
      // 表示時点の既知集合を渡すと、表示中に作られた子フォルダは
      // 同期で親が対象の場合だけ自動で対象になる。
      return syncBookmarksInner("target-folders-changed", {
        presets: resolved.presets,
        selectedPresetId: resolved.selectedPresetId,
        knownFolderIds: Array.isArray(knownFolderIds)
          ? asIdArray(knownFolderIds)
          : resolved.flat.map(f => f.id)
      });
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
