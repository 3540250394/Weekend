// yipai 审计契约的适配器：真起 MCP 子进程，走 stdio 协议拿运行时证据。
// 造场景（写临时书与临时账本）是允许的；验证必须走工具调用，不许直接 import audit.py 算期望值。
// 临时库用 YIPAI_LIBRARY 指过去，跑完删掉，不碰用户的真书库。
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'

const HERE = dirname(fileURLToPath(import.meta.url))
const SERVER = join(HERE, 'studio_mcp.py')
const PY = process.env.YIPAI_PY || 'C:\\Python314\\python.exe'

const INFO_FIELDS = ['编号', '人物', '信息', '渠道', '知情边界', '来源', '原句', '章版本']
const CLUE_FIELDS = ['编号', '线索', '当前解释', '回收条件', '状态', '来源', '原句', '章版本']

let S = null

const hex32 = () => createHash('md5').update(String(Math.random()) + Date.now()).digest('hex')

async function boot() {
  if (S) return S
  const lib = mkdtempSync(join(tmpdir(), 'yipai-audit-'))
  const child = spawn(PY, ['-I', '-X', 'utf8', SERVER], {
    env: { ...process.env, YIPAI_LIBRARY: lib },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const state = { lib, child, ready: false, seq: 0, pending: new Map(), stderr: '' }
  child.stderr.on('data', b => { state.stderr += String(b) })
  const rl = createInterface({ input: child.stdout })
  rl.on('line', line => {
    const t = line.trim()
    if (!t.startsWith('{')) return
    let msg
    try { msg = JSON.parse(t) } catch { return }
    if (msg.id === undefined) return
    const slot = state.pending.get(msg.id)
    if (!slot) return
    state.pending.delete(msg.id)
    if (msg.error) slot.rej(new Error(msg.error.message || 'rpc 错误'))
    else slot.res(msg.result)
  })
  child.on('exit', code => {
    for (const slot of state.pending.values()) slot.rej(new Error('MCP 进程退出 code=' + code + ' ' + state.stderr.slice(-200)))
    state.pending.clear()
    state.dead = true
  })
  state.rpc = (method, params) => {
    const id = ++state.seq
    return new Promise((res, rej) => {
      const timer = setTimeout(() => { state.pending.delete(id); rej(new Error('rpc 超时：' + method)) }, 45000)
      state.pending.set(id, { res: v => { clearTimeout(timer); res(v) }, rej: e => { clearTimeout(timer); rej(e) } })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }
  S = state
  return state
}

async function ready() {
  const s = await boot()
  if (s.ready) return s
  await s.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'audit-contract', version: '1' } })
  s.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  s.ready = true
  return s
}

async function tool(name, args) {
  const s = await ready()
  const r = await s.rpc('tools/call', { name, arguments: args })
  const text = (r?.content || []).filter(x => x.type === 'text').map(x => x.text).join('\n')
  if (r?.isError) throw new Error(text || (name + ' 报错'))
  try { return JSON.parse(text) } catch { return text }
}

function makeBook(book, chapters, ledgers) {
  const b = join(S.lib, book)
  mkdirSync(join(b, '章节'), { recursive: true })
  writeFileSync(join(b, '书.json'), JSON.stringify({ title: '审计契约测试书' }), 'utf8')
  for (const [n, beats] of Object.entries(chapters)) {
    const key = String(n).padStart(5, '0')
    writeFileSync(join(b, '章节', key + '.json'), JSON.stringify({
      version: hex32(),
      chapter: { title: '第 ' + n + ' 章', written: true, beats: beats.map(t => ({ text: t })) },
    }), 'utf8')
  }
  for (const led of ledgers || []) {
    const dir = join(b, '记忆', '创作账本')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, led.name + '.json'), JSON.stringify({
      书号: book, 主题: led.name.slice(3), 字段: led.fields, 记录: led.rows,
    }, null, 2), 'utf8')
  }
  return book
}

function chapterList(count) {
  const out = {}
  for (let n = 1; n <= count; n++) out[n] = ['他推开门，屋里没人。', '桌上那只碗还在，碗沿缺了个口。']
  return out
}

function human() {
  return {
    voice: makeBook('case-voice-stray', {
      1: ['他推开门，屋里没人。', '桌上放着一只旧碗，碗沿缺了个口。', '他站了一会儿，没动。', '我今年二十岁。'],
    }),
    cross: makeBook('case-voice-crossquote', {
      1: [
        '他抬头看她，说：“那会儿连书皮都没了，',
        '散成一沓，拿手一捧，底下哗哗往下掉。',
        '我怕给人家装订乱了。”他顿了顿。',
      ],
    }),
    dialogue: makeBook('case-voice-dialogue', {
      1: ['“我早就说过，这事不能这么办。”', '“我说了三遍，你一句没听。”', '“我再讲一次，别再犯。”'],
    }),
    machine: makeBook('case-ai-machine', {
      1: [
        '他缓缓抬起头，眼中闪过一丝难以言喻的复杂情绪。',
        '他不禁轻轻叹了口气，顿时觉得心中五味杂陈。',
        '他缓缓走向窗边，仿佛整个世界都瞬间安静了下来。',
        '他轻轻握住杯沿，莫名地感到一丝不安涌上心头。',
        '他缓缓闭上双眼，顿时所有的画面都不由自主地浮现。',
        '他轻轻放下杯子，仿佛一切都难以言喻地清晰起来。',
        '他缓缓转过身来，眼中闪过一丝莫名的光。',
        '他轻轻咳了一声，顿时觉得整个房间都安静了。',
      ],
    }),
    humanAi: makeBook('case-ai-human', {
      1: [
        '他推门。',
        '屋里没人，桌上那只碗还在，碗沿缺了个口。',
        '站了一会儿，他伸手去摸碗底的裂纹，指腹贴上去，凉的。',
        '凉得不对劲。',
        '这屋子空了三个月，碗不该是凉的。他把碗翻过来，看见底下一圈水痕，像刚擦过。',
      ],
    }),
    empty: makeBook('case-ai-empty', { 1: [] }),
    leakHit: makeBook('case-leak-hit', { 1: ['苏补泉把玉牌翻过来，看了看背面的纹路。', '他把玉牌塞回怀里。'] }, [{
      name: '03-人物信息权限',
      fields: INFO_FIELDS,
      rows: [{ 编号: '03-001', 人物: '苏补泉', 信息: '玉牌来历', 渠道: '未获渠道', 知情边界: '未告知', 来源: '正文第1章', 原句: '他把玉牌塞回怀里。', 章版本: '00001' }],
    }]),
    leakEmpty: makeBook('case-leak-empty', { 1: ['苏补泉把玉牌翻过来。'] }),
    leakKnown: makeBook('case-leak-known', { 1: ['苏补泉把玉牌翻过来，看了看背面的纹路。'] }, [{
      name: '03-人物信息权限',
      fields: INFO_FIELDS,
      rows: [{ 编号: '03-001', 人物: '苏补泉', 信息: '玉牌来历', 渠道: '师父告知', 知情边界: '已告知', 来源: '正文第1章', 原句: '师父说过。', 章版本: '00001' }],
    }]),
  }
}

function later(book, ledgers) {
  const chapters = chapterList(25)
  chapters[1] = ['苏补泉把玉牌翻过来，看了看背面的纹路。']
  return makeBook(book, chapters, ledgers)
}

export async function exercise(spec, { caseId } = {}) {
  await ready()
  const H = (exercise.human ||= human())

  if (spec.kind === 'voice') {
    const book = spec.build === 'voice-crossquote' ? H.cross
      : spec.build === 'voice-dialogue-only' ? H.dialogue : H.voice
    return tool('audit_voice', { book })
  }

  if (spec.kind === 'ai') {
    const book = spec.build === 'ai-machine' ? H.machine : H.humanAi
    return tool('audit_ai', { book })
  }

  if (spec.kind === 'error') {
    try {
      const out = await tool('audit_ai', { book: H.empty })
      return { unexpected: out }
    } catch (e) {
      return { error: String(e.message || e) }
    }
  }

  if (spec.kind === 'leak') {
    const book = spec.build === 'leak-hit' ? H.leakHit : spec.build === 'leak-known' ? H.leakKnown : H.leakEmpty
    return tool('audit_leak', { book })
  }

  if (spec.kind === 'foreshadow') {
    if (spec.build === 'clue-closed') {
      const book = makeBook('case-clue-closed', {
        1: ['苏补泉把玉牌翻过来，看了看背面的纹路。'],
        2: ['他什么也没看出来。'],
        3: ['他忽然想起玉牌背面的纹路，明白了。'],
        4: ['天亮了。'],
      }, [{
        name: '05-伏笔生命周期',
        fields: CLUE_FIELDS,
        rows: [{ 编号: '05-001', 线索: '玉牌背面的纹路', 当前解释: '暂时看不出用处', 回收条件: '第3章认出', 状态: '已回收', 来源: '正文第1章', 原句: '他把玉牌翻过来。', 章版本: '00001' }],
      }])
      return tool('audit_foreshadow', { book, due_after: spec.dueAfter || 20 })
    }
    const book = later('case-clue-due', [{
      name: '05-伏笔生命周期',
      fields: CLUE_FIELDS,
      rows: [{ 编号: '05-001', 线索: '玉牌背面的纹路', 当前解释: '暂时看不出用处', 回收条件: '苏补泉认出', 状态: '未回收', 来源: '正文第1章', 原句: '他把玉牌翻过来。', 章版本: '00001' }],
    }])
    return tool('audit_foreshadow', { book, due_after: spec.dueAfter || 20 })
  }

  if (spec.kind === 'asof') {
    if (spec.build === 'asof-mixed') {
      const book = makeBook('case-asof-mixed', { 1: ['他推门。'], 5: ['天亮了。'] }, [{
        name: '03-人物信息权限',
        fields: INFO_FIELDS,
        rows: [
          { 编号: '03-001', 人物: '甲', 信息: 'x', 渠道: 'y', 知情边界: '已告知', 来源: 's', 原句: 'q', 章版本: '第3章' },
          { 编号: '03-002', 人物: '乙', 信息: 'x', 渠道: 'y', 知情边界: '已告知', 来源: 's', 原句: 'q', 章版本: '00005' },
          { 编号: '03-003', 人物: '丙', 信息: 'x', 渠道: 'y', 知情边界: '已告知', 来源: 's', 原句: 'q', 章版本: hex32().slice(0, 32) + ' 第9章' },
        ],
      }])
      return tool('asof', { book, number: spec.asof })
    }
    const book = makeBook('case-asof-cut', { 1: ['他推门。'], 5: ['天亮了。'], 9: ['雨停了。'] }, [{
      name: '03-人物信息权限',
      fields: INFO_FIELDS,
      rows: [
        { 编号: '03-001', 人物: '甲', 信息: 'x', 渠道: 'y', 知情边界: '已告知', 来源: 's', 原句: 'q', 章版本: '00002' },
        { 编号: '03-002', 人物: '乙', 信息: 'x', 渠道: 'y', 知情边界: '已告知', 来源: 's', 原句: 'q', 章版本: '00005' },
        { 编号: '03-003', 人物: '丙', 信息: 'x', 渠道: 'y', 知情边界: '已告知', 来源: 's', 原句: 'q', 章版本: '00009' },
      ],
    }])
    return tool('asof', { book, number: spec.asof })
  }

  if (spec.kind === 'readonly') {
    const book = H.voice
    const root = join(S.lib, book)
    const grab = () => {
      const out = {}
      for (const dir of ['章节', join('记忆', '创作账本')]) {
        const full = join(root, dir)
        let names = []
        try { names = readdirSync(full) } catch { continue }
        for (const n of names) {
          const p = join(full, n)
          const st = statSync(p)
          out[p] = st.size + ':' + Math.round(st.mtimeMs)
        }
      }
      return out
    }
    const before = grab()
    for (const [name, args] of [['audit_voice', { book }], ['audit_ai', { book }], ['audit_leak', { book }], ['audit_foreshadow', { book }], ['asof', { book, number: 1 }]]) {
      try { await tool(name, args) } catch { /* 空账本报错也算跑过了 */ }
    }
    const after = grab()
    const changed = Object.keys(before).filter(k => before[k] !== after[k])
    return { files: Object.keys(before).length, changed }
  }

  throw new Error('未知 spec.kind：' + spec.kind)
}

export function shutdown() {
  if (!S) return
  try { S.child.kill() } catch { }
  try { rmSync(S.lib, { recursive: true, force: true }) } catch { }
  S = null
}

process.on('exit', shutdown)
process.on('SIGINT', () => { shutdown(); process.exit(1) })
