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
const fs = require('node:fs'), { execFileSync } = require('node:child_process'), args = process.argv.slice(2), db = JSON.parse(fs.readFileSync(process.env.FAKE_DB))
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
else if ((m = url.match(/^issues\\/comments\\/(\\d+)$/)) && method === 'PATCH') { Object.assign(Object.values(db.comments).flat().find(c => c.id === Number(m[1])), data); save(); out({}) }
else if (url.startsWith('compare/')) out({ merge_base_commit: { sha: execFileSync('git', ['-C', process.env.FAKE_ORIGIN, 'merge-base', ...url.slice(8).split('...')], { encoding: 'utf8' }).trim() } })
else { console.error('unexpected gh call', args.join(' ')); process.exit(1) }
`

async function withProject(work) {
  const dir = mkdtempSync(path.join(tmpdir(), 'pr-review-e2e-')), at = name => path.join(dir, name)
  const git = (cwd, ...args) => execFileSync('git', ['-C', at(cwd), '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { encoding: 'utf8' }).trim()
  const asked = []
  let stop = 'end_turn', answer = {}
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', c => { raw += c }).on('end', () => {
      asked.push(JSON.parse(raw))
      const text = JSON.stringify({ conclusion: '有一個問題', checked: 'a.js', findings: [{ severity: 'P1', file: 'a.js', line: 1, problem: '壞了', steps: 's', fix: 'f' }], ...answer })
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
          ...process.env, PATH: `${at('bin')}${path.delimiter}${process.env.PATH}`, FAKE_DB: at('db.json'), FAKE_ORIGIN: at('origin.git'),
          GITHUB_REPOSITORY: 'o/r', GITHUB_EVENT_NAME: eventName, GITHUB_EVENT_PATH: at('event.json'),
          ANTHROPIC_API_KEY: 'x', ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
        },
      }, (err, stdout, stderr) => done({ failed: Boolean(err), out: stdout + stderr })))
    }
    const pushed = (before, after, more = {}) => ({
      ref: 'refs/heads/main', before, after, commits: [{ id: after, message: '改 a\n\n再改 b' }],
      repository: { default_branch: 'main', has_issues: true }, ...more,
    })
    /** 跟 GitHub 一樣把 feat 併進目標分支的最新版，再審那個合併結果；回傳這次送給模型的內容，沒問模型就是 null */
    const reviewPr = async ({ base = 'main', drop } = {}) => {
      const head = git('dev', 'rev-parse', 'feat'), count = asked.length
      git('dev', 'push', '-qf', 'origin', 'feat', base)
      git('dev', 'switch', '-q', '--detach', base)
      git('dev', 'merge', '-q', '--no-ff', '-m', 'merge', 'feat')
      git('dev', 'push', '-qf', 'origin', 'HEAD:refs/heads/pull')
      git('dev', 'switch', '-q', 'feat')
      if (drop) { git('origin.git', 'reflog', 'expire', '--expire=now', '--all'); git('origin.git', 'gc', '-q', '--prune=now') }
      const result = await review('pull_request', { pull_request: { number: 7, head: { sha: head }, base: { ref: base } } }, { ref: 'pull', depth: 2 })
      assert.ok(!result.failed, result.out)
      return { head, out: result.out, prompt: asked.length > count ? asked.at(-1).messages[0].content : null, comment: db().comments[7].at(-1).body }
    }
    await work({ git, commit, review, reviewPr, pushed, db, asked, stopWith: reason => { stop = reason }, answerWith: value => { answer = value } })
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
  const pr = await review('pull_request', { pull_request: { number: 7, head: { sha: head }, base: { ref: 'main' } } }, { ref: 'pull', depth: 2 })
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

e2e('新分支從岔出來的地方算，第一次推主要分支跟空的比', () => withProject(async ({ git, commit, review, pushed, asked }) => {
  const base = commit('a.js', '1\n')
  git('dev', 'push', '-q', 'origin', 'main')
  await review('push', pushed(ZERO, base))
  assert.match(JSON.stringify(asked[0].messages), /a\.js/)
  git('dev', 'switch', '-qc', 'dev')
  const after = commit('b.js', 'b\n')
  git('dev', 'push', '-q', 'origin', 'dev')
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

const LINES = Array.from({ length: 40 }, (_, i) => `line ${i}`)
const edited = (...changes) => LINES.map((l, i) => changes.find(c => c[0] === i)?.[1] ?? l).join('\n') + '\n'

e2e('再推只送新推的部分，之前的問題要確認修好才會消失', () => withProject(async ({ git, commit, reviewPr, db, asked, answerWith }) => {
  commit('a.js', edited())
  git('dev', 'switch', '-qc', 'feat')
  commit('a.js', edited([2, 'first change']))
  const first = await reviewPr()
  assert.match(first.prompt, /first change/)
  assert.doesNotMatch(first.prompt, /上次的問題/)
  assert.equal(asked[0].output_config.effort, 'medium')

  // 模型漏答時當成還沒修，不能變成沒問題
  commit('a.js', edited([2, 'first change'], [30, 'second change']))
  answerWith({ conclusion: '還有舊的', findings: [], previous: [] })
  const second = await reviewPr()
  assert.match(second.prompt, /second change/)
  assert.doesNotMatch(second.prompt, /\+first change/)
  assert.match(second.prompt, /上次的問題[\s\S]*壞了/)
  assert.ok(asked[1].output_config.format.schema.required.includes('previous'))
  assert.match(second.comment, /\*\*P1\*\* 壞了/)
  assert.match(second.comment, new RegExp(`blob/${first.head}/a\\.js#L1\\)（之前提過）`))
  assert.match(second.comment, new RegExp(`只審上次審過的 ${first.head.slice(0, 8)} 之後`))
  assert.doesNotMatch(second.comment, /沒有發現需要修的問題/)

  commit('a.js', edited([2, 'fixed'], [30, 'second change']))
  answerWith({ findings: [], previous: [{ id: 0, fixed: true }] })
  const third = await reviewPr()
  assert.match(third.prompt, /\+fixed/)
  assert.doesNotMatch(third.prompt, /\+second change/)
  assert.match(third.comment, /沒有發現需要修的問題[\s\S]*已修好：壞了/)
  assert.equal(db().comments[7].length, 1)
}))

e2e('併進目標分支或 rebase 都不把別人的改動當成新推的，合併後也認得出審過', () => withProject(async ({ git, commit, review, reviewPr, pushed, db, asked, answerWith }) => {
  commit('a.js', edited())
  git('dev', 'switch', '-qc', 'feat')
  commit('a.js', edited([2, 'first change']))
  await reviewPr()

  // 目標分支改了同一個檔案，再併進來：沒有新東西，不問模型，問題還留著
  git('dev', 'switch', '-q', 'main')
  commit('a.js', edited([30, 'from main']))
  git('dev', 'switch', '-q', 'feat')
  git('dev', 'merge', '-q', '-m', 'merge main', 'main')
  const merged = await reviewPr()
  assert.equal(merged.prompt, null)
  assert.match(merged.comment, /壞了/)

  answerWith({ findings: [], previous: [{ id: 0, fixed: true }] })
  git('dev', 'switch', '-q', 'main')
  commit('b.js', 'more from main\n')
  git('dev', 'switch', '-q', 'feat')
  git('dev', 'merge', '-q', '-m', 'merge main', 'main')
  commit('c.js', 'mine\n')
  const mixed = await reviewPr()
  assert.match(mixed.prompt, /\+mine/)
  assert.doesNotMatch(mixed.prompt, /from main/)

  // rebase 改寫了每個 commit，內容多一行
  git('dev', 'reset', '-q', '--soft', 'main')
  git('dev', 'commit', '-qm', 'squashed')
  commit('d.js', 'after rebase\n')
  const rebased = await reviewPr()
  assert.match(rebased.prompt, /\+after rebase/)
  assert.doesNotMatch(rebased.prompt, /\+mine|\+first change/)

  const count = asked.length, before = git('dev', 'rev-parse', 'main')
  git('dev', 'switch', '-q', 'main')
  git('dev', 'merge', '-q', '--no-ff', '-m', 'merge', 'feat')
  git('dev', 'push', '-q', 'origin', 'main')
  db(value => { value.pulls = [{ number: 7, merged_at: 'x' }] })
  const push = await review('push', pushed(before, git('dev', 'rev-parse', 'HEAD')))
  assert.match(push.out, /已經審過的 PR #7/)
  assert.equal(asked.length, count)
}))

e2e('算不出新推的部分就整份重審，之前的問題照樣追', () => withProject(async ({ git, commit, reviewPr }) => {
  commit('a.js', edited())
  git('dev', 'branch', 'other')
  git('dev', 'switch', '-qc', 'feat')
  commit('a.js', edited([2, 'first change']))
  await reviewPr()

  // 換目標分支
  commit('b.js', 'second\n')
  const moved = await reviewPr({ base: 'other' })
  assert.match(moved.prompt, /\+first change[\s\S]*\+second/)
  assert.match(moved.prompt, /上次的問題/)

  // 上次審過的 commit 已經被清掉
  git('dev', 'reset', '-q', '--hard', 'main')
  commit('c.js', 'rewritten\n')
  const lost = await reviewPr({ base: 'other', drop: true })
  assert.match(lost.out, /整份重審/)
  assert.match(lost.prompt, /\+rewritten/)
  assert.doesNotMatch(lost.comment, /只審上次/)

  // 目標分支現在跟上次審過的版本衝突
  git('dev', 'switch', '-q', 'other')
  commit('c.js', 'conflict\n')
  git('dev', 'switch', '-q', 'feat')
  git('dev', 'merge', '-q', '-X', 'ours', '-m', 'merge', 'other')
  commit('d.js', 'more\n')
  const conflict = await reviewPr({ base: 'other' })
  assert.match(conflict.out, /整份重審/)
  assert.match(conflict.prompt, /\+rewritten[\s\S]*\+more/)
}))

e2e('目標分支被 force push 拿掉的改動，會重新算進這個 PR，要整份重審', () => withProject(async ({ git, commit, reviewPr }) => {
  commit('a.js', '1\n')
  git('dev', 'switch', '-qc', 'parent')
  commit('x.js', 'from parent\n')
  git('dev', 'switch', '-qc', 'feat')
  commit('b.js', 'mine\n')
  assert.doesNotMatch((await reviewPr({ base: 'parent' })).prompt, /from parent/)

  git('dev', 'switch', '-q', 'parent')
  git('dev', 'reset', '-q', '--hard', 'main')
  commit('z.js', 'replaced\n')
  git('dev', 'switch', '-q', 'feat')
  commit('c.js', 'more\n')
  const next = await reviewPr({ base: 'parent' })
  assert.match(next.prompt, /\+from parent/)
  assert.doesNotMatch(next.comment, /只審上次/)
}))

e2e('上次放不下的檔案，下次再推時補審', () => withProject(async ({ git, commit, reviewPr }) => {
  commit('a.js', '1\n')
  git('dev', 'switch', '-qc', 'feat')
  commit('big1.js', `${'x'.repeat(200)}\n`.repeat(1000))
  commit('big2.js', `${'y'.repeat(200)}\n`.repeat(1000))
  assert.match((await reviewPr()).comment, /沒有審到：big2\.js/)
  commit('c.js', 'small\n')
  const next = await reviewPr()
  assert.match(next.prompt, /\+small[\s\S]*\+yyy/)
  assert.doesNotMatch(next.prompt, /\+xxx/)
  assert.doesNotMatch(next.comment, /沒有審到/)
}))
