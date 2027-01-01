# New Content Checker v1.1.0

A Chrome extension that lets you review new videos and articles from YouTube channels and websites in your bookmark folders, and open the ones you choose in tabs. Each preset can include regular videos, YouTube Shorts, web articles, or any combination of them.

[日本語 README](README.md)

**[Install from the Chrome Web Store](https://chromewebstore.google.com/detail/nohplibjdajonkiabjhnhocnhkflfcpm)**

Install from the Chrome Web Store to automatically receive the latest version.

---
- The main screen with the controls shown. You can change which bookmark folders are checked and access other features from here.
![New Content Checker main screen with controls shown](docs/screenshot_en_1.jpg)
---
- With the UI hidden, only the top bar remains, leaving more room to review cards. Pressing “Open checked items…” opens them in tabs, marks everything shown except held items as reviewed, and loads the next batch.
![New Content Checker with the UI hidden](docs/screenshot_en_2.jpg)
---

## Install

### From the Chrome Web Store

Press “Add to Chrome” on the [Chrome Web Store](https://chromewebstore.google.com/detail/nohplibjdajonkiabjhnhocnhkflfcpm). After installing, press the toolbar icon to open it in a new full tab. If it is already open, that tab is brought to the front.

### Manually from the GitHub ZIP

Download the latest ZIP from **Releases**. On a PC, it is in the middle of the right-hand section.

1. Extract the ZIP and put the folder containing `manifest.json` somewhere easy to find.
2. Open `chrome://extensions` in Chrome and turn on “Developer mode” in the top right.
3. Press “Load unpacked” and choose the extracted folder.
4. Press the toolbar icon to open it in a new full tab. If it is already open, that tab is brought to the front.

## First use

1. If you don’t have a folder yet, create one in your bookmarks and bookmark the YouTube channel pages or websites in it.
2. Press “Choose bookmark folder”, select the folders containing the channels or websites you want to check, and press “OK”. Choosing a parent folder also includes its subfolders. You can choose multiple folders.
3. To include non-YouTube sites, press “Allow site access” in the “Check for new content” panel and allow it in Chrome’s confirmation. If access is already allowed, Chrome’s confirmation may not appear. Of these sites, only the ones you allow are checked.
4. Press “Check for new content”. The first time a channel or site is checked, items from the past month are added to your unreviewed list (up to the 15 latest videos per YouTube channel). After that, only new items are added.

## Daily use

- Unreviewed items are shown as cards. Items from the same channel are grouped together, newest first. All items are checked by default.
- Keep the items you want to open checked and press “Open checked items and mark these N items as reviewed” in the top bar. The number in the circle at the left end of the button shows how many displayed items are checked. Only checked items open in background tabs, but all displayed items except held ones are marked as reviewed. Choose the tab opening order in the “Records & display” panel: “Oldest first” (default) or “Newest first”. Tabs stay grouped by channel; only the direction changes.
- The extension icon shows the number of unreviewed items remaining in the selected preset (or the total when “All” is selected), excluding held items. When a hold period ends, those items are counted again.
- Choose 10, 30, or 50 items per batch in the top bar.
- Search by title, channel, or site name (the search box reads “Search by title, channel, or site name”), or filter by source (“All sources” by default), using the search row above the cards. The “All”, “YouTube”, and “Web articles” buttons to the right of the search box filter by type. While a filter is applied, only the items shown can be marked as reviewed; hidden items stay unreviewed. Use “Clear” to remove the search, source, and type filters (the held view stays as it is).
- Use “Select all” and “Deselect all” to check or uncheck all shown items.
- Press a card’s title to open just that video or article in a new tab. Pressing the title alone does not mark it as reviewed.
- Press “View list” at the right end of a card’s title row to open that channel’s video list (or a website’s article list) in a new tab.
- Press “Hold” on the right side of a card’s title row (to the left of “View list” when there is one) to move it out of the normal list into held items. Choose the hold period in the “Records & display” panel: “Until next check”, “24 hours”, “3 days”, “1 week”, or “No time limit”. The period is fixed for each card when you hold it; changing the setting does not change items already held. Use “Held items N” in the filter row above the cards to show only held items, and press it again to return to the normal list. In the held view, “Release” returns one item at a time. Held items are not marked as reviewed, and their checked state is kept. Expired holds are checked when the page is opened or operated, and then return to the normal list. If the page stays open, an expired item may remain shown as held until the next operation. The count on the icon goes back up when the hold period ends, even while the app page is closed. “Until next check” holds are released only when a check runs to completion, even if fetching fails for some sources; they are not released if the check is stopped partway.
- Hide the controls and filter row with the “Hide UI” button in the top bar or the `H` key. The button then reads “Show UI”; press it or press `H` again to bring them back. While hidden, the language, theme, and “Skip and continue” / “Stop” buttons are not shown.
- Switch the interface language between Japanese and English with the language button on the right side of the title row. It reads “English” in the Japanese interface and “日本語” in the English interface, and the choice is saved. This is independent of the extension name, description, and icon tooltip, which follow Chrome’s display language and do not change with the language button.
- Move between cards with the arrow keys, and press the space key to check or uncheck them.
- Choose “Standard”, “Compact”, or “List” at the right end of the filter row. Compact makes the cards smaller so more fit at once, and List shows wide rows with the thumbnail on the left. The choice is saved, and the `D` key cycles through the three views.
- YouTube videos added by a check or by “Add older videos” show their length (for example, 12:34) at the bottom right of the thumbnail. Videos whose length could not be retrieved don’t show it.

## Other buttons

- **Bookmark folders**: The button in the “Bookmark folders” panel lets you change the bookmark folders at any time. On first use it reads “Choose bookmark folder”. Selected folders are checked, and choosing a parent folder also includes its subfolders.
- **Refresh bookmarks**: In the “Bookmark folders” panel. Reloads the bookmark folder structure. It does not fetch videos or articles.
- **Add older videos**: Choose channels and a period, and add older videos as unreviewed. The period can be “Past month”, “Past 3 months” (default), “Past 6 months”, “Past year”, “All”, or “Choose date” (videos since the chosen date). Channels can also be selected by category, or with “Select all” and “Deselect all”. Turn on “Include reviewed videos” to include reviewed videos among those returned to unreviewed. Press “Preview count” to see how many will be added, then “Add as unreviewed” to add them. While fetching, “Stop fetching” stops and shows the count for what was fetched up to that point. Changing the channels, period, or other conditions invalidates the previewed count, so press “Preview count” again. If more than 300 items will be added, a confirmation appears first because fetching video lengths may take a few minutes. YouTube Shorts are included when the selected preset includes them.
- **Specify feed URLs**: Opens from the “Check for new content” panel. You can enter an RSS/Atom feed URL directly for each website in the selected preset. A specified URL takes priority over automatic discovery, and saving a blank field removes the specification. When a feed was auto-discovered, the placeholder text reads “Auto-discovered: URL”; when it was not, it reads “Not auto-discovered”. For sites where no feed was auto-discovered, “Find candidates” lists possible feeds with their names, latest article dates, and item counts. Choosing one fills the field; it is not applied until you save. While the dialog stays open, pressing “Find candidates” again shows the same candidates. If the feed is on another domain, save it, press “Allow site access”, allow access, and then check for new content. If access is missing, a permission dialog may also appear after a check. If a specified feed cannot be fetched, the checker does not fall back to automatic discovery; it reports that site as a fetch failure.
- **Presets**: Switch them in the top bar. Each preset has its own bookmark folders, content types (regular videos, YouTube Shorts, web articles), and monitored-channel setting. “Manage presets” creates, renames, duplicates, deletes, and reorders presets. With two or more presets, “All” lets you view and check all presets together. Unreviewed and reviewed records are shared across presets. You can have up to 50 presets. At the limit, “The maximum number of presets is 50” is shown, and creating and duplicating presets are unavailable.
- **Undo last batch**: Moves the items you just marked as reviewed back to unreviewed. Opened tabs are not closed.
- **Group opened tabs**: When on, opened tabs are placed in one tab group.
- **Skip and continue / Stop**: On the right side of the title row, and available only while a check for new content is running. “Skip and continue” skips the channel or site being fetched and moves on; “Stop” stops the whole check. They do not stop fetching in “Add older videos” (use “Stop fetching” in that dialog instead).
- **Dark mode / Light mode**: On the right side of the title row, switches between dark and light themes. Until you choose manually, the theme follows your Chrome/OS light/dark setting automatically. Once you choose, your choice is saved and takes priority, and there is no setting to return to following the system setting.
- **Monitored channels (CSV)**: In the dialog opened from the “Bookmark folders” panel, import a CSV containing channel IDs (such as the subscriptions CSV from Google Takeout). Presets with “Include monitored channels (CSV)” turned on check these channels in addition to your bookmarks. The first check of each new channel adds videos from the past month, limited to the 15 latest videos. Re-importing adds only the new channels, and channels missing from the CSV are no longer monitored (existing unreviewed items remain). “Stop monitoring channels” in the same dialog stops monitoring all imported channels. Existing unreviewed items remain.

The right side of the “Bookmark folders” panel heading shows the total number of check targets and its breakdown (from bookmark folders and from CSV). A warning appears in yellow when there are more than 300 targets, and in red when there are more than 500. These counts are estimates and include channels not yet resolved.

Bookmark folders are tracked by ID, so they stay synced even if you rename or move them. New subfolders under a selected folder are included automatically. Deselecting a folder excludes it starting with the next check, but existing unreviewed items remain.

## Records and updates

- Records such as unreviewed and reviewed items are normally stored only in your Chrome. Use “Export records” in the “Records & display” panel to save them to a file and “Restore records” to load them back. The export includes unreviewed and reviewed items, known records, preset and bookmark-folder settings, your monitored channel list, manually specified feed URLs, and settings such as batch size, preset content types, tab grouping, hold period, tab opening order, display density, and theme. It does not include the interface language, site access permissions, or the bookmarks themselves. To move to another PC, prepare the bookmarks there, allow site access again, and restore the exported file. When restoring, choose “Merge with current records (reviewed status takes priority; records found in only one are also kept)” or “Replace with the file’s records (current records will be deleted)”. If replacing would delete records, a confirmation shows how many will be deleted before it runs. A save that would empty your records always asks for confirmation first. Storage used is shown on the right side of the “Records & display” panel heading.
- Press “Check for app updates” in the “Records & display” panel to check GitHub for a newer version. If one is available, the dialog shows the start of the release notes and a “Download update” button. Updates are never checked automatically. GitHub is contacted only when you press the button, and your bookmarks and records are not sent.
- When you receive a new version, overwrite the loaded folder with the contents of the new ZIP, then press the reload icon (↻) in `chrome://extensions`.
- Deleting the extension deletes its records. Records also don’t carry over if you load it from a different folder, so always overwrite the same folder.

## Notes

- YouTube checks fetch up to the 15 latest videos per channel, so if you check infrequently, you may miss videos from channels that post often. Use “Add older videos” to recover them.
- Websites are checked through their RSS/Atom feeds. Sites without a feed may not be fetchable. If a feed cannot be found automatically, use “Specify feed URLs” to enter its RSS/Atom feed URL directly. If a feed is on a different domain and cannot be fetched, press “Allow site access”, allow it, and check again. When a site newly fails because access has not been allowed, an “Access permission needed” dialog appears automatically after the check. Press “Allow” and allow access to run the check again. Pressing “Later” or closing it with the `Esc` key ends there without running the check again. The dialog does not appear every time for repeated failures from the same site. To allow access later, press “Allow site access” in the “Check for new content” panel, allow access, and then press “Check for new content” again.
- Even for channels and sites that have been checked before, videos and articles published more than 90 days ago are not shown as unreviewed items.
- An empty feed is treated as no new content rather than a fetch failure, and only a warning is shown. YouTube bookmarks that are not channel pages (video pages, playlists, and so on) are excluded, with a notice on screen.
- Feeds whose latest article is over 90 days old are shown as such in the “Check for new content” panel. This is not a fetch failure.
- If fetching fails for some channels or sites, the number of failures appears in the status display, and the names and reasons appear in the “Check for new content” panel. Successful items are processed as usual, and failed ones are retried on the next check.
- Back up important records regularly with “Export records”.

## Disclaimer

- This is an unofficial tool made by an individual. It is not affiliated with YouTube or Google.
- The author is not responsible for any damage caused by using this extension (loss of records, data corruption, effects on your account, and so on). Use it at your own risk.
- Changes to YouTube or other sites may make it stop working without notice.
- You are free to redistribute and modify it (MIT License). Please keep the copyright notice and license text when distributing.

## Bug reports and feature requests

Please use [GitHub Issues](https://github.com/fruits-nasu/shinchaku-checker/issues) for bug reports and feature requests. Do not post personal information or the contents of your bookmarks.

## Changelog

### v1.1.0
- The extension icon now shows the number of unreviewed items remaining (excluding held items, which are counted again when the hold period ends).
- You can now choose whether tabs open oldest first or newest first.
- The Bookmark folders panel now shows the breakdown of check targets (from bookmark folders and from CSV) and warns when there are many targets. Storage used is shown in the Records & display panel.
- Videos and articles published more than 90 days ago are no longer shown as unreviewed items.
- Protection for your records has been strengthened. A confirmation appears when a save would empty your records, or when restoring with “Replace” would delete records.
- Messages for empty feeds, YouTube bookmarks that are not channel pages, and similar cases were improved.
- Unified the size and spacing of controls in the settings panels, and fixed Japanese text that still appeared in the English interface.

### v1.0.4
- Fixed an issue where existing cards remained visible after their bookmark folder was removed from the targets. Cards are retained and will reappear if the folder becomes a target again.
- Fixed an issue where selecting all subfolders also automatically included bookmarks directly in the parent folder.

### v1.0.3
- Added a circled number at the left end of the action button showing how many displayed items are checked.
- Shortened the extension description.
- Prevented English titles from breaking in the middle of words.

### v1.0.2
- Refined the Japanese wording in the interface, README, and extension description to be concise and natural.
- Removed the description width limit and unified the overall maximum width at 1920px, so panels and cards align on wide screens.
- List view now uses three columns at widths of 1800px or more.

### v1.0.1
- Changed the button order in the access permission dialog to “Allow | Later”, and changed the message after checking permissions to “Site access confirmed (N sites)”.
- When the maximum of 50 presets is reached, “The maximum number of presets is 50” is now shown, and creating and duplicating presets are unavailable. The limit is also respected when presets are created or duplicated from two tabs at the same time.
- Fixed conflicts that could occur when cancelling, pressing `Esc`, or pressing again while records were being restored or saved.
- Fixed restoring old-format record files, or record files with missing or `null` fields, adding an empty “Preset 1” or unintentionally widening the bookmark folders. The last batch is now also restored according to the replace and merge rules.
- Fixed inconsistencies when operating the extension before preset migration had finished.
- Fixed stale filter candidates, search conditions sometimes not being applied when running immediately after searching, and Japanese text remaining in the English interface.
- Other minor bug fixes.

### v1.0.0

- Added presets. Each preset can have its own bookmark folders, content types (regular videos, YouTube Shorts, web articles), and monitored-channel setting. Existing settings carry over to “Preset 1”.
- “Specify feed URLs” can now find and list feed candidates for sites where no feed was auto-discovered.
- Moved “Refresh bookmarks” and monitored channels (CSV) into the “Bookmark folders” panel. The check button now appears only in the top bar.

### v0.11.0

- Added “Check for app updates” to the “Records & display” panel. It checks GitHub for a newer version only when pressed, and shows the start of the release notes, a download button, and overwrite steps when an update is available.

### v0.10.1

- Card titles now use the full width except on the last line, which leaves room for the “Hold” and “List” buttons. List view titles now show up to three lines.

### v0.10.0

- Added an “All”, “YouTube”, and “Web articles” type filter to the right of the search box. It can be combined with search, source filtering, and the held view.
- Added “Standard”, “Compact”, and “List” display densities. The choice is saved, and the `D` key cycles through them.

### v0.9.9

- Added “Hold” to temporarily move unreviewed cards out of the normal list. Hold periods can be “Until next check”, “24 hours”, “3 days”, “1 week”, or “No time limit”.
- Added “Specify feed URLs”, which lets you enter an RSS/Atom feed URL directly for each website. Feeds on another domain can be fetched after saving the URL and allowing access. When no feed was auto-discovered, the placeholder reads “Not auto-discovered”.
- When a site newly fails because access has not been allowed, a permission dialog now appears automatically after the check. Allowing access from “Allow” runs the check again.
- Until you choose a theme manually, the theme now follows your Chrome/OS light/dark setting automatically. Choosing with the button saves your choice and gives it priority.
- Improved English wording and the behavior of “Allow site access”.

### v0.9.5

- Fixed settings and selection changes reordering unreviewed cards, and records from another tab being overwritten by an older tab.
- Shortened feed discovery waits and stopped storing oversized embedded thumbnails.
- Included the license text (LICENSE) in the ZIP.

### v0.9.4

- Fixed unreviewed cards sometimes changing order when checking or unchecking items.

### v0.9.3

- Added `/rss.xml` and `/rss/index` as website feed candidates. They are tried only when the existing candidates do not find a feed.

### v0.9.2

- Improved thumbnail fetching for websites, including images in article bodies and feeds in other formats. Empty thumbnails on existing unreviewed articles are also filled in on the next check.
- When a site’s feed is on a different domain and cannot be fetched, its access can now be allowed with “Allow site access” when a message asks for it.
- Feeds whose latest article is over 90 days old are now shown as such.

### v0.9.1

- Added a Japanese/English language switch for the interface.
- Changed the card filter’s default from “All channels” to “All sources”.
- Included Japanese and English README.txt files (README.txt / README.en.txt) in the ZIP.

### v0.9.0

- Added guidance on creating a bookmark folder to the first-run instructions.
- Added search by title or channel name and filtering by source for unreviewed items.
- Fetch failures during a check now show a count in the status display and reasons in the “Check for new content” panel.
- Other tasks can no longer be started while importing a channel subscriptions CSV or exporting records.
- Fixed YouTube Shorts fetching. Shorts skipped while “Include YouTube Shorts” was off can now be fetched after turning it on, in checks and in “Add older videos”.
- Moved “Include YouTube Shorts” to the “Check for new content” panel. Turning it off no longer removes Shorts already in your unreviewed list.
- Videos added by “Add older videos” now show their length. A confirmation appears first when more than 300 items will be added.

### v0.1.11

- Video cards now show the video length at the bottom right of the thumbnail.
- Added channel subscriptions CSV import and an option to stop monitoring imported channels.
- Move between cards with the arrow keys and toggle checks with the space key.
- Moved the “List” button to the right end of the third line of the title.
- Fixed a bug that deleted monitored channels when replacing records with an old-format file.
- Other minor bug fixes.

For changes in older versions, see GitHub Releases.

Author: [フルーツ好きのなす](https://github.com/fruits-nasu)
