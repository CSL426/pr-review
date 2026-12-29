// 用真的 git、假的 gh 和假的 Claude 伺服器跑完整流程
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { THREAD } from '../lib.mjs'

const script = path.resolve(import.meta.dirname, '../review.mjs')
// gh 換成讀寫一個 JSON 檔；沒對應到的呼叫一律失敗，測試才會發現多打了什麼
const fakeGh = `#!/usr/bin/env node
const fs = require('node:fs'), args = process.argv.slice(2), db = JSON.parse(fs.readFileSync(process.env.FAKE_DB))
const save = () => fs.writeFileSync(process.env.FAKE_DB, JSON.stringify(db))
const bot = { login: 'github-actions[bot]' }
if (args[0] === 'pr') { console.log(JSON.stringify({ title: 't', body: 'b' })); process.exit() }
const method = args.includes('-X') ? args[args.indexOf('-X') + 1] : 'GET'
const url = args.find(a => a.startsWith('repos/')).replace('repos/o/r/', '').replace(/\\?.*/, '')
const data = method === 'GET' ? null : JSON.parse(fs.readFileSync(0, 'utf8'))
const out = value => console.log(JSON.stringify(args.includes('--slurp') ? [value] : value))
let m
if (url === 'issues' && method === 'GET') out(db.issues)
else if (url === 'issues') { const i = { number: 100 + db.issues.length, state: 'open', user: bot, ...data }; db.issues.push(i); save(); out(i) }
else if ((m = url.match(/^issues\\/(\\d+)\\/comments$/))) {
  db.comments[m[1]] ??= []
  if (method === 'POST') { db.comments[m[1]].push({ id: 1, user: bot, ...data }); save(); out({}) } else out(db.comments[m[1]])
} else if (/^commits\\/\\w+\\/pulls$/.test(url)) out(db.pulls)
else if (url.startsWith('compare/')) out({ merge_base_commit: { sha: db.mergeBase } })
else { console.error('unexpected gh call', args.join(' ')); process.exit(1) }
`

async function withProject(work) {
  const dir = mkdtempSync(path.join(tmpdir(), 'pr-review-e2e-')), at = name => path.join(dir, name)
  const git = (cwd, ...args) => execFileSync('git', ['-C', at(cwd), '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { encoding: 'utf8' }).trim()
  const asked = []
  let stop = 'end_turn'
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', c => { raw += c }).on('end', () => {
      asked.push(JSON.parse(raw))
      const text = JSON.stringify({ conclusion: '有一個問題', checked: 'a.js', findings: [{ severity: 'P1', file: 'a.js', line: 1, problem: '壞了', steps: 's', fix: 'f' }] })
      const events = [
        { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'x', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } },
        { type: 'message_stop' },
      ]
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''))
    })
  })
  await new Promise(ready => server.listen(0, '127.0.0.1', ready))
  try {
    for (const d of ['origin.git', 'dev', 'bin']) mkdirSync(at(d))
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', at('origin.git')])
    git('origin.git', 'config', 'uploadpack.allowAnySHA1InWant', 'true')
    execFileSync('git', ['init', '-q', '-b', 'main', at('dev')])
    git('dev', 'remote', 'add', 'origin', `file://${at('origin.git')}`)
    writeFileSync(at('bin/gh'), fakeGh)
    chmodSync(at('bin/gh'), 0o755)
    writeFileSync(at('db.json'), JSON.stringify({ issues: [], comments: {}, pulls: [] }))
    const db = change => {
      const value = JSON.parse(readFileSync(at('db.json')))
      if (change) { change(value); writeFileSync(at('db.json'), JSON.stringify(value)) }
      return value
    }
    const commit = (file, text, message = file) => {
      writeFileSync(path.join(at('dev'), file), text)
      git('dev', 'add', '-A')
      git('dev', 'commit', '-qm', message)
      return git('dev', 'rev-parse', 'HEAD')
    }
    /** 跟 Actions 一樣：只抓一層的 checkout，再執行審查 */
    const review = async (eventName, event, { ref = 'main', depth = 1 } = {}) => {
      if (existsSync(at('work'))) rmSync(at('work'), { recursive: true })
      execFileSync('git', ['clone', '-q', '--depth', String(depth), '--branch', ref, `file://${at('origin.git')}`, at('work')])
      writeFileSync(at('event.json'), JSON.stringify(event))
      return new Promise(done => execFile(process.execPath, [script], {
        cwd: at('work'),
        env: {
          ...process.env, PATH: `${at('bin')}${path.delimiter}${process.env.PATH}`, FAKE_DB: at('db.json'),
          GITHUB_REPOSITORY: 'o/r', GITHUB_EVENT_NAME: eventName, GITHUB_EVENT_PATH: at('event.json'),
          ANTHROPIC_API_KEY: 'x', ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
        },
      }, (err, stdout, stderr) => done({ failed: Boolean(err), out: stdout + stderr })))
    }
    const pushed = (before, after, more = {}) => ({
      ref: 'refs/heads/main', before, after, commits: [{ id: after, message: '改 a\n\n再改 b' }],
      repository: { default_branch: 'main', has_issues: true }, ...more,
    })
    await work({ git, commit, review, pushed, db, asked, stopWith: reason => { stop = reason } })
  } finally {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

const ZERO = '0'.repeat(40)
// 假的 gh 是有 shebang 的腳本，Windows 不能直接執行
const e2e = (name, run) => test(name, { skip: process.platform === 'win32' }, run)

e2e('一次推多個 commit 只審一次，合成一份差異，結果貼到同一張 issue', () => withProject(async ({ git, commit, review, pushed, db, asked }) => {
  const before = commit('a.js', '1\n')
  git('dev', 'push', '-q', 'origin', 'main')
  commit('a.js', '2\n')
  const after = commit('b.js', 'b\n')
  git('dev', 'push', '-q', 'origin', 'main')

  const first = await review('push', pushed(before, after))
  assert.ok(!first.failed, first.out)
  assert.equal(asked.length, 1)
  const prompt = JSON.stringify(asked[0].messages)
  assert.match(prompt, /a\/a\.js/)
  assert.match(prompt, /b\/b\.js/)
  assert.match(asked[0].system[0]?.text ?? asked[0].system, /審查一個 GitHub 推送/)
  assert.equal(db().issues.length, 1)
  assert.ok(db().issues[0].body.startsWith(THREAD))
  assert.match(db().comments[100][0].body, new RegExp(`<!-- claude-push:${after} -->`))
  assert.match(db().comments[100][0].body, new RegExp(`blob/${after}/a\\.js#L1`))

  // 重跑同一次推送不重審；下一次推送沿用同一張 issue
  await review('push', pushed(before, after))
  assert.equal(asked.length, 1)
  const next = commit('c.js', 'c\n')
  git('dev', 'push', '-q', 'origin', 'main')
  await review('push', pushed(after, next))
  assert.equal(db().issues.length, 1)
  assert.equal(db().comments[100].length, 2)
}))

e2e('審過的 PR 合併進來不重審，合併時多了別的改動就要審', () => withProject(async ({ git, commit, review, pushed, db, asked }) => {
  const before = commit('a.js', '1\n')
  git('dev', 'push', '-q', 'origin', 'main')
  git('dev', 'switch', '-qc', 'feat')
  const head = commit('a.js', '2\n')
  git('dev', 'switch', '-q', 'main')
  git('dev', 'merge', '-q', '--no-ff', '-m', 'merge', 'feat')
  git('dev', 'push', '-q', 'origin', 'main:pull')
  const pr = await review('pull_request', { pull_request: { number: 7, head: { sha: head } } }, { ref: 'pull', depth: 2 })
  assert.ok(!pr.failed, pr.out)
  assert.equal(db().comments[7].length, 1)

  db(value => { value.pulls = [{ number: 7, merged_at: 'x' }] })
  git('dev', 'push', '-q', 'origin', 'main')
  const merged = git('dev', 'rev-parse', 'HEAD')
  const same = await review('push', pushed(before, merged))
  assert.match(same.out, /已經審過的 PR #7/)
  assert.equal(asked.length, 1)
  assert.equal(db().issues.length, 0)

  const extra = commit('b.js', 'b\n')
  git('dev', 'push', '-q', 'origin', 'main')
  await review('push', pushed(before, extra))
  assert.equal(asked.length, 2)
}))

e2e('force push 之後舊的 commit 不在分支上，還是比得出改了什麼', () => withProject(async ({ git, commit, review, pushed, asked }) => {
  const base = commit('a.js', '1\n')
  const before = commit('old.js', 'old\n')
  git('dev', 'push', '-q', 'origin', 'main')
  git('dev', 'reset', '-q', '--hard', base)
  const after = commit('new.js', 'new\n')
  git('dev', 'push', '-qf', 'origin', 'main')
  const result = await review('push', pushed(before, after))
  assert.ok(!result.failed, result.out)
  assert.match(JSON.stringify(asked[0].messages), /old\.js[\s\S]*deleted file|deleted file[\s\S]*old\.js|new\.js[\s\S]*old\.js/)
}))

e2e('新分支從岔出來的地方算，第一次推主要分支跟空的比', () => withProject(async ({ git, commit, review, pushed, db, asked }) => {
  const base = commit('a.js', '1\n')
  git('dev', 'push', '-q', 'origin', 'main')
  await review('push', pushed(ZERO, base))
  assert.match(JSON.stringify(asked[0].messages), /a\.js/)
  git('dev', 'switch', '-qc', 'dev')
  const after = commit('b.js', 'b\n')
  git('dev', 'push', '-q', 'origin', 'dev')
  db(value => { value.mergeBase = base })
  const result = await review('push', pushed(ZERO, after, { ref: 'refs/heads/dev' }), { ref: 'dev' })
  assert.ok(!result.failed, result.out)
  const prompt = JSON.stringify(asked[1].messages)
  assert.match(prompt, /b\.js/)
  assert.doesNotMatch(prompt, /a\/a\.js/)
}))

e2e('審查沒完成或沒有地方放結果都要失敗，不能顯示通過', () => withProject(async ({ git, commit, review, pushed, db, asked, stopWith }) => {
  const before = commit('a.js', '1\n')
  git('dev', 'push', '-q', 'origin', 'main')
  const after = commit('a.js', '2\n')
  git('dev', 'push', '-q', 'origin', 'main')
  const closed = await review('push', pushed(before, after, { repository: { default_branch: 'main', has_issues: false } }))
  assert.ok(closed.failed)
  assert.equal(asked.length, 0)
  stopWith('max_tokens')
  const cut = await review('push', pushed(before, after))
  assert.ok(cut.failed)
  assert.match(cut.out, /審查沒有完成：max_tokens/)
  assert.equal(db().issues.length, 0)
}))
