// 用 Claude API 審查 PR。不用 claude-code-action：它算 Claude Code 用量，方案附的 API 額度付不了。
import { execFileSync } from 'node:child_process'
import Anthropic from '@anthropic-ai/sdk'
import { betaTool } from '@anthropic-ai/sdk/helpers/beta/json-schema'
import { EXCLUDED, fitDiff, markerFor, render, rulesFor, SCHEMA } from './lib.mjs'

const { GITHUB_REPOSITORY: repo, PR_NUMBER: pr, HEAD_SHA: sha } = process.env
const run = (cmd, args, input) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, input })
// 一律在根目錄執行；在子目錄跑，diff 和搜尋只會看到那個資料夾
const root = run('git', ['rev-parse', '--show-toplevel']).trim()
const git = (...args) => run('git', ['-C', root, ...args])

// 只讀已提交的內容，不碰檔案系統，也不執行 PR 裡的程式
const tools = [
  betaTool({
    name: 'read_file',
    description: '讀 repo 裡一個檔案在這個 PR 合併後的內容，附行號。一次最多 800 行。',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['path'],
      properties: { path: { type: 'string' }, start: { type: 'integer', description: '從第幾行開始，預設 1' } },
    },
    run: ({ path, start = 1 }) => {
      const lines = git('show', `HEAD:${path}`).split('\n'), from = Math.max(1, start)
      const page = lines.slice(from - 1, from + 799).map((l, i) => `${from + i}\t${l}`).join('\n')
      return page + (lines.length > from + 799 ? `\n（共 ${lines.length} 行，還沒完）` : '')
    },
  }),
  betaTool({
    name: 'search',
    description: '在整個 repo 找一段固定文字，回傳檔名、行號與那一行，最多 100 筆。',
    inputSchema: { type: 'object', additionalProperties: false, required: ['text'], properties: { text: { type: 'string' } } },
    run: ({ text }) => {
      try {
        return git('grep', '-n', '-I', '-F', '-e', text, 'HEAD', '--', '.', ...EXCLUDED)
          .split('\n').slice(0, 100).map(l => l.replace(/^HEAD:/, '').slice(0, 300)).join('\n')
      } catch (err) {
        if (err.status === 1) return '找不到'
        throw err
      }
    },
  }),
]

// checkout 拿到的是合併後的 commit，第一個父節點就是目標分支
const diff = git('diff', '--no-color', 'HEAD^1', 'HEAD', '--', '.', ...EXCLUDED)
const marker = markerFor(diff)
const changed = (...only) => git('diff', '--name-only', 'HEAD^1', 'HEAD', '--', '.', ...only).split('\n').filter(Boolean).length
const ignored = changed() - changed(...EXCLUDED)
const comments = JSON.parse(run('gh', ['api', '--paginate', '--slurp', `repos/${repo}/issues/${pr}/comments`])).flat()
const previous = comments.findLast(c => c.user.login === 'github-actions[bot]' && c.body.startsWith('<!-- claude-review:'))

if (!diff.trim()) console.log(`沒有需要審查的改動（${ignored} 個鎖定檔或自動產生的檔案不送審）`)
else if (previous?.body.startsWith(marker)) console.log('改動跟上次審過的一樣，略過')
else {
  const { text, skipped } = fitDiff(diff)
  const { title, body } = JSON.parse(run('gh', ['pr', 'view', pr, '--repo', repo, '--json', 'title,body']))
  const message = await new Anthropic().beta.messages.toolRunner({
    model: 'claude-opus-5-6',
    max_tokens: 32000,
    stream: true, // 回覆可能超過 10 分鐘，SDK 規定要串流
    max_iterations: 30,
    cache_control: { type: 'ephemeral' },
    output_config: { effort: 'high', format: { type: 'json_schema', schema: SCHEMA } },
    system: rulesFor(process.env.ABOUT?.trim()),
    tools,
    messages: [{ role: 'user', content: `標題：${title}\n\n說明：\n${body}\n\n改動：\n${text}` }],
  }).runUntilDone()
  // 被截斷、拒答或工具用到上限都算失敗，不能當成「沒有問題」
  if (message.stop_reason !== 'end_turn') throw new Error(`審查沒有完成：${message.stop_reason}`)
  const review = JSON.parse(message.content.filter(b => b.type === 'text').at(-1).text)
  const comment = JSON.stringify({ body: render({ review, skipped, ignored, marker, repo, sha }) })
  // 改同一則留言，推新的 commit 才不會每次都寄信
  if (previous) run('gh', ['api', '-X', 'PATCH', `repos/${repo}/issues/comments/${previous.id}`, '--input', '-'], comment)
  else run('gh', ['api', `repos/${repo}/issues/${pr}/comments`, '--input', '-'], comment)
  console.log(`審查完成，${review.findings.length} 個問題`, message.usage)
}
