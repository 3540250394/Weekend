import {randomBytes} from 'node:crypto'
// 会话存档：每次对话轮次落库，/resume 列表与恢复都读这里；一轮新运行从未激活的会话开始。
const TITLE_MAX = 36
const CHAT_KINDS = new Set(['turn', 'reply', 'correct', 'quote'])
// 开机记忆：把持久 posts 里的最近聊天轮次还原成模型可直接用的 {role,content} 历史。
// 纯函数，只认聊天轮次（turn/reply/correct/quote）与「你 / 加菲猫」两个发言人，工具、系统、卡片一律不进上下文。
export function chatHistoryFromPosts(rows, limit = 24) {
  const n = Math.max(0, Math.trunc(Number(limit) || 0))
  if (!n || !Array.isArray(rows)) return []
  const out = []
  for (const r of rows) {
    let m = r
    if (r && typeof r.doc === 'string') { try { m = JSON.parse(r.doc) } catch { continue } }
    if (!m || typeof m !== 'object') continue
    if (!CHAT_KINDS.has(m.kind)) continue
    if (m.from !== '你' && m.from !== '加菲猫') continue
    const body = String(m.body ?? '').trim()
    if (!body) continue
    out.push({role: m.from === '你' ? 'user' : 'assistant', content: body})
  }
  return out.slice(-n)
}
export function titleOf(text){
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!flat) return '新会话'
  const chars = Array.from(flat)
  return chars.length > TITLE_MAX ? chars.slice(0, TITLE_MAX).join('') + '…' : flat
}
export function createSessions(db, {now = Date.now, branch = 'HEAD'} = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS wk_sessions(
    id TEXT PRIMARY KEY, room TEXT NOT NULL, title TEXT NOT NULL, branch TEXT DEFAULT 'HEAD',
    created INTEGER NOT NULL, updated INTEGER NOT NULL, messages INTEGER DEFAULT 0, bytes INTEGER DEFAULT 0,
    parent TEXT, fork_from INTEGER);
  CREATE TABLE IF NOT EXISTS wk_session_msgs(
    session TEXT NOT NULL, n INTEGER NOT NULL, mid TEXT, role TEXT, actor TEXT, content TEXT, at INTEGER,
    PRIMARY KEY(session,n));
  CREATE INDEX IF NOT EXISTS wk_session_msgs_mid ON wk_session_msgs(session,mid);
  CREATE TABLE IF NOT EXISTS wk_session_active(room TEXT PRIMARY KEY, session TEXT NOT NULL);`)
  // 旧库没有分叉标记列：补列，不重建表、不动已有会话数据。
  const cols = new Set(db.prepare('PRAGMA table_info(wk_sessions)').all().map(c => c.name))
  if (!cols.has('parent')) db.exec('ALTER TABLE wk_sessions ADD COLUMN parent TEXT')
  if (!cols.has('fork_from')) db.exec('ALTER TABLE wk_sessions ADD COLUMN fork_from INTEGER')
  const cache = new Map()
  const q = s => { let st = cache.get(s); if (!st) { st = db.prepare(s); cache.set(s, st) } return st }
  const activeCache = new Map() // room -> sessionId|null
  const metaCache = new Map() // id -> {title, nextN}
  const activeStmt = q('SELECT session FROM wk_session_active WHERE room=?')
  const getStmt = q('SELECT * FROM wk_sessions WHERE id=?')
  const nextNStmt = q('SELECT COALESCE(MAX(n),-1)+1 AS n FROM wk_session_msgs WHERE session=?')
  function tx(fn) {
    db.exec('BEGIN IMMEDIATE')
    try { const v = fn(); db.exec('COMMIT'); return v }
    catch (e) { try { db.exec('ROLLBACK') } catch {} ; throw e }
  }
  function newId() { return 's' + Date.now().toString(36) + randomBytes(3).toString('hex') }
  function get(id) { return getStmt.get(id) ?? null }
  function count() { return Number(q('SELECT COUNT(*) c FROM wk_sessions').get().c) || 0 }
  function activeId(room) {
    if (!room) return null
    if (activeCache.has(room)) {
      const cached = activeCache.get(room)
      if (cached === null || get(cached)) return cached
      q('DELETE FROM wk_session_active WHERE room=?').run(room); activeCache.set(room, null); return null
    }
    const row = activeStmt.get(room)
    if (!row) { activeCache.set(room, null); return null }
    if (!get(row.session)) { q('DELETE FROM wk_session_active WHERE room=?').run(room); activeCache.set(room, null); return null }
    activeCache.set(room, row.session)
    return row.session
  }
  function metaFor(id, row) {
    let m = metaCache.get(id)
    if (!m) { m = { title: (row || get(id))?.title, nextN: Number(nextNStmt.get(id).n) || 0 }; metaCache.set(id, m) }
    return m
  }
  function createSession(room, title, at = now()) {
    const id = newId()
    q('INSERT INTO wk_sessions(id,room,title,branch,created,updated,messages,bytes) VALUES(?,?,?,?,?,?,0,0)')
      .run(id, room, title, branch, at, at)
    metaCache.set(id, { title, nextN: 0 })
    return id
  }
  function setActive(room, id) {
    const s = get(id)
    if (!s) throw Error('会话不存在：' + id)
    q('INSERT OR REPLACE INTO wk_session_active(room,session) VALUES(?,?)').run(s.room, id)
    activeCache.set(s.room, id)
    if (s.room !== room) activeCache.delete(room)
    return s
  }
  function newSession(room) {
    q('DELETE FROM wk_session_active WHERE room=?').run(room)
    activeCache.set(room, null)
    return null
  }
  function append(room, {role, actor = null, content, mid = null}) {
    return tx(() => {
      let id = activeId(room)
      if (id && mid && q('SELECT 1 x FROM wk_session_msgs WHERE session=? AND mid=?').get(id, mid)) return id
      let text = String(content ?? ''), at = now(), bytes = Buffer.byteLength(text, 'utf8')
      if (!id) {
        id = createSession(room, role === 'user' ? titleOf(content) : '新会话')
        setActive(room, id)
        metaCache.get(id).nextN = 0
      }
      const m = metaFor(id)
      if (role === 'user' && m.title === '新会话') { const t = titleOf(content); q('UPDATE wk_sessions SET title=? WHERE id=?').run(t, id); m.title = t }
      const n = m.nextN++
      q('INSERT INTO wk_session_msgs(session,n,mid,role,actor,content,at) VALUES(?,?,?,?,?,?,?)')
        .run(id, n, mid, role, actor, text, at)
      q('UPDATE wk_sessions SET messages=messages+1,bytes=bytes+?,updated=? WHERE id=?').run(bytes, at, id)
      return id
    })
  }
  function list(limit = 100) {
    return q('SELECT * FROM wk_sessions ORDER BY updated DESC, created DESC LIMIT ?').all(limit)
  }
  function transcript(id, limit = 60) {
    return q('SELECT * FROM wk_session_msgs WHERE session=? ORDER BY n DESC LIMIT ?').all(id, limit).reverse()
  }
  function all(id) {
    return q('SELECT * FROM wk_session_msgs WHERE session=? ORDER BY n').all(id)
  }
  // 回退分叉：把 uptoN 之前的消息复制进新会话，原会话一字不动；新会话可直接 setActive。
  // parent/fork_from 记下来处，/resume 仍能切回原会话；mid 保留，防止同源消息重复落库。
  function fork(id, uptoN, {title = null} = {}) {
    const src = get(id)
    if (!src) throw Error('会话不存在：' + id)
    const cut = Math.max(0, Math.trunc(Number(uptoN) || 0))
    if (!Number.isSafeInteger(cut)) throw Error('回退点无效：' + uptoN)
    return tx(() => {
      const rows = q('SELECT n,mid,role,actor,content,at FROM wk_session_msgs WHERE session=? AND n<? ORDER BY n').all(id, cut)
      const forkId = newId(), at = now(), t = title || ('分支 · ' + src.title)
      let bytes = 0
      for (const r of rows) bytes += Buffer.byteLength(String(r.content ?? ''), 'utf8')
      q('INSERT INTO wk_sessions(id,room,title,branch,parent,fork_from,created,updated,messages,bytes) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(forkId, src.room, t, src.branch, id, cut, at, at, rows.length, bytes)
      const ins = q('INSERT INTO wk_session_msgs(session,n,mid,role,actor,content,at) VALUES(?,?,?,?,?,?,?)')
      for (const r of rows) ins.run(forkId, r.n, r.mid, r.role, r.actor, r.content, r.at)
      metaCache.set(forkId, {title: t, nextN: rows.length ? Math.max(...rows.map(r => r.n)) + 1 : 0})
      return forkId
    })
  }
  function history(id, limit = 8) {
    return transcript(id, limit).map(m => ({role: m.role, content: m.content}))
  }
  function remove(id) {
    return tx(() => {
      const s = get(id)
      if (!s) return null
      q('DELETE FROM wk_session_msgs WHERE session=?').run(id)
      q('DELETE FROM wk_sessions WHERE id=?').run(id)
      q('DELETE FROM wk_session_active WHERE session=?').run(id)
      metaCache.delete(id)
      for (const [r, v] of activeCache) if (v === id) activeCache.set(r, null)
      return s
    })
  }
  // 每次启动重新开始：本轮消息进入新会话，旧会话留在 /resume 列表里。
  function beginRun() {
    activeCache.clear()
    for (const room of q('SELECT room FROM wk_session_active').all().map(r => r.room)) activeCache.set(room, null)
    return q('DELETE FROM wk_session_active').run().changes
  }
  // 首次启用会话表时，把当前 scopes 下已有的房间聊天记录各收成一个历史会话，避免 /resume 空列表。
  function seedFromPosts(scope) {
    if (count() > 0) return 0
    let rows = []
    try { rows = q('SELECT n,doc FROM posts ORDER BY n').all() } catch { return 0 }
    const byRoom = new Map()
    for (const r of rows) {
      let m
      try { m = JSON.parse(r.doc) } catch { continue }
      if (m.session !== scope || !['turn', 'reply', 'correct', 'quote'].includes(m.kind) || m.from === '系统') continue
      if (!byRoom.has(m.room)) byRoom.set(m.room, [])
      byRoom.get(m.room).push(m)
    }
    let seeded = 0
    for (const [room, msgs] of byRoom) {
      if (!msgs.length) continue
      const first = msgs.find(m => m.from === '你')
      const id = createSession(room, first ? titleOf(first.body) : '新会话')
      let bytes = 0
      tx(() => {
        msgs.forEach((m, i) => {
          const text = String(m.body ?? '')
          bytes += Buffer.byteLength(text, 'utf8')
          q('INSERT INTO wk_session_msgs(session,n,mid,role,actor,content,at) VALUES(?,?,?,?,?,?,?)')
            .run(id, i, m.id ?? null, m.from === '你' ? 'user' : 'assistant', m.from, text, now())
        })
        q('UPDATE wk_sessions SET messages=?, bytes=?, updated=? WHERE id=?').run(msgs.length, bytes, now(), id)
      })
      metaCache.get(id).nextN = msgs.length
      seeded++
    }
    return seeded
  }
  return {get, count, list, append, remove, transcript, all, fork, history, activeId, setActive, newSession, beginRun, seedFromPosts, createSession, titleOf}
}
