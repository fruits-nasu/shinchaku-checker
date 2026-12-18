"use strict";
/* 英語版試作: UI文言の言語辞書。日本語原文 -> 英語。
   動的な文は下の PATTERNS（正規表現）で変換する。
   カードのタイトル・チャンネル名・フォルダ名などの利用者データは変換しない。 */
(() => {
  const KEY = "uiLanguage";
  let lang = "ja";
  try { lang = localStorage.getItem(KEY) === "en" ? "en" : "ja"; } catch {}
  // chrome.storage側にも保存し、記録形式は変えない（言語キー追加のみ）
  try {
    chrome?.storage?.local?.get?.(KEY, v => {
      const saved = v && v[KEY];
      if ((saved === "en" || saved === "ja") && saved !== lang) {
        lang = saved;
        try { localStorage.setItem(KEY, lang); } catch {}
        apply();
      }
    });
  } catch {}

  const DICT = {
    "新着チェッカー": "New Content Checker",
    "読み込み中…": "Loading…",
    "10件": "10", "30件": "30", "50件": "50",
    "10件ずつ": "10 at a time", "30件ずつ": "30 at a time", "50件ずつ": "50 at a time",
    "1回に確認する件数": "Items per batch",
    "新着チェック": "Check for new content",
    "チェック中…": "Checking…",
    "全てチェック": "Select all",
    "全て外す": "Deselect all",
    "表示中の全てにチェックを入れる": "Select everything shown",
    "表示中の全てのチェックを外す": "Deselect everything shown",
    "表示中のチェック操作": "Selection controls for shown items",
    "キーボードの H でも切り替えられます": "You can also press H",
    "UIを隠す": "Hide UI", "UIを表示": "Show UI",
    "ダークモード": "Dark mode", "ライトモード": "Light mode",
    "作業再開": "Skip and continue", "作業停止": "Stop",
    "対象フォルダのチャンネル・サイトの新着を未確認に並べます。チェックを残したものだけを開き、表示中の全件を確認済みにします。Shortsは設定で含めることもできます。":
      "New videos and articles from the channels and websites in your bookmark folders are displayed as unreviewed. Only items left checked will be opened, and all displayed items will be marked as reviewed. To include YouTube Shorts, turn on “Include YouTube Shorts” below.",
    "はじめに、対象フォルダを選んでください。": "First, choose a bookmark folder.",
    "チェックしたいYouTubeチャンネルやWebサイトのブックマークが入ったフォルダを選ぶと、新着チェックの対象になります。":
      "Choose a bookmarks folder containing the YouTube channels and websites you want to check.",
    "フォルダがまだない場合は、ブックマークにフォルダを作り、チャンネルの動画一覧ページやサイトをブックマークしてから「対象フォルダを選ぶ」で指定してください。初回の新着チェックでは、YouTubeは最新15件までの範囲で過去1ヶ月分、Webサイトは過去1ヶ月分の記事が未確認に入ります。":
      "If you don't have a folder yet, create one in your bookmarks and add the YouTube channel pages or websites you want to monitor. Then select it using “Choose bookmark folder”. Your first check adds videos and articles from the past month. For YouTube, this is limited to the 15 latest videos per channel.",
    "対象フォルダを選ぶ": "Choose bookmark folder",
    "対象フォルダ": "Bookmark folders",
    "登録チャンネルCSVを取り込む": "Import channel subscriptions (CSV)",
    "登録チャンネルの巡回を解除": "Stop monitoring channels",
    "フォルダはIDで追跡するので、名前を変更したり移動したりしても同期が続きます。":
      "Folders are tracked by ID, so sync continues even if you rename or move them.",
    "読み直す": "Refresh bookmarks",
    "過去の動画を追加": "Add older videos",
    "対象サイトへのアクセスを許可": "Allow site access",
    "Shortsも含める": "Include YouTube Shorts",
    "ブックマーク未同期": "Bookmarks not synced yet",
    "記録と表示": "Records & display",
    "記録を書き出す": "Export records",
    "記録を復元する": "Restore records",
    "直前のバッチを戻す": "Undo last batch",
    "開いたタブをグループ化する": "Group opened tabs",
    "未確認の検索・絞り込み": "Search and filter unreviewed items",
    "タイトル・チャンネル名で検索": "Search by title or channel name",
    "チャンネルで絞り込む": "Filter by channel",
    "全ての対象": "All sources",
    "クリア": "Clear",
    "「記録を書き出す」で保存したファイルから、未確認・確認済み・既知記録・対象フォルダ設定を復元します。":
      "Restore unreviewed items, reviewed items, known records, and bookmark-folder settings from an exported file.",
    "今の記録と統合する（確認済みを優先し、どちらかにある記録は残します）":
      "Merge with current records (reviewed items take priority; records on either side are kept)",
    "ファイルの記録で置き換える（今の記録は消えます）":
      "Replace with the file's records (current records will be deleted)",
    "キャンセル": "Cancel",
    "復元する": "Restore",
    "チェックしたフォルダが新着チェックの対象になります。親フォルダにチェックを入れると子フォルダにも入ります。チェックを外したフォルダは次回から対象外になります（すでにある未確認は残ります）。":
      "Selected folders are included in update checks. Selecting a parent folder also selects its subfolders. Unselected folders are excluded starting with the next check (existing unreviewed items remain).",
    "フォルダ名で絞り込む": "Filter by folder name",
    "決定": "OK",
    "選んだチャンネルの過去動画を未確認に追加します。公開日は概算です。Shortsは「Shortsも含める」設定によります。":
      "Add older videos from the selected channels as unreviewed. Publish dates are approximate. Whether YouTube Shorts are included depends on the “Include YouTube Shorts” setting.",
    "チャンネル名・分類で絞り込む": "Filter by channel or category",
    "期間": "Period",
    "過去1ヶ月": "Past month", "過去3ヶ月": "Past 3 months",
    "過去6ヶ月": "Past 6 months", "過去1年": "Past year",
    "全て": "All", "日付指定": "Choose date",
    "確認済みの動画も含める": "Include reviewed videos",
    "取得を止める": "Stop fetching",
    "取得して件数を確認": "Preview count",
    "未確認に追加": "Add as unreviewed",
    "未確認はありません": "No unreviewed items",
    "全ての対象": "All sources",
    "この動画を開く対象にする": "Select this video to open",
    "一覧": "List",
    "絞り込みに合う未確認はありません": "No unreviewed items match the filter",
    "検索条件を変えるか、「クリア」で絞り込みを解除してください。":
      "Change the search terms or use “Clear” to remove the filter.",
    "対象フォルダが選択されていません": "No folder selected",
    "「対象フォルダ」ボタンから、チェックしたいチャンネル・サイトのブックマークが入ったフォルダを選んでください。フォルダがまだない場合は、ブックマークにフォルダを作り、チャンネルの動画一覧ページやサイトをブックマークしてから指定してください。":
      "Use the “Bookmark folders” button to choose a bookmarks folder containing the channels or websites you want to check. If you don't have a folder yet, create one and add the YouTube channel pages or websites first.",
    "未確認の動画はありません": "No unreviewed videos",
    "「新着チェック」で最新の動画を取得できます。": "Use “Check for new content” to fetch the latest videos.",
    "直前のバッチを未確認に戻しました（開いたタブは閉じていません）":
      "Returned the last batch to unreviewed (opened tabs were not closed)",
    "記録を書き出しました": "Records exported",
    "復元できませんでした: 記録ファイルとして読めません": "Could not restore: not a readable records file",
    "不明": "Unknown",
    "旧形式のファイルのため、未確認と確認済みだけを復元します":
      "This is an old-format file, so only unreviewed and reviewed items will be restored",
    "他の作業が終わってから、もう一度「復元する」を押してください":
      "Wait for the current task to finish, then press “Restore” again.",
    "記録を置き換えて復元しました": "Records replaced and restored",
    "記録を統合して復元しました": "Records merged and restored",
    "登録チャンネルCSVとして読めませんでした（チャンネルIDが見つかりません）":
      "Could not read the channel subscriptions CSV (no channel IDs found)",
    "対象のブックマークがありません": "No bookmarks to check",
    "対象のWebサイトがありません。先にブックマークを同期してください":
      "No websites to check. Sync bookmarks first.",
    "Webサイトへのアクセスは許可されませんでした": "Access to websites was not allowed",
    "該当するフォルダがありません": "No matching folders",
    "該当するチャンネルがありません": "No matching channels",
    "開閉": "Expand/collapse",
    "チャンネルを選んでください": "Select a channel",
    "日付を指定してください": "Choose a date",
    "取得がタイムアウトしました": "Fetch timed out",
    "作業再開のため飛ばしました": "Skipped to move to the next item",
    "チャンネルIDを特定できませんでした": "Could not identify the channel ID",
    "RSSの解析に失敗しました": "Failed to parse RSS",
    "フィードの解析に失敗しました": "Failed to parse the feed",
    "フィードの形式ではありません": "Not a feed format",
    "作業を停止しました": "Stopped",
    "フィードが空でした": "The feed was empty",
    "フィードの取得に失敗しました（「対象サイトへのアクセスを許可」を押してから再チェックしてください）":
      "failed to fetch the feed (press “Allow site access”, then check again)",
    "最新記事が90日以上前のフィード": "Feeds whose latest article is over 90 days old",
    "応答が大きすぎます": "The response was too large",
    "動画一覧を取得できませんでした": "Could not fetch the video list",
    "作業を停止しています…": "Stopping…",
    "条件が変わったため、取得結果を破棄しました。もう一度「取得して件数を確認」を押してください":
      "Conditions changed, so the fetched result was discarded. Press “Preview count” again.",
    "取得を止めました。": "Stopped fetching. ",
    "（全て取得済み）": "(all fetched)",
    "登録チャンネル": "Monitored channels",
    "(無名フォルダ)": "(Unnamed folder)",
    "(直下)": "(Top level)",
    "対象フォルダをすべて外しました（すでにある未確認は残ります）":
      "Removed all bookmark folders (existing unreviewed items remain).",
  };

  const plural = (n, one, many) => `${n} ${Number(n) === 1 ? one : many}`;
  const PATTERNS = [
    [/^チェックした内容を開いて、この(\d+)件を確認済みにする$/, m => Number(m[1]) === 1 ? "Open checked items and mark this 1 as reviewed" : `Open checked items and mark these ${m[1]} as reviewed`],
    [/^未確認(\d+)件中(\d+)件$/, "$2 of $1 unreviewed"],
    [/^未確認(\d+)件$/, "$1 unreviewed"],
    [/^\(絞り込み中・残り(\d+)バッチ\)$/, m => `(filtered · ${plural(m[1], "batch", "batches")} left)`],
    [/^\(残り(\d+)バッチ\)$/, m => `(${plural(m[1], "batch", "batches")} left)`],
    [/^新着チェック済[：:]\s*(\d+)件を追加しました$/, m => `New content check complete: added ${plural(m[1], "item", "items")}`],
    [/^新着チェック済[：:]\s*(.+)$/, "New content check complete: $1"],
    [/^(\d+)件を追加しました$/, m => `Added ${plural(m[1], "item", "items")}`],
    [/^登録チャンネル (\d+)件$/, "Monitored channels: $1"],
    [/^登録チャンネル(\d+)件$/, "Monitored channels: $1"],
    [/^ブックマーク同期に失敗しました: (.+)$/, "Bookmark sync failed: $1"],
    [/^読み込みに失敗しました: (.+)（ページを再読み込みしてください）$/, "Failed to load: $1 (reload the page)"],
    [/^読み込みに失敗しました: (.+)$/, "Failed to load: $1"],
    [/^タブを開けませんでした（(.+)）: (.+)$/, "Could not open tab ($1): $2"],
    [/^タブをグループ化できませんでした: (.+)$/, "Could not group tabs: $1"],
    [/^保存に失敗しました: (.+)（タブ(\d+)件は開き済みです。再実行すると重複するので注意してください）$/, m => `Failed to save: ${m[1]} (${plural(m[2], "tab is", "tabs are")} already open; running again will duplicate ${Number(m[2]) === 1 ? "it" : "them"})`],
    [/^(\d+)件を開きました。この(\d+)件を確認済みにしました$/, m => `Opened ${plural(m[1], "item", "items")} and marked ${Number(m[2]) === 1 ? "this 1" : `these ${m[2]}`} as reviewed`],
    [/^／失敗(\d+)件: (.+)$/, " / $1 failed: $2"],
    [/^／失敗: (.+)$/, " / Failed: $1"],
    [/^直前のバッチを戻せませんでした: (.+)$/, "Could not undo the last batch: $1"],
    [/^復元できませんでした: (.+)$/, "Could not restore: $1"],
    [/^書き出し日時: (.+)$/, "Exported: $1"],
    [/^未確認 (\d+)件／確認済み (\d+)件／既知記録 (\d+)件／対象フォルダ (\d+)件／登録チャンネル (\d+)件$/,
      m => `Unreviewed ${m[1]} / Reviewed ${m[2]} / Known ${m[3]} / ${plural(m[4], "Bookmark folder", "Bookmark folders")} / ${plural(m[5], "Monitored channel", "Monitored channels")}`],
    [/^見つからなかった対象フォルダが(\d+)件あります（その分は復元されません）$/,
      m => `${plural(m[1], "bookmark folder was", "bookmark folders were")} not found (${Number(m[1]) === 1 ? "it" : "those"} will not be restored)`],
    [/^設定を保存できませんでした: (.+)$/, "Could not save settings: $1"],
    [/^選択状態を保存できませんでした: (.+)$/, "Could not save the selection: $1"],
    [/^アクセス許可は完了しましたが、記録を保存できませんでした: (.+)$/,
      "Access was allowed, but the records could not be saved: $1"],
    [/^(.+): 最新記事が90日以上前のフィードです（最新記事は(\d+)年(\d+)月(\d+)日）$/,
      "$1: the feed’s latest article is over 90 days old (latest article: $2-$3-$4)"],
    [/^登録チャンネルを取り込みました: (\d+)件（新規(\d+)件・除外(\d+)件）。次回の新着チェックから対象になります$/,
      "Imported monitored channels: $1 (new $2, removed $3). They will be included from the next check"],
    [/^登録チャンネル(\d+)件の巡回を解除しますか？\n次回の新着チェックから対象外になります。すでにある未確認は残ります。$/,
      m => `Stop monitoring ${plural(m[1], "channel", "channels")}?\n${Number(m[1]) === 1 ? "It" : "They"} will be excluded starting with the next check. Existing unreviewed items remain.`],
    [/^登録チャンネルの巡回を解除できませんでした: (.+)$/, "Could not stop monitoring channels: $1"],
    [/^登録チャンネル(\d+)件の巡回を解除しました$/, m => `Stopped monitoring ${plural(m[1], "channel", "channels")}`],
    [/^登録チャンネルCSVを取り込めませんでした: (.+)$/, "Could not import the channel subscriptions CSV: $1"],
    [/^記録を書き出せませんでした: (.+)$/, "Could not export records: $1"],
    [/^対象フォルダは未選択です。登録チャンネル(\d+)件が新着チェックの対象です$/,
      m => `No folder selected. ${plural(m[1], "monitored channel", "monitored channels")} will be checked.`],
    [/^対象フォルダが選択されていません。「対象フォルダ」ボタンから選んでください$/,
      "No folder selected. Choose one with the “Bookmark folders” button."],
    [/^対象「(.+)」同期済み: YouTube (\d+)件・Web (\d+)件$/, "Folder “$1” synced: YouTube $2, Web $3"],
    [/^／追加 (\d+)件$/, " / Added $1"],
    [/^／削除 (\d+)件$/, " / Removed $1"],
    [/^対象: (.+)$/, "Folder: $1"],
    [/^(.+): Webサイトへのアクセスが未許可です（「対象サイトへのアクセスを許可」を押してください）$/,
      "$1: website access is not allowed (press “Allow site access”)"],
    [/^(.+): アクセス許可を確認できませんでした（(.+)）$/, "$1: could not confirm access permission ($2)"],
    [/^Webサイトの新着チェック中… (\d+) \/ (\d+) サイト$/, m => `Checking websites for new content… ${m[1]} / ${plural(m[2], "site", "sites")}`],
    [/^／取得に失敗した対象が(\d+)件あります（次回チェックで再取得します）$/,
      m => ` / ${plural(m[1], "source", "sources")} failed to fetch (will retry on the next check)`],
    [/^取得失敗の詳細: (.+)$/, "Fetch failure details: $1"],
    [/^、ほか(\d+)件$/, ", and $1 more"],
    [/^チャンネルIDを確認中…（(\d+)件）$/, "Confirming channel IDs… ($1)"],
    [/^新着チェック中… (\d+) \/ (\d+) チャンネル$/, m => `Checking for new content… ${m[1]} / ${plural(m[2], "channel", "channels")}`],
    [/^動画の長さを取得中… (\d+) \/ (\d+)件$/, "Fetching video lengths… $1 / $2"],
    [/^新着チェック済: (\d+)件追加$/, "New content check complete: added $1"],
    [/^作業を停止しました: (\d+)件追加$/, "Stopped: added $1"],
    [/^新着チェックに失敗しました: (.+)$/, "New content check failed: $1"],
    [/^対象フォルダを開けませんでした: (.+)$/, "Could not open bookmark folders: $1"],
    [/^対象フォルダを決定できませんでした: (.+)$/, "Could not save bookmark folders: $1"],
    [/^対象フォルダを変更しました（(.+)／YouTube (\d+)件・Web (\d+)件）$/,
      "Bookmark folders changed ($1 / YouTube $2, Web $3)"],
    [/^ブックマークを同期しました（YouTube (\d+)件）$/, "Bookmarks synced (YouTube $1)"],
    [/^アクセス許可を要求できませんでした: (.+)$/, "Could not request access permission: $1"],
    [/^アクセス許可しました（(\d+)サイト）$/, m => `Access allowed (${plural(m[1], "site", "sites")})`],
    [/^RSSフィードが見つかりませんでした（(.+)）$/, "RSS feed not found ($1)"],
    [/^RSSフィードが見つかりませんでした$/, "RSS feed not found"],
    [/^（(.+)頃まで取得済み）$/, "(fetched back to about $1)"],
    [/^取得中… (.+)（(\d+) \/ (\d+) チャンネル）$/, m => `Fetching… ${m[1]} (${m[2]} / ${plural(m[3], "channel", "channels")})`],
    [/^取得中… (.+)（(\d+) \/ (\d+) チャンネル、(\d+)件）$/, m => `Fetching… ${m[1]} (${m[2]} / ${plural(m[3], "channel", "channels")}, ${plural(m[4], "item", "items")})`],
    [/^取得 (\d+)件のうち、未確認に追加できるのは (\d+)件$/, "Of $1 fetched, $2 can be added as unreviewed"],
    [/^（うち確認済みから戻す (\d+)件）$/, " (including $1 returned from reviewed)"],
    [/^／エラー (\d+)件（(.+)）$/, m => ` / ${plural(m[1], "error", "errors")} (${m[2]})`],
    [/^(\d+)件を追加します。動画の長さの取得に数分かかる場合があります。続けますか？$/,
      m => `Add ${plural(m[1], "item", "items")}? Fetching video lengths may take a few minutes. Continue?`],
    [/^追加できませんでした: (.+)$/, "Could not add: $1"],
    [/^過去の動画を (\d+)件、未確認に追加しました$/, m => `Added ${plural(m[1], "older video", "older videos")} as unreviewed`],
    [/^過去の動画を追加を開けませんでした: (.+)$/, "Could not open “Add older videos”: $1"],
    [/^(.+) ほか(\d+)フォルダ$/, m => `${m[1]} and ${plural(m[2], "more folder", "more folders")}`],
    [/^YouTube確認 (.+)$/, "YouTube check $1"],
  ];

  const FRAGMENT_PATTERNS = [
    [/フィードの最新記事は(\d+)年(\d+)月(\d+)日です/g,
      (m, y, mo, d) => `latest article is ${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`],
  ];

  function translateText(text) {
    if (lang !== "en" || !text) return text;
    const trimmed = text.trim();
    if (!trimmed) return text;
    let out = DICT[trimmed];
    if (!out) {
      for (const [re, rep] of PATTERNS) {
        const m = trimmed.match(re);
        if (m) { out = typeof rep === "function" ? rep(m) : trimmed.replace(re, rep); break; }
      }
    }
    if (!out) {
      // 文中に混ざる既知の断片だけ置換する（利用者データは対象外の場所でのみ使う）
      out = trimmed;
      for (const [re, rep] of FRAGMENT_PATTERNS) out = out.replace(re, rep);
      for (const [ja, en] of Object.entries(DICT)) {
        if (ja.length >= 4 && out.includes(ja)) out = out.split(ja).join(en);
      }
      if (out === trimmed) return text;
    }
    const lead = text.match(/^\s*/)[0];
    const tail = text.match(/\s*$/)[0];
    return lead + out + tail;
  }

  // 利用者データ（タイトル・チャンネル名・フォルダ名）は変換しない。
  // 過去の動画を追加の行は、チャンネル名だけを除外し「○○頃まで取得済み」等の注記は変換する。
  const SKIP_SELECTOR = ".title,.channel-name,.folder-name,.backfill-channel-name,#toggleLanguage";
  function isSkipped(node) {
    const el = node.nodeType === 1 ? node : node.parentElement;
    return !el || el.closest(SKIP_SELECTOR) || el.closest("script,style");
  }
  function translateTree(root) {
    if (lang !== "en" || !root) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const node of nodes) {
      if (isSkipped(node)) continue;
      const next = translateText(node.nodeValue);
      if (next !== node.nodeValue) node.nodeValue = next;
    }
    const els = root.querySelectorAll ? root.querySelectorAll("[placeholder],[title],[aria-label]") : [];
    for (const el of els) {
      if (isSkipped(el)) continue;
      for (const attr of ["placeholder", "title", "aria-label"]) {
        const v = el.getAttribute(attr);
        if (v) el.setAttribute(attr, translateText(v));
      }
    }
    document.title = translateText(document.title);
  }

  let observer = null;
  function apply() {
    document.documentElement.lang = lang;
    document.body?.classList.toggle("lang-en", lang === "en");
    const btn = document.getElementById("toggleLanguage");
    if (btn) btn.textContent = lang === "en" ? "日本語" : "English";
    if (lang === "en") {
      translateTree(document.body);
      if (!observer) {
        observer = new MutationObserver(mutations => {
          observer.disconnect();
          for (const m of mutations) {
            if (m.type === "characterData") {
              if (!isSkipped(m.target)) {
                const next = translateText(m.target.nodeValue);
                if (next !== m.target.nodeValue) m.target.nodeValue = next;
              }
            } else {
              for (const n of m.addedNodes) {
                if (n.nodeType === 1) translateTree(n);
                else if (n.nodeType === 3 && !isSkipped(n)) {
                  const next = translateText(n.nodeValue);
                  if (next !== n.nodeValue) n.nodeValue = next;
                }
              }
              if (m.type === "attributes" && !isSkipped(m.target)) {
                const v = m.target.getAttribute(m.attributeName);
                if (v) m.target.setAttribute(m.attributeName, translateText(v));
              }
            }
          }
          observer.observe(document.body, {
            childList: true, subtree: true, characterData: true,
            attributes: true, attributeFilter: ["placeholder", "title", "aria-label"],
          });
        });
        observer.observe(document.body, {
          childList: true, subtree: true, characterData: true,
          attributes: true, attributeFilter: ["placeholder", "title", "aria-label"],
        });
      }
    }
  }

  function setLanguage(next) {
    lang = next === "en" ? "en" : "ja";
    try { localStorage.setItem(KEY, lang); } catch {}
    try { chrome?.storage?.local?.set?.({ [KEY]: lang }); } catch {}
    if (lang === "ja") { location.reload(); return; }
    apply();
  }

  window.I18N = {
    get lang() { return lang; },
    locale: () => (lang === "en" ? "en-US" : "ja-JP"),
    t: translateText,
    setLanguage,
    apply,
    formatCardDate(iso) {
      const s = String(iso || "").slice(0, 10);
      if (lang !== "en") return s.replaceAll("-", "/");
      const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      return m ? `${m[2]}/${m[3]}/${m[1]}` : s;
    },
    _dict: DICT, _patterns: PATTERNS,
  };

  document.addEventListener("DOMContentLoaded", () => {
    const btn = document.getElementById("toggleLanguage");
    if (btn) btn.addEventListener("click", () => setLanguage(lang === "en" ? "ja" : "en"));
    apply();
  });
})();
