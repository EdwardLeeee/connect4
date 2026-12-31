# 從自己的主機搬四子棋到 Cloudflare

## 遷移前的紀錄

2027-01-01（台灣時間）開始動工時，正式站 `connect4.oraclelee.com/api/health` 回報 3.4.1、connect-four-ai 1.0.0、exact-perfect-play，回應表 66,540 筆。可重建的舊版基準是 tag `v3.4.1`（commit `88f79ed942a2b4909d6447cd768fcb4edc7715c9`）。健康檢查能確認版本，未提供映像 digest。開發分支起點是 `6d7f356`。保留舊 tag 和部署腳本，方便比較。

舊流程由 GitHub Actions 建置 Vue 和 Rust/PyO3 的 Python wheel，測試後發到 GHCR。主機用 Podman、systemd 和 Nginx 啟動單一 Uvicorn。Cloudflare 代理 HTTPS 與 WebSocket。FastAPI 的 GameManager 把工作階段、配對、房間、倒數與比分都放在同一個程序，程序重啟時清空。詳見 [舊部署文件](../deploy.md) 和 [協定](../protocol.md)。

網站對 AI 的每一步透過 WebSocket 送到伺服器。App 則已經在裝置上的 Web Worker 裡執行 WASM，使用相同的回應表。兩邊把棋局整理成同一種 state.snapshot，畫面可以直接沿用。先前的 [手機運算研究](2026-09-ai-on-device.md) 和 [難度驗證](2026-10-ai-difficulty.md) 讓這次遷移可以沿用既有測試資料。

## 為什麼這樣拆

1. 只有 Cloudflare 網站打開 VITE_EDGE_AI。讓每台裝置分擔 AI 搜尋，保留中央優先、三種難度、至少一秒、明確報錯。首次開 AI 局才載入 WASM 與回應表。App 仍可離線開局與跨啟動續局，網站連線才能走棋，重新整理時從同分頁恢復。舊主機版保留原本的伺服器 AI，回切時仍有完整服務。
2. 真人對局由 Worker 後面的 SQLite Durable Object 裁判。原協定從大廳到房內沿用同一條連線，同一個工作階段只能佔一個位置。第一版用單一物件協調全站，房間各存一列，配對和入座可在同一筆交易完成。代價是共享單一物件的吞吐上限。日後若尖峰延遲明顯，再考慮按房間切分並重新設計跨物件入座。
3. [WebSocket 休眠](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)後記憶體會重設。座位、走子、截止時間存入 SQLite，連線標識附在 socket 上。同一個物件只有[一個鬧鐘](https://developers.cloudflare.com/durable-objects/api/alarms/)，每次安排最近期限，重連前也處理到期項目。
4. 原站和新站分開驗證。用[路由](https://developers.cloudflare.com/workers/configuration/routing/routes/)接在既有代理網域前面，讓回切不依賴 DNS 快取。兩套服務的即時房間無法互通，隨機分配部分玩家會拆散配對。切換計畫必須把舊連線與舊網頁版本一併考慮。
