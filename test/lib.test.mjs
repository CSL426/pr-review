import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { EXCLUDED, fitDiff, markerFor, render, rulesFor } from '../lib.mjs'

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

test('只排除鎖定檔與產生的檔案，根目錄和子目錄都算', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pr-review-'))
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' })
  try {
    git('init', '-q')
    const files = ['uv.lock', 'web/pnpm-lock.yaml', 'dist/app.js', 'api/generated/x.py', 'a/lib.min.js', 'main.py', 'web/src/App.tsx', 'db/migrations/1.sql']
    for (const f of files) {
      mkdirSync(path.join(dir, path.dirname(f)), { recursive: true })
      writeFileSync(path.join(dir, f), 'x\n')
    }
    git('add', '-A')
    assert.deepEqual(git('ls-files', '--', '.', ...EXCLUDED).trim().split('\n').sort(), ['db/migrations/1.sql', 'main.py', 'web/src/App.tsx'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
