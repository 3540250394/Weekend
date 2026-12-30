// 交互式 Goal / Plan / Todo：非编程目标，一次连推几步，完成由用户拍板。
// 视觉契约：截图式「任务列表」——已完成 ✓ 灰删除线、进行中 ✳ 加粗、待办 ○ 灰。
import {randomUUID} from 'node:crypto'

export const BATCH_SIZE = 3
const PRIORITY_TERMS = ['千层面', '沙发', '睡觉', '睡个', '午睡', '躺平']
const VERDICT_WORDS = /^(?:够了|可以了|行了|结案|就这样|完事了?|达标了?|成了|结束目标|目标完成|不用做了)[喵呜。！!～~ ]*$/
const CONTINUE_WORDS = /^(?:继续|接着推|下一步|推一批|继续推|往下走|开工|接着做)[喵呜。！!～~ ]*$/

const text = v => String(v ?? '').trim()
const stamp = () => Date.now()

const readyDbs = new WeakSet(), flowStmt = new WeakMap()
function stmt(db, sql) { let m = flowStmt.get(db); if (!m) { m = new Map(); flowStmt.set(db, m) } let st = m.get(sql); if (!st) { st = db.prepare(sql); m.set(sql, st) } return st }
function ensureTable(db) {
  if (readyDbs.has(db)) return
  readyDbs.add(db)
  db.exec('CREATE TABLE IF NOT EXISTS wk_goal_flow(room TEXT PRIMARY KEY, state TEXT, updatedAt INTEGER)')
}

function load(db, room) {
  ensureTable(db)
  const row = stmt(db,'SELECT state FROM wk_goal_flow WHERE room=?').get(room)
  if (!row) return undefined
  try {
    const data = JSON.parse(row.state)
    return data && typeof data === 'object' ? data : undefined
  } catch { return undefined }
}

function save(db, room, data) {
  ensureTable(db)
  data.revision++
  data.updatedAt = stamp()
  stmt(db,'INSERT OR REPLACE INTO wk_goal_flow(room,state,updatedAt) VALUES(?,?,?)')
    .run(room, JSON.stringify(data), data.updatedAt)
  return data
}

function priorityOf(s) {
  return PRIORITY_TERMS.some(w => s.includes(w)) ? 100 : 10
}

const ordered = steps => steps.map((s, i) => [s, i]).sort((a, b) =>
  b[0].priority - a[0].priority || (a[0].seq ?? a[1]) - (b[0].seq ?? b[1]) || a[1] - b[1]
).map(x => x[0])
const nextSeq = data => data.steps.reduce((m, s) => Math.max(m, Number(s.seq) || 0), 0) + 1
const byRef = (steps, ref) => {
  const k = String(ref ?? '').trim()
  if (!k) return undefined
  const n = Number(k)
  if (Number.isInteger(n) && n >= 1) return ordered(steps)[n - 1]
  return steps.find(s => s.id === k || s.text === k)
}

export function createGoalFlow(db) {
  const flows = new Map() // 进程内 activation；重启一律 disarmed
  const view = room => {
    const data = load(db, room)
    if (!data) return undefined
    return { ...data, activation: flows.get(room) === 'armed' ? 'armed' : 'disarmed' }
  }
  const activation = (room, next) => {
    if (next) flows.set(room, next); else flows.delete(room)
  }
  const requireActive = room => {
    const g = view(room)
    if (!g) throw Error('还没有目标。直接说「目标：今晚吃千层面」或敲 /goal 今晚吃千层面')
    return g
  }

  return {
    // 重启后保留状态，但必须用户说「继续」才重新武装
    sessionStart() { flows.clear() },
    view,
    isVerdict: s => VERDICT_WORDS.test(text(s)),
    isContinue: s => CONTINUE_WORDS.test(text(s)),

    create(room, objective, { steps = [] } = {}) {
      const obj = text(objective)
      if (!obj) throw Error('目标不能为空')
      const cur = view(room)
      if (cur && cur.phase === 'active') throw Error(`已有目标「${cur.objective}」，先 /goal pause 或 /goal stop`)
      const now = stamp()
      const data = {
        id: 'g-' + randomUUID().slice(0, 8),
        revision: 0,
        objective: obj,
        phase: 'active',
        steps: [],
        batch: [],
        roundsStarted: 0,
        noProgressStreak: 0,
        failureStreak: 0,
        report: null,
        createdAt: now,
        updatedAt: now,
      }
      save(db, room, data)
      activation(room, 'armed')
      if (steps.length) this.setPlan(room, steps)
      return view(room)
    },

    edit(room, objective) {
      const g = requireActive(room)
      const obj = text(objective)
      if (!obj) throw Error('新目标不能为空')
      const data = load(db, room)
      data.objective = obj
      save(db, room, data)
      return view(room)
    },

    setPlan(room, steps) {
      const g = requireActive(room)
      const list = Array.isArray(steps) ? steps : text(steps).split(/[|｜\n]+/)
      const items = list.map(text).filter(Boolean)
      if (!items.length) throw Error('没有可加入计划的步骤')
      const data = load(db, room)
      let seq = nextSeq(data)
      for (const s of items) {
        data.steps.push({ id: 's-' + randomUUID().slice(0, 6), text: s, state: 'todo', priority: priorityOf(s), seq: seq++ })
      }
      save(db, room, data)
      return view(room)
    },

    addStep(room, step, { top = false } = {}) {
      requireActive(room)
      const s = text(step)
      if (!s) throw Error('步骤不能为空')
      const data = load(db, room)
      data.steps.push({ id: 's-' + randomUUID().slice(0, 6), text: s, state: 'todo', priority: top ? 100 : priorityOf(s), seq: nextSeq(data) })
      save(db, room, data)
      return view(room)
    },

    // 自然语言插队：命中千层面/沙发/睡觉置顶，其余按「先X」提到最前
    reorder(room, instruction) {
      const g = requireActive(room)
      const s = text(instruction)
      if (!s) throw Error('插队指令不能为空')
      const data = load(db, room)
      const words = PRIORITY_TERMS.filter(w => s.includes(w))
      const first = /^先(.+?)(?:再|然后|，|,|。|$)/.exec(s)?.[1] || ''
      let hit = 0
      for (const st of data.steps) {
        if (words.some(w => st.text.includes(w)) || (first && st.text.includes(first))) {
          st.priority = 100
          hit++
        }
      }
      if (hit) {
        save(db, room, data)
        return { view: view(room), hit }
      }
      return { view: g, hit: 0 }
    },

    toggle(room, ref, state = 'done') {
      const g = requireActive(room)
      if (!['done', 'doing', 'todo', 'del'].includes(state)) throw Error('未知状态：' + state)
      const data = load(db, room)
      const found = byRef(data.steps, ref)
      if (!found) throw Error('找不到步骤：' + ref)
      if (state === 'del') {
        data.steps = data.steps.filter(s => s.id !== found.id)
        data.batch = data.batch.filter(id => id !== found.id)
      } else found.state = state
      save(db, room, data)
      return view(room)
    },

    // 取当前批次（最多 3 步），第一步标进行中
    startBatch(room) {
      const g = requireActive(room)
      if (g.phase !== 'active') throw Error('目标当前是 ' + g.phase + '，先 /goal resume')
      const data = load(db, room)
      for (const s of data.steps) if (s.state === 'doing') s.state = 'todo'
      const pending = ordered(data.steps.filter(s => s.state === 'todo')).slice(0, BATCH_SIZE)
      if (!pending.length) return { view: view(room), batch: [], prompt: '' }
      pending[0].state = 'doing'
      data.batch = pending.map(s => s.id)
      data.roundsStarted++
      save(db, room, data)
      const cur = view(room)
      return {
        view: cur,
        batch: pending.map(s => s.text),
        prompt: this.batchPrompt(cur, pending),
      }
    },

    batchPrompt(g, pending) {
      const list = pending.map((s, i) => `${i + 1}. ${s.text}`).join('\n')
      return `当前目标：${g.objective}\n本批次最多推进 ${pending.length} 步，按顺序做：\n${list}\n\n` +
        '规则：只推进这些步骤；做完一步就用 action 调 todo <编号> done 勾掉；' +
        '做完本批次就停下交成绩单（做了什么 / 卡在哪 / 下一步）。' +
        '不要宣布目标完成，完成只能由伟大的加菲猫大人亲自拍板；不查编译、不跑测试、不看 git。'
    },

    // 批次结束：产出成绩单；连续两次无进展或失败只刹停问人，不自动 block
    finishBatch(room, { progressed = false, failed = false, blocked = '' } = {}) {
      const g = requireActive(room)
      const data = load(db, room)
      const picked = new Set(data.batch)
      for (const s of data.steps) if (picked.has(s.id) && s.state === 'doing') s.state = 'todo'
      const did = data.steps.filter(s => picked.has(s.id) && s.state === 'done').map(s => s.text)
      data.noProgressStreak = progressed ? 0 : data.noProgressStreak + 1
      data.failureStreak = failed ? data.failureStreak + 1 : 0
      const stalled = data.noProgressStreak >= 2 || data.failureStreak >= 2
      const next = ordered(data.steps.filter(s => s.state === 'todo')).slice(0, BATCH_SIZE).map(s => s.text)
      const allDone = data.steps.length > 0 && next.length === 0
      data.report = { did, blocked: text(blocked), next, allDone, at: stamp() }
      data.batch = []
      if (stalled) {
        data.noProgressStreak = 0
        data.failureStreak = 0
      }
      save(db, room, data)
      activation(room, stalled ? 'disarmed' : (g.activation === 'armed' ? 'armed' : 'disarmed'))
      return { view: view(room), report: data.report, stalled }
    },

    // 只有用户拍板才能结案，模型不许自己盖章
    approve(room) {
      const g = requireActive(room)
      if (g.phase === 'done') return view(room)
      const data = load(db, room)
      data.phase = 'done'
      save(db, room, data)
      activation(room, 'disarmed')
      return view(room)
    },

    pause(room) {
      const g = requireActive(room)
      if (g.phase !== 'active') throw Error('目标当前是 ' + g.phase)
      const data = load(db, room)
      data.phase = 'paused'
      save(db, room, data)
      activation(room, 'disarmed')
      return view(room)
    },

    resume(room) {
      const g = requireActive(room)
      if (g.phase === 'active' && g.activation === 'armed') return g
      if (!['active', 'paused'].includes(g.phase)) throw Error('目标当前是 ' + g.phase + '，不能继续（已结案请新建目标）')
      if (g.phase === 'paused') {
        const data = load(db, room)
        data.phase = 'active'
        save(db, room, data)
      }
      activation(room, 'armed')
      return view(room)
    },

    stop(room) {
      const g = requireActive(room)
      const data = load(db, room)
      data.phase = 'paused'
      data.batch = []
      for (const s of data.steps) if (s.state === 'doing') s.state = 'todo'
      save(db, room, data)
      activation(room, 'disarmed')
      return view(room)
    },

    // 截图风格：标题 + 已完成 ✓ 删除线灰 / 进行中 ✳ 加粗 / 待办 ○
    render(room) {
      const g = view(room)
      if (!g) return '还没有目标。说「目标：今晚吃千层面」或敲 /goal 今晚吃千层面'
      const phaseText = { active: '进行中', paused: '已暂停', done: '已结案' }[g.phase] || g.phase
      const armText = g.phase === 'done' ? '已交卷' : (g.activation === 'armed' ? '已武装' : '待唤醒（说「继续」或 /goal resume）')
      const lines = [`目标 · ${g.objective} ⌄`, `状态 ${phaseText} · ${armText} · 批次 ${g.batch.length ? '推进中' : '待推进'} · 第 ${g.roundsStarted} 批`]
      if (g.steps.length) {
        lines.push('')
        for (const s of ordered(g.steps)) {
          if (s.state === 'done') lines.push(`- ✓ ~~${s.text}~~`)
          else if (s.state === 'doing') lines.push(`- ✳ **${s.text}**`)
          else lines.push(`- ○ ${s.text}`)
        }
      } else lines.push('', '还没有计划步骤。说「计划：先睡沙发，再做千层面」或敲 /plan 先睡沙发|做千层面')
      if (g.report) lines.push('', renderReport(g.report))
      lines.push('', '拍板：够了 / 继续 / 改目标 / 先睡 / 交给乔恩 · /goal /plan')
      return lines.join('\n')
    },
  }
}

export function renderReport(report, { stalled = false } = {}) {
  if (stalled) return '连续两次没进展，先停一下喵：卡住了，还是先睡？'
  const lines = ['成绩单']
  lines.push(report.did.length ? '做了：' + report.did.join('；') : '这轮没动')
  if (report.blocked) lines.push('卡在：' + report.blocked)
  lines.push(report.next.length ? '下一步：' + report.next.join('；') : (report.allDone ? '我觉得够了，等你说一声' : '还没拆步骤'))
  return lines.join('\n')
}
