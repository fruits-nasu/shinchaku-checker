"use strict";
/* 英語版試作: UI文言の言語辞書。日本語原文 -> 英語。
   動的な文は下の PATTERNS（正規表現）で変換する。
   カードのタイトル・チャンネル名・フォルダ名などの利用者データは変換しない。 */
(() => {
  const KEY = "uiLanguage";
  let lang = "ja";
  // 作業中（app.jsからsetBusyStateで通知）は言語切替を遅延する。
  // 日本語へ戻す再読み込みが作業途中で走り、未保存の記録を失わないようにする。
  let busy = false;
  let pendingLang = null;
  let pendingTimer = null;
  function applyLanguage(next) {
    lang = next === "en" ? "en" : "ja";
    translateCache.clear();
    if (lang === "ja") { location.reload(); return; }
    apply();
  }
  function requestLanguage(next) {
    const target = next === "en" ? "en" : "ja";
    if (target === lang) { pendingLang = null; return; }
    if (busy) { pendingLang = target; return; }
    applyLanguage(target);
  }
  function setBusyState(nextBusy) {
    busy = Boolean(nextBusy);
    const btn = document.getElementById("toggleLanguage");
    if (btn) btn.disabled = busy;
    if (busy || !pendingLang || pendingTimer) return;
    // 作業完了直後の後処理（保存・ダイアログ表示等）を邪げないよう一拍置く
    pendingTimer = setTimeout(() => {
      pendingTimer = null;
      if (busy || !pendingLang) return;
      const target = pendingLang;
      pendingLang = null;
      if (target !== lang) applyLanguage(target);
    }, 0);
  }
  try { lang = localStorage.getItem(KEY) === "en" ? "en" : "ja"; } catch {}
  // chrome.storage側にも保存し、記録形式は変えない（言語キー追加のみ）
  try {
    chrome?.storage?.local?.get?.(KEY, v => {
      const saved = v && v[KEY];
      if ((saved === "en" || saved === "ja") && saved !== lang) {
        try { localStorage.setItem(KEY, saved); } catch {}
        requestLanguage(saved);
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
    "対象フォルダのチャンネル・サイトの新着を未確認に並べます。チェックを残したものだけを開き、表示中の全件を確認済みにします。ショート動画は設定で含めることもできます。":
      "New videos and articles from the channels and websites in your bookmark folders are displayed as unreviewed. Only items left checked will be opened, and all displayed items will be marked as reviewed. To include YouTube Shorts, turn on “Include YouTube Shorts” below.",
    "はじめに、対象フォルダを選んでください。": "First, choose a bookmark folder.",
    "チェックしたいYouTubeチャンネルやWebサイトのブックマークが入ったフォルダを選ぶと、新着チェックの対象になります。":
      "Choose a bookmark folder containing the YouTube channels and websites you want to check.",
    "フォルダがまだない場合は、ブックマークにフォルダを作り、チャンネルの動画一覧ページやサイトをブックマークしてから「対象フォルダを選ぶ」で指定してください。初回の新着チェックでは、YouTubeは最新15件までの範囲で過去1ヶ月分、Webサイトは過去1ヶ月分の記事が未確認に入ります。":
      "If you don’t have a folder yet, create one in your bookmarks and add the YouTube channel pages or websites you want to monitor. Then select it using “Choose bookmark folder”. Your first check adds videos and articles from the past month. For YouTube, this is limited to the 15 latest videos per channel.",
    "対象フォルダを選ぶ": "Choose bookmark folder",
    "対象フォルダ": "Bookmark folders",
    "登録チャンネルCSVを取り込む": "Import channel subscriptions (CSV)",
    "登録チャンネルの巡回を解除": "Stop monitoring channels",
    "フォルダはIDで追跡するので、名前を変更したり移動したりしても同期が続きます。":
      "Folders are tracked by ID, so sync continues even if you rename or move them.",
    "読み直す": "Refresh bookmarks",
    "過去の動画を追加": "Add older videos",
    "対象サイトへのアクセスを許可": "Allow site access",
    "フィードURLを指定": "Specify feed URLs",
    "自動発見できないWebサイトだけ、RSS/AtomフィードのURLを直接指定できます。入力したURLが自動発見より優先され、空欄にすると指定が解除されます。別ドメインのフィードは、保存後に「対象サイトへのアクセスを許可」で許可してください。":
      "For websites whose feed cannot be found automatically, enter the RSS/Atom feed URL directly. A specified URL takes priority over automatic discovery, and clearing it removes the specification. For a feed on another domain, save it, then allow access with “Allow site access”.",
    "保存": "Save",
    "アクセス許可が必要です": "Access permission needed",
    "次のサイトは、アクセス許可がないため取得できませんでした。「許可する」を押すとChromeの確認が出ます。許可すると新着チェックをもう一度実行します。":
      "The following sites could not be fetched because access has not been allowed. Press “Allow” to see Chrome’s confirmation. After you allow access, the check will run again.",
    "許可する": "Allow",
    "後で": "Later",
    "対象フォルダ内にWebサイトがありません。": "There are no websites in the bookmark folders.",
    "対象フォルダへWebサイトのブックマークを入れてから、もう一度開いてください。":
      "Add website bookmarks to a bookmark folder, then open this again.",
    "URLの形式が正しくありません": "The URL format is not valid",
    "http:// または https:// で始まるURLを入力してください": "Enter a URL starting with http:// or https://",
    "ユーザー名・パスワード入りのURLは指定できません": "URLs containing a username or password cannot be specified",
    "手動指定フィードが空でした": "The specified feed was empty",
    "手動指定フィードの取得に失敗しました（「対象サイトへのアクセスを許可」を押してから再チェックしてください）":
      "Failed to fetch the specified feed (press “Allow site access”, then check again)",
    "ショート動画も含める": "Include YouTube Shorts",
    "ショート": "Shorts",
    "ブックマーク未同期": "Bookmarks not synced yet",
    "記録と表示": "Records & display",
    "記録を書き出す": "Export records",
    "記録を復元する": "Restore records",
    "直前のバッチを戻す": "Undo last batch",
    "アプリの更新を確認": "Check for app updates",
    "確認中…": "Checking…",
    "新しいバージョンがあります。": "A new version is available.",
    "新しいバージョンがありますが、想定したZIPファイルが見つかりませんでした。リリースページで確認してください。":
      "A new version is available, but the expected ZIP file was not found. Please check the release page.",
    "最新バージョンです。": "You’re using the latest version.",
    "手元のバージョンの方が新しいため、更新はありません。":
      "Your version is newer than the latest release, so no update is available.",
    "現在のバージョン": "Current version",
    "新しいバージョン": "New version",
    "最新バージョン": "Latest version",
    "更新内容はリリースページで確認してください。":
      "See the release page for what’s new.",
    "更新の手順": "How to update",
    "ダウンロードしたZIPを展開します。": "Extract the downloaded ZIP.",
    "現在使っている拡張機能フォルダへ上書きします。":
      "Overwrite the extension folder you are currently using.",
    "chrome://extensions で再読み込みします。":
      "Reload the extension in chrome://extensions.",
    "フォルダを削除したり、別フォルダとして読み直したりしないでください。拡張機能IDが変わり、記録が引き継がれない場合があります。":
      "Don’t delete the folder or load it again as a different folder. The extension ID would change, and your records might not carry over.",
    "ボタンを押したときだけGitHubへ問い合わせます。ブックマークや記録は送りません。":
      "GitHub is contacted only when you press this button. Your bookmarks and records are not sent.",
    "更新をダウンロード": "Download update",
    "リリースページを開く": "Open release page",
    "閉じる": "Close",
    "更新確認がタイムアウトしました。通信環境を確認して、もう一度お試しください。":
      "The update check timed out. Check your connection and try again.",
    "GitHubへ接続できませんでした。通信環境を確認して、もう一度お試しください。":
      "Could not connect to GitHub. Check your connection and try again.",
    "GitHubの利用制限に達したため、更新を確認できませんでした。しばらく待ってからもう一度お試しください。":
      "GitHub’s rate limit was reached, so the update could not be checked. Wait a while and try again.",
    "GitHubで最新リリースが見つかりませんでした。":
      "The latest release was not found on GitHub.",
    "GitHubから想定外の応答が返ったため、更新を確認できませんでした。":
      "GitHub returned an unexpected response, so the update could not be checked.",
    "開いたタブをグループ化する": "Group opened tabs",
    "保留期間": "Hold for",
    "次の新着チェックまで": "Until next check",
    "24時間": "24 hours",
    "3日": "3 days",
    "1週間": "1 week",
    "無期限": "No time limit",
    "保留": "Hold",
    "解除": "Release",
    "保留する": "Hold this item",
    "保留を解除する": "Release this held item",
    "次のチェックまで": "Until next check",
    "保留中は開けません": "Held items can’t be opened",
    "保留を解除しました": "Released the held item",
    "絞り込みに合う保留はありません": "No held items match the filter",
    "保留中の未確認はありません": "No held unreviewed items",
    "カードの「保留」を押すと、ここに集まります。": "Items you hold with the “Hold” button on a card will collect here.",
    "未確認の検索・絞り込み": "Search and filter unreviewed items",
    "タイトル・チャンネル名・サイト名で検索": "Search by title, channel, or site name",
    "チャンネルで絞り込む": "Filter by channel",
    "全ての対象": "All sources",
    "クリア": "Clear",
    "種別で絞り込む": "Filter by type",
    "Web記事": "Web articles",
    "YouTube動画とWeb記事の両方を表示": "Show both YouTube videos and web articles",
    "YouTube動画だけを表示": "Show YouTube videos only",
    "Web記事だけを表示": "Show web articles only",
    "表示密度": "Display density",
    "表示密度（Dキーで切り替え）": "Display density (press D to switch)",
    "標準": "Standard",
    "コンパクト": "Compact",
    "リスト": "List",
    "標準表示": "Standard view",
    "コンパクト表示": "Compact view",
    "リスト表示": "List view",
    "保留中のYouTube動画はありません": "No held YouTube videos",
    "保留中のWeb記事はありません": "No held web articles",
    "未確認のYouTube動画はありません": "No unreviewed YouTube videos",
    "未確認のWeb記事はありません": "No unreviewed web articles",
    "「クリア」で種別の絞り込みを解除できます。": "Use “Clear” to remove the type filter.",
    "「記録を書き出す」で保存したファイルから、未確認・確認済み・既知記録・対象フォルダ設定を復元します。":
      "Restore unreviewed items, reviewed items, known records, and bookmark-folder settings from an exported file.",
    "今の記録と統合する（確認済みを優先し、どちらかにある記録は残します）":
      "Merge with current records (reviewed items take priority; records on either side are kept)",
    "ファイルの記録で置き換える（今の記録は消えます）":
      "Replace with the file’s records (current records will be deleted)",
    "キャンセル": "Cancel",
    "復元する": "Restore",
    "チェックしたフォルダが新着チェックの対象になります。親フォルダにチェックを入れると子フォルダにも入ります。チェックを外したフォルダは次回から対象外になります（すでにある未確認は残ります）。":
      "Selected folders are included in checks for new content. Selecting a parent folder also selects its subfolders. Unselected folders are excluded starting with the next check (existing unreviewed items remain).",
    "フォルダ名で絞り込む": "Filter by folder name",
    "決定": "OK",
    "選んだチャンネルの過去動画を未確認に追加します。公開日は概算です。ショート動画は「ショート動画も含める」設定によります。":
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
    "この項目を開く対象にする": "Select this item to open",
    "一覧": "List",
    "絞り込みに合う未確認はありません": "No unreviewed items match the filter",
    "検索条件を変えるか、「クリア」で絞り込みを解除してください。":
      "Change the search terms or use “Clear” to remove the filter.",
    "対象フォルダが選択されていません": "No bookmark folder selected",
    "「対象フォルダ」ボタンから、チェックしたいチャンネル・サイトのブックマークが入ったフォルダを選んでください。フォルダがまだない場合は、ブックマークにフォルダを作り、チャンネルの動画一覧ページやサイトをブックマークしてから指定してください。":
      "Use the “Bookmark folders” button to choose a bookmark folder containing the channels or websites you want to check. If you don’t have a folder yet, create one and add the YouTube channel pages or websites first.",
    "未確認の項目はありません": "No unreviewed items",
    "「新着チェック」で最新の動画・記事を取得できます。": "Use “Check for new content” to fetch the latest videos and articles.",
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
      "Failed to fetch the feed (press “Allow site access”, then check again)",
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
    "一覧ページを開く": "Open list page",
    "別のタブでフィードURLが変更されました。入力内容を確認して、もう一度「保存」を押すとこの入力で上書きします":
      "Feed URLs were changed in another tab. Check your input, then press “Save” again to overwrite with this input.",
    "復元できませんでした: ファイルが大きすぎます":
      "Could not restore: the file is too large",
    "記録は復元しましたが、読み込みに失敗しました（ページを再読み込みしてください）":
      "Records were restored, but loading failed (reload the page)",
    "手動指定フィードの取得に失敗しました（リダイレクト先など、別のサイトへのアクセス許可が必要な可能性があります。「対象サイトへのアクセスを許可」を押すか、手動指定のURLを見直してください）":
      "Failed to fetch the specified feed (access to another site, such as a redirect destination, may need to be allowed. Press “Allow site access” or review the specified URL)",
    "フィードの取得に失敗しました（リダイレクト先など、別のサイトへのアクセス許可が必要な可能性があります。「対象サイトへのアクセスを許可」を押すか、「フィードURLを指定」でフィードURLを直接指定してください）":
      "Failed to fetch the feed (access to another site, such as a redirect destination, may need to be allowed. Press “Allow site access” or specify the feed URL directly with “Specify feed URLs”)",
    "フィードURLの指定を解除しました": "Feed URL specifications cleared",
    "フィードURLは指定されていません": "No feed URLs are specified",
    "取得失敗の詳細": "Fetch failure details",
    "最新記事が90日以上前のフィードです": "The feed’s latest article is over 90 days old",
  };

  const plural = (n, one, many) => `${n} ${Number(n) === 1 ? one : many}`;

  const pad2 = n => String(n).padStart(2, "0");
  const isoDate = (y, m, d) => `${y}-${pad2(m)}-${pad2(d)}`;
  // 日時接尾辞を英語表示では YYYY-MM-DD HH:mm:ss にそろえる。
  // 日本語表示で生成された日時と言語切替後に残った日時も変換する。
  function normalizeDateTimeText(text) {
    const value = String(text || "").trim();
    let m = value.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (m) return `${isoDate(m[1], m[2], m[3])} ${pad2(m[4])}:${m[5]}:${m[6] || "00"}`;
    m = value.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP]M)?$/i);
    if (m) {
      let hour = Number(m[4]);
      if (m[7]) {
        const pm = m[7].toUpperCase() === "PM";
        if (pm && hour < 12) hour += 12;
        if (!pm && hour === 12) hour = 0;
      }
      return `${isoDate(m[3], m[1], m[2])} ${pad2(hour)}:${m[5]}:${m[6] || "00"}`;
    }
    m = value.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/);
    if (m) return isoDate(m[1], m[2], m[3]);
    m = value.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (m) return isoDate(m[3], m[1], m[2]);
    return value;
  }
  // フォルダ要約（利用者名＋「ほかNフォルダ」・合成ラベル）だけを訳し、名前は残す
  function translateFolderSummary(name) {
    let out = String(name || "");
    out = out.split("(無名フォルダ)").join("(Unnamed folder)");
    out = out.split("(直下)").join("(Top level)");
    out = out.replace(/\s*ほか(\d+)フォルダ$/,
      (m, n) => ` and ${plural(n, "more folder", "more folders")}`);
    return out;
  }
  // 「、」区切りの失敗一覧を1件ずつ訳す。括弧内の「、」では切らず、
  // 次の項目らしい形（名前: 理由）が続く場合だけ区切りとみなす。
  function splitListItems(text) {
    const items = [];
    let current = "";
    let depth = 0;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === "（" || ch === "(") depth++;
      if (ch === "）" || ch === ")") depth = Math.max(0, depth - 1);
      if (ch === "、" && depth === 0) {
        const rest = text.slice(i + 1);
        if (/^ほか\d+件$/.test(rest) || /^[^:：]+: /.test(rest) ||
            /^タブ(?:を|が)/.test(rest)) {
          items.push(current);
          current = "";
          continue;
        }
      }
      current += ch;
    }
    if (current) items.push(current);
    return items;
  }
  function translateListItems(text) {
    let body = String(text || "");
    let more = null;
    const m = body.match(/、ほか(\d+)件$/);
    if (m) { more = m[1]; body = body.slice(0, m.index); }
    const translated = splitListItems(body).map(item => translateKnownMessage(item));
    return translated.join("; ") + (more ? `, and ${more} more` : "");
  }
  // 既知のエラー文だけを訳し、サイト名・チャンネル名・タイトルは残す
  function translateKnownMessage(text) {
    const value = String(text || "");
    const whole = translateTextInner(value, false);
    if (whole !== value) return whole;
    // 「名前: 理由」形は、理由側が既知の場合だけ訳す
    const titled = value.match(/^(.+?): (.+)$/s);
    if (titled) {
      const reason = translateKnownMessage(titled[2]);
      if (reason !== titled[2]) return `${titled[1]}: ${reason}`;
    }
    return value;
  }
  // 複合文（接尾辞・一覧・日時を含むもの）を構造ごとに訳す
  function translateComposite(text) {
    let m = text.match(/^(新着チェック済|作業を停止しました)(?:[：:]\s*)?(?:(\d+)件を追加しました|(\d+)件追加)(?:／取得に失敗した対象が(\d+)件あります（次回チェックで再取得します）)?$/);
    if (m) {
      const head = m[1] === "作業を停止しました" ? "Stopped" : "New content check complete";
      const added = m[2] || m[3];
      return `${head}: added ${plural(added, "item", "items")}` +
        (m[4] ? ` / ${plural(m[4], "source", "sources")} failed to fetch (will retry on the next check)` : "");
    }
    m = text.match(/^対象「(.+)」同期済み: YouTube (\d+)件・Web (\d+)件(?:／追加 (\d+)件)?(?:／削除 (\d+)件)?(?:／(.+))?$/);
    if (m) {
      return `Bookmarks synced for “${translateFolderSummary(m[1])}”: YouTube ${m[2]}, Web ${m[3]}` +
        (m[4] ? ` / Added ${m[4]}` : "") + (m[5] ? ` / Removed ${m[5]}` : "") +
        (m[6] ? ` / ${normalizeDateTimeText(m[6])}` : "");
    }
    m = text.match(/^取得失敗の詳細: (.+)$/s);
    if (m) return `Fetch failure details: ${translateListItems(m[1])}`;
    m = text.match(/^最新記事が90日以上前のフィード: (.+)$/s);
    if (m) return `Feeds whose latest article is over 90 days old: ${translateListItems(m[1])}`;
    m = text.match(/^(\d+)件を開きました。この(\d+)件を確認済みにしました(?:／失敗(\d+)件: (.+))?$/s);
    if (m) {
      return `Opened ${plural(m[1], "item", "items")} and marked ` +
        `${Number(m[2]) === 1 ? "this 1 item" : `these ${m[2]} items`} as reviewed` +
        (m[3] ? ` / ${m[3]} failed: ${translateListItems(m[4])}` : "");
    }
    m = text.match(/^保存に失敗しました: (.+?)（タブ(\d+)件は開き済みです。再実行すると重複するので注意してください）(?:／失敗: (.+))?$/s);
    if (m) {
      return `Failed to save: ${m[1]} (${plural(m[2], "tab is", "tabs are")} already open; ` +
        `running again will duplicate ${Number(m[2]) === 1 ? "it" : "them"})` +
        (m[3] ? ` / Failed: ${translateListItems(m[3])}` : "");
    }
    m = text.match(/^(取得を止めました。)?取得 (\d+)件のうち、未確認に追加できるのは (\d+)件(?:（うち確認済みから戻す (\d+)件）)?(?:／エラー (\d+)件（(.+)）)?$/s);
    if (m) {
      return (m[1] ? "Stopped fetching. " : "") +
        `Of ${plural(m[2], "fetched item", "fetched items")}, ${m[3]} can be added as unreviewed` +
        (m[4] ? ` (including ${plural(m[4], "item", "items")} returned from reviewed)` : "") +
        (m[5] ? ` / ${plural(m[5], "error", "errors")} (${translateListItems(m[6])})` : "");
    }
    return null;
  }
  const PATTERNS = [
    [/^GitHubへの問い合わせに失敗しました（HTTP (\d+)）。$/, "The request to GitHub failed (HTTP $1)."],
    [/^チェックした内容を開いて、この(\d+)件を確認済みにする$/, m => Number(m[1]) === 1 ? "Open checked items and mark this 1 item as reviewed" : `Open checked items and mark these ${m[1]} items as reviewed`],
    [/^未確認(\d+)件中(\d+)件$/, "$2 of $1 unreviewed"],
    [/^未確認(\d+)件$/, "$1 unreviewed"],
    [/^保留中(\d+)件中(\d+)件$/, "$2 of $1 held"],
    [/^保留中(\d+)件$/, "$1 held"],
    [/^保留中 (\d+)件$/, m => `Held items ${m[1]}`],
    [/^保留（次の新着チェックまで）$/, "Hold (until next check)"],
    [/^保留（24時間）$/, "Hold (24 hours)"],
    [/^保留（3日）$/, "Hold (3 days)"],
    [/^保留（1週間）$/, "Hold (1 week)"],
    [/^保留（無期限）$/, "Hold (no time limit)"],
    [/^保留しました（次の新着チェックまで）$/, "Held until the next check"],
    [/^保留しました（24時間）$/, "Held for 24 hours"],
    [/^保留しました（3日）$/, "Held for 3 days"],
    [/^保留しました（1週間）$/, "Held for 1 week"],
    [/^保留しました（無期限）$/, "Held with no time limit"],
    [/^保留を保存できませんでした: (.+)$/, "Could not save the hold: $1"],
    [/^保留：次のチェックまで$/, "Held: until next check"],
    [/^保留：無期限$/, "Held: no time limit"],
    [/^保留：あと(\d+)分$/, m => `Held: ${plural(m[1], "minute", "minutes")} left`],
    [/^保留：あと(\d+)時間$/, m => `Held: ${plural(m[1], "hour", "hours")} left`],
    [/^保留：あと(\d+)日$/, m => `Held: ${plural(m[1], "day", "days")} left`],
    [/^\(絞り込み中・残り(\d+)バッチ\)$/, m => `(filtered · ${plural(m[1], "batch", "batches")} left)`],
    [/^\(残り(\d+)バッチ\)$/, m => `(${plural(m[1], "batch", "batches")} left)`],
    [/^新着チェック済[：:]\s*(\d+)件を追加しました$/, m => `New content check complete: added ${plural(m[1], "item", "items")}`],
    [/^新着チェック済[：:]\s*(?!.*／取得に失敗した対象が)(.+)$/, "New content check complete: $1"],
    [/^(\d+)件を追加しました$/, m => `Added ${plural(m[1], "item", "items")}`],
    [/^登録チャンネル (\d+)件$/, "Monitored channels: $1"],
    [/^登録チャンネル(\d+)件$/, "Monitored channels: $1"],
    [/^ブックマーク同期に失敗しました: (.+)$/, "Bookmark sync failed: $1"],
    [/^読み込みに失敗しました: (.+)（ページを再読み込みしてください）$/, "Failed to load: $1 (reload the page)"],
    [/^読み込みに失敗しました: (.+)$/, "Failed to load: $1"],
    [/^タブを開けませんでした（(.+)）: (.+)$/, m => `Could not open tab (${m[1]}): ${translateKnownMessage(m[2])}`],
    [/^タブをグループ化できませんでした: (.+)$/, m => `Could not group tabs: ${translateKnownMessage(m[1])}`],
    [/^保存に失敗しました: (.+)（タブ(\d+)件は開き済みです。再実行すると重複するので注意してください）$/, m => `Failed to save: ${m[1]} (${plural(m[2], "tab is", "tabs are")} already open; running again will duplicate ${Number(m[2]) === 1 ? "it" : "them"})`],
    [/^(\d+)件を開きました。この(\d+)件を確認済みにしました$/, m => `Opened ${plural(m[1], "item", "items")} and marked ${Number(m[2]) === 1 ? "this 1 item" : `these ${m[2]} items`} as reviewed`],
    [/^／失敗(\d+)件: (.+)$/, m => ` / ${m[1]} failed: ${translateListItems(m[2])}`],
    [/^／失敗: (.+)$/, m => ` / Failed: ${translateListItems(m[1])}`],
    [/^直前のバッチを戻せませんでした: (.+)$/, "Could not undo the last batch: $1"],
    [/^復元できませんでした: (.+)$/, "Could not restore: $1"],
    [/^書き出し日時: (.+)$/, m => `Exported: ${m[1] === "不明" ? "Unknown" : normalizeDateTimeText(m[1])}`],
    [/^未確認 (\d+)件／確認済み (\d+)件／既知記録 (\d+)件／対象フォルダ (\d+)件／登録チャンネル (\d+)件$/,
      m => `Unreviewed ${m[1]} / Reviewed ${m[2]} / Known records ${m[3]} / ${plural(m[4], "Bookmark folder", "Bookmark folders")} / ${plural(m[5], "Monitored channel", "Monitored channels")}`],
    [/^見つからなかった対象フォルダが(\d+)件あります（その分は復元されません）$/,
      m => `${plural(m[1], "bookmark folder was", "bookmark folders were")} not found (${Number(m[1]) === 1 ? "it" : "those"} will not be restored)`],
    [/^設定を保存できませんでした: (.+)$/, "Could not save settings: $1"],
    [/^選択状態を保存できませんでした: (.+)$/, "Could not save the selection: $1"],
    [/^アクセス許可は完了しましたが、記録を保存できませんでした: (.+)$/,
      "Access was allowed, but the records could not be saved: $1"],
    [/^(.+): 最新記事が90日以上前のフィードです（最新記事は(\d+)年(\d+)月(\d+)日）$/,
      m => `${m[1]}: The feed’s latest article is over 90 days old (latest article: ${isoDate(m[2], m[3], m[4])})`],
    [/^登録チャンネルを取り込みました: (\d+)件（新規(\d+)件・除外(\d+)件）。次回の新着チェックから対象になります$/,
      m => `Imported ${plural(m[1], "monitored channel", "monitored channels")} ` +
        `(${m[2]} new, ${m[3]} removed). ` +
        `${Number(m[1]) === 1 ? "It" : "They"} will be included from the next check.`],
    [/^登録チャンネル(\d+)件の巡回を解除しますか？\n次回の新着チェックから対象外になります。すでにある未確認は残ります。$/,
      m => `Stop monitoring ${plural(m[1], "channel", "channels")}?\n${Number(m[1]) === 1 ? "It" : "They"} will be excluded starting with the next check. Existing unreviewed items remain.`],
    [/^登録チャンネルの巡回を解除できませんでした: (.+)$/, "Could not stop monitoring channels: $1"],
    [/^登録チャンネル(\d+)件の巡回を解除しました$/, m => `Stopped monitoring ${plural(m[1], "channel", "channels")}`],
    [/^登録チャンネルCSVを取り込めませんでした: (.+)$/, "Could not import the channel subscriptions CSV: $1"],
    [/^記録を書き出せませんでした: (.+)$/, "Could not export records: $1"],
    [/^対象フォルダは未選択です。登録チャンネル(\d+)件が新着チェックの対象です$/,
      m => `No bookmark folder selected. ${plural(m[1], "monitored channel", "monitored channels")} will be checked.`],
    [/^対象フォルダが選択されていません。「対象フォルダ」ボタンから選んでください$/,
      "No bookmark folder selected. Choose one with the “Bookmark folders” button."],
    [/^対象「(.+)」同期済み: YouTube (\d+)件・Web (\d+)件$/, "Folder “$1” synced: YouTube $2, Web $3"],
    [/^／追加 (\d+)件$/, " / Added $1"],
    [/^／削除 (\d+)件$/, " / Removed $1"],
    [/^対象: (.+)$/, m => `${/ほか\d+フォルダ$/.test(m[1]) ? "Bookmark folders" : "Bookmark folder"}: ${translateFolderSummary(m[1])}`],
    [/^(.+): Webサイトへのアクセスが未許可です（「対象サイトへのアクセスを許可」を押してください）$/,
      "$1: Website access is not allowed (press “Allow site access”)"],
    [/^(.+): アクセス許可を確認できませんでした（(.+)）$/, m => `${m[1]}: Could not confirm access permission (${translateKnownMessage(m[2])})`],
    [/^Webサイトの新着チェック中… (\d+) \/ (\d+) サイト$/, m => `Checking websites for new content… ${m[1]} / ${plural(m[2], "site", "sites")}`],
    [/^／取得に失敗した対象が(\d+)件あります（次回チェックで再取得します）$/,
      m => ` / ${plural(m[1], "source", "sources")} failed to fetch (will retry on the next check)`],
    [/^取得失敗の詳細: (.+)$/, "Fetch failure details: $1"],
    [/^、ほか(\d+)件$/, ", and $1 more"],
    [/^チャンネルIDを確認中…（(\d+)件）$/, m => `Confirming channel IDs… (${plural(m[1], "source", "sources")})`],
    [/^新着チェック中… (\d+) \/ (\d+) チャンネル$/, m => `Checking for new content… ${m[1]} / ${plural(m[2], "channel", "channels")}`],
    [/^動画の長さを取得中… (\d+) \/ (\d+)件$/, m => `Fetching video lengths… ${m[1]} / ${plural(m[2], "video", "videos")}`],
    [/^新着チェック済: (\d+)件追加$/, m => `New content check complete: added ${plural(m[1], "item", "items")}`],
    [/^作業を停止しました: (\d+)件追加$/, m => `Stopped: added ${plural(m[1], "item", "items")}`],
    [/^新着チェックに失敗しました: (.+)$/, "New content check failed: $1"],
    [/^対象フォルダを開けませんでした: (.+)$/, "Could not open bookmark folders: $1"],
    [/^対象フォルダを決定できませんでした: (.+)$/, "Could not save bookmark folders: $1"],
    [/^対象フォルダを変更しました（(.+)／YouTube (\d+)件・Web (\d+)件）$/,
      m => `Bookmark folders changed (${translateFolderSummary(m[1])} / YouTube ${m[2]}, Web ${m[3]})`],
    [/^ブックマークを同期しました（YouTube (\d+)件）$/, m => `Bookmarks synced (YouTube ${plural(m[1], "source", "sources")})`],
    [/^アクセス許可を要求できませんでした: (.+)$/, "Could not request access permission: $1"],
    [/^アクセス許可を確認しました（対象オリジン (\d+)件）$/, m => `Site access confirmed (${plural(m[1], "origin", "origins")})`],
    [/^RSSフィードが見つかりませんでした（(.+)）$/, m => `RSS feed not found (${translateKnownMessage(m[1])})`],
    [/^フィードの取得に失敗しました（HTTP (\d+)）$/, "Failed to fetch the feed (HTTP $1)"],
    [/^フィードの取得に失敗しました（(.+)）$/, m => `Failed to fetch the feed (${translateKnownMessage(m[1])})`],
    [/^RSSフィードが見つかりませんでした$/, "RSS feed not found"],
    [/^自動発見: (.+)$/, "Auto-discovered: $1"],
    [/^自動発見できていません$/, "Not auto-discovered"],
    [/^(.+)のフィードURL$/, "Feed URL for $1"],
    [/^フィードURLを指定しました（(\d+)件）$/, m => `Feed URLs specified for ${plural(m[1], "site", "sites")}`],
    [/^フィードURLを保存できませんでした: (.+)$/, "Could not save feed URLs: $1"],
    [/^フィードURL指定を開けませんでした: (.+)$/, "Could not open feed URL settings: $1"],
    [/^手動指定フィードの取得に失敗しました（HTTP (\d+)）$/, "Failed to fetch the specified feed (HTTP $1)"],
    [/^手動指定フィードの取得に失敗しました（(.+)）$/, m => `Failed to fetch the specified feed (${translateKnownMessage(m[1])})`],
    [/^（(.+)頃まで取得済み）$/, m => `(fetched back to about ${normalizeDateTimeText(m[1])})`],
    [/^取得中… (.+)（(\d+) \/ (\d+) チャンネル）$/, m => `Fetching… ${m[1]} (${m[2]} / ${plural(m[3], "channel", "channels")})`],
    [/^取得中… (.+)（(\d+) \/ (\d+) チャンネル、(\d+)件）$/, m => `Fetching… ${m[1]} (${m[2]} / ${plural(m[3], "channel", "channels")}, ${plural(m[4], "item", "items")})`],
    [/^取得 (\d+)件のうち、未確認に追加できるのは (\d+)件$/, m => `Of ${plural(m[1], "fetched item", "fetched items")}, ${m[2]} can be added as unreviewed`],
    [/^（うち確認済みから戻す (\d+)件）$/, m => ` (including ${plural(m[1], "item", "items")} returned from reviewed)`],
    [/^／エラー (\d+)件（(.+)）$/, m => ` / ${plural(m[1], "error", "errors")} (${translateListItems(m[2])})`],
    [/^(\d+)件を追加します。動画の長さの取得に数分かかる場合があります。続けますか？$/,
      m => `Add ${plural(m[1], "item", "items")}? Fetching video lengths may take a few minutes. Continue?`],
    [/^追加できませんでした: (.+)$/, "Could not add: $1"],
    [/^過去の動画を (\d+)件、未確認に追加しました$/, m => `Added ${plural(m[1], "older video", "older videos")} as unreviewed`],
    [/^過去の動画を追加を開けませんでした: (.+)$/, "Could not open “Add older videos”: $1"],
    [/^(.+) ほか(\d+)フォルダ$/, m => `${m[1]} and ${plural(m[2], "more folder", "more folders")}`],
    [/^YouTube確認 (.+)$/, "YouTube check $1"],
    [/^(.+): http\/https以外のURLのため取得できません$/,
      "$1: Cannot be fetched because the URL is not http/https"],
    [/^(.+): (URLの形式が正しくありません|http:\/\/ または https:\/\/ で始まるURLを入力してください|ユーザー名・パスワード入りのURLは指定できません)$/,
      m => `${m[1]}: ${DICT[m[2]] || m[2]}`],
  ];

  const FRAGMENT_PATTERNS = [
    [/フィードの最新記事は(\d+)年(\d+)月(\d+)日です/g,
      (m, y, mo, d) => `latest article is ${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`],
  ];

  // 断片置換用に長い順へ索引化し、結果をキャッシュする（進捗表示等で走査を減らす）
  const DICT_ENTRIES = Object.entries(DICT)
    .filter(([ja]) => ja.length >= 4)
    .sort((a, b) => b[0].length - a[0].length);
  const translateCache = new Map();
  const SYNTHETIC_LABELS = [["(無名フォルダ)", "(Unnamed folder)"], ["(直下)", "(Top level)"]];

  function translateText(text, { fragments = true } = {}) {
    if (lang !== "en" || !text) return text;
    const cacheKey = `${fragments ? "f" : "n"}\u0000${text}`;
    if (translateCache.has(cacheKey)) return translateCache.get(cacheKey);
    const result = translateTextInner(text, fragments);
    if (translateCache.size > 2000) translateCache.clear();
    translateCache.set(cacheKey, result);
    return result;
  }
  function translateTextInner(text, fragments) {
    const trimmed = text.trim();
    if (!trimmed) return text;
    let out = DICT[trimmed] || translateComposite(trimmed);
    if (!out) {
      // 合成ラベル（無名フォルダ等）は文中の区切り位置にある場合だけ置換し、
      // そのうえで全体のパターン（フォルダ名を保持する形）に通す
      let candidate = trimmed;
      for (const [ja, en] of SYNTHETIC_LABELS) {
        const escaped = ja.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        candidate = candidate.replace(
          new RegExp(`(^|[「:：/／\\s])${escaped}(?=$|[」:：/／\\s])`, "g"), `$1${en}`);
      }
      for (const [re, rep] of PATTERNS) {
        const m = candidate.match(re);
        if (m) { out = typeof rep === "function" ? rep(m) : candidate.replace(re, rep); break; }
      }
      if (!out && candidate !== trimmed && !/[\u3040-\u30ff\u4e00-\u9fff]/.test(candidate)) {
        out = candidate;
      }
    }
    if (!out && trimmed.includes("\n")) {
      // 複数行（取得失敗と90日警告、入力エラー一覧など）は1行ずつ訳す
      const lines = trimmed.split("\n").map(line => translateTextInner(line, false));
      if (lines.some((line, i) => line !== trimmed.split("\n")[i])) out = lines.join("\n");
    }
    if (!out) {
      if (!fragments) return text;
      // 文中に混ざる既知の断片だけ置換する（利用者データを含む場所では使わない）
      out = trimmed;
      for (const [re, rep] of FRAGMENT_PATTERNS) out = out.replace(re, rep);
      for (const [ja, en] of DICT_ENTRIES) {
        if (out.includes(ja)) out = out.split(ja).join(en);
      }
      if (out === trimmed) return text;
    }
    const lead = text.match(/^\s*/)[0];
    const tail = text.match(/\s*$/)[0];
    return lead + out + tail;
  }

  // 利用者データ（タイトル・チャンネル名・フォルダ名）は変換しない。
  // 合成ラベルだけは例外として変換する。
  // 過去の動画を追加の行は、チャンネル名だけを除外し「○○頃まで取得済み」等の注記は変換する。
  const SKIP_SELECTOR = ".title,.channel-name,.folder-name,.backfill-channel-name,.backfill-category-name,.feed-site-name,.feed-site-category,.feed-site-url,.permission-site-name,.permission-origin,.channel-filter-option,.app-update-notes,#toggleLanguage";
  // 利用者データ断片を含む複合メッセージは、全体パターンだけで変換し断片置換しない
  const NO_FRAGMENT_SELECTOR = ".status-message,#bookmarkStatus,#checkErrors,#feedUrlDialogError,#folderDialogError,#backfillResult,#restoreSummary";
  function isSkipped(node) {
    const el = node.nodeType === 1 ? node : node.parentElement;
    return !el || el.closest(SKIP_SELECTOR) || el.closest("script,style");
  }
  function isSyntheticLabel(text) {
    const trimmed = String(text || "").trim();
    return SYNTHETIC_LABELS.some(([ja]) => ja === trimmed);
  }
  function translateNodeText(node) {
    if (isSkipped(node) && !isSyntheticLabel(node.nodeValue)) return;
    const el = node.nodeType === 1 ? node : node.parentElement;
    const fragments = !el?.closest(NO_FRAGMENT_SELECTOR);
    const next = translateText(node.nodeValue, { fragments });
    if (next !== node.nodeValue) node.nodeValue = next;
  }
  function translateElementAttrs(el) {
    if (isSkipped(el)) return;
    const fragments = !el.closest(NO_FRAGMENT_SELECTOR);
    for (const attr of ["placeholder", "title", "aria-label"]) {
      const v = el.getAttribute(attr);
      if (v) el.setAttribute(attr, translateText(v, { fragments }));
    }
  }
  function translateTree(root) {
    if (lang !== "en" || !root) return;
    if (root.nodeType === 3) { translateNodeText(root); return; }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const node of nodes) translateNodeText(node);
    // ルート自身の属性（状態メッセージのtitle等）も対象にする
    if (root.nodeType === 1 && root.matches?.("[placeholder],[title],[aria-label]")) {
      translateElementAttrs(root);
    }
    const els = root.querySelectorAll ? root.querySelectorAll("[placeholder],[title],[aria-label]") : [];
    for (const el of els) translateElementAttrs(el);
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
      // ボタン幅が変わるため、タイトルの「…」判定をやり直させる
      window.dispatchEvent(new Event("i18n:applied"));
      if (!observer) {
        observer = new MutationObserver(mutations => {
          observer.disconnect();
          for (const m of mutations) {
            if (m.type === "characterData") {
              translateNodeText(m.target);
            } else {
              for (const n of m.addedNodes) {
                if (n.nodeType === 1) translateTree(n);
                else if (n.nodeType === 3) translateNodeText(n);
              }
              if (m.type === "attributes" && !isSkipped(m.target)) {
                const v = m.target.getAttribute(m.attributeName);
                if (v) {
                  const fragments = !m.target.closest(NO_FRAGMENT_SELECTOR);
                  m.target.setAttribute(m.attributeName, translateText(v, { fragments }));
                }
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
    if (busy) return; // ボタン無効化に加えた二重の守り（保存もしない）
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
    setBusyState,
    apply,
    formatCardDate(iso) {
      const s = String(iso || "").slice(0, 10);
      if (lang !== "en") return s.replaceAll("-", "/");
      // 英語表示の日付は YYYY-MM-DD にそろえる（警告文・日時表示と同じ形式）
      return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : s.replaceAll("-", "/");
    },
    _dict: DICT, _patterns: PATTERNS,
  };

  // 別タブで言語を切り替えたら、このタブにも反映する
  window.addEventListener("storage", event => {
    if (event.key !== KEY) return;
    const next = event.newValue === "en" ? "en" : "ja";
    requestLanguage(next); // 作業中は遅延し、作業完了後に反映する
  });

  document.addEventListener("DOMContentLoaded", () => {
    const btn = document.getElementById("toggleLanguage");
    if (btn) btn.addEventListener("click", () => setLanguage(lang === "en" ? "ja" : "en"));
    apply();
  });
})();
