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
    "対象フォルダの新着を未確認として並べます。チェックしたものだけを開き、保留を除く表示分は全て確認済みにします。ショート動画を含めるかどうかはプリセットごとに選べます。":
      "New content from your bookmark folders appears as unreviewed. Only checked items are opened, but all displayed items except held ones are marked as reviewed. You can include or exclude YouTube Shorts for each preset.",
    "はじめに、対象フォルダを選んでください。": "First, choose a bookmark folder.",
    "YouTubeチャンネルやWebサイトをブックマークしたフォルダを選んでください。フォルダがない場合は先に作成してください。":
      "Choose a bookmark folder containing YouTube channels or websites. Create one first if needed.",
    "初回は過去1ヶ月分（YouTubeは最新15件まで）が未確認に入ります。":
      "The first check adds content from the past month to unreviewed (YouTube: up to the latest 15 videos per channel).",
    "対象フォルダを選ぶ": "Choose bookmark folder",
    "対象フォルダ": "Bookmark folders",
    "登録チャンネルCSVを取り込む": "Import channel subscriptions (CSV)",
    "登録チャンネルの巡回を解除": "Stop monitoring channels",
    "フォルダ名を変更・移動しても同期は続きます。":
      "Sync continues even if you rename or move a folder.",
    "読み直す": "Refresh bookmarks",
    "過去の動画を追加": "Add older videos",
    "対象サイトへのアクセスを許可": "Allow site access",
    "フィードURLを指定": "Specify feed URLs",
    "「候補を探す」か、RSS/Atom URLを直接指定できます。指定したURLが優先され、空欄で保存すると解除されます。別ドメインの場合は、保存後にアクセス許可が必要です。":
      "Use “Find candidates” or enter an RSS/Atom URL directly. A URL set here takes priority; clear the field to remove it. For a different domain, allow access after saving.",
    "保存": "Save",
    "アクセス許可が必要です": "Access permission needed",
    "次のサイトは、アクセス許可がないため取得できませんでした。許可すると新着チェックを再実行します。":
      "The following sites couldn’t be fetched because access isn’t allowed. Once you allow access, the check for new content will run again.",
    "許可する": "Allow",
    "後で": "Later",
    "選択中プリセットの範囲にWebサイトがありません。": "The selected preset has no websites.",
    "プリセットの種別と対象フォルダを確認してください。":
      "Check its content types and bookmark folders.",
    "URLの形式が正しくありません": "The URL format is not valid",
    "http:// または https:// で始まるURLを入力してください": "Enter a URL starting with http:// or https://",
    "ユーザー名・パスワード入りのURLは指定できません": "URLs containing a username or password cannot be specified",
    "手動指定フィードが空でした": "The specified feed was empty",
    "手動指定フィードの取得に失敗しました（「対象サイトへのアクセスを許可」を押してから再チェックしてください）":
      "Failed to fetch the specified feed (press “Allow site access”, then check again)",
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
    "フォルダを削除したり、別フォルダとして読み直したりしないでください（記録が引き継がれない場合があります）。":
      "Don’t delete the folder or reload the extension from a different folder (your records might not carry over).",
    "ボタンを押したときだけGitHubへ問い合わせます。ブックマークや記録は送りません。":
      "GitHub is contacted only when you press this button. Your bookmarks and records are not sent.",
    "更新をダウンロード": "Download update",
    "リリースページを開く": "Open release page",
    "閉じる": "Close",
    "更新の確認がタイムアウトしました。通信環境を確認して、もう一度お試しください。":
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
    "保留中のカードは開けません": "Held items can’t be opened",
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
    "保存した記録ファイルから復元します。": "Restore from a saved records file.",
    "今の記録と統合する（確認済み優先、片側だけの記録も残ります）":
      "Merge with current records (reviewed status takes priority; records found in only one are also kept)",
    "ファイルの記録で置き換える（今の記録は消えます）":
      "Replace with the file’s records (current records will be deleted)",
    "キャンセル": "Cancel",
    "復元する": "Restore",
    "チェックしたフォルダ（子フォルダ含む）が対象です。外すと次回から対象外になります（未確認は残ります）。":
      "Selected folders (including subfolders) are included. Clearing a checkbox excludes that folder starting with the next check (unreviewed items remain).",
    "フォルダ名で絞り込む": "Filter by folder name",
    "決定": "OK",
    "選択中プリセットのチャンネルから過去の動画を追加します（公開日は概算です。種別はプリセット設定に従います）。Web記事はここでは追加できません。":
      "Add older videos from channels in the selected preset (publish dates are approximate; video types follow the preset). Web articles cannot be added here.",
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
    "この項目を開く対象として選択する": "Select this item to open",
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
    "対象のWebサイトがありません。先にブックマークを同期してください":
      "No websites to check. Sync bookmarks first.",
    "Webサイトへのアクセスは許可されませんでした": "Access to websites was not allowed",
    "該当するフォルダがありません": "No matching folders",
    "該当するチャンネルがありません": "No matching channels",
    "開閉": "Expand/collapse",
    "チャンネルを選んでください": "Select a channel",
    "日付を指定してください": "Choose a date",
    "取得がタイムアウトしました": "Fetch timed out",
    "作業を再開するため、この対象を飛ばしました": "Skipped to move to the next item",
    "チャンネルIDを特定できませんでした": "Could not identify the channel ID",
    "RSSの解析に失敗しました": "Failed to parse RSS",
    "フィードの解析に失敗しました": "Failed to parse the feed",
    "フィードとして読み取れる形式ではありません": "Not a feed format",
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
    "すべての対象フォルダの選択を外しました（すでにある未確認は残ります）":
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
    "プリセット": "Preset",
    "プリセットなし": "No presets",
    "プリセットを管理": "Manage presets",
    "プリセットを作成": "Create preset",
    "＋ プリセットを作成": "+ Create preset",
    "プリセット名": "Preset name",
    "通常動画": "Regular videos",
    "ショート動画": "YouTube Shorts",
    "登録チャンネルCSV": "Monitored channels (CSV)",
    "登録チャンネルCSVも含める": "Include monitored channels (CSV)",
    "登録チャンネルCSVを含む": "Includes monitored channels (CSV)",
    "編集": "Edit",
    "上へ": "Move up",
    "下へ": "Move down",
    "複製": "Duplicate",
    "削除": "Delete",
    "プリセットごとに、対象フォルダ・種別と、登録チャンネルCSVを含めるかどうかを選べます。2つ以上で「全て」が表示されます。":
      "Choose each preset’s bookmark folders, content types, and whether to include monitored channels (CSV). “All” appears when there are two or more presets.",
    "重なる動画・記事は、どれかのプリセットで確認済みにすると全て確認済みになります。":
      "Reviewing a video or article in one preset marks it as reviewed in all presets that include it.",
    "YouTube動画は「過去の動画を追加」で「確認済みの動画も含める」を選ぶと戻せます。Web記事を未確認へ戻す機能はありません。フィードから外れた記事は再取得できません。":
      "To return YouTube videos to unreviewed, select “Include reviewed videos” in “Add older videos”. Web articles cannot be marked as unreviewed again, and articles no longer in the feed cannot be fetched again.",
    "プリセットがありません。": "There are no presets.",
    "未確認・確認済み記録は消えていません。":
      "Your unreviewed and reviewed records have not been deleted.",
    "プリセットがありません": "No presets",
    "「プリセットを管理」からプリセットを作成してください。未確認・確認済み記録は消えていません。":
      "Create a preset from “Manage presets”. Your unreviewed and reviewed records have not been deleted.",
    "「対象フォルダ」ボタンから、このプリセットでチェックしたいチャンネル・サイトのブックマークが入ったフォルダを選んでください。":
      "Use the “Bookmark folders” button to choose folders containing the channels or websites you want this preset to check.",
    "全プリセットの対象を表示中": "Showing content from all presets",
    "「全て」表示中は対象フォルダを変更できません。編集するプリセットを選んでください。":
      "Bookmark folders cannot be changed while “All” is shown. Choose the preset you want to edit.",
    "プリセットを作成すると、対象フォルダを選べるようになります。":
      "Create a preset to choose bookmark folders.",
    "新着チェックの結果はここに表示されます。": "New content check results appear here.",
    "現在": "Currently",
    "。CSVを取り込むと置き換わり、新規チャンネルだけ初回扱いになります。解除しても未確認・確認済みは消えません。":
      ". Importing a CSV replaces them; only newly added channels follow first-check rules. Stopping monitoring does not delete unreviewed or reviewed records.",
    "候補を探す": "Find candidates",
    "候補を探しています…": "Finding candidates…",
    "ページ内リンクと、よくあるフィード用パスを確認しています":
      "Checking links on the page and common feed paths",
    "フィードとして読める候補は見つかりませんでした":
      "No readable feed candidates were found",
    "候補を選ぶと入力欄へ入ります（保存で反映）":
      "Select a candidate to enter it in the input field (save to apply)",
    "候補を選ぶと入力欄へ入ります（保存で反映）。未確認の候補は、アクセス許可がないため中身を確認できていません":
      "Select a candidate to enter it in the input field (save to apply). Candidates marked as unverified couldn’t be checked because site access hasn’t been granted.",
    "未確認の候補": "Unverified candidate",
    "入力欄へ入れました。「保存」を押すと反映されます。":
      "Added to the input field. Press “Save” to apply it.",
    "目的の候補がない場合は「サイト名 RSS」などで検索し、公式フィードURLを入力してください。":
      "If the candidate you want is not listed, search for the site name plus “RSS” and enter the official feed URL.",
    "フィード名なし": "Untitled feed",
    "最新記事の日付なし": "Latest article date unavailable",
    "編集するプリセットが見つかりません": "The preset to edit was not found",
    "編集するプリセットを選んでください": "Choose a preset to edit",
    "プリセット名を入力してください": "Enter a preset name",
    "種別を1つ以上選んでください": "Choose at least one type",
    "プリセットを保存しています": "Saving the preset",
    "選択中プリセットの範囲に対象がありません": "The selected preset has nothing to check",
    "プリセットがありません。「プリセットを管理」から作成してください":
      "There are no presets. Create one from “Manage presets”.",
    "プリセットは最大50件です": "The maximum number of presets is 50",
    "復元できる記録がありません": "There are no records to restore",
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
    let m = text.match(/^(新着チェック済み?|作業を停止しました)(?:[：:]\s*)?(?:(\d+)件を追加しました|(\d+)件追加)(?:／取得に失敗した対象が(\d+)件あります（次回チェックで再取得します）)?$/);
    if (m) {
      const head = m[1] === "作業を停止しました" ? "Stopped" : "New content check complete";
      const added = m[2] || m[3];
      return `${head}: added ${plural(added, "item", "items")}` +
        (m[4] ? ` / ${plural(m[4], "source", "sources")} failed to fetch (will retry on the next check)` : "");
    }
    m = text.match(/^同期済み: YouTube (\d+)件・Web (\d+)件(?:／(.+))?$/);
    if (m) {
      return `Synced: YouTube ${m[1]}, Web ${m[2]}` +
        (m[3] ? ` / ${normalizeDateTimeText(m[3])}` : "");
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
    // 復元プレビューは欠落項目を出さないため、項目の部分集合も訳す
    {
      const segmentPatterns = [
        [/^未確認 (\d+)件$/, n => `Unreviewed ${n}`],
        [/^確認済み (\d+)件$/, n => `Reviewed ${n}`],
        [/^既知記録 (\d+)件$/, n => `Known records ${n}`],
        [/^プリセット (\d+)件$/, n => plural(n, "Preset", "Presets")],
        [/^対象フォルダ (\d+)件$/, n => plural(n, "Bookmark folder", "Bookmark folders")],
        [/^登録チャンネル (\d+)件$/, n => plural(n, "Monitored channel", "Monitored channels")]
      ];
      const parts = text.split("／");
      const translated = parts.map(part => {
        for (const [re, format] of segmentPatterns) {
          const seg = part.match(re);
          if (seg) return format(seg[1]);
        }
        return null;
      });
      if (translated.every(Boolean)) return translated.join(" / ");
    }
    return null;
  }
  const PATTERNS = [
    [/^プリセット[：:]\s*(.+)$/, m => `Preset: ${m[1] === "全て" ? "All" : m[1] === "プリセットなし" ? "No presets" : m[1]}`],
    [/^プリセット名: (.+)$/, "Preset name: $1"],
    [/^未確認 (\d+)件／確認済み (\d+)件／既知記録 (\d+)件／プリセット (\d+)件／対象フォルダ (\d+)件／登録チャンネル (\d+)件$/,
      m => `Unreviewed ${m[1]} / Reviewed ${m[2]} / Known records ${m[3]} / ${plural(m[4], "Preset", "Presets")} / ${plural(m[5], "Bookmark folder", "Bookmark folders")} / ${plural(m[6], "Monitored channel", "Monitored channels")}`],
    [/^統合する場合、プリセット上限により(\d+)件は統合されません$/,
      m => `If you merge, ${plural(m[1], "preset", "presets")} will be left out due to the preset limit`],
    [/^登録チャンネルCSVとして読めませんでした（チャンネルIDが見つかりません）$/,
      "Could not read the channel subscriptions CSV (no channel IDs found)"],
    [/^GitHubへの問い合わせに失敗しました（HTTP (\d+)）。$/, "The request to GitHub failed (HTTP $1)."],
    [/^チェックした内容を開いて、この(\d+)件を確認済みにする（開く(\d+)件）$/, m => `${Number(m[1]) === 1 ? "Open checked items and mark this 1 item as reviewed" : `Open checked items and mark these ${m[1]} items as reviewed`} (${plural(m[2], "item", "items")} to open)`],
    [/^チェックした内容を開いて、この(\d+)件を確認済みにする$/, m => Number(m[1]) === 1 ? "Open checked items and mark this 1 item as reviewed" : `Open checked items and mark these ${m[1]} items as reviewed`],
    [/^開く(\d+)件$/, m => `${plural(m[1], "item", "items")} to open`],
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
    [/^保留[：:]\s*次のチェックまで$/, "Held: until next check"],
    [/^保留[：:]\s*無期限$/, "Held: no time limit"],
    [/^保留[：:]\s*あと(\d+)分$/, m => `Held: ${plural(m[1], "minute", "minutes")} left`],
    [/^保留[：:]\s*あと(\d+)時間$/, m => `Held: ${plural(m[1], "hour", "hours")} left`],
    [/^保留[：:]\s*あと(\d+)日$/, m => `Held: ${plural(m[1], "day", "days")} left`],
    [/^\(絞り込み中・残り(\d+)バッチ\)$/, m => `(filtered · ${plural(m[1], "batch", "batches")} left)`],
    [/^\(残り(\d+)バッチ\)$/, m => `(${plural(m[1], "batch", "batches")} left)`],
    [/^新着チェック済み?[：:]\s*(\d+)件を追加しました$/, m => `New content check complete: added ${plural(m[1], "item", "items")}`],
    [/^新着チェック済み?[：:]\s*(?!.*／取得に失敗した対象が)(.+)$/, "New content check complete: $1"],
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
    [/^新着チェック済み?: (\d+)件追加$/, m => `New content check complete: added ${plural(m[1], "item", "items")}`],
    [/^作業を停止しました: (\d+)件追加$/, m => `Stopped: added ${plural(m[1], "item", "items")}`],
    [/^新着チェックに失敗しました: (.+)$/, "New content check failed: $1"],
    [/^対象フォルダを開けませんでした: (.+)$/, "Could not open bookmark folders: $1"],
    [/^対象フォルダを決定できませんでした: (.+)$/, "Could not save bookmark folders: $1"],
    [/^対象フォルダを変更しました（(.+)／YouTube (\d+)件・Web (\d+)件）$/,
      m => `Bookmark folders changed (${translateFolderSummary(m[1])} / YouTube ${m[2]}, Web ${m[3]})`],
    [/^ブックマークを同期しました（YouTube (\d+)件・Web (\d+)件）$/, "Bookmarks synced (YouTube $1, Web $2)"],
    [/^ブックマークを同期しました（YouTube (\d+)件）$/, m => `Bookmarks synced (YouTube ${plural(m[1], "source", "sources")})`],
    [/^アクセス許可を要求できませんでした: (.+)$/, "Could not request access permission: $1"],
    [/^アクセス許可を確認しました（アクセス先 (\d+)件）$/, m => `Site access confirmed (${plural(m[1], "site", "sites")})`],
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
    [/^過去の動画(\d+)件を未確認に追加しました$/, m => `Added ${plural(m[1], "older video", "older videos")} as unreviewed`],
    [/^過去の動画を追加を開けませんでした: (.+)$/, "Could not open “Add older videos”: $1"],
    [/^(.+) ほか(\d+)フォルダ$/, m => `${m[1]} and ${plural(m[2], "more folder", "more folders")}`],
    [/^YouTube確認 (.+)$/, "YouTube check $1"],
    [/^(.+): http\/https以外のURLのため取得できません$/,
      "$1: Cannot be fetched because the URL is not http/https"],

    [/^プリセット「(.+)」の対象フォルダ$/, "Bookmark folders for preset “$1”"],
    [/^プリセット「(.+)」を削除しますか？\n未確認カードや確認済み記録は削除されません。$/,
      "Delete preset “$1”?\nUnreviewed cards and reviewed records will not be deleted."],
    [/^対象フォルダ (\d+)件／(.+)$/, m => {
      const parts = m[2].split("／");
      const types = parts[0].split("・").map(type => DICT[type] || type).join(" · ");
      const suffix = parts.slice(1).map(part => DICT[part] || part).join(" / ");
      return `${plural(m[1], "bookmark folder", "bookmark folders")} / ${types}` +
        (suffix ? ` / ${suffix}` : "");
    }],
    [/^(\d+)件$/, m => plural(m[1], "channel", "channels")],
    [/^対象フォルダ (\d+)件$/, m => plural(m[1], "bookmark folder", "bookmark folders")],
    [/^プリセットを保存できませんでした: プリセットは最大50件です$/,
      "Could not save the preset: The maximum number of presets is 50"],
    [/^プリセットを保存できませんでした: (.+)$/, "Could not save the preset: $1"],
    [/^プリセットを切り替えられませんでした: (.+)$/, "Could not switch presets: $1"],
    [/^候補を探せませんでした: (.+)$/, "Could not find candidates: $1"],
    [/^最新記事 (\d{4})[-/](\d{2})[-/](\d{2})／(\d+)件／(.+)$/,
      m => `Latest article ${m[1]}-${m[2]}-${m[3]} / ${plural(m[4], "item", "items")} / ${m[5]}`],
    [/^最新記事の日付なし／(\d+)件／(.+)$/,
      m => `Latest article date unavailable / ${plural(m[1], "item", "items")} / ${m[2]}`],
    [/^未確認の候補／(.+)$/, "Unverified candidate / $1"],
    [/^対象フォルダを変更しました（YouTube (\d+)件・Web (\d+)件）$/,
      "Bookmark folders changed (YouTube $1, Web $2)"],
    [/^RSSフィードが見つかりませんでした（(.+)）。「フィードURLを指定」から候補を探せます$/,
      m => `RSS feed not found (${translateKnownMessage(m[1])}). You can find candidates from “Specify feed URLs”.`],
    [/^RSSフィードが見つかりませんでした。「フィードURLを指定」から候補を探せます$/,
      "RSS feed not found. You can find candidates from “Specify feed URLs”."],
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
  const SKIP_SELECTOR = ".title,.channel-name,.folder-name,.backfill-channel-name,.backfill-category-name,.feed-site-name,.feed-site-category,.feed-site-url,.permission-site-name,.permission-origin,.channel-filter-option,.preset-menu-name,#presetMenuLabel,.preset-name-input,.feed-candidate-title,.app-update-notes,#toggleLanguage";
  // 利用者データ断片を含む複合メッセージは、全体パターンだけで変換し断片置換しない
  const NO_FRAGMENT_SELECTOR = ".status-message,#bookmarkStatus,#checkStatus,#checkErrors,#feedUrlDialogError,#folderDialogError,#backfillResult,#restoreSummary,#presetDialogError,#subscriptionsDialogError,.feed-candidate-status,.feed-candidate-meta";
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
