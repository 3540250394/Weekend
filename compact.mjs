// compact.mjs — 上下文压缩器（参考 Claude Code prompts.ts / compact/prompt.ts / SessionMemory）
// 支持：按用户明确要求压缩指定上下文 + 达阈值自动压缩；model/baseURL 只从入参或环境拿。
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const textOf = c => typeof c === 'string' ? c : JSON.stringify(c ?? '');

// ---------- token 估算（无依赖，保守） ----------
const tokCache = new Map(), msgCache = new WeakMap();
export function estimateTokens(text) {
  if (!text) return 0;
  const s = String(text), hit = tokCache.get(s);
  if (hit !== undefined) return hit;
  let cjk = 0, other = 0, i = 0;
  const n = s.length;
  while (i < n) {
    const c = s.charCodeAt(i++);
    if (c >= 0xD800 && c <= 0xDBFF && i < n) {
      const c2 = s.charCodeAt(i);
      if (c2 >= 0xDC00 && c2 <= 0xDFFF) { i++; other++; continue; }
    }
    if ((c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3000 && c <= 0x303f) || (c >= 0xff00 && c <= 0xffef)) cjk++;
    else other++;
  }
  const r = Math.ceil(cjk + other / 4);
  if (s.length <= 32768) { if (tokCache.size >= 4096) tokCache.clear(); tokCache.set(s, r); }
  return r;
}
const messageTokens = m => {
  if (m && typeof m === 'object') {
    const hit = msgCache.get(m);
    if (hit && hit.c === m.content && hit.tc === m.tool_calls) return hit.v;
  }
  const v = estimateTokens(textOf(m.content)) +
    (m.tool_calls ? estimateTokens(JSON.stringify(m.tool_calls)) : 0) + 4;
  if (m && typeof m === 'object') msgCache.set(m, { c: m.content, tc: m.tool_calls, v });
  return v;
};
export const conversationTokens = msgs => msgs.reduce((s, m) => s + messageTokens(m), 0);

// ---------- tool 结果预算裁剪 ----------
const TOOL_BUDGET = 4096;
function trimToolContent(m) {
  if (m.role !== 'tool') return m;
  const s = textOf(m.content);
  if (s.length <= TOOL_BUDGET) return m;
  const head = s.slice(0, Math.floor(TOOL_BUDGET * 0.6));
  const tail = s.slice(-Math.floor(TOOL_BUDGET * 0.3));
  return { ...m, content: `${head}\n…[已裁剪 ${s.length - head.length - tail.length} 字符]…\n${tail}` };
}

// ---------- 安全切割点：只能落在干净 user turn ----------
const isCleanUserTurn = m => {
  if (!m || m.role !== 'user') return false;
  const c = m.content;
  if (Array.isArray(c)) return !c.some(b => b?.type === 'tool_result');
  return true;
};
function safeCutPoint(msgs, desired) {
  let s = Math.max(0, Math.min(desired, msgs.length));
  while (s > 0 && !isCleanUserTurn(msgs[s])) s--;
  if (s > 0) {
    const ids = new Set();
    for (let i = s; i < msgs.length; i++) {
      for (const tc of msgs[i]?.tool_calls ?? []) ids.add(tc.id);
      if (msgs[i]?.role === 'tool' && ids.has(msgs[i].tool_call_id)) ids.delete(msgs[i].tool_call_id);
    }
    if (ids.size) return -1; // 悬空 tool_calls，拒绝压缩
  }
  return s;
}

// ---------- 按 token 预算保留早期 user 原文（Codex 风格 20k） ----------
const KEEP_USER_TOKENS = 20000;
function splitKeepUsers(msgs, budget = KEEP_USER_TOKENS) {
  const keep = new Set();
  let used = 0;
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].role !== 'user') continue;
    const t = messageTokens(msgs[i]);
    if (used + t > budget) break;
    keep.add(i); used += t;
  }
  return keep;
}

// ---------- 用户压缩指令：把「我想要压缩什么/保留什么」提到最高优先级 ----------
export const DEFAULT_COMPACT_INSTRUCTION = '保留关键需求、已做的决策、改过的文件/代码、报错原因与修复方法、未完成的待办';

// 从用户自然语言里提取压缩要求：既认显式「压缩要求：…」，也认「压缩时…」「别丢…」「只留…」
const INS_LEAD = /^(?:压缩要求|压缩指令|压缩规则|压缩时|摘要要求|整理上下文)[：:\s]*([\s\S]+)$/;
const INS_HINT = /(?:压缩|摘要|上下文|保留|别丢|不要丢|只留|仅留|聚焦|丢掉|去掉|剔除|忽略|不写进摘要|原样)/;
export function parseCompactInstruction(text) {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  if (!t || t.length > 2000) return null;
  const lead = INS_LEAD.exec(t);
  if (lead) {
    const body = lead[1].trim();
    return body && INS_HINT.test(body) ? body : null;
  }
  if (!INS_HINT.test(t)) return null;
  const parts = t.split(/[。！？\n；;]+/).map(s => s.trim()).filter(s => INS_HINT.test(s));
  return parts.length ? parts.join('；') : null;
}
// 从对话里自动找最近一条用户写的压缩要求（system / tool / meta 消息不算）
export function instructionFromMessages(messages = []) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== 'user' || m.isMeta || m.tool === true) continue;
    const ins = parseCompactInstruction(textOf(m.content));
    if (ins) return ins;
  }
  return '';
}
export function resolveCompactInstruction({ instruction = '', messages = [], env = process.env } = {}) {
  const explicit = typeof instruction === 'string' ? instruction.trim() : '';
  if (explicit) return explicit;
  const fromEnv = (env.WK_COMPACT_INSTRUCTION || env.COMPACT_INSTRUCTION || '').trim();
  if (fromEnv) return fromEnv;
  return instructionFromMessages(messages);
}
// 自动压缩触发判定：达到 token 阈值或窗口百分比即触发
export function shouldAutoCompact(messages, { thresholdTokens = 0, thresholdPct = 0, windowTokens = 0 } = {}) {
  const total = conversationTokens(messages);
  if (thresholdTokens > 0 && total >= thresholdTokens) return true;
  if (thresholdPct > 0 && windowTokens > 0) return total >= Math.floor(windowTokens * thresholdPct / 100);
  return false;
}
// 从项目 模型.txt 补齐运行配置（不写死 key，不回显 key）
export async function loadModelEnv({ env = process.env, file = new URL('./模型.txt', import.meta.url) } = {}) {
  const out = { ...env };
  if (out.WK_BASE_URL && out.WK_MODEL) return out;
  try {
    const lines = (await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '').split(/\r?\n/).map(x => x.trim()).filter(Boolean);
    if (lines.length === 3) {
      out.WK_BASE_URL = out.WK_BASE_URL || lines[0].replace(/\/$/, '');
      out.WK_API_KEY = out.WK_API_KEY || lines[1];
      out.WK_MODEL = out.WK_MODEL || lines[2];
    }
  } catch {}
  return out;
}

// ---------- Claude Code 风格：压缩系统提示（无工具前言 + <analysis>/<summary>） ----------
export const COMPACT_SYSTEM_PROMPT = `关键：仅以纯文本回复。不要调用任何工具。
- 不要使用 Read、Bash、Grep、Glob、Edit、Write 或任何其他工具。
- 你已经在上面的对话中拥有了所有需要的上下文。
- 工具调用将被拒绝并浪费你唯一的轮次——你将无法完成任务。
- 用户的压缩要求高于默认取舍规则；摘要必须逐条照办，不得擅自改写或漏掉。
- 你的整个回复必须是纯文本：一个 <analysis> 块后跟一个 <summary> 块。`;

export const COMPACT_USER_PROMPT = (transcript, instruction) => `你的任务是创建到目前为止对话的详细摘要，密切关注用户的明确请求和你之前的行动。
此摘要应彻底捕获技术细节、代码模式和架构决策，这些对于在不丢失上下文的情况下继续开发工作至关重要。

用户的压缩要求（最高优先级，严格照此取舍信息）：${instruction || DEFAULT_COMPACT_INSTRUCTION}
- 上面这条要求由用户指定，优先于下面所有默认章节；明确要求保留的内容必须逐字或完整保留，明确要求丢弃/忽略的内容不得进入摘要。
- 若用户要求聚焦某段上下文，其余只保留与它相关的必要结论，不要铺陈无关细节。
- 在 <analysis> 里逐条核对：哪些按用户要求保留、哪些按要求丢弃、哪些属于默认保留。

在提供最终摘要之前，将你的分析包装在 <analysis> 标签中以组织你的思路。在分析过程中：
1. 按时间顺序分析每条消息和对话的每个部分。对于每个部分彻底识别：
   - 用户的明确请求和意图
   - 你处理用户请求的方法
   - 关键决策、技术概念和代码模式
   - 具体细节如：文件名、完整代码片段、函数签名、文件编辑
   - 你遇到的错误以及如何修复的
   - 特别注意你收到的具体用户反馈，特别是用户告诉你要以不同方式做某事的情况
2. 仔细检查技术准确性和完整性。

你的 <summary> 应包含以下部分：
1. 主要请求和意图
2. 关键技术概念
3. 文件和代码部分
4. 错误和修复
5. 问题解决
6. 所有用户消息
7. 待处理任务
8. 当前工作
9. 可选的下一步

--- 待压缩对话开始 ---
${transcript}
--- 待压缩对话结束 ---`;

// ---------- Claude Code 风格：会话记忆笔记模板（SessionMemory） ----------
export const SESSION_MEMORY_TEMPLATE = `# 会话标题
_5-10 个词的简短独特描述性标题。信息密集，无填充词_

# 当前状态
_现在正在做什么？尚未完成的待处理任务。即时的下一步。_

# 任务规格
_用户要求构建什么？任何设计决策或其他解释性上下文_

# 文件和函数
_重要的文件有哪些？简要说明它们包含什么以及为什么相关？_

# 工作流程
_通常运行哪些 bash 命令，按什么顺序？如果输出不明显，如何解释？_

# 错误与纠正
_遇到的错误以及如何修复。用户纠正了什么？哪些方法失败了不应再尝试？_

# 代码库和系统文档
_重要的系统组件有哪些？它们如何工作/相互配合？_

# 经验教训
_什么效果好？什么没有？什么要避免？不要重复其他部分的内容_

# 关键结果
_如果用户要求特定输出（如问题的答案、表格或其他文档），在此重复精确结果_

# 工作日志
_逐步记录尝试了什么、做了什么？每步用极简摘要_`;

// ---------- 真实调用：不写死 model / baseURL，必须从入参或环境拿 ----------
export async function compactMessages({
  messages,
  instruction = '',
  instructionFromHistory = true,
  keepFirst = 0,
  keepLast = 0,
  thresholdTokens = 0,
  thresholdPct = 0,
  windowTokens = 0,
  auto = false,
  baseURL,
  apiKey,
  model,
  env = process.env,
  fetchImpl = globalThis.fetch,
  signal,
} = {}) {
  const cfg = baseURL && model ? { WK_BASE_URL: baseURL, WK_MODEL: model, WK_API_KEY: apiKey } : await loadModelEnv({ env });
  const effBase = baseURL || cfg.WK_BASE_URL || env.BASE_URL;
  const effModel = model || cfg.WK_MODEL || env.MODEL;
  const effKey = apiKey ?? cfg.WK_API_KEY ?? env.OPENAI_API_KEY;
  if (!effBase) throw new Error('缺少 BASE_URL：请设置环境变量或在 模型.txt 配置');
  if (!effModel) throw new Error('缺少 MODEL：请设置环境变量或在 模型.txt 配置');

  const effInstruction = resolveCompactInstruction({
    instruction,
    messages: instructionFromHistory ? messages : [],
    env: { ...env, WK_COMPACT_INSTRUCTION: instruction || env.WK_COMPACT_INSTRUCTION || env.COMPACT_INSTRUCTION },
  });
  const total = conversationTokens(messages);
  if (auto && !shouldAutoCompact(messages, { thresholdTokens, thresholdPct, windowTokens })) {
    return { summary: '', messages, skipped: `未达自动压缩阈值 ${total}`, instruction: effInstruction, beforeTokens: total, afterTokens: total };
  }
  if (thresholdTokens > 0 && !auto && total < thresholdTokens) {
    return { summary: '', messages, skipped: `未达阈值 ${total}/${thresholdTokens}`, instruction: effInstruction, beforeTokens: total, afterTokens: total };
  }

  const end = keepLast > 0 ? Math.max(keepFirst, messages.length - keepLast) : messages.length;
  const cut = safeCutPoint(messages, end);
  if (cut < 0) return { summary: '', messages, skipped: '找不到安全切割点（存在悬空 tool_calls）', instruction: effInstruction, beforeTokens: total, afterTokens: total };
  if (cut === 0) return { summary: '', messages, skipped: '没有可压缩的中间区', instruction: effInstruction, beforeTokens: total, afterTokens: total };

  const head = messages.slice(0, keepFirst);
  const middleRaw = messages.slice(keepFirst, cut);
  const tail = messages.slice(cut);

  const keepUserIdx = splitKeepUsers(middleRaw);
  const preserved = [], middle = [];
  middleRaw.forEach((m, i) => (keepUserIdx.has(i) ? preserved : middle).push(m));
  if (!middle.length) return { summary: '', messages, skipped: '中间区全部是需要保留的 user 原文', instruction: effInstruction, beforeTokens: total, afterTokens: total };

  const transcript = middle.map(trimToolContent)
    .map((m, i) => `#${i + 1} [${m.role}] ${textOf(m.content)}${m.tool_calls ? '\n[tool_calls] ' + JSON.stringify(m.tool_calls) : ''}`)
    .join('\n\n');

  const res = await fetchImpl(`${effBase.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${effKey ?? ''}` },
    body: JSON.stringify({
      model: effModel, stream: false,
      messages: [
        { role: 'system', content: COMPACT_SYSTEM_PROMPT },
        { role: 'user', content: COMPACT_USER_PROMPT(transcript, effInstruction) },
      ],
    }),
    signal,
  });
  if (!res.ok) throw new Error(`压缩接口报错 ${res.status}: ${await res.text()}`);
  const data = await res.json();
  const raw = data.choices?.[0]?.message?.content?.trim() ?? '';
  if (!raw) throw new Error('压缩接口返回空摘要');

  const summaryMsg = {
    role: 'user',
    content: `此会话是从之前用完上下文的对话中继续的。以下摘要涵盖了对话的较早部分。\n\n【压缩要求】${effInstruction}\n\n${raw}` +
      (tail.length ? '\n（后续消息为原文保留，未压缩）' : ''),
  };
  const outMessages = [...head, ...preserved, summaryMsg, ...tail];
  return { summary: raw, messages: outMessages, skipped: '', instruction: effInstruction, beforeTokens: total, afterTokens: conversationTokens(outMessages) };
}

// 自动压缩便捷入口：达到阈值才调模型，可反复在每轮调用
export const autoCompactMessages = (opts = {}) => compactMessages({ ...opts, auto: true });

// ---------- CLI ----------
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const file = args[0];
  if (!file) { console.error('用法: node compact.mjs input.json [instruction] -i "压缩要求" --auto --pct 80 --window 16384 -k 6 -f 1 -t 100000 -m <model> -o out.json'); process.exit(1); }
  const positional = args[1]?.startsWith('-') ? '' : (args[1] ?? '');
  const flag = (name, def) => { const i = args.indexOf(name); return i !== -1 ? args[i + 1] : def; };
  const has = name => args.includes(name);
  const instruction = positional || flag('-i', flag('--instruction', '')) || '';
  const raw = JSON.parse(await fs.readFile(file, 'utf8'));
  const list = Array.isArray(raw) ? raw : raw.messages;
  const { summary, messages, skipped, instruction: usedInstruction } = await compactMessages({
    messages: list,
    instruction,
    instructionFromHistory: true,
    auto: has('--auto'),
    thresholdTokens: Number(flag('-t', 0)),
    thresholdPct: Number(flag('--pct', 0)),
    windowTokens: Number(flag('--window', 0)),
    keepLast: Number(flag('-k', 0)),
    keepFirst: Number(flag('-f', 0)),
    baseURL: flag('--base-url', undefined),
    apiKey: flag('--api-key', undefined),
    model: flag('-m', undefined),
  });
  if (skipped) console.error('跳过压缩：' + skipped);
  else console.error('压缩要求：' + usedInstruction);
  const out = flag('-o', '');
  if (out) {
    await fs.writeFile(out, JSON.stringify(messages, null, 2), 'utf8');
    console.log(`已写入 ${out}（原 ${list.length} 条 -> 现 ${messages.length} 条）`);
  } else {
    console.log(summary);
  }
}
