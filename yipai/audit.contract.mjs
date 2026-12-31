#!/usr/bin/env node
// yipai 审计契约：只看跑起来演没演出来，不看 audit.py 里写了什么函数。
// 用法: node audit.contract.mjs [adapterFile]
// 输出: 一行 JSON {cases:[{id,pass,reason,evidence}], blocked:[...]}
// 判定四档：IDEA_BLOCKED（拿不到证据）> CONTRACT_FAIL（有证据但不符）> PASS
import { pathToFileURL } from 'node:url'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

const need = (cond, reason) => cond ? { pass: true, reason: 'ok' } : { pass: false, reason }

export const CASES = [
  {
    id: 'V01',
    name: '三称书里的一句裸一人称必须点名到拍',
    meaning: '主视角第三人称的书，叙述里出现没人称引导的"我"，必须报到具体章与零基拍号，不是只说"视角有问题"。',
    look: 'audit.py 的 voice()，_strip_dialogue 与 _chapter_numbers',
    fix: '在 stray 里带 chapter/beat/text；正文只留叙述，对白先剔',
    spec: { kind: 'voice', build: 'voice-stray' },
    verify(o) {
      if (!o || o.error) return need(false, '工具没返回：' + (o?.error || '空'))
      if (!(Number(o.strayTotal) >= 1)) return need(false, `strayTotal=${o.strayTotal}，那句裸"我"没被报出来`)
      const hit = (o.stray || []).find(x => x.chapter === 1 && x.beat === 3)
      if (!hit) return need(false, `stray 里没有 chapter=1 beat=3，实际拍到的是 ${JSON.stringify((o.stray || []).map(x => x.beat))}`)
      return { pass: true, reason: '点名到第 1 章第 3 拍', evidence: { beat: hit.beat, text: hit.text } }
    },
  },
  {
    id: 'V02',
    name: '引号跨拍的对白不许算成视角混用',
    meaning: '一段对白开了引号、下一拍才闭合，中间跨了拍。剔对白要按整章顺序走，一拍一拍剔会把后半段当叙述误报。',
    look: 'audit.py 的 _strip_dialogue',
    fix: '按章顺序维护引号开合状态，别用逐拍正则',
    spec: { kind: 'voice', build: 'voice-crossquote' },
    verify(o) {
      if (!o || o.error) return need(false, '工具没返回：' + (o?.error || '空'))
      if (Number(o.mixedTotal) > 0) return need(false, `mixedTotal=${o.mixedTotal}，跨拍对白被当成视角跳动了：${JSON.stringify((o.mixed || []).map(x => x.beat))}`)
      return { pass: true, reason: '跨拍对白全剔掉了，没有误报' }
    },
  },
  {
    id: 'V03',
    name: '整章全是对白时别硬造一个主视角',
    meaning: '一章里只有对白、没有叙述句，工具不能因为"一人称多"就判主视角是一人称，也不能报偷换。',
    look: 'audit.py 的 voice() 的 dominant 判定',
    fix: 'dominant 只按叙述句的人称计；没有叙述句就给 three 兜底或标 dialogueOnly',
    spec: { kind: 'voice', build: 'voice-dialogue-only' },
    verify(o) {
      if (!o || o.error) return need(false, '工具没返回：' + (o?.error || '空'))
      if (Number(o.strayTotal) > 0) return need(false, `全对白章报了 ${o.strayTotal} 处偷换，说明对白被当叙述了`)
      return { pass: true, reason: '全对白章没有误报偷换' }
    },
  },
  {
    id: 'AI01',
    name: '机器腔样本必须被压在 55 分以上',
    meaning: '句长整齐、套话扎堆的段落，评分要明显偏高，不能因为"字数少/章数少"就给低分。',
    look: 'audit.py 的 ai() 评分权重',
    fix: '句长变异系数与套话密度要有足够权重',
    spec: { kind: 'ai', build: 'ai-machine' },
    verify(o) {
      if (!o || o.error) return need(false, '工具没返回：' + (o?.error || '空'))
      if (!(o.score >= 55)) return need(false, `机器腔样本只给了 ${o.score} 分（要 ≥55），metrics=${JSON.stringify(o.metrics)}`)
      return { pass: true, reason: `机器腔 ${o.score} 分`, evidence: { score: o.score, metrics: o.metrics } }
    },
  },
  {
    id: 'AI02',
    name: '人写样本必须压在 30 分以下',
    meaning: '长短句混杂、套话稀的样本，评分要低。评分体系不能对什么都喊"像机器"。',
    look: 'audit.py 的 ai()',
    fix: '同上，保持双向区分度',
    spec: { kind: 'ai', build: 'ai-human' },
    verify(o) {
      if (!o || o.error) return need(false, '工具没返回：' + (o?.error || '空'))
      if (!(o.score <= 30)) return need(false, `人写样本给了 ${o.score} 分（要 ≤30），区分度不够`)
      return { pass: true, reason: `人写 ${o.score} 分`, evidence: { score: o.score } }
    },
  },
  {
    id: 'AI03',
    name: '空章要报错，不许返回 0 分冒充健康',
    meaning: '没有正文的章跑体检，必须报"先写再体检"，返回 0 分等于假绿。',
    look: 'audit.py 的 ai() 空章分支',
    fix: 'chars==0 直接 raise ValueError',
    spec: { kind: 'error', build: 'ai-empty', tool: 'audit_ai' },
    verify(o) {
      if (!o || !o.error) return need(false, '空章居然返回了结果，应该是报错')
      if (!/正文|先写/.test(o.error)) return need(false, `报错信息没说清是空章：${o.error}`)
      return { pass: true, reason: '空章被拒：' + o.error.slice(0, 40) }
    },
  },
  {
    id: 'L01',
    name: '账本 03 说某人不知情，正文他提了就得报',
    meaning: '知情边界写着"未告知/不知"的人，在正文里说出了那件事的关键词，必须报出人、章、拍。',
    look: 'audit.py 的 leak() 与 _ledger_rows',
    fix: '读账本主本 JSON（不调 ensure），按人物近邻窗口匹配信息关键词',
    spec: { kind: 'leak', build: 'leak-hit' },
    verify(o) {
      if (!o || o.error) return need(false, '工具没返回：' + (o?.error || '空'))
      if (!(Number(o.hitTotal) >= 1)) return need(false, `hitTotal=${o.hitTotal}，穿帮没报出来（records=${o.records}, watched=${o.watched}）`)
      const hit = (o.hits || [])[0]
      if (!hit.who || hit.chapter === undefined) return need(false, '命中了但没给出人/章，等于没法改')
      return { pass: true, reason: `${hit.who} 在第 ${hit.chapter} 章第 ${hit.beat} 拍提了不该提的`, evidence: { who: hit.who, said: hit.said } }
    },
  },
  {
    id: 'L02',
    name: '账本空着要直说空，不许崩也不许瞎报',
    meaning: '没填过账本 03 时，返回 records=0 并说明怎么开始，不能抛异常，也不能编出穿帮。',
    look: 'audit.py 的 leak() 空账分支',
    fix: 'rows 为空直接返回 note',
    spec: { kind: 'leak', build: 'leak-empty' },
    verify(o) {
      if (!o || o.error) return need(false, '工具报错了：' + (o?.error || '空'))
      if (Number(o.records) !== 0) return need(false, `records=${o.records}，空账本被读出了记录`)
      if (Number(o.hitTotal) > 0 || (o.hits || []).length) return need(false, '空账本居然报出了穿帮')
      if (!o.note) return need(false, '没给引导说明')
      return { pass: true, reason: '空账本如实说明' }
    },
  },
  {
    id: 'L03',
    name: '写了"已被告知"的人不许被当成穿帮',
    meaning: '知情边界是肯定的（已告知/知道），他提这件事是正常的，报了就是误杀。',
    look: 'audit.py 的 leak() 的 NEG_BOUND 判定',
    fix: '只审否定型边界',
    spec: { kind: 'leak', build: 'leak-known' },
    verify(o) {
      if (!o || o.error) return need(false, '工具没返回：' + (o?.error || '空'))
      if (Number(o.hitTotal) > 0) return need(false, `误报了 ${o.hitTotal} 处：${JSON.stringify((o.hits || [])[0])}`)
      return { pass: true, reason: '知道的人提这事没被误判' }
    },
  },
  {
    id: 'F01',
    name: '埋了 20 章没动静要喊该收了',
    meaning: '线索埋在第 1 章，后面 24 章没再出现，due_after=20 时必须 due=true 并给出沉寂章数。',
    look: 'audit.py 的 foreshadow()',
    fix: '按线索关键词扫后续章，算 quiet=最新章-最后出现章',
    spec: { kind: 'foreshadow', build: 'clue-due', dueAfter: 20 },
    verify(o) {
      if (!o || o.error) return need(false, '工具没返回：' + (o?.error || '空'))
      if (!(Number(o.dueTotal) >= 1)) return need(false, `dueTotal=${o.dueTotal}，埋了 24 章没动静却没喊`)
      const d = (o.due || [])[0]
      if (!(Number(d.quiet) >= 20)) return need(false, `quiet=${d.quiet} 没到阈值 20`)
      return { pass: true, reason: `「${d.clue}」静了 ${d.quiet} 章，喊了`, evidence: { quiet: d.quiet } }
    },
  },
  {
    id: 'F02',
    name: '埋完下一章就回收的不许喊该收',
    meaning: '第 1 章埋、第 3 章呼应、状态写了回收，due 必须是 0。喊了就是噪音。',
    look: 'audit.py 的 foreshadow() 的 CLOSED 判定与 lastSeen',
    fix: '状态含已收/回收进 sound；出现过的章要刷新 lastSeen',
    spec: { kind: 'foreshadow', build: 'clue-closed', dueAfter: 20 },
    verify(o) {
      if (!o || o.error) return need(false, '工具没返回：' + (o?.error || '空'))
      if (Number(o.dueTotal) > 0) return need(false, `已回收的线索被喊该收了：${JSON.stringify((o.due || [])[0])}`)
      return { pass: true, reason: '已回收不喊' }
    },
  },
  {
    id: 'A01',
    name: 'asof 必须把未来才成立的账藏起来',
    meaning: '账里三条记录分别是第 2、5、9 章立的，asof=2 只能看到第 2 章那条，其余 dropped 计数要准。',
    look: 'audit.py 的 asof() 与 _chapter_of',
    fix: '按章版本截断，非数字版本当"一直成立"保留',
    spec: { kind: 'asof', build: 'asof-cut', asof: 2 },
    verify(o) {
      if (!o || o.error) return need(false, '工具没返回：' + (o?.error || '空'))
      const kept = Object.values(o.tables || {}).flat()
      if (kept.length !== 1) return need(false, `asof=2 留了 ${kept.length} 条（应该 1 条）`)
      if (Number(o.dropped) !== 2) return need(false, `dropped=${o.dropped}（应该 2）`)
      return { pass: true, reason: '只留第 2 章那条，藏了 2 条', evidence: { kept: kept.length } }
    },
  },
  {
    id: 'A02',
    name: '章版本写成"第3章"或混着 take 哈希也要认',
    meaning: '账本里的章版本可能是 00003、第3章、或带 32 位 take 哈希。三种写法都得解析出章号，不能把哈希里的数字当章号。',
    look: 'audit.py 的 _chapter_of',
    fix: '先剔 32 位 hex，再把"第N章"归一，最后取第一个数字',
    spec: { kind: 'asof', build: 'asof-mixed', asof: 3 },
    verify(o) {
      if (!o || o.error) return need(false, '工具没返回：' + (o?.error || '空'))
      const kept = Object.values(o.tables || {}).flat()
      const ids = kept.map(r => r['编号'])
      if (!ids.includes('03-001')) return need(false, `"第3章"那条没被保留：${JSON.stringify(ids)}`)
      if (ids.includes('03-002')) return need(false, `第 5 章那条被提前放出来了：${JSON.stringify(ids)}`)
      return { pass: true, reason: '三种章版本写法都解析对', evidence: { ids } }
    },
  },
  {
    id: 'N01',
    name: '五个审计跑完不许动书库一个字节',
    meaning: '审计只读。跑完五个工具后，章节与账本文件的 mtime+size 必须和跑之前一致，否则就是顺手改了书。',
    look: 'audit.py 的 _ledger_rows（不许调 ledger.run）',
    fix: '账本用纯读，别 ensure',
    spec: { kind: 'readonly', build: 'voice-stray' },
    verify(o) {
      if (!o) return need(false, '没拿到指纹')
      const changed = (o.changed || [])
      if (changed.length) return need(false, `跑完变了 ${changed.length} 个文件：${changed.slice(0, 3).join('、')}`)
      return { pass: true, reason: `扫了 ${o.files} 个文件，指纹全一致` }
    },
  },
]

export async function run({ adapter, signal } = {}) {
  if (!adapter || !existsSync(adapter)) {
    return { cases: [], blocked: ['没有适配器：' + (adapter || '未提供')] }
  }
  const mod = await import(pathToFileURL(resolve(adapter)).href)
  if (typeof mod.exercise !== 'function') {
    return { cases: [], blocked: ['适配器缺少 exercise(spec,{signal}) 导出'] }
  }
  const cases = []
  for (const c of CASES) {
    if (signal?.aborted) break
    let observed = null
    let blocked = null
    try {
      observed = await mod.exercise(c.spec, { signal, caseId: c.id })
    } catch (e) {
      blocked = '适配器取证据失败：' + String(e?.message || e).slice(0, 200)
    }
    if (blocked) {
      cases.push({ id: c.id, name: c.name, status: 'IDEA_BLOCKED', reason: blocked })
      continue
    }
    let verdict
    try {
      verdict = c.verify(observed)
    } catch (e) {
      verdict = { pass: false, reason: '断言自己抛了：' + String(e?.message || e) }
    }
    cases.push({
      id: c.id, name: c.name,
      status: verdict.pass ? 'PASS' : 'CONTRACT_FAIL',
      reason: verdict.reason,
      evidence: verdict.evidence || null,
      meaning: c.meaning, look: c.look, fix: c.fix,
    })
  }
  return { cases, blocked: [] }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) {
  const out = await run({ adapter: process.argv[2] })
  process.stdout.write(JSON.stringify(out) + '\n')
  const bad = out.cases.filter(c => c.status !== 'PASS').length + out.blocked.length
  process.exit(bad ? 1 : 0)
}
