import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  alreadyReviewed, countIgnored, describePush, EXCLUDED, fitDiff, markerFor, pickThread, pushHeader, readState, render, rulesFor, THREAD,
} from '../lib.mjs'

const part = (name, size) => `diff --git a/${name} b/${name}\n+${'x'.repeat(size)}\n`

test('放不下的檔案會列名單，不會默默略過', () => {
  const { text, skipped } = fitDiff(part('a.ts', 10) + part('big.ts', 5000) + part('c.ts', 10), 200)
  assert.match(text, /a\.ts/)
  assert.match(text, /c\.ts/)
  assert.deepEqual(skipped, ['big.ts'])
})

test('留言依嚴重度排序，標出沒審到的檔案，內容不會標記到人', () => {
  const finding = { file: 'src/a b.ts', line: 3, problem: '@someone <!-- x', steps: 's', fix: 'f' }
  const body = render({
    review: { conclusion: '有問題', checked: '權限', findings: [{ ...finding, severity: 'P2' }, { ...finding, severity: 'P0' }] },
    skipped: ['big.ts'], ignored: 2, marker: markerFor('d'), repo: 'o/r', sha: 'abc',
  })
  assert.ok(body.startsWith('<!-- claude-review:'))
  assert.ok(body.indexOf('**P0**') < body.indexOf('**P2**'))
  assert.ok(body.includes('https://github.com/o/r/blob/abc/src/a%20b.ts#L3'))
  assert.ok(body.includes('沒有審到：big.ts'))
  assert.ok(body.includes('另有 2 個鎖定檔'))
  assert.ok(!body.includes('@someone'))
  assert.equal(body.match(/<!--/g).length, 1)
})

test('有寫專案說明就用它，沒寫就請模型看 README', () => {
  assert.match(rulesFor('分帳網站'), /關於這個專案：分帳網站/)
  assert.match(rulesFor(''), /README/)
})

function withRepo(work) {
  const dir = mkdtempSync(path.join(tmpdir(), 'pr-review-'))
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { encoding: 'utf8' })
  const write = (file, text = 'x\n') => {
    mkdirSync(path.join(dir, path.dirname(file)), { recursive: true })
    writeFileSync(path.join(dir, file), text)
  }
  try {
    git('init', '-q')
    work(git, write)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('只排除鎖定檔與產生的檔案，根目錄和子目錄都算', () => withRepo((git, write) => {
  for (const f of ['uv.lock', 'web/pnpm-lock.yaml', 'dist/app.js', 'api/generated/x.py', 'a/lib.min.js', 'main.py', 'web/src/App.tsx', 'db/migrations/1.sql']) write(f)
  git('add', '-A')
  assert.deepEqual(git('ls-files', '--', '.', ...EXCLUDED).trim().split('\n').sort(), ['db/migrations/1.sql', 'main.py', 'web/src/App.tsx'])
}))

test('一般檔案搬進排除的目錄也算沒送審', () => withRepo((git, write) => {
  write('src/x.js', 'a\nb\nc\nd\n')
  git('add', '-A')
  git('commit', '-qm', '1')
  mkdirSync(path.join(git('rev-parse', '--show-toplevel').trim(), 'vendor'))
  git('mv', 'src/x.js', 'vendor/x.js')
  write('uv.lock')
  git('add', '-A')
  git('commit', '-qm', '2')
  assert.equal(countIgnored(git, 'HEAD~1', 'HEAD'), 2)
}))

test('沒送審的數量變了，標記也要變', () => assert.notEqual(markerFor('d', 0), markerFor('d', 1)))

test('推送審查的 issue 只認程式自己開的、還開著的，有兩張時用編號小的', () => {
  const issue = (number, more = {}) => ({ number, state: 'open', user: { login: 'github-actions[bot]' }, body: `${THREAD}\n說明`, ...more })
  assert.equal(pickThread([issue(9), issue(4)]).number, 4)
  assert.equal(pickThread([issue(1, { user: { login: 'stranger' } }), issue(2, { state: 'closed' }), issue(3, { pull_request: {} }), issue(5, { body: null })]), undefined)
})

test('別人貼一樣的標記不算審過', () => {
  const comment = login => [{ user: { login }, body: `${markerFor('d')}\n內容` }]
  assert.ok(alreadyReviewed(comment('github-actions[bot]'), markerFor('d')))
  assert.ok(!alreadyReviewed(comment('stranger'), markerFor('d')))
})

test('一次推送的多個 commit 合成一份說明，標頭連到這次的範圍', () => {
  const commits = [{ id: 'a'.repeat(40), message: 'fix: 一\n\n細節' }, { id: 'b'.repeat(40), message: 'feat: 二' }]
  const about = describePush({ ref: 'refs/heads/main', commits })
  assert.equal(about.title, '推送到 main，2 個 commit')
  assert.match(about.body, /- aaaaaaaa fix: 一[\s\S]*- bbbbbbbb feat: 二/)
  const header = pushHeader({ repo: 'o/r', branch: 'main', before: 'c'.repeat(40), after: 'b'.repeat(40), commits })
  assert.ok(header.startsWith(`<!-- claude-push:${'b'.repeat(40)} -->`))
  assert.match(header, /2 個 commit · \[cccccccc\.\.\.bbbbbbbb\]/)
  assert.match(pushHeader({ repo: 'o/r', branch: 'dev', before: '0'.repeat(40), after: 'b'.repeat(40) }), /新分支/)
})

test('審到哪裡記在留言裡讀得回來；放不下、不知道漏了哪個檔案或壞掉時當成沒審過', () => {
  const finding = { severity: 'P1', file: 'a.js', line: 1, problem: '--> <!-- 壞', steps: 's', fix: 'f' }
  const body = (review = {}, skipped = []) => render({
    review: { conclusion: '結論', checked: '檢查', findings: [finding], ...review }, skipped, marker: markerFor('d'), state: { head: 'a'.repeat(40), base: 'main', baseHead: 'b'.repeat(40) }, repo: 'o/r', sha: 'abc',
  })
  const state = readState(body())
  assert.deepEqual([state.head, state.base, state.conclusion, state.skipped], ['a'.repeat(40), 'main', '結論', []])
  assert.deepEqual(state.findings, [{ ...finding, sha: 'abc' }])
  assert.equal(readState(body({ checked: 'x'.repeat(40_000) })), null)
  assert.ok(body({ checked: 'x'.repeat(40_000) }).length < 65_536)
  assert.equal(readState(body({}, ['（不明檔案）'])), null)
  assert.equal(readState(`${markerFor('d')}\n<!-- claude-review-state:壞掉 -->`), null)
  assert.equal(readState(`${markerFor('d')}\n### Claude 審查`), null)
  assert.equal(readState(undefined), null)
})
