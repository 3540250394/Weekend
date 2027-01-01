// src/beats.mjs — 终端「意图步（Beat）」数据层。
// 借鉴 vue-designer 的思路：模型只产出语义文本，步的边界、工具归组、计数、失败原因全由本地代码构建，模型改不动。
// 零额外模型调用：步正文直接取模型在调工具前自己说的过渡话；模型不说话时只给诚实的动作灰标签，不伪造人话感悟。

const shortPath = (p) => {
  const s = String(p || '').trim().replace(/^["']|["']$/g, '')
  if (!s) return ''
  const parts = s.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] || s
}

function toolTarget(t) {
  const a = t.args || {}
  return shortPath(a.path || a.file || a.filename || a.name || a.command || a.pattern || a.query || '')
}

function toolCategory(t) {
  const n = String(t.name || '').toLowerCase()
  if (t.isMcp || n.startsWith('mcp__')) return 'mcp'
  if (['read', 'list', 'search', 'grep', 'glob', 'find', 'web_fetch', 'view_image', 'read_result'].some(k => n === k || n.includes(k))) return 'read'
  if (['edit', 'write', 'patch', 'apply_patch', 'notebookedit'].some(k => n.includes(k))) return 'edit'
  if (['bash', 'shell', 'cmd', 'exec', 'run', 'powershell', 'command'].some(k => n.includes(k))) return 'exec'
  return 'other'
}

// 从工具返回片段里提取一句人话失败原因（去掉「工具失败：」壳，抓第一个有效信息行）
export function extractFailReason(snippet) {
  const raw = String(snippet || '').replace(/^工具失败[：:]\s*/, '')
  const lines = raw.split(/\r?\n/).map(s => s.trim()).filter(s => s && !/^[\[{]/.test(s) ? true : s.length < 120)
  let pick = lines.find(l => /error|fail|denied|not found|invalid|timeout|拒绝|不存在|失败|超时|未匹配/i.test(l)) || lines[0] || ''
  pick = pick.replace(/^["']|["']$/g, '').replace(/\s+/g, ' ').trim()
  if (!pick && raw.trim()) pick = raw.replace(/\s+/g, ' ').trim()
  return Array.from(pick).slice(0, 56).join('') || '执行未成功'
}

export function summarizeTools(tools) {
  const list = Array.isArray(tools) ? tools : []
  const total = list.length
  const fails = list.filter(t => t.state === 'fail')
  const cats = { read: 0, edit: 0, exec: 0, mcp: 0, other: 0 }
  for (const t of list) cats[toolCategory(t)]++
  const names = []
  for (const t of list) {
    const tg = toolTarget(t)
    if (tg && !names.includes(tg)) names.push(tg)
  }
  const example = names.length > 1 ? `${names.slice(0, 2).join('、')} 等` : (names[0] || '')

  let head = ''
  if (cats.exec >= Math.max(cats.read, cats.edit) && cats.exec > 0 && cats.edit === 0) {
    head = cats.exec > 1 ? `执行了 ${cats.exec} 条命令` : `跑了一条命令${example ? `（${example.slice(0, 24)}）` : ''}`
  } else if (cats.edit > 0) {
    head = cats.read > 0
      ? `查阅并改了 ${cats.edit + cats.read} 处文件${example ? `（${example}）` : ''}`
      : `改了 ${example || (cats.edit + ' 处文件')}${names.length > 1 ? ` 等 ${cats.edit} 处` : ''}`
  } else if (cats.mcp > 0 && cats.mcp >= cats.read) {
    head = `调外部工具推进（${total} 次）`
  } else if (cats.read > 0) {
    head = example ? `查了 ${cats.read} 处（${example}）` : `查了 ${cats.read} 处文件`
  } else {
    head = `执行了 ${total} 个操作`
  }

  const failPart = fails.length
    ? `${fails.length} 处没成：${extractFailReason(fails[0].resultSnippet || fails[0].note || '')}`
    : ''
  const plain = `↻ ${head}${failPart ? `（${failPart}）` : ''}`
  return { plain, head, failPart, hasFail: fails.length > 0, count: total }
}

export class BeatTracker {
  // sink: { commitText(text), commitLabel(labelObj), updateActive(labelObj|null) }；onSeal(entry) 可选用于 /steps 查询账本
  constructor({ sink, maxGroupTools = 14, onSeal = null } = {}) {
    this.sink = sink || {}
    this.maxGroupTools = maxGroupTools
    this.onSeal = onSeal
    this.current = { summary: '', tools: [], startedAt: Date.now() }
    this.steps = []
  }

  _pushTool(info) {
    const t = {
      id: info.id ?? `t-${this.current.tools.length}`,
      name: info.name || 'tool',
      label: info.label || info.detail || toolTarget(info),
      args: info.args || null,
      state: 'running',
      ok: true,
      resultSnippet: '',
      resultChars: 0,
    }
    const old = this.current.tools.find(x => x.id === t.id)
    if (old) Object.assign(old, { ...t, state: old.state, resultSnippet: old.resultSnippet })
    else this.current.tools.push(t)
  }

  onToolStart(info = {}) {
    if (!this.current) this.current = { summary: '', tools: [], startedAt: Date.now() }
    this._pushTool(info)
    this._refreshActive()
    // 模型一直没说话闷头调工具：超过单组上限自动切一刀落盘，避免一组工具攒成无底洞
    if (this.current.tools.length >= this.maxGroupTools) {
      this._sealTools()
      this.current = { summary: '', tools: [], startedAt: Date.now() }
    }
  }

  onToolEnd(info = {}) {
    if (!this.current) this.current = { summary: '', tools: [], startedAt: Date.now() }
    let entry = this.current.tools.find(t => t.id === info.id && t.state === 'running')
    if (!entry) entry = this.current.tools.find(t => t.id === info.id)
    if (!entry) {
      this._pushTool({ id: info.id, name: info.name || 'tool', args: info.args || {} })
      entry = this.current.tools[this.current.tools.length - 1]
    }
    entry.state = info.ok !== false ? 'done' : 'fail'
    entry.ok = info.ok !== false
    entry.resultChars = Number(info.resultChars) || 0
    entry.resultSnippet = String(info.resultSnippet || '')
    this._refreshActive()
  }

  // 门控决策记录（门卫开门/关门）：挂到当前意图步账本里，供 /steps <序号> 查看，不占主屏篇幅
  onGate(info = {}) {
    if (!this.current) this.current = { summary: '', tools: [], startedAt: Date.now() }
    this.current.gates = this.current.gates || []
    this.current.gates.push({ gate: info.gate || '收尾', decision: info.decision || 'open', reason: info.reason || '', model: info.model || '' })
    if (this.current.gates.length > 20) this.current.gates.shift()
  }

  // 模型在发起工具前说了过渡话：开启或推进下一个意图段
  boundary(text) {
    const clean = String(text || '').trim()
    if (!this.current) this.current = { summary: '', tools: [], startedAt: Date.now() }
    if (this.current.tools.length > 0) {
      // 上一批工具已经跑过：把上一组的灰标签落盘（紧贴在它对应的正文下方），再开启新的一段正文
      this._sealTools()
      this.current = { summary: '', tools: [], startedAt: Date.now() }
    }
    if (clean) {
      this.current.summary = clean
      this.current.gates = []
      if (typeof this.sink.commitText === 'function') this.sink.commitText(clean)
    }
    this._refreshActive()
  }

  previewLabel() {
    if (!this.current || !this.current.tools.length) return null
    const running = this.current.tools.filter(t => t.state === 'running').length
    const base = summarizeTools(this.current.tools)
    const head = running > 0 && base.count > 1 ? `${base.head}（正在跑 ${running} 个）` : base.head
    const plain = `↻ ${head}${base.failPart ? `（${base.failPart}）` : ''}`
    return { ...base, plain, head, running, tools: this.current.tools.map(t => ({ ...t })) }
  }

  _refreshActive() {
    if (typeof this.sink.updateActive === 'function') this.sink.updateActive(this.previewLabel())
  }

  _sealTools() {
    if (!this.current || !this.current.tools.length) return
    const label = summarizeTools(this.current.tools)
    const entry = {
      seq: this.steps.length + 1,
      summary: this.current.summary || '',
      label: label.plain,
      head: label.head,
      failPart: label.failPart,
      hasFail: label.hasFail,
      tools: this.current.tools.map(t => ({ ...t })),
      gates: Array.isArray(this.current.gates) ? this.current.gates.map(g => ({ ...g })) : [],
      startedAt: this.current.startedAt,
      endedAt: Date.now(),
    }
    this.steps.push(entry)
    this.current.tools = []
    if (typeof this.onSeal === 'function') this.onSeal(entry)
    if (typeof this.sink.commitLabel === 'function') this.sink.commitLabel({ ...label, seq: entry.seq, summary: entry.summary, tools: entry.tools.map(t => ({ ...t })), gates: entry.gates.map(g => ({ ...g })) })
  }

  // 回合收尾：把最后一组未落盘的工具灰标签结账进主屏，清掉动态标签；幂等可重复调用
  flush() {
    if (this.current && this.current.tools.length) this._sealTools()
    if (typeof this.sink.updateActive === 'function') this.sink.updateActive(null)
  }
}
