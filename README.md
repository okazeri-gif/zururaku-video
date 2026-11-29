# zururaku-video

動画の視聴ページ（受け取ってから3日で閉じる・視聴の記録）。

- `index.html` … 視聴ページ（GitHub Pages で公開）
- `gas/` … 期限の判定と記録をする Google Apps Script（ウェブアプリ）
- `gas-jicoo-notify/` … Jicooに予約が入ったらDiscordに通知する Google Apps Script（視聴ページとは別のプロジェクト。値は全部スクリプトプロパティ）
- `test/` … テスト（`npm test`）
