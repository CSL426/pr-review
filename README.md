# pr-review

用 Claude 審查 PR，結果貼成一則留言。推新的 commit 會更新同一則，不會一直寄信。

也可以審直接推到 `main`、`dev` 的改動：一次推送不管幾個 commit 都合成一份審，結果集中在一張「Claude 推送審查」issue。

## 接到其他專案

在專案加一個檔案 `.github/workflows/claude-review.yml`，改 `about` 就好：

```yaml
name: Claude Review

on:
  pull_request:
    types: [opened, reopened, ready_for_review, synchronize]
  push:
    branches: [main, dev]

jobs:
  review:
    if: github.event_name == 'pull_request'
    uses: CSL426/pr-review/.github/workflows/review.yml@main
    permissions:
      contents: read
      pull-requests: write
      id-token: write
    with:
      about: 一兩句話說明這個專案是什麼、最怕哪裡出錯

  push:
    if: github.event_name == 'push'
    uses: CSL426/pr-review/.github/workflows/review-push.yml@main
    permissions:
      contents: read
      issues: write
      pull-requests: read
      id-token: write
    with:
      about: 同上
```

只想審 PR 就拿掉 `push:` 觸發和 `push` 這個 job。

再到那個專案的 Settings → Secrets and variables → Actions → Variables 設四個值（識別碼，不是密鑰）：`ANTHROPIC_FEDERATION_RULE_ID`、`ANTHROPIC_ORGANIZATION_ID`、`ANTHROPIC_SERVICE_ACCOUNT_ID`、`ANTHROPIC_WORKSPACE_ID`。

這個 repo 是私人的時候，只有 CSL426 的私人專案能呼叫。

## 怎麼運作

- 直接呼叫 Claude API，不用 `claude-code-action`：後者算 Claude Code 用量，Max 方案附的 API 額度付不了。
- 用 GitHub 的短期身分換 Claude 憑證，不存金鑰。Claude Console 的規則只認從這個 repo 的 `review.yml@main` 和 `review-push.yml@main` 發出的請求。
- 模型只能讀檔和搜尋已提交的內容，不能改檔，也不執行 PR 裡的程式。
- 只報 P0～P2 的實際問題，附檔案行號、重現步驟和建議修法。
- PR 合併產生的推送，內容跟審過的 PR 一樣就略過；合併時多了別的改動才會整份再審。
- 推送審查需要 repo 開著 Issues，關著會直接失敗，不會默默跳過。
- PR 第一次審整份，之後再推只審新推的部分。併進目標分支或 rebase 帶來的別人的改動不算，也不會因此重審。
- 之前的問題會逐條確認，模型明確說修好才從留言拿掉，沒把握的繼續留著。
- 換了目標分支、目標分支被 force push 拿掉 commit、跟目標分支衝突，或上次審過的 commit 已經拿不到時，整份重審。想手動重審整份，刪掉那則審查留言再推一次。
- 代價：只看新推的部分、強度用 `medium`，跨好幾次推送才看得出來的深層問題比較可能漏掉。
- 草稿和 fork 來的 PR 不審；改動跟上次審過的一樣就略過；改動太大時列出沒審到的檔案，下次再推時補審。
- 送審內容 Anthropic 會保留 30 天（Opus 5.6 的規定）。
- 被截斷、拒答或額度用完時檢查會失敗，不會當成沒問題。

## 開發

`pnpm install`、`pnpm test`。端到端測試要在 Linux 或 WSL 跑，Windows 會略過。改 `main` 會立刻影響所有接上的專案，所以先開 PR。
