#!/usr/bin/env node
// yipai 审计契约门槛：只认跑起来的证据，拿不到就是 IDEA_BLOCKED，不是跳过。
// 用法: node audit-gate.mjs [--project <dir>] [--adapter <file>] [--repeat N] [--out <report.md>]
// 退出码: 0 PASS | 1 CONTRACT_FAIL（含压不住的抖动） | 2 IDEA_BLOCKED | 3 找不到契约/适配器
import { spawnSync } from 'node:child_process'
import { existsSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const opt = (name, def) => {
  const i = argv.indexOf('--' + name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def
}

const project = resolve(opt('project', join(HERE, '..')))
const contractFile = join(HERE, 'audit.contract.mjs')
const adapterFile = resolve(opt('adapter', join(HERE, 'audit.adapter.mjs')))
const repeat = Math.max(1, parseInt(opt('repeat', '1'), 10) || 1)
const outFile = resolve(opt('out', join(project, 'reports/yipai-audit-report.md')))

if (!existsSync(contractFile)) {
  console.error('找不到契约文件: ' + contractFile)
  process.exit(3)
}
if (!existsSync(adapterFile)) {
  console.error('找不到适配器: ' + adapterFile)
  process.exit(3)
}

function runOnce() {
  const r = spawnSync(process.execPath, [contractFile, adapterFile], {
    cwd: HERE, encoding: 'utf8', timeout: 600000, maxBuffer: 32 * 1024 * 1024,
  })
  if (r.error) throw r.error
  const out = (r.stdout || '').trim()
  const i = out.indexOf('{')
  const j = out.lastIndexOf('}')
  if (i < 0 || j <= i) throw new Error('契约没吐 JSON（exit ' + r.status + '）: ' + ((r.stderr || out).slice(0, 500)))
  return JSON.parse(out.slice(i, j + 1))
}

const runs = []
for (let k = 0; k < repeat; k++) {
  try { runs.push({ ok: true, report: runOnce() }) }
  catch (e) { runs.push({ ok: false, error: String(e.message || e) }) }
}

const crashed = runs.find(r => !r.ok)
if (crashed) {
  console.error('契约执行异常: ' + crashed.error)
  process.exit(2)
}

const first = runs[0].report
const blocked = first.blocked || []
const cases = first.cases || []
const total = cases.length + blocked.length
const failed = cases.filter(c => c.status === 'CONTRACT_FAIL')

// 抖动：同一 case 在多轮里结论不一致
const jitter = []
if (repeat > 1) {
  for (const c of cases) {
    const seen = new Set(runs.map(r => (r.report.cases || []).find(x => x.id === c.id)?.status || 'MISSING'))
    if (seen.size > 1) jitter.push({ id: c.id, states: [...seen] })
  }
}

const status = blocked.length ? 'IDEA_BLOCKED'
  : failed.length ? 'CONTRACT_FAIL'
    : jitter.length ? 'STRESS_FAIL' : 'PASS'

const lines = []
lines.push('# yipai 审计契约报告', '')
lines.push('- 结论：**' + status + '**')
lines.push('- 用例：' + total + ' 条 · 通过 ' + (cases.length - failed.length) + ' · 失败 ' + failed.length + ' · 拿不到证据 ' + blocked.length)
lines.push('- 轮次：' + repeat + (jitter.length ? '（抖动 ' + jitter.length + ' 条）' : ''))
lines.push('- 适配器：`' + adapterFile + '`')
lines.push('')
lines.push('| 用例 | 结论 | 说明 |')
lines.push('|---|---|---|')
for (const c of cases) {
  lines.push('| ' + c.id + ' ' + c.name + ' | ' + c.status + ' | ' + String(c.reason || '').replace(/\|/g, '/') + ' |')
}
for (const b of blocked) lines.push('| — | IDEA_BLOCKED | ' + b + ' |')
if (jitter.length) {
  lines.push('', '## 抖动', '')
  for (const j of jitter) lines.push('- ' + j.id + '：' + j.states.join(' / '))
}
if (failed.length) {
  lines.push('', '## 修复工单', '')
  for (const c of failed) {
    lines.push('### ' + c.id + ' ' + c.name, '')
    lines.push('- 主张：' + (c.meaning || ''))
    lines.push('- 先看哪里：' + (c.look || ''))
    lines.push('- 实测原因：' + (c.reason || ''))
    lines.push('- 修法方向：' + (c.fix || ''))
    if (c.evidence) lines.push('- 证据：`' + JSON.stringify(c.evidence).slice(0, 300) + '`')
    lines.push('')
  }
}
lines.push('', '> 判级顺序：IDEA_BLOCKED > CONTRACT_FAIL > STRESS_FAIL > PASS。别为了过断言改契约里的 verify，改的是 audit.py。')

const text = lines.join('\n') + '\n'
try { mkdirSync(dirname(outFile), { recursive: true }); writeFileSync(outFile, text, 'utf8') } catch { }
process.stdout.write(text)

if (status === 'IDEA_BLOCKED') process.exit(2)
if (status === 'CONTRACT_FAIL' || status === 'STRESS_FAIL') process.exit(1)
process.exit(0)
