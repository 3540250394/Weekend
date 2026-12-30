#!/usr/bin/env node
// Weekend 隔离测压与覆盖守门（Node 22+，无真实模型 / MCP / 网络；真实目录只读）
// 用法：node visual-pressure.mjs [--profile=quick|gate|full|soak] [--rounds=N] [--parallel=N]
//       [--timeout-ms=N] [--max-regression=F] [--baseline=path] [--report=path]
//       [--only-groups=unit,memory-e2e,motion-source,integration-e2e] [--exclude=a.test.mjs] [--list]
import {spawn} from 'node:child_process'
import {mkdtemp,readFile,writeFile,mkdir,readdir,unlink} from 'node:fs/promises'
import {existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve,dirname} from 'node:path'
import {performance} from 'node:perf_hooks'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'

const root = import.meta.dirname
const engine = join(root, '动画', 'visual-engine')
const realBook = join(root, '一拍书稿')
const realData = join(root, 'data')
const validation = join(root, 'validation-e2e')
const EDGE = process.env.WK_EDGE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const hash = b => createHash('sha256').update(b).digest('hex')
const shaText = s => hash(Buffer.from(String(s).replace(/\r\n/g, '\n')))

// ---------- 参数 ----------
const o = Object.fromEntries(process.argv.slice(2).map(a => {
  const m = /^--([a-z-]+)(?:=(.*))?$/.exec(a)
  if (!m) throw Error('Use --name=value')
  return [m[1], m[2] ?? true]
}))
const ALLOWED = ['profile','rounds','parallel','timeout-ms','max-regression','baseline','report','only-groups','exclude','list','strict-data']
for (const k of Object.keys(o)) if (!ALLOWED.includes(k)) throw Error('Unknown option ' + k)
const num = (k, d, min, max) => {
  const n = Number(o[k] ?? d)
  if (!Number.isInteger(n) || n < min || n > max) throw Error('Invalid ' + k)
  return n
}
const profile = o.profile ?? 'gate'
if (!['quick','gate','full','soak'].includes(profile)) throw Error('profile must be quick, gate, full or soak')
const rounds = num('rounds', profile === 'soak' ? 10 : profile === 'full' ? 2 : 1, 1, 100)
const parallel = num('parallel', profile === 'soak' ? 3 : 2, 1, 8)
const timeout = num('timeout-ms', 300000, 1000, 3600000)
const maxRegression = Number(o['max-regression'] ?? .25)
if (!Number.isFinite(maxRegression) || maxRegression < 0) throw Error('Invalid max-regression')
const GROUP_PROFILES = {
  quick: ['unit','motion-source','workflow'],
  gate: ['unit','memory-e2e','motion-source','integration-e2e','workflow'],
  full: ['unit','memory-e2e','motion-source','integration-e2e','workflow'],
  soak: ['unit','memory-e2e','motion-source','integration-e2e','workflow']
}
const HYPERFRAMES_CLI = join(process.env.USERPROFILE || process.env.HOME || '', '.claude/skills/hyperframes/scripts/plugin-cli.mjs')
const groups = o['only-groups']
  ? String(o['only-groups']).split(',').map(s => s.trim()).filter(Boolean)
  : GROUP_PROFILES[profile]
for (const g of groups) if (!GROUP_PROFILES.full.includes(g)) throw Error('Unknown group ' + g)
const excluded = new Set(String(o.exclude ?? '').split(',').map(s => s.trim()).filter(Boolean))

// ---------- 发现被测集合 ----------
const unitFiles = (await readdir(root)).filter(n => n.endsWith('.test.mjs') && !excluded.has(n)).sort()
const memoryE2e = ['memory-stress-e2e.mjs','hy-memory-e2e.mjs'].filter(n => !excluded.has(n))
const motionDocs = ['ENGINE.md','SPEC.md','EDITING.md','JIANYING.md','index.html']
const motionModes = ['design','jianying','timeline','lint','check']
const integration = [
  {name:'yipai-cut-e2e.py', cmd:'python', file:join(validation,'yipai-cut-e2e.py'), report:join(validation,'yipai-cut-report.json'), minCases:21},
  {name:'visual-engine-e2e.mjs', cmd:process.execPath, file:join(validation,'visual-engine-e2e.mjs'), report:join(validation,'visual-engine-report.json'), minCases:12}
].filter(x => !excluded.has(x.name))
const originals = Object.fromEntries(await Promise.all(motionDocs.map(async f => [f, await readFile(join(engine, f))])))

async function detectPython() {
  for (const p of [process.env.WK_PYTHON, 'C:/Python314/python.exe', 'python'].filter(Boolean)) {
    try {
      await new Promise((res, rej) => {
        const c = spawn(p, ['-I','-X','utf8','-c','import mcp'], {windowsHide:true, stdio:'ignore'})
        c.once('error', rej)
        c.once('close', code => code === 0 ? res() : rej(Error('exit ' + code)))
      })
      return p
    } catch {}
  }
  throw Error('No Python with mcp dependency found; set WK_PYTHON')
}
const python = groups.includes('motion-source') || groups.includes('integration-e2e') ? await detectPython() : null

function buildJobs(round) {
  const jobs = []
  if (groups.includes('unit')) for (const name of unitFiles) jobs.push({group:'unit', name, cmd:process.execPath,
    args:['--test','--test-reporter=spec',join(root,name)], cwd:root})
  if (groups.includes('memory-e2e')) for (const name of memoryE2e) jobs.push({group:'memory-e2e', name, cmd:process.execPath,
    args:[join(root,name)], cwd:root, timeoutMs:Math.max(timeout,180000)})
  if (groups.includes('motion-source')) for (const mode of motionModes) {
    jobs.push({group:'motion-source', name:'motion-' + mode, cmd:python,
      args:['-I','-X','utf8',join(root,'yipai','motion.py'),mode], cwd:root,
      realHome:true, cleanArtifacts:mode === 'check',
      validate:stdout => validateMotion(mode, stdout)})
  }
  if (groups.includes('integration-e2e')) for (const item of integration) {
    jobs.push({group:'integration-e2e', name:'integration-' + item.name,
      cmd:item.cmd === 'python' ? python : process.execPath,
      args:item.cmd === 'python' ? ['-I','-X','utf8',item.file] : [item.file],
      cwd:validation, timeoutMs:Math.max(timeout,240000), preserve:item, realHome:true})
  }
  if (groups.includes('workflow')) {
    jobs.push({group:'workflow', name:'workflow-architecture-contract', cmd:process.execPath,
      args:['workflow-architecture.contract.mjs','./workflow-contract-adapter.mjs'], cwd:root,
      timeoutMs:Math.max(timeout,90000), validate:stdout => {
        const rep = JSON.parse(stdout)
        assert.equal(rep.ok, true, 'workflow architecture contract')
        assert.equal(rep.rows.filter(r => r.status === 'PASS').length, 12, '12 contract cases')
      }})
    jobs.push({group:'workflow', name:'workflow-evolution-stress', cmd:process.execPath,
      args:['workflow-evolution-stress.mjs'], cwd:root,
      timeoutMs:Math.max(timeout,180000), validate:stdout => {
        const rep = JSON.parse(stdout.slice(stdout.indexOf('{')))
        assert.equal(rep.ok, true, 'workflow evolution stress')
        assert.equal(rep.rounds, 6, 'evolution rounds')
      }})
    jobs.push({group:'workflow', name:'swarm-cognition-contract', cmd:process.execPath,
      args:['swarm-cognition.contract.mjs','./swarm-cognition-adapter.mjs'], cwd:root,
      timeoutMs:Math.max(timeout,90000), validate:stdout => {
        const rep = JSON.parse(stdout)
        assert.equal(rep.ok ?? rep.results.every(r => r.status === 'PASS'), true, 'swarm cognition contract')
        assert.equal(rep.results.filter(r => r.status === 'PASS').length, 8, '8 swarm contract cases')
      }})
    jobs.push({group:'workflow', name:'swarm-cognition-evolution-stress', cmd:process.execPath,
      args:['swarm-cognition-evolution-stress.mjs'], cwd:root,
      timeoutMs:Math.max(timeout,180000), validate:stdout => {
        const rep = JSON.parse(stdout.slice(stdout.indexOf('{')))
        assert.equal(rep.ok, true, 'swarm cognition evolution stress')
      }})
  }
  return jobs.map(j => ({...j, round}))
}
function validateMotion(mode, stdout) {
  const x = JSON.parse(stdout)
  const same = (f, s) => assert.equal(shaText(s), shaText(originals[f].toString('utf8')), 'source mismatch ' + f)
  if (mode === 'design') {
    same('ENGINE.md', x.engine); same('SPEC.md', x.spec)
    assert.equal(resolve(x.entry), join(engine, 'index.html'))
  } else if (mode === 'jianying') same('JIANYING.md', x.handoff)
  else {
    assert.equal(x.ok, true, 'motion ' + mode + ' failed')
    assert.equal(x.exit_code, 0, 'motion ' + mode + ' exit_code')
    const rep = x.report || {}
    if (mode === 'lint') assert.equal(rep.errorCount || 0, 0, 'lint errors')
    if (mode === 'check') {
      assert.equal(rep.browserSkipped, false, 'browser gate skipped')
      assert.equal(rep.runtime?.ok, true, 'runtime gate failed')
      assert.equal(rep.layout?.ok, true, 'layout gate failed')
      assert.equal(rep.lint?.ok, true, 'lint gate failed')
    }
    if (mode === 'timeline') assert.ok((rep.timeline?.duration ?? 0) > 0, 'timeline duration')
  }
}
const plan = buildJobs(1)
if (o.list) {
  for (const g of groups) {
    const rows = plan.filter(j => j.group === g)
    console.log(`[${g}] ${rows.length} job(s): ${rows.map(j => j.name).join(', ')}`)
  }
  console.log(`[optional] integration-e2e: ${integration.map(x => x.name).join(', ')}`)
  console.log(`python=${python || 'n/a'} | edge=${existsSync(EDGE) ? EDGE : 'not found'} | cli=${existsSync(HYPERFRAMES_CLI) ? 'found' : 'not found'}`)
  process.exit(0)
}

// ---------- 真实目录指纹（只读证明） ----------
// .hyperframes 为 HyperFrames CLI 自动维护的运行缓存（artifacts / video-state / history）；源文档仍逐一校验
const IGNORE = new Set(['node_modules','__pycache__','artifacts','cache','.hyperframes'])
async function snapshotTree(dir) {
  const out = {}
  if (!existsSync(dir)) return out
  const walk = async d => {
    for (const e of await readdir(d, {withFileTypes:true})) {
      if (IGNORE.has(e.name)) continue
      const p = join(d, e.name)
      if (e.isDirectory()) await walk(p)
      else if (e.isFile()) out[p.slice(dir.length + 1).replace(/\\/g,'/')] = hash(await readFile(p))
    }
  }
  await walk(dir)
  return out
}
const DATA_BEFORE = await snapshotTree(realData)
const REAL = {
  engine: await snapshotTree(engine),
  book: await snapshotTree(realBook),
  ...(o['strict-data'] ? {data: DATA_BEFORE} : {})
}
const dir = await mkdtemp(join(tmpdir(),'weekend-pressure-'))
const started = performance.now(), results = [], active = new Set()
let interrupted = false
function onSignal() { interrupted = true; for (const c of active) c.kill() }
process.once('SIGINT', onSignal); process.once('SIGTERM', onSignal)

const REAL_HOME = process.env.USERPROFILE || process.env.HOME
const cleanEnv = (home, realHome) => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|SYSTEMDRIVE|NUMBER_OF_PROCESSORS)$/i.test(k))),
  ...(realHome
    ? {HOME: REAL_HOME, USERPROFILE: REAL_HOME, APPDATA: process.env.APPDATA, LOCALAPPDATA: process.env.LOCALAPPDATA}
    : {HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home}),
  WK_HOME: home,
  WK_SKIP_MCP: '1', WK_FEISHU_ASSISTANT_STATE: join(home,'feishu-assistant.json'),
  YIPAI_LIBRARY: join(home,'yipai-library'),
  HYPERFRAMES_NO_TELEMETRY: '1',
  ...(existsSync(HYPERFRAMES_CLI) ? {YIPAI_HYPERFRAMES_CLI: HYPERFRAMES_CLI} : {}),
  ...(existsSync(EDGE) ? {HYPERFRAMES_BROWSER_PATH: EDGE} : {}),
  PYTHONIOENCODING: 'utf-8',
  ...(profile === 'soak' ? {WK_STRESS:'1', WK_TORTURE:'1'} : {})
})
const safe = s => String(s).replace(/[^a-zA-Z0-9._-]/g, '_')
async function child(job) {
  const slot = join(dir, `r${job.round}-${safe(job.name)}`)
  await mkdir(slot, {recursive:true})
  let stdout = '', stderr = '', spawnError = '', deadline = false
  const t = performance.now()
  const artDir = join(engine, '.hyperframes', 'artifacts', 'checks')
  const artBefore = job.cleanArtifacts && existsSync(artDir) ? new Set(await readdir(artDir)) : null
  const code = await new Promise(resolveCode => {
    const c = spawn(job.cmd, job.args, {
      cwd:job.cwd, env:cleanEnv(slot, job.realHome), windowsHide:true, stdio:['ignore','pipe','pipe']
    })
    active.add(c)
    c.stdout.setEncoding('utf8').on('data', x => stdout = (stdout + x).slice(-1048576))
    c.stderr.setEncoding('utf8').on('data', x => stderr = (stderr + x).slice(-1048576))
    c.once('error', e => spawnError = e.message)
    const timer = setTimeout(() => { deadline = true; c.kill() }, job.timeoutMs ?? timeout)
    c.once('close', c => { clearTimeout(timer); active.delete(c); resolveCode(c) })
  })
  let failure = spawnError || (deadline ? `timeout(${job.timeoutMs ?? timeout}ms)` : code !== 0 ? `exit ${code}` : null)
  if (artBefore && existsSync(artDir)) {
    for (const f of await readdir(artDir)) if (!artBefore.has(f) && f.endsWith('.json')) await unlink(join(artDir, f))
  }
  if (!failure && job.validate) try { job.validate(stdout) } catch (e) { failure = e.message }
  if (job.preserve) {
    if (existsSync(job.preserve.report)) {
      const bytes = await readFile(job.preserve.report)
      await writeFile(join(slot, safe(job.name) + '.report.json'), bytes)
      try {
        const rep = JSON.parse(bytes.toString('utf8'))
        if ((rep.summary?.failed ?? 1) !== 0 || (rep.summary?.total ?? 0) < job.preserve.minCases)
          failure = failure || `integration cases failed=${rep.summary?.failed}/${rep.summary?.total}`
      } catch (e) { failure = failure || 'invalid integration report: ' + e.message }
    } else failure = failure || 'integration report missing'
  }
  const row = {round:job.round, group:job.group, name:job.name, ms:Math.round(performance.now() - t), failure,
               log:join(slot,'result.log')}
  await writeFile(row.log, stdout + '\n[stderr]\n' + stderr)
  results.push(row)
  console.log(`${failure ? 'FAIL' : 'PASS'} ${job.group} ${job.round}/${job.name} ${row.ms}ms${failure ? ' ' + failure : ''}`)
}

console.log(`Evidence directory: ${dir}`)
console.log(`Profile=${profile} groups=${groups.join(',')} jobs/round=${plan.length} rounds=${rounds} parallel=${parallel}`)
const PHASES = [
  {name:'isolated', pool:parallel, filter:j => !j.realHome},
  {name:'toolchain', pool:1, filter:j => j.realHome}
]
for (let round = 1; round <= rounds && !interrupted; round++) {
  const all = buildJobs(round)
  for (const phase of PHASES) {
    const jobs = all.filter(phase.filter)
    if (!jobs.length) continue
    const shift = round % jobs.length
    jobs.push(...jobs.splice(0, shift))
    await Promise.all(Array.from({length:phase.pool}, async () => {
      while (jobs.length && !interrupted) await child(jobs.shift())
    }))
  }
}
const ROOT_OF = {engine, book:realBook, data:realData}
const DATA_AFTER = await snapshotTree(realData)
const dataChanged = Object.keys({...DATA_BEFORE, ...DATA_AFTER})
  .filter(f => DATA_BEFORE[f] !== DATA_AFTER[f])
const mutated = {}
for (const [label, before] of Object.entries(REAL)) {
  const after = label === 'data' ? DATA_AFTER : await snapshotTree(ROOT_OF[label])
  for (const f of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (before[f] !== after[f]) (mutated[label] ||= []).push(f)
  }
}
const metrics = {}
for (const name of new Set(results.map(r => r.name))) {
  const a = results.filter(r => r.name === name && !r.failure).map(r => r.ms).sort((x,y) => x-y)
  metrics[name] = {successfulSamples:a.length, p50Ms:a.length?a[Math.floor((a.length-1)*.5)]:null,
    p95Ms:a.length?a[Math.ceil(a.length*.95)-1]:null, maxMs:a.at(-1) ?? null}
}
const settings = {platform:process.platform, arch:process.arch, node:process.version, profile,
                  groups, parallel, rounds, timeout, unitFiles, memoryE2e, motionModes,
                  integration:integration.map(x => x.name), excluded:[...excluded]}
let base = null
if (o.baseline) base = JSON.parse(await readFile(resolve(o.baseline), 'utf8'))
const comparable = !base || JSON.stringify(base.settings) === JSON.stringify(settings)
const regressions = []
if (base && comparable) for (const [n,m] of Object.entries(metrics)) {
  const b = base.metrics?.[n]
  if (m.successfulSamples >= 5 && b?.successfulSamples >= 5 && m.p95Ms > b.p95Ms * (1 + maxRegression))
    regressions.push({name:n, beforeMs:b.p95Ms, afterMs:m.p95Ms})
}
const mutatedCount = Object.values(mutated).reduce((n,a) => n + a.length, 0)
const expected = plan.length * rounds
const failures = results.filter(r => r.failure)
const status = interrupted ? 'interrupted'
  : results.length !== expected || failures.length || mutatedCount || regressions.length || !comparable ? 'fail' : 'pass'
const coverage = {groups, expectedJobs:expected, executedJobs:results.length,
  passedJobs:results.length - failures.length, failedJobs:failures.length,
  unitTotal:(await readdir(root)).filter(n => n.endsWith('.test.mjs')).length,
  unitIncluded:unitFiles.length, memoryE2eIncluded:memoryE2e.length,
  motionModesIncluded:motionModes.length, integrationIncluded:integration.length}
const report = {schema:'weekend.pressure/v2', status, mode:'isolated-read-only-canary', settings, coverage,
  elapsedMs:Math.round(performance.now() - started), metrics, results,
  mutatedRealPaths:mutated, baselineComparable:comparable, regressions,
  dataObservation:{strict:Boolean(o['strict-data']), changed:dataChanged,
    note:o['strict-data'] ? 'data/ 已纳入只读强断言'
      : 'data/ 仅作观察项：机器上可能存在常驻 Weekend 实例（src/launch.mjs）写入真实数据库与飞书状态；所有测压子进程均使用独立 WK_HOME。需要强断言请加 --strict-data。'},
  knownUntested:['yipai/test_*.py：旧 Python 单测依赖真实书库与 cwd，且 test_functions.py 存在既有失败，未纳入本只读隔离集',
    '外部模型 / 真实飞书网络链路：本集不连网、不调用真实模型'],
  notes:['Disposable WK_HOME, YIPAI_LIBRARY and WK_FEISHU_ASSISTANT_STATE per child; credentials and model variables are not inherited.',
    'All *.test.mjs are auto-discovered; memory E2E, visual-engine source delivery and motion CLI gates are included; full profile adds MCP/browser integration E2E.',
    'Real visual-engine and 一拍书稿 source trees are hashed before and after; HyperFrames runtime cache (.hyperframes) is excluded. data/ is observed unless --strict-data is set, because a resident Weekend daemon may write it.',
    'Use same machine/settings and at least five runs per side before interpreting p95 regression.']}
const jsonPath = join(dir, 'report.json')
await writeFile(jsonPath, JSON.stringify(report, null, 2))
const md = ['# Weekend 隔离测压报告', '',
  `**${status.toUpperCase()}** · profile=${profile} · ${coverage.passedJobs}/${coverage.executedJobs} PASS（计划 ${expected}）· 耗时 ${(report.elapsedMs/1000).toFixed(1)}s`,
  '', '## 覆盖', '',
  `- 单元测试：${coverage.unitIncluded}/${coverage.unitTotal}`,
  `- 记忆 E2E：${memoryE2e.join('、') || '无'}`,
  `- 视觉源与 CLI：${motionModes.join('/')}`,
  `- 集成 E2E：${integration.map(x => x.name).join('、') || '无'}`,
  '', '## 失败与污染', '',
  ...(failures.length
    ? failures.map(f => `- ${f.group}/${f.round}/${f.name}：${f.failure}（日志 ${f.log}）`)
    : ['- 无失败项']),
  `- 受保护源目录改动：${mutatedCount ? JSON.stringify(mutated) : '0（visual-engine 源文档 / 一拍书稿 全部只读）'}`,
  `- data/ 观察：${o['strict-data'] ? (dataChanged.length ? '强断言失败 ' + JSON.stringify(dataChanged) : '强断言通过，零改动') : (dataChanged.length ? '运行期间变化 ' + JSON.stringify(dataChanged) + '（可能来自常驻 Weekend 实例；测压子进程已隔离 WK_HOME）' : '零变化')}`,
  `- 性能回归：${regressions.length ? JSON.stringify(regressions) : '无'}`,
  '- 已知未覆盖：yipai/test_*.py（旧 Python 单测依赖真实书库，且存在既有失败）、外部模型与真实飞书网络',
  '', '## 耗时 p95（ms）', '',
  '| 任务 | 样本 | p50 | p95 | max |', '|---|---:|---:|---:|---:|',
  ...Object.entries(metrics).map(([n,m]) => `| ${n} | ${m.successfulSamples} | ${m.p50Ms} | ${m.p95Ms} | ${m.maxMs} |`)]
const mdPath = join(dirname(jsonPath), 'report.md')
await writeFile(mdPath, md.join('\n') + '\n', 'utf8')
if (o.report) {
  const dest = resolve(o.report)
  await mkdir(dirname(dest), {recursive:true})
  await writeFile(dest, JSON.stringify(report, null, 2))
  await writeFile(dest.replace(/\.json$/i, '') + '.md', md.join('\n') + '\n', 'utf8')
  console.log(`Saved report: ${dest}`)
}
console.log(`${status.toUpperCase()} · ${jsonPath}`)
process.exitCode = interrupted ? 130 : status === 'pass' ? 0 : 1
