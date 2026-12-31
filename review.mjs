// 用 Claude API 審查 PR，或直接推到主要分支的改動。不用 claude-code-action：它算 Claude Code 用量，方案附的 API 額度付不了。
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import Anthropic from '@anthropic-ai/sdk'
import { betaTool } from '@anthropic-ai/sdk/helpers/beta/json-schema'
import {
  alreadyReviewed, countIgnored, describePush, EXCLUDED, fitDiff, followUp, markerFor, pickThread, promptFor, pushHeader, readState, render, rulesFor,
  schemaFor, THREAD,
} from './lib.mjs'

const { GITHUB_REPOSITORY: repo, GITHUB_EVENT_NAME: eventName } = process.env
const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'))
const run = (cmd, args, input) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, input })
// 一律在根目錄執行；在子目錄跑，diff 和搜尋只會看到那個資料夾
const root = run('git', ['rev-parse', '--show-toplevel']).trim()
const git = (...args) => run('git', ['-C', root, ...args])
const list = path => JSON.parse(run('gh', ['api', '--paginate', '--slurp', `repos/${repo}/${path}`])).flat()
const send = (method, path, data) => JSON.parse(run('gh', ['api', '-X', method, `repos/${repo}/${path}`, '--input', '-'], JSON.stringify(data)))
const commentsOf = number => list(`issues/${number}/comments?per_page=100`)

/** checkout 只抓了最新一兩層，其他要用的 commit 另外拿；force push 之後舊的 commit 不在任何分支上，指名還是抓得到 */
const fetched = commit => {
  git('-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential', 'fetch', '--quiet', '--depth=1', 'origin', commit)
  return commit
}
const mergeBase = (a, b) => JSON.parse(run('gh', ['api', `repos/${repo}/compare/${a}...${b}`])).merge_base_commit.sha

// 只讀已提交的內容，不碰檔案系統，也不執行 PR 裡的程式
const tools = [
  betaTool({
    name: 'read_file',
    description: '讀 repo 裡一個檔案在這次改動之後的內容，附行號。一次最多 800 行。',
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

/**
 * 上次審過的版本併上現在的目標分支會是什麼內容。拿它跟這次的合併結果比，差的就只有新推的部分：
 * 目標分支的更新兩邊都有，會抵掉；rebase 過但內容沒變也不會重審。
 * 有衝突、commit 已經拿不到時算不出來，回傳 null 改成整份重審。
 */
function treeSince({ head, baseHead }) {
  try {
    const target = git('rev-parse', 'HEAD^1').trim()
    // 目標分支拿掉過 commit，那些改動會重新算進這個 PR，但它們沒在這裡審過，下面的比對也看不出來
    if (baseHead !== target && mergeBase(baseHead, target) !== baseHead) throw new Error('目標分支被改寫過')
    const base = fetched(mergeBase(target, fetched(head)))
    return git('merge-tree', '--write-tree', `--merge-base=${base}`, 'HEAD^1', head).split('\n')[0]
  } catch (err) {
    console.log(`算不出新推的部分，整份重審：${String(err.stderr || err.message).trim().split('\n')[0]}`)
    return null
  }
}

function pullRequest() {
  const { number, head: { sha }, base: { ref } } = event.pull_request
  const previous = commentsOf(number).findLast(c => c.user.login === 'github-actions[bot]' && c.body.startsWith('<!-- claude-review:'))
  const state = readState(previous?.body)
  return {
    kind: 'PR',
    state,
    // 用合併結果裡的那個 commit，不用事件上的：這才是實際審到的內容
    progress: { head: git('rev-parse', 'HEAD^2').trim(), base: ref, baseHead: git('rev-parse', 'HEAD^1').trim() },
    since: () => {
      // 換了目標分支，之前算在別人頭上的改動會變成這個 PR 的，要整份重審
      if (!state || state.base !== ref) return null
      return treeSince(state)
    },
    sha,
    // checkout 拿到的是合併後的 commit，第一個父節點就是目標分支
    from: 'HEAD^1',
    reviewed: marker => previous?.body.startsWith(marker),
    describe: () => JSON.parse(run('gh', ['pr', 'view', number, '--repo', repo, '--json', 'title,body'].map(String))),
    // 改同一則留言，推新的 commit 才不會每次都寄信
    publish: body => previous ? send('PATCH', `issues/comments/${previous.id}`, { body }) : send('POST', `issues/${number}/comments`, { body }),
  }
}

function push() {
  const { before, after, repository } = event
  const about = describePush(event)
  const base = () => {
    if (!/^0+$/.test(before)) return fetched(before)
    // 新分支沒有「之前」：從主要分支岔出來的地方算起；連主要分支都是第一次推，就跟空的比
    if (about.branch === repository.default_branch) return '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
    return fetched(mergeBase(repository.default_branch, after))
  }
  // 沒有地方放結果就先停，不要審完才發現貼不出去
  if (!repository.has_issues) throw new Error('這個 repo 關閉了 Issues，推送審查沒有地方放結果')
  const findThread = () => pickThread(list('issues?state=open&per_page=100'))
  const thread = findThread()
  return {
    kind: '推送',
    sha: after,
    from: base(),
    reviewed: marker => {
      if (thread && alreadyReviewed(commentsOf(thread.number), marker)) return true
      const pr = list(`commits/${after}/pulls`).find(p => p.merged_at && alreadyReviewed(commentsOf(p.number), marker))
      if (pr) console.log(`內容跟已經審過的 PR #${pr.number} 相同`)
      return Boolean(pr)
    },
    describe: () => about,
    header: pushHeader({ repo, ...about, before, after, commits: event.commits }),
    publish: body => {
      const mine = thread ?? findThread() ?? send('POST', 'issues', {
        title: 'Claude 推送審查',
        body: `${THREAD}\n直接推到主要分支、沒有經過 PR 的改動，審查結果都集中在這裡。每次推送一則留言，不管裡面有幾個 commit。\n\n這張 issue 由程式自動建立；關掉之後，下次推送會再開一張新的。`,
      })
      // 兩次推送同時建出兩張時，留編號小的那張
      const kept = thread ?? findThread() ?? mine
      if (kept.number !== mine.number) send('PATCH', `issues/${mine.number}`, { state: 'closed' })
      send('POST', `issues/${kept.number}/comments`, { body })
    },
  }
}

const target = eventName === 'push' ? push() : pullRequest()
// 完整的檔案編號：縮寫長度會隨 repo 大小變，PR 和合併後的推送就比不出是同一份改動
const diff = git('diff', '--no-color', '--full-index', target.from, 'HEAD', '--', '.', ...EXCLUDED)
const ignored = countIgnored(git, target.from, 'HEAD')
const marker = markerFor(diff, ignored)

if (!diff.trim()) console.log(`沒有需要審查的改動（${ignored} 個鎖定檔或自動產生的檔案不送審）`)
else if (target.reviewed(marker)) console.log('改動跟上次審過的一樣，略過')
else {
  const { state } = target
  const since = target.since?.()
  // 上次放不下的檔案這次整份補審，其他檔案只看新推的部分
  const missed = since ? state.skipped.map(file => `:(top,literal)${file}`) : []
  const changes = !since ? diff
    : git('diff', '--no-color', '--full-index', since, 'HEAD', '--', '.', ...EXCLUDED, ...missed.map(p => p.replace(':(top,', ':(top,exclude,')))
      + (missed.length ? git('diff', '--no-color', '--full-index', target.from, 'HEAD', '--', ...missed) : '')
  const { text, skipped } = fitDiff(changes)
  const scope = since && `這次只審上次審過的 ${state.head.slice(0, 8)} 之後新推的部分。`
  const page = result => render({ skipped, ignored, marker, state: target.progress, scope, header: target.header, repo, sha: target.sha, ...result })
  if (!changes.trim()) {
    // 只併了目標分支、rebase 或動到不送審的檔案：不用再問，但要記下審到哪裡，合併後的推送才認得出來
    target.publish(page({ review: { conclusion: state.conclusion, checked: state.checked, findings: [] }, open: state.findings }))
    console.log('上次審過之後沒有新的改動，只更新紀錄')
  } else {
    const { title, body } = target.describe()
    const previous = state?.findings ?? []
    const files = since ? git('diff', '--name-only', target.from, 'HEAD', '--', '.', ...EXCLUDED).split('\n').filter(Boolean) : []
    console.log(since ? `只審新推的部分：${text.length} 字元（整份 ${diff.length}）` : `審整份：${text.length} 字元`)
    const message = await new Anthropic().beta.messages.toolRunner({
      model: 'claude-opus-5-6',
      max_tokens: 32000,
      stream: true, // 回覆可能超過 10 分鐘，SDK 規定要串流
      max_iterations: 30,
      cache_control: { type: 'ephemeral' },
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: schemaFor(previous.length > 0) } },
      system: rulesFor(process.env.ABOUT?.trim(), target.kind),
      tools,
      messages: [{ role: 'user', content: promptFor({ title, body, text, state, incremental: Boolean(since), files }) }],
    }).runUntilDone()
    // 被截斷、拒答或工具用到上限都算失敗，不能當成「沒有問題」
    if (message.stop_reason !== 'end_turn') throw new Error(`審查沒有完成：${message.stop_reason}`)
    const review = JSON.parse(message.content.filter(b => b.type === 'text').at(-1).text)
    const { open, fixed } = followUp(previous, review.previous)
    target.publish(page({ review, open, fixed }))
    console.log(`審查完成，${review.findings.length} 個新問題，${open.length} 個之前的還沒修`, message.usage)
  }
}
