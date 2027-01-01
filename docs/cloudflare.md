# Cloudflare 遷移與回切

從 [遷移紀錄](research/2027-01-cloudflare.md) 看原架構與決策。這是第一次從舊主機導流的操作流程。原主機的 [Podman 部署](deploy.md) 與 Cloudflare 分開維護。

## 建置與驗收

- PR 的 edge 工作另建 `frontend/dist-edge`，只對它指定 `VITE_EDGE_AI=1`。測試會啟動真正的 Workers 執行環境，跑網站與 App 連線協定、斷線、判負、重啟，以及 Chromium 和 WebKit 的 AI 三個難度。成功後上傳 `connect4-edge-site`。既有 backend、frontend、container 與手機檢查照常跑。
- 走受保護的 PR 和 `scripts/release.sh minor`。使用乾淨的發版 tag 工作目錄和該 tag 的成功 CI run。Wrangler 透過本機已登入的帳號操作，不把權杖加到儲存庫。先確認兩個舊網域仍由 Cloudflare 代理、無競爭路由，確認舊主機健康，保持原有 DNS、TLS、Nginx、systemd 與 Podman 不變。
- 以下從 repo 根目錄執行。先設定 `RUN` 為該 tag 的 CI run ID。測試站與候選站要各自使用部署輸出的 workers.dev 網址。不要混用兩者或從正式站跑隨機配對測試。

```bash
set -euo pipefail
REV=$(git rev-parse HEAD)
gh api "repos/EdwardLeeee/connect4/actions/runs/$RUN" | jq -e --arg rev "$REV" '.event=="push" and .head_sha==$rev and .conclusion=="success" and .name=="CI" and (.head_branch|startswith("v"))'
npm ci --prefix edge
npm ci --prefix frontend
test ! -e frontend/dist-edge
gh run download "$RUN" --name connect4-edge-site --dir frontend/dist-edge
(cd edge && npx wrangler deploy --var "REVISION:$REV")
```

以 `STAGING_ORIGIN` 指定測試站網址，供獨立玩家測試。測試站和正式站有不同的 Durable Object 儲存空間。驗收前確認沒有其他玩家在測試站等配對。

```bash
(cd edge && STAGING_ORIGIN="$STAGING_ORIGIN" node --test --test-timeout=65000 test/protocol.test.mjs)
node edge/test/smoke.mjs "$STAGING_ORIGIN" "$REV"
node frontend/edge-smoke.mjs "$STAGING_ORIGIN" chromium
```

## 首次切換

操作使用 Node.js 24.2 以上，與 Wrangler 登入相同帳號。用 `node edge/cutover.mjs preflight` 讀取網域路由，確認能存取並且沒有衝突。第一次建立候選服務前確認 `connect4-edge` 尚未使用。**服務已接手流量後不能直接以預設空路由設定覆蓋正式 Worker**。後續發版要保留既有路由，使用版本上傳和完整版本切換，事先驗證資料格式可回退。勿以分流比例拆開對戰雙方。

```bash
(cd edge && npx wrangler deploy --name connect4-edge --var "REVISION:$REV")
```

設定 `PREVIEW` 為上一步輸出的候選站網址。執行以下命令先測候選站，再試接單一探測路徑、撤回、確認原站，最後才接手兩個 HTTPS 網域。只演練時把 switch 改為 rehearse。需要可透過 `ssh production` 唯讀確認舊服務和連線數。

```bash
node edge/cutover.mjs switch "$PREVIEW"
```

腳本要求發版 tag、CI、伺服器版本、私人房與 AI 驗證通過。在超過 30 秒的重連期間反覆抽查舊主機 55555 連線數，發現連線就停止。抽查不能排除最後一刻的連入。轉接後測正式版、兩個網域的 Apple 連結設定、App Store 跳轉、真人局、重連、AI 與連續健康回應。檢查失敗時由腳本撤回路由。

## 緊急回切

先檢查原主機健康，若切換程序被中斷或上線後異常，在相同工作目錄執行以下命令。

```bash
ssh production 'curl -fsS http://127.0.0.1:55555/api/health'
node edge/cutover.mjs rollback
```

Wrangler 4.177.0 遇到空路由不送出更新，不能用空設定代替回切。腳本使用 Wrangler 的登入身分在程序內呼叫 [Cloudflare Routes API](https://developers.cloudflare.com/api/workers/routes/methods/delete/)，只移除同時符合專用 Worker 和本次兩個網域或探測路徑的路由，讀回確認已移除，保留 Worker 本身與原主機。確認正式站回報舊版原生求解器、回應表已載入。若 CLI 無法使用，從 Cloudflare 管理介面移除 connect4-edge 的兩個路由並再次驗證。舊版與新版不共用連線代碼或進行中的對局。切換時已開啟的舊分頁可能需要重新整理，斷線中的棋局無法跨系統接續。若新站有玩家，非緊急回切也應等到沒有進行中的對局。

## 觀察

正式站健康檢查回報 version、revision、backend 和 solver.execution。網站 AI 要在瀏覽器另測。觀察 Workers 錯誤、Durable Objects 讀寫、每日請求量與連線延遲。免費方案有[每日上限](https://developers.cloudflare.com/durable-objects/platform/pricing/)，超過時要評估回切或調整方案。保留舊站直到確認新服務穩定與 iPhone 實機驗收完成。
