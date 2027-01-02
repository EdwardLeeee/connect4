# 四子棋從自架主機搬到 Cloudflare 的上線紀錄

本文時間均為 2027 年 1 月 1 日台灣時間。用來補充 [v3.5.0 內的遷移筆記](https://github.com/EdwardLeeee/connect4/blob/v3.5.0/docs/research/2027-01-cloudflare.md) 與 [切換和回復操作手冊](https://github.com/EdwardLeeee/connect4/blob/v3.5.0/docs/cloudflare.md)。

## 先把不能丟的東西列出來

遷移前網站的 FastAPI、WebSocket 和原生求解器都在同一個 Podman 容器。主機上單一程序知道誰在排隊、每間房裡有哪些人、輪到誰下。iOS 和 Android 原本就能在裝置上跑 AI。遷移時要保住的有三件事。

1. 新舊 AI 在相同條件下選到相同的一手。Super AI 保留精確求解，失敗時明確報錯。網站沿用 App 的 Web Worker、WASM、回應表和難度選擇，開 AI 局才下載。App 可離線，網站仍需連線，分頁內重整可續局。
2. 真人局的角色、落子和勝負都由後端決定。配對和房間在同一個 Durable Object，SQLite 保存狀態，WebSocket 支援休眠。這個取捨簡化了入座與搶回席位的競爭，尖峰時同一個物件也會是擴充限制。
3. 既有玩家不應因為我們換主機而被趕下線。兩套狀態不共用，百分比分流可能讓邀請人和受邀人進到不同的服務。因此維持原 DNS、主機、Nginx 和 Podman，只在確認閒置後接管兩個網域的 HTTPS 路由。以秒為間隔的抽查仍可能漏掉最後一刻的新連線。

## 可重查的版本

| 項目 | 紀錄 |
|---|---|
| 回切版本 | [v3.4.1](https://github.com/EdwardLeeee/connect4/tree/v3.4.1)，88f79ed，原生引擎 1.0.0，66,540 筆回應 |
| 開發及發版 | [#167](https://github.com/EdwardLeeee/connect4/pull/167) 與 [#168](https://github.com/EdwardLeeee/connect4/pull/168) |
| 新版 | [v3.5.0](https://github.com/EdwardLeeee/connect4/releases/tag/v3.5.0)，b64d214991bf3fc8628efd72ad2ccd6ca429887e |
| 發版驗收 | [PR CI](https://github.com/EdwardLeeee/connect4/actions/runs/53089638783)、[Mobile](https://github.com/EdwardLeeee/connect4/actions/runs/53089638727)、[tag CI](https://github.com/EdwardLeeee/connect4/actions/runs/53091113188) |
| 網站封裝檔 | connect4-edge-site，25 個檔案，ZIP SHA-256 為 97c5d02c6d7713f69c62b588d992fa247bce36dea961db04408811a5ba099374 |
| Cloudflare 測試版本 | f656e1ac-c3cf-4606-9dda-15f55ae130a9 |
| Cloudflare 候選版本 | 166e575f-9f12-4ccc-96fe-afd86a8fb23e |

## 值得寫進心得的轉折

- 用兩個獨立瀏覽器環境經邀請連結進房，走七步結束一局，再讓上一局後手先下。斷線試驗則刻意在兩名玩家都離線時重新部署測試站。房號、第一手和輪次恢復，第二手在 6.275 秒內走完。這是一次觀察值，不能當成服務時限。
- 用 Chromium、WebKit 開局並重整，檢查三種難度的棋局確實留在裝置。用觸控模擬走五回合，與原生測試資料核對每一步，並檢查瀏覽器實收 WASM 和回應表的位元組。未向伺服器傳送 AI 棋步。
- 發版前檢查 Wrangler 4.177.0 發現空路由會跳過更新。新腳本要求 Worker 名稱與路由同時相符才移除，回讀 Cloudflare 設定並檢查真實網址。13:12 在正式網域的獨立路徑接上新版本再撤回，舊站仍可用。
- 發版腳本的等候上限是 20 分鐘。這次修正回切後重新執行 CI，超過等候時間。確認 PR 已通過必要檢查、自動合併、尚無同名 tag，再從原腳本最後的標記步驟接續。未再次提升版本。
- 13:20，原主機從空閒變為一條連線，切換自動停止。公開健康檢查仍為 3.4.1。13:21:32 自然歸零，持續觀察 35 秒後，再由腳本從頭驗證。這個事件說明單次查詢無人在線並不足夠，檢查也只記連線數，不需取得玩家資料。
- 13:23 的切換，API、房間、真人局和重新連線都通過，但 Chromium 沒在 20 秒內找到 AI 按鈕。自動撤回兩條路由後，實際網址恢復原版。這次異常無法只靠健康檢查看到。隔離測試路徑和新版獨有的靜態檔讓我們能在原網域重測首頁，同時保持舊站服務。Chromium 和 WebKit 各兩次都成功，測試路由已全部清除。逾時根因仍未確認，無法把它歸因於快取或路由傳播。
- 13:26 再次切換，增加瀏覽器資源載入觀測，沒有降低任何驗收門檻。13:27 正式網址回報 b64d214，13:28:42 完成自動驗收。確認兩個網域的 Apple 關聯檔和 App Store 轉址，公開站實測私人局、重連、換分頁、再來一局、三個 AI 難度與重整。之後又用兩個瀏覽器引擎完整複驗，Super 的五手與原生資料一致。沒有在正式配對佇列裡加入測試玩家。

## 切換後的驗收

- 13:29:28 到 13:44:36，每分鐘從公開網域檢查一次，共 16 次。每次都回報服務正常、版本提交符合 b64d214、後端為 durable-object、求解位置為 client-wasm。這段時間只有抽樣結果，無法據此推論全程零中斷。
- [v3.5.0 手機驗證](https://github.com/EdwardLeeee/connect4/actions/runs/53094618247) 的五個工作全部成功。iOS 模擬器使用正式站，檢查預設暱稱、完成一局 AI、開啟隱私政策與切回 App。獨立的離線、重開續局、邀請和三語安裝檢查也通過。未發布新版到 App Store 或 Google Play。
- 15:01，公開網域仍為 v3.5.0，SSH 連原主機確認 systemd 顯示 active，直接讀取原主機的健康端點仍為 v3.4.1。15:02 再次核對兩個 HTTPS 路由，並從正式網址重跑網頁與 App 協定的私人對戰、重連、分頁接管和再來一局。Chromium 與 WebKit 各自完成三難度和分頁重整檢查。iPhone 實機 Safari 待確認。

## 後續值班

- [正式健康檢查](https://connect4.oraclelee.com/api/health) 要同時核對 version、revision、backend 和 solver.execution。另用瀏覽器開始 AI 對局及重整。健康端點無法驗證使用者端 WASM 或 UI。
- 原主機仍在跑 v3.4.1。切換時舊房間不會搬移，先前開啟的網頁若異常需重新整理。單一工作階段只能有一條主連線，新裝置沿用 App 原有的登入協定。持續觀察 Worker 和 Durable Object 的錯誤及用量。保留原主機到確認穩定且 iPhone 14 Pro Max 實機 Safari 驗收完成。
- 若需回切，從 v3.5.0 獨立工作樹依下列步驟確認舊服務，再移除這次的網域路由。緊急回切會使新版進行中的房間無法接續。後續升級勿再執行首次切換腳本或以測試站預設值覆蓋正式 Worker。

```bash
# 在 v3.5.0 的獨立工作樹根目錄執行
ssh production 'curl -fsS http://127.0.0.1:55555/api/health'
node edge/cutover.mjs rollback
curl -fsS https://connect4.oraclelee.com/api/health
```
