// src/gatekeeper.mjs — 模型门卫（替代 DEEP_TASK 正则与硬凑字数模板）。
// 原则：能用模型判断的就不写正则猜词；门卫是干脏活的小模型活，由外部注入 deepseek 底座生成器。
// 门卫只做一件事：决定「收尾门」开门放行交付，还是关门让主模型按具体指引再补一轮。
// 日常模式兜底策略是「失败即放行」，宁可放一句短答出去，也绝不靠正则把闲聊硬掰成论文。

export const GATE_SYSTEM=`你是 Agent 终端里的「收尾门卫」，替主模型把守最后一道门：它刚写的这段回答，现在该开门放行交付给用户，还是关门拦一下让它补完再交？

铁律：
1. 用户在打招呼、闲聊、拜年、说玩笑话，或者明确要求「简单回复 / 简短 / 一句话 / 别展开 / 不用长篇」时，一律 open（开门放行）。回答只有一句话也是满分答案，绝不允许因为字数少而拦。
2. 回答已经把用户问的事情回应清楚了，不管长短都 open。不要因为你个人想听更多理论、更多角度就拦。
3. 只有一种情况才 hold（关门拦下补写）：用户明确要深入/完整/详细的交付，而主模型答非所问、漏掉了用户问的核心问题、或者明显只写了个开头。这时 nudge 必须针对具体情况写一句人话，说清楚到底漏了用户问的哪一点、接下来该直接补什么。缺推理就让它直接补推理，只有确实缺事实依据时才提查证；严禁套「继续翻真实代码补硬事实和行号」这种万能模板。
4. 不要为了让回答变长而 hold。门存在的意义是防止敷衍和误伤，不是制造字数。

只输出一行 JSON，不要代码围栏，不要任何解释：
{"decision":"open","reason":"不超过20字的理由","nudge":""}
或 hold 时：
{"decision":"hold","reason":"不超过20字的理由","nudge":"写给主模型的具体补充指令"}`

// 纯字符串截取 JSON 对象（不用正则猜语义，只做 JSON.parse 解析）
export function parseGateVerdict(raw) {
  const s = String(raw?.content ?? raw ?? '').trim()
  const a = s.indexOf('{')
  const b = s.lastIndexOf('}')
  if (a < 0 || b <= a) return null
  let obj = null
  try { obj = JSON.parse(s.slice(a, b + 1)) } catch { return null }
  if (!obj || typeof obj !== 'object') return null
  const d = String(obj.decision || '').toLowerCase()
  const decision = d === 'hold' || d === 'close' ? 'hold' : (d === 'open' ? 'open' : null)
  if (!decision) return null
  const reason = String(obj.reason || '').replace(/\s+/g, ' ').trim().slice(0, 60)
  const nudge = String(obj.nudge || '').trim().slice(0, 600)
  return { decision, reason, nudge }
}

export function createModelGatekeeper({ generate, modelLabel = 'base', timeoutMs = 8000, maxTokens = 180 } = {}) {
  const labelOf = () => (typeof modelLabel === 'function' ? String(modelLabel() || 'base') : String(modelLabel || 'base'))

  return async function review({ prompt = '', text = '', round = 1, minChars = 0, explicitLongForm = false, signal = null } = {}) {
    const by = labelOf()
    // 连生成器都没有（比如没配底座也不让用主模型时）：日常直接放行，显式长文才回退字数下限
    if (typeof generate !== 'function') {
      return fallback(explicitLongForm, text, minChars, '无门卫模型，直接放行')
    }
    const ctrl = new AbortController()
    const onAbort = () => ctrl.abort()
    if (signal) {
      if (signal.aborted) ctrl.abort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    const timer = setTimeout(() => ctrl.abort(), Math.max(200, timeoutMs))
    try {
      const msgs = [
        { role: 'system', content: GATE_SYSTEM },
        { role: 'user', content: JSON.stringify({
          用户这一轮说的原话: String(prompt).slice(0, 2000),
          主模型刚写的待交付回答: String(text).slice(0, 6000),
          回答字数: String(text || '').replace(/\s/g, '').length,
          用户是否显式开了长文模式: !!explicitLongForm,
        }) },
      ]
      const raw = await generate(msgs, ctrl.signal, null, { tools: [], maxOutputTokens: maxTokens, format: 'json' })
      const v = parseGateVerdict(raw)
      if (!v) return fallback(explicitLongForm, text, minChars, '门卫回复格式无法解析，直接放行')
      if (v.decision === 'hold' && !v.nudge) {
        // hold 却不给具体补写指令的，等同于没说出拦的道理——放行，不用死模板凑数
        return { decision: 'open', reason: v.reason || '未给出具体补充点，直接放行', nudge: '', by }
      }
      return { ...v, by }
    } catch (e) {
      const abortedByUser = signal?.aborted
      if (abortedByUser) throw e
      return fallback(explicitLongForm, text, minChars, '门卫响应超时或异常，直接放行')
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }
}

function fallback(explicitLongForm, text, minChars, reason) {
  // 显式 /deep 或飞书长文模式有自己的长文承诺，门卫缺席时保留字数下限兜底；
  // 日常聊天模式一律开门放行。
  if (explicitLongForm && Number(minChars) > 0 && String(text || '').replace(/\s/g, '').length < minChars) {
    return { decision: 'hold', reason: '长文模式尚未写足，继续展开', nudge: '', useFallbackNudge: true, by: 'fallback' }
  }
  return { decision: 'open', reason, nudge: '', by: 'fallback' }
}
