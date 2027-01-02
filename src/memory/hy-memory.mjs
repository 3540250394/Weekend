// Hy-Memory 官方 SDK（hy-memory）本地桥接层：接管 Weekend 的长期记忆写入与检索。
// 旧正则分域记忆已下线；这里只调官方 Python SDK 自带的
// HTTP Server（python -m hy_memory.server）与两个本地独立 llama-server（写入模型 + 向量模型）。
// 设计要点：
//  1) 写入后台串行入队（不卡聊天首轮，也不让两次 extract/reconcile 并发互踩状态）；
//  2) 检索走 SDK 单 query light search（零 LLM 开销，仅本地向量计算），短超时静默降级；
//  3) 无痕模式（bare）与 WK_NO_RECALL=1 由调用方控制，本模块不擅自绕过；
//  4) 全部数据、模型库、缓存落在 D 盘，绝不挤占 C 盘。

import fs from 'node:fs'
import path from 'node:path'
import {spawn} from 'node:child_process'

const trimSlash = u => String(u || '').replace(/\/+$/, '')

export function hyConfig(env = process.env, over = {}) {
  const dataDir = over.dataDir || env.WK_HY_DATA_DIR || 'D:\\hy-memory\\data'
  return {
    enabled: (over.enabled ?? env.WK_HY_MEMORY) !== '0' && (over.enabled ?? env.WK_HY_MEMORY) !== false,
    host: over.host || '127.0.0.1',
    port: Number(over.port || env.WK_HY_PORT || 19527) || 19527,
    pythonBin: over.pythonBin || env.WK_HY_PYTHON || 'D:\\hy-memory\\venv\\Scripts\\python.exe',
    dataDir,
    mode: over.mode || env.WK_HY_MODE || 'pro',
    enableIntention: (over.enableIntention ?? env.WK_HY_INTENTION) === '1' || over.enableIntention === true,
    reconcile: (over.reconcile ?? env.WK_HY_RECONCILE) === '1' || over.reconcile === true,
    userId: over.userId || env.WK_HY_USER_ID || 'weekend-user',
    language: over.language || env.WK_HY_LANG || 'zh-Hans',
    writerModel: over.writerModel || env.WK_HY_MODEL || 'hy-memory-30b',
    // 30B 写入模型走独立 llama-server（纯 CPU + mmap，绕开 Ollama 纯 CPU 禁 mmap 与 Vulkan/CUDA 显存池崩溃）
    llmUrl: trimSlash(over.llmUrl || env.WK_HY_LLM_URL || 'http://127.0.0.1:11435'),
    llamaServerBin: over.llamaServerBin || env.WK_LLAMA_SERVER_BIN || (env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Programs', 'Ollama', 'lib', 'ollama', 'llama-server.exe') : 'llama-server.exe'),
    llamaGguf: over.llamaGguf || env.WK_HY_GGUF || 'D:\\models\\hy-memory\\Hy-Memory-30B-A3B-Q8_0-expsIQ1_M.gguf',
    llamaThreads: Number(over.llamaThreads || env.WK_HY_LLAMA_THREADS || 6) || 6,
    llamaCtx: Number(over.llamaCtx || env.WK_HY_LLAMA_CTX || 12288) || 12288,
    embedModel: over.embedModel || env.WK_HY_EMBED_MODEL || 'qwen3-embedding:0.6b',
    embedUrl: trimSlash(over.embedUrl || env.WK_HY_EMBED_URL || 'http://127.0.0.1:11436'),
    embedGguf: over.embedGguf || env.WK_HY_EMBED_GGUF || 'D:\\models\\hy-memory\\qwen3-embedding-0.6b.gguf',
    embedDims: Number(over.embedDims || env.WK_HY_EMBED_DIMS || 1024) || 1024,
  }
}

export function buildServerEnv(cfg) {
  return {
    MEMORY_MODE: cfg.mode,
    MEMORY_DATA_DIR: cfg.dataDir,
    MEMORY_LOG_DIR: path.join(cfg.dataDir, 'logs'),
    MEMORY_LOG_STREAM: 'stderr',
    MEMORY_LOG_LEVEL: 'WARNING',
    MEMORY_PIPELINE_LOG_ENABLED: 'false',
    MEMORY_LANGUAGE: cfg.language,
    MEMORY_ENABLE_GRAPH: 'false',
    MEMORY_LLM_PROVIDER: 'openai',
    MEMORY_LLM_MODEL: cfg.writerModel,
    MEMORY_LLM_API_KEY: 'ollama',
    MEMORY_LLM_BASE_URL: cfg.llmUrl + '/v1',
    MEMORY_LLM_TEMPERATURE: '0.1',
    MEMORY_LLM_MAX_TOKENS: '1536',
    MEMORY_AGENT_MAX_TOKENS: '1536',
    MEMORY_LLM_TIMEOUT: '300',
    MEMORY_LLM_MAX_RETRIES: '2',
    MEMORY_LLM_RETRY_DELAY: '1',
    // 本地 6 核 + 6GB 卡扛不住 SDK 默认 32 路 LLM 并发：限为 1 串行，配合 llama-server -np 1 吃满前缀缓存
    // 本地模型提速：关意图抽取（切官方 EXTRACT_PROMPT_NO_INTENTION）与 LLM 多轮 reconcile（可 WK_HY_RECONCILE=1 重开）
    MEMORY_ENABLE_INTENTION: cfg.enableIntention ? 'true' : 'false',
    RECONCILE_ENABLED: cfg.reconcile ? 'true' : 'false',
    MEMORY_LLM_GLOBAL_CONCURRENCY: '1',
    MEMORY_DERIVED_LLM_CONCURRENCY: '1',
    MEMORY_EMBEDDING_GLOBAL_CONCURRENCY: '4',
    MEMORY_EMBEDDER_PROVIDER: 'openai',
    MEMORY_EMBEDDER_MODEL: cfg.embedModel,
    MEMORY_EMBEDDER_API_KEY: 'ollama',
    MEMORY_EMBEDDER_BASE_URL: cfg.embedUrl + '/v1',
    MEMORY_EMBEDDING_DIMS: String(cfg.embedDims),
    MEMORY_EMBEDDER_TIMEOUT: '30',
    HF_HOME: path.join(cfg.dataDir, 'hf-cache'),
    HF_HUB_DISABLE_TELEMETRY: '1',
  }
}

function normalizeItem(m) {
  if (!m || typeof m !== 'object') return null
  const raw = String(m.content ?? m.text ?? m.statement ?? m.memory ?? '').trim()
  if (!raw) return null
  // SDK 检索结果常包成 "Memory: xxx\nWhen: 2026-12-31 17:35:18"，剥掉外壳省 token 并提取时间用于新旧排序
  const wm = raw.match(/\n\s*When:\s*(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?)/)
  const content = raw.replace(/^Memory:\s*/i, '').replace(/\n\s*When:\s*\d{4}-\d{2}-\d{2}[\s\S]*$/i, '').trim()
  return {
    id: String(m.memory_id || m.id || m.fact_id || m.experience_id || ''),
    content,
    when: wm ? wm[1].replace('T', ' ') : '',
    score: typeof m.score === 'number' ? m.score : (typeof m.similarity === 'number' ? m.similarity : null),
    layer: m.layer || m.memory_layer || m.level || (m.kind && m.kind !== 'chat' ? m.kind : '') || '',
    kind: m.kind || 'chat',
  }
}

// 兼容 2.0.17 的 memories 数组形态与旧文档里的 {normal, profile, proactive} 分组形态
export function extractMemoryItems(res) {
  if (!res) return []
  const out = []
  const pushAll = arr => { for (const m of (Array.isArray(arr) ? arr : [])) { const it = normalizeItem(m); if (it) out.push(it) } }
  if (Array.isArray(res.memories)) pushAll(res.memories)
  else if (res.memories && typeof res.memories === 'object') {
    pushAll(res.memories.profile)
    pushAll(res.memories.normal)
    pushAll(res.memories.schema)
    pushAll(res.memories.proactive)
  }
  pushAll(res.facts)
  pushAll(res.experiences)
  const seen = new Set()
  return out.filter(it => {
    const key = it.id || it.content
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export function extractList(res) {
  if (!res) return { items: [], total: 0 }
  if (Array.isArray(res)) return { items: res.map(normalizeItem).filter(Boolean), total: res.length }
  const raw = Array.isArray(res.vdb?.memories) ? res.vdb.memories
    : Array.isArray(res.memories) ? res.memories
    : Array.isArray(res.results) ? res.results
    : Array.isArray(res.items) ? res.items : []
  const items = raw.map(normalizeItem).filter(Boolean)
  const total = Number(res.vdb?.total ?? res.vdb_total ?? res.total ?? items.length)
  return { items, total: Number.isFinite(total) ? total : items.length }
}

export function formatRecallBlock(res, { maxChars = 1600 } = {}) {
  const rawItems = extractMemoryItems(res).filter(it => (it.kind === 'chat' || !it.kind) && !/raw/i.test(String(it.layer || '')) && it.content)
  if (!rawItems.length) return ''
  // 相对阈值砍掉低相关噪声（如问主力模型却召回格式偏好），同时对分数接近的优先保留新记忆
  const scores = rawItems.map(i => i.score).filter(s => typeof s === 'number')
  const topScore = scores.length ? Math.max(...scores) : null
  const filtered = topScore !== null ? rawItems.filter(i => i.score === null || i.score >= Math.max(0.42, topScore * 0.72)) : rawItems
  const maxWhen = filtered.reduce((mx, i) => (i.when && i.when > mx ? i.when : mx), '')
  const scored = filtered.map(i => ({ ...i, _rank: (i.score ?? 0) + (maxWhen && i.when ? (i.when >= maxWhen ? 0.05 : 0) : 0) }))
  scored.sort((a, b) => b._rank - a._rank)
  const items = []
  const keys = []
  const norm = s => s.replace(/[\s，。；、,.!?！？（）()\-/：:]/g, '')
  for (const it of scored) {
    const key = norm(it.content)
    if (!key) continue
    if (keys.some(k => k.includes(key) || (key.includes(k) && key.length - k.length < 16))) continue
    keys.push(key)
    items.push(it)
    if (items.length >= 6) break
  }
  if (!items.length) return ''
  const head = '<长期记忆>\n以下是从长期记忆库按本轮内容召回的相关记忆（仅作参考，若与用户本轮明确说法冲突，以本轮为准）：'
  const lines = []
  let used = head.length + 14
  for (const it of items) {
    const tag = it.layer ? `[${it.layer}] ` : ''
    let line = `- ${tag}${it.content}`
    if (used + line.length + 1 > maxChars) {
      if (lines.length === 0) line = line.slice(0, Math.max(80, maxChars - used - 20)) + '…'
      else break
    }
    lines.push(line)
    used += line.length + 1
  }
  return lines.length ? `${head}\n${lines.join('\n')}\n</长期记忆>` : ''
}

export function formatItemLines(items, { withScore = false } = {}) {
  return (items || []).map((it, i) => {
    const idShort = it.id ? it.id.slice(0, 8) : `#${i + 1}`
    const sc = withScore && typeof it.score === 'number' ? ` ${it.score.toFixed(2)}` : ''
    const layer = it.layer ? ` [${it.layer}]` : ''
    return `${idShort}${layer}${sc} ${it.content}`
  }).join('\n')
}

export class HyMemoryBridge {
  constructor({ config = hyConfig(), fetchImpl = globalThis.fetch, spawnImpl = spawn, fsImpl = fs, log = () => {} } = {}) {
    this.cfg = config
    this.fetchImpl = fetchImpl
    this.spawnImpl = spawnImpl
    this.fs = fsImpl
    this.log = log
    this.baseUrl = `http://${config.host}:${config.port}`
    this.child = null
    this.writerChild = null
    this.embedChild = null
    this._llamaStarting = new Map()
    this._starting = null
    this._queue = Promise.resolve()
    this.queueDepth = 0
    this.counters = { written: 0, failed: 0, lastError: '' }
  }

  async _json(method, urlPath, body, timeoutMs = 8000) {
    const url = urlPath.startsWith('http') ? urlPath : this.baseUrl + urlPath
    const res = await this.fetchImpl(url, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    })
    let data = null
    try { data = await res.json() } catch { data = null }
    if (!res.ok) {
      const msg = data?.error || data?.detail || `HTTP ${res.status}`
      const err = new Error(typeof msg === 'string' ? msg : JSON.stringify(msg))
      err.status = res.status
      err.payload = data
      throw err
    }
    return data
  }

  async health(timeoutMs = 1500) {
    try {
      const r = await this._json('GET', '/healthz', undefined, timeoutMs)
      return r?.status === 'ok'
    } catch { return false }
  }

  async info(timeoutMs = 2500) {
    return this._json('GET', '/info', undefined, timeoutMs)
  }

  // 只读操作只认已经热着的服务：绝不为 status/search/list 冷启动 30B 写入模型把聊天卡死。
  async ensureHot() {
    if (!this.cfg.enabled) throw new Error('Hy-Memory 已关闭（WK_HY_MEMORY=0）')
    if (!(await this.health(600))) throw new Error('Hy-Memory 服务未运行；先用 /memory start 拉起（只读操作不会冷启动模型）')
    return { ok: true, started: false, baseUrl: this.baseUrl, port: this.cfg.port }
  }

  async ensureServer({ startTimeoutMs = 60000 } = {}) {
    if (!this.cfg.enabled) throw new Error('Hy-Memory 已关闭（WK_HY_MEMORY=0）')
    if (await this.health(1000)) {
      try {
        const inf = await this.info(2500)
        if (inf?.name === 'hy-memory-server') return { ok: true, started: false, baseUrl: this.baseUrl, port: this.cfg.port }
      } catch {}
      throw new Error(`端口 ${this.cfg.port} 被其他服务占用，无法复用为 Hy-Memory（可用 WK_HY_PORT 指定别的端口）`)
    }
    if (this._starting) return this._starting
    this._starting = this._spawnAndWait(startTimeoutMs).finally(() => { this._starting = null })
    return this._starting
  }

  async _llamaHealth(url, timeoutMs = 1200) {
    try {
      const r = await this.fetchImpl(url + '/health', { signal: AbortSignal.timeout(timeoutMs) })
      return !!r.ok
    } catch { return false }
  }

  async _ensureLlama(kind, { startTimeoutMs = 60000 } = {}) {
    const isW = kind === 'writer', url = isW ? this.cfg.llmUrl : this.cfg.embedUrl
    if (await this._llamaHealth(url, 1000)) return { ok: true, started: false }
    if (this._llamaStarting.has(kind)) return this._llamaStarting.get(kind)
    const u = new URL(url), port = u.port || (u.protocol === 'https:' ? '443' : '80'), host = u.hostname || '127.0.0.1'
    const bin = this.cfg.llamaServerBin, libDir = path.dirname(bin)
    const common = ['--port', String(port), '--host', host, '-ngl', '0', '-lm', 'mmap', '-fa', 'on', '--no-warmup', '--no-webui']
    const args = isW ? [
      '-m', this.cfg.llamaGguf, '--alias', this.cfg.writerModel,
      '-c', String(this.cfg.llamaCtx), '-ctk', 'q8_0', '-ctv', 'q8_0',
      '--jinja', '-np', '1', '-t', String(this.cfg.llamaThreads), '-tb', String(this.cfg.llamaThreads),
      '-b', '512', '-ub', '512', ...common,
    ] : [
      '-m', this.cfg.embedGguf, '--alias', this.cfg.embedModel,
      '-c', '4096', '--embedding', '-t', '4', '-tb', '4', ...common,
    ]
    const env = { ...process.env, PATH: libDir + path.delimiter + (process.env.PATH || '') }
    const p = this._boot({
      slot: isW ? 'writerChild' : 'embedChild',
      bin, args, cwd: libDir, env, label: `llama-server(${kind})`, timeoutMs: startTimeoutMs,
      ready: () => this._llamaHealth(url, 1500),
    }).finally(() => this._llamaStarting.delete(kind))
    this._llamaStarting.set(kind, p)
    return p
  }

  // 拉起子进程并轮询就绪：写 lifecycle.log、保留末 40 行输出供报错定位、超时 SIGKILL。
  async _boot({ slot, bin, args, cwd, env, label, ready, timeoutMs }, extraRet = {}) {
    const child = this.spawnImpl(bin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    this[slot] = child
    const tail = []
    const push = s => { tail.push(String(s).trim()); while (tail.length > 40) tail.shift() }
    child.stderr?.on?.('data', d => String(d).split(/\r?\n/).filter(Boolean).forEach(push))
    child.stdout?.on?.('data', d => String(d).split(/\r?\n/).filter(Boolean).forEach(push))
    try {
      const logDir = path.join(this.cfg.dataDir, 'logs')
      this.fs.mkdirSync(logDir, { recursive: true })
      this.fs.appendFileSync(path.join(logDir, 'lifecycle.log'), `[${new Date().toISOString()}] spawn ${label} pid=${child.pid}\n`)
    } catch {}
    const clear = () => { if (this[slot] === child) this[slot] = null }
    const exited = new Promise(resolve => child.once?.('exit', code => resolve(code ?? 0)))
    const deadline = Date.now() + timeoutMs
    try {
      while (Date.now() < deadline) {
        const code = await Promise.race([exited, new Promise(r => setTimeout(() => r('timeout'), 300))])
        if (code !== 'timeout') throw Error(`${label} 提前退出（code=${code}）：${tail.slice(-6).join(' | ') || '无输出'}`)
        if (await ready()) return { ok: true, started: true, pid: child.pid, ...extraRet }
      }
      try { child.kill('SIGKILL') } catch {}
      clear()
      throw Error(`${label} ${Math.round(timeoutMs / 1000)}s 内未就绪：${tail.slice(-6).join(' | ')}`)
    } catch (e) { clear(); throw e }
  }

  async _spawnAndWait(startTimeoutMs) {
    await Promise.all([this._ensureLlama('writer'), this._ensureLlama('embed')])
    const env = { ...process.env, ...buildServerEnv(this.cfg), PYTHONIOENCODING: 'utf-8' }
    return this._boot({
      slot: 'child',
      bin: this.cfg.pythonBin, args: ['-m', 'hy_memory.server', '--host', this.cfg.host, '--port', String(this.cfg.port)],
      cwd: this.cfg.dataDir, env, label: 'Hy-Memory', timeoutMs: startTimeoutMs,
      ready: () => this.health(1200),
    }, { baseUrl: this.baseUrl, port: this.cfg.port })
  }

  // 显式写入：走完整 SDK add（extract + reconcile），串行排队；返回写入的条目详情
  add(text, { userId = this.cfg.userId, language = this.cfg.language, withItems = true } = {}) {
    const clean = String(text || '').trim()
    if (!clean) return Promise.resolve({ ok: false, items: [], skipped: '空文本' })
    this.queueDepth += 1
    const run = this._queue.catch(() => {}).then(async () => {
      const t0 = Date.now()
      try {
        await this.ensureServer()
        const res = await this._json('POST', '/api/v1/add', { data: clean, user_id: userId, language }, 600000)
        if (res?.error_message && !res?.memory_id && !(res?.memory_ids || []).length) throw new Error(String(res.error_message))
        const ids = [...new Set([...(Array.isArray(res?.memory_ids) ? res.memory_ids : []), ...(res?.memory_id ? [res.memory_id] : [])])]
        const items = []
        if (withItems) for (const id of ids) {
          try {
            const got = await this.get(id)
            const it = normalizeItem(got)
            if (it) items.push(it)
          } catch {}
        }
        this.counters.written += 1
        this.counters.lastError = ''
        return { ok: true, ids, items, ms: Date.now() - t0 }
      } catch (e) {
        this.counters.failed += 1
        this.counters.lastError = String(e?.message || e)
        throw e
      } finally {
        this.queueDepth -= 1
      }
    })
    this._queue = run.catch(() => {})
    return run
  }

  // 聊天自动捕获：绝不抛错给聊天主流程，绝不阻塞本轮回答
  addAsync(text, opts) {
    const p = this.add(text, { ...(opts || {}), withItems: false }).then(r => ({ ok: true, count: r.items.length || r.ids.length })).catch(e => {
      this.log(`记忆后台写入失败：${e?.message || e}`)
      return { ok: false, error: String(e?.message || e) }
    })
    return p
  }

  async search(query, { limit = 6, minScore = 0.4, timeoutMs = 10000 } = {}) {
    const q = String(query || '').trim()
    if (!q) return { memories: [] }
    await this.ensureHot()
    // 只传单个 query：SDK default light search，零 LLM 调用
    return this._json('POST', '/api/v1/search', {
      query: q, user_ids: [this.cfg.userId], limit, min_score: minScore,
    }, timeoutMs)
  }

  async recallText(query, { maxChars = 1500, timeoutMs = 2500 } = {}) {
    try {
      // 召回只做热查询：服务没起就跳过，绝不在聊天前卡 60s 去冷启动 Python/加载模型
      if (!(await this.health(400))) return ''
      const res = await this.search(query, { limit: 6, minScore: 0.42, timeoutMs })
      return formatRecallBlock(res, { maxChars })
    } catch (e) {
      this.counters.lastError = String(e?.message || e)
      return ''
    }
  }

  async list({ limit = 20, offset = 0, userId = this.cfg.userId } = {}) {
    await this.ensureHot()
    const res = await this._json('POST', '/api/v1/list', { user_id: userId, limit, offset }, 15000)
    return extractList(res)
  }

  async get(id) {
    await this.ensureHot()
    return this._json('GET', `/api/v1/memories/${encodeURIComponent(String(id))}`, undefined, 10000)
  }

  async update(id, content, { kind } = {}) {
    await this.ensureServer()
    const q = kind ? `?kind=${encodeURIComponent(kind)}` : ''
    return this._json('PUT', `/api/v1/memories/${encodeURIComponent(String(id))}${q}`, { content: String(content || ''), ...(kind ? { kind } : {}) }, 60000)
  }

  async remove(id, { kind } = {}) {
    await this.ensureServer()
    const q = kind ? `?kind=${encodeURIComponent(kind)}` : ''
    return this._json('DELETE', `/api/v1/memories/${encodeURIComponent(String(id))}${q}`, undefined, 30000)
  }

  async profile(userId = this.cfg.userId) {
    await this.ensureHot()
    return this._json('POST', '/api/v1/user_profile', { user_id: userId }, 20000)
  }

  async stop({ timeoutMs = 8000 } = {}) {
    let stopped = 0
    for (const key of ['child', 'writerChild', 'embedChild']) {
      const child = this[key]
      if (!child || child.exitCode !== null) { this[key] = null; continue }
      const exited = new Promise(resolve => child.once?.('exit', resolve))
      try { child.kill('SIGTERM') } catch {}
      const r = await Promise.race([exited.then(() => 'ok'), new Promise(r => setTimeout(() => r('timeout'), timeoutMs))])
      if (r === 'timeout') {
        try { child.kill('SIGKILL') } catch {}
        await Promise.race([exited, new Promise(r => setTimeout(r, 2000))])
      }
      if (this[key] === child) this[key] = null
      stopped += 1
    }
    if (!stopped) return { stopped: false, reason: '本进程未持有运行中的服务子进程' }
    return { stopped: true, count: stopped }
  }
}
