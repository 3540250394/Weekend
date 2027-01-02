// 抬杠硬闸（agent-loop 收尾闸）行为测试：全部用假 generate / 假 MCP 通道，不联网、不起子进程。
// 真 lingjing MCP 链路已在仓库外手工冒烟（tools/list + diag），这里只压 Weekend 这层编排。
import test from 'node:test'
import assert from 'node:assert/strict'
import {agent as runAgent, TOOL_SPECS} from '../src/core/agent-loop.mjs'
import {
 isLingjingTool,hasLingjingCall,parseMutexVerdict,mutexNudgeText,
 createMutexReview,MUTEX_MAX_HOLDS
} from '../src/core/mutex-gate.mjs'

// 用真实工具清单：agent 下发的 NATIVE_TOOLS 要按它过滤，自造名字会把工具表滤空。
const TOOL = TOOL_SPECS

function fakeGen(rounds, record) {
 let i = 0
 return async (messages, signal, onDelta, options) => {
  const n = i++
  record.push({n, messages: messages.slice(), options})
  const r = typeof rounds === 'function' ? rounds(n, messages) : rounds[Math.min(n, rounds.length - 1)]
  if (r && r.delta && typeof onDelta === 'function') await onDelta(r.delta)
  return r
 }
}

async function run({rounds, mutexReview, mcp, maxRounds = 10, emit, tools = TOOL}) {
 const events = []
 const out = await runAgent({
  root: process.cwd(),
  prompt: '这支笔能穿过钞票而钞票不破，到底是什么原理？',
  generate: fakeGen(rounds, []),
  maxRounds,
  tools,
  identity: '测试身份',
  mcp: mcp ?? null,
  mutexReview,
  emit: emit ?? ((ev, data) => events.push([ev, data]))
 })
 return {text: String(out ?? ''), events}
}

test('纯判定：只认 lingjing 四工具，消息扫描兼容两种 tool_call 形态', () => {
 for (const n of ['mcp__lingjing__diag','mcp__lingjing__run','mcp__lingjing__xverify','mcp__lingjing__lean_check']) {
  assert.ok(isLingjingTool(n), n)
 }
 assert.ok(!isLingjingTool('mcp__other__diag'))
 assert.ok(!isLingjingTool('read'))
 const msgs = [
  {role:'user',content:'x'},
  {role:'assistant',tool_calls:[{id:'1',type:'function',function:{name:'mcp__lingjing__diag',arguments:'{}'}}]},
  {role:'tool',tool_call_id:'1',content:'conflict(0)'}
 ]
 assert.ok(hasLingjingCall(msgs))
 assert.ok(!hasLingjingCall([{role:'assistant',tool_calls:[{name:'read'}]}]))
 assert.ok(!hasLingjingCall(null))
})

test('裁决解析：JSON/围栏/夹带都认，坏输出与空值一律 fail-open', () => {
 assert.equal(parseMutexVerdict('{"need":true,"reason":"多候选"}').need, true)
 assert.equal(parseMutexVerdict('```json\n{"need":false}\n```').need, false)
 assert.equal(parseMutexVerdict('好的：{"need":true,"ask":"先 diag"} 结束').ask, '先 diag')
 assert.equal(parseMutexVerdict('我觉得不需要').need, false)
 assert.equal(parseMutexVerdict(null).need, false)
 assert.equal(parseMutexVerdict({decision:'hold'}).need, true)
})

test('打回文案：点名 diag、保留「其实不需要」的逃生口、不许删观察', () => {
 const t = mutexNudgeText({reason:'多个机制未验证'})
 assert.match(t, /mcp__lingjing__diag/)
 assert.match(t, /不需要/)
 assert.match(t, /fact/)
 assert.match(t, /unknown/)
})

test('关闭（未注入 mutexReview）：一轮交卷，零门控拦截', async () => {
 const {text, events} = await run({
  mutexReview: null,
  rounds: [{content:'这是普通回答。'}]
 })
 assert.match(text, /普通回答/)
 assert.equal(events.filter(([e,d]) => e==='门控' && d.gate==='抬杠').length, 0)
})

test('裁决 need=true 打回一次：追加抬杠指令、下一轮保留工具、改判 open 后正常完成', async () => {
 const reviewCalls = []
 const mutexReview = async (arg) => {
  reviewCalls.push(arg)
  return reviewCalls.length === 1
   ? {need:true, reason:'两个机制在竞争，没验证', ask:'先把候选分开跑 diag'}
   : {need:false, reason:'已补验证思路'}
 }
 const genCalls = []
 const events = []
 const out = await runAgent({
  root: process.cwd(),
  prompt: '笔穿钞票不破的原理？',
  generate: fakeGen([
   {content:'可能是套筒，也可能是软节。'},
   {content:'查过了，关键在笔可以拆开。'}
  ], genCalls),
  maxRounds: 10, tools: TOOL, identity: '测试', mutexReview,
  emit: (e,d)=>events.push([e,d])
 })
 assert.match(String(out), /可以拆开/)
 assert.equal(genCalls.length, 2, '打回后应再请求一轮模型')
 const last = genCalls[1].messages.at(-1)
 assert.equal(last.role, 'user')
 assert.match(last.content, /抬杠闸/)
 assert.match(last.content, /mcp__lingjing__diag/)
 // 关键：抬杠打回不能像收尾门卫那样收回工具，否则模型没法调 MCP
 const secondOptions = genCalls[1].options
 assert.ok(Array.isArray(secondOptions.tools) && secondOptions.tools.length > 0, '打回轮必须仍挂着工具')
 const gates = events.filter(([e,d])=>e==='门控'&&d.gate==='抬杠').map(([,d])=>d.decision)
 assert.deepEqual(gates, ['hold','open'])
})

test('预算封顶：模型始终不调灵境，最多硬拦 MUTEX_MAX_HOLDS 次后放行，不死循环', async () => {
 let reviews = 0
 const events = []
 const genCalls = []
 const out = await runAgent({
  root: process.cwd(),
  prompt: '多个解释打架的问题',
  generate: fakeGen((n) => ({content:`第 ${n+1} 版猜测结论`}), genCalls),
  maxRounds: 20, tools: TOOL, identity: '测试',
  mutexReview: async () => { reviews++; return {need:true, reason:'仍未验证'} },
  emit: (e,d)=>events.push([e,d])
 })
 const holds = events.filter(([e,d])=>e==='门控'&&d.gate==='抬杠'&&d.decision==='hold')
 assert.equal(holds.length, MUTEX_MAX_HOLDS)
 // 预算用尽后条件短路，不再花钱调裁决，直接放行
 assert.equal(reviews, MUTEX_MAX_HOLDS)
 assert.match(String(out), /猜测结论/)
 assert.ok(genCalls.length <= MUTEX_MAX_HOLDS + 1, '模型轮次有上界')
})

test('已真实调用 lingjing MCP：收尾不再裁决、不拦截', async () => {
 let reviews = 0, mcpCalls = 0
 const mcp = {
  tools: () => [{type:'function',function:{name:'mcp__lingjing__diag',description:'diag',parameters:{type:'object',properties:{source:{type:'string'}}}}}],
  call: async (name, args) => { mcpCalls++; assert.equal(name,'mcp__lingjing__diag'); return 'conflict(0) 分体可拆=true' }
 }
 const out = await run({
  mcp,
  mutexReview: async () => { reviews++; throw new Error('调过 MCP 就不该再审') },
  rounds: [
   {content:'', toolCalls:[{id:'c1',name:'mcp__lingjing__diag',arguments:{source:'fact A true'}}]},
   {content:'灵境跑完，结论是笔能拆开。'}
  ]
 })
 assert.equal(mcpCalls, 1)
 assert.equal(reviews, 0)
 assert.match(out.text, /笔能拆开/)
})

test('裁决器自身异常：fail-open 放行，不把用户对话卡死', async () => {
 const {text} = await run({
  mutexReview: async () => { throw new Error('gatekeeper down') },
  rounds: [{content:'先给个临时结论。'}]
 })
 assert.match(text, /临时结论/)
})

test('createMutexReview：用便宜通道并把问题/答案裁进 JSON 裁决请求', async () => {
 let sent = null
 const review = createMutexReview({
  generate: async (msgs, signal, third, opts) => { sent = {msgs, opts}; return {content:'{"need":true,"reason":"r","ask":"a"}'} },
  modelLabel: 'cheap-model'
 })
 const v = await review({prompt:'为什么', text:'可能A也可能B'})
 assert.equal(v.need, true)
 assert.equal(v.by, 'cheap-model')
 assert.equal(sent.opts.format, 'json')
 assert.match(sent.msgs[1].content, /可能A也可能B/)
})
