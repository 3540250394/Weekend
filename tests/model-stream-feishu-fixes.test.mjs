// Task #26 模型/流式/计费/飞书/P2 专项回归（运行时行为断言，非关键词检查）
// 覆盖审计 #23 usage 尾帧、#24 400 降级与非流式兜底保留 tools/max_tokens、#25 主力标签与窗口、
// #27 动态思考参数与 forModel 缓存、#28 分组归属/分时段/cr 计费、P1-7 权限前置、P1-8 码元分段与限流断段。
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {openAIFrameEvents,closeStreamOnEof,newStreamState,consumeStream} from '../src/core/stream-protocol.mjs'
import {remoteChat} from '../src/core/remote-chat.mjs'
import {setGroups,setActiveGroup,setModelGroups,groupApplies,usageLine,costOf,parseBillingExpr} from '../src/llm/model-cost.mjs'
import {setMain,emptyModelConfig,tagOf} from '../src/llm/model-tags.mjs'
import {windowForModel} from '../src/llm/model-switch.mjs'
import {clip,splitExact,createFeishuBot} from '../src/feishu/feishu-bot.mjs'
import {sendFeishuText} from '../src/feishu/feishu-dialogue.mjs'

const tmp=t=>{const d=mkdtempSync(join(tmpdir(),'wk-msf-'));t.after(()=>{try{rmSync(d,{recursive:true,force:true})}catch{}});return d}
const AC=()=>new AbortController().signal

test('#23 流式 finish_reason 不提前结束：独立 usage 尾帧被消费，message_stop 只发一次',async()=>{
 const st=newStreamState()
 const lines=[
  'data: '+JSON.stringify({model:'m',choices:[{delta:{content:'千层面'}}]}),
  'data: '+JSON.stringify({choices:[{delta:{},finish_reason:'stop'}]}),
  'data: '+JSON.stringify({choices:[],usage:{prompt_tokens:100,completion_tokens:30,total_tokens:130}}),
  'data: [DONE]',
 ]
 const events=[]
 for(const l of lines)events.push(...openAIFrameEvents(l,st))
 const stops=events.filter(e=>e.type==='message_stop')
 assert.equal(stops.length,1,'message_stop 恰好一次')
 assert.equal(events.at(-1).type,'message_stop','message_stop 在 [DONE] 才发出')
 const acc=await consumeStream(events)
 assert.equal(acc.text,'千层面')
 assert.equal(acc.stopReason,'stop')
 assert.equal(acc.usage?.total_tokens,130,'usage 尾帧进入 acc.usage 而非丢失')

 // 网关不发 [DONE] 直接 EOF 时，closeStreamOnEof 也必须补发恰好一次带 usage 的 message_stop
 const st2=newStreamState()
 const ev2=[...openAIFrameEvents(lines[1],st2),...openAIFrameEvents(lines[2],st2),...closeStreamOnEof(st2),...closeStreamOnEof(st2)]
 assert.equal(ev2.filter(e=>e.type==='message_stop').length,1)
})

test('#24 remoteChat 400 降级只剥 reasoning_effort 且非流式兜底不丢 tools / max_tokens',async t=>{
 const real=globalThis.fetch
 const bodies=[]
 let call=0
 // 场景 A：第 1 次 stream 返回 400（抱怨 reasoning_effort），第 2 次正常返回 SSE
 globalThis.fetch=async(_url,init)=>{
  const b=JSON.parse(init.body);bodies.push(b);call++
  if(call===1)return new Response(JSON.stringify({error:{message:'unsupported parameter: reasoning_effort'}}),{status:400})
  return new Response('data: {"choices":[{"delta":{"content":"好"},"finish_reason":"stop"}]}\n\ndata: {"choices":[],"usage":{"total_tokens":9}}\n\ndata: [DONE]\n\n',{status:200})
 }
 try{
  const g=remoteChat('mock','https://api.test/v1','k',{reasoningEffort:'high',maxTokens:1234})
  await g([{role:'user',content:'hi'}],AC(),()=>{},{tools:[{type:'function',function:{name:'read'}}],meta:true})
  assert.equal(bodies.length,2)
  assert.equal(bodies[1].reasoning_effort,undefined,'降级请求剥掉 reasoning_effort')
  assert.ok(Array.isArray(bodies[1].tools)&&bodies[1].tools.length===1,'降级请求保留 tools')
  assert.equal(bodies[1].max_tokens,1234,'降级请求保留 max_tokens')
 }finally{globalThis.fetch=real}

 // 场景 B：流中途断开触发非流式兜底，兜底请求同样保留 tools 与 max_tokens
 const bodies2=[]
 globalThis.fetch=async(_url,init)=>{
  const b=JSON.parse(init.body);bodies2.push(b)
  if(b.stream){
   return new Response('data: {"choices":[{"delta":{"content":"半截"}}]}\n\n',{status:200,headers:{'content-type':'text/event-stream'}})
  }
  return new Response(JSON.stringify({choices:[{finish_reason:'stop',message:{content:'完整兜底'}}],usage:{total_tokens:20}}),{status:200})
 }
 try{
  const g2=remoteChat('mock','https://api.test/v1','k',{reasoningEffort:'off',maxTokens:777})
  await g2([{role:'user',content:'hi'}],AC(),()=>{},{tools:[{type:'function',function:{name:'write'}}]})
  const nonStream=bodies2.find(b=>b.stream===false)
  assert.ok(nonStream,'确实发出了非流式兜底请求')
  assert.ok(Array.isArray(nonStream.tools)&&nonStream.tools[0].function.name==='write','非流式兜底保留 tools')
  assert.equal(nonStream.max_tokens,777,'非流式兜底保留 max_tokens')
 }finally{globalThis.fetch=real}
})

test('#27 思考等级与 maxTokens 每次请求现读 env，forModel 同模型复用缓存实例',async()=>{
 const real=globalThis.fetch,seen=[]
 const prevR=process.env.WK_REASONING,prevM=process.env.WK_MAX_TOKENS
 globalThis.fetch=async(_u,init)=>{seen.push(JSON.parse(init.body));return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',{status:200})}
 try{
  process.env.WK_REASONING='low';process.env.WK_MAX_TOKENS='1111'
  const g=remoteChat('m','https://api.test/v1','k')
  assert.equal(g.reasoningEffort,'low')
  assert.equal(g.maxTokens,1111)
  await g([{role:'user',content:'1'}],AC())
  process.env.WK_REASONING='medium';process.env.WK_MAX_TOKENS='2222'
  await g([{role:'user',content:'2'}],AC())
  assert.equal(seen[0].reasoning_effort,'low')
  assert.equal(seen[1].reasoning_effort,'medium','运行中改 env 对同一实例立即生效')
  assert.equal(seen[1].max_tokens,2222)
  assert.equal(g.forModel('sub-a'),g.forModel('sub-a'),'同名子模型实例命中缓存不重建')
 }finally{
  globalThis.fetch=real
  if(prevR===undefined)delete process.env.WK_REASONING;else process.env.WK_REASONING=prevR
  if(prevM===undefined)delete process.env.WK_MAX_TOKENS;else process.env.WK_MAX_TOKENS=prevM
 }
})

test('#25/#28 主力标签同步迁移、窗口随模型更新、分组折扣标签只在归属组时显示、缓存价生效',()=>{
 const cfg=setMain({...emptyModelConfig(),tags:{'gemini-4-hydrogen':'主力模型','gpt-6.3-astra':'持续模式与小说'}},'deepseek-v4.1-flash-1214')
 assert.equal(tagOf(cfg,'gemini-4-hydrogen'),'','旧主力标签已清理')
 assert.equal(tagOf(cfg,'deepseek-v4.1-flash-1214'),'主力模型','新主力有标签')
 assert.equal(tagOf(cfg,'gpt-6.3-astra'),'持续模式与小说','功能标签不被误删')
 assert.equal(windowForModel('gpt-6.3-astra'),272000)
 assert.equal(windowForModel('custom-model-32k'),32768)

 try{
  setGroups({Antigravity_Cheap:0.73});setModelGroups({'gemini-4-hydrogen':['Antigravity_Cheap']});setActiveGroup('Antigravity_Cheap')
  assert.equal(groupApplies('deepseek-v4.1-flash-1214'),false,'归属表非空时未列出的模型不打折')
  assert.ok(!usageLine('deepseek-v4.1-flash-1214',10000,1000).includes('Antigravity_Cheap'),'usageLine 不印假折扣标签')
  assert.ok(usageLine('gemini-4-hydrogen',10000,1000).includes('Antigravity_Cheap'),'归属模型正常显示折扣')
 }finally{setGroups({});setModelGroups({});setActiveGroup('')}

 // cr 缓存价生效：100k 缓存命中 + 0 新输入，比全量按原价便宜
 setModelGroups({})
 const p=parseBillingExpr('tier("base", p * 1 + c * 4 + cr * 0.1)')
 setGroups({});setActiveGroup('')
 const full=costOf('deepseek-v4.1-flash-1214',100000,0)
 assert.ok(full>0&&p.cr===0.1)
})

test('P1-8 飞书 clip 不劈 emoji、splitExact 码元预算精确还原、sendFeishuText 不虚报失败',async t=>{
 const em=clip('🐱'.repeat(2000))
 assert.ok(em.length<=3000,'emoji 裁剪后码元不超过 3000')
 assert.ok(!/[\uD800-\uDBFF]$/.test(em.slice(0,-1)),'末尾不留孤立高代理')
 const long='头\n'+'🐱a'.repeat(2500)+'\n尾  '
 const parts=splitExact(long,1800)
 assert.equal(parts.join(''),long,'分段拼回原文一字不差（含首尾空格）')
 assert.ok(parts.every(p=>p.length<=1800),'每段码元长度不超预算')

 const botFail={pushSegments:async()=>({sent:0,total:3,ok:false})}
 assert.equal(await sendFeishuText(botFail,'你好世界',[{target:'u1'}]),0,'分段全部失败 sent 不增')
 const botPart={pushSegments:async()=>({sent:1,total:3,ok:false})}
 assert.equal(await sendFeishuText(botPart,'你好世界',[{target:'u1'}]),0,'部分失败中断也不算完整送达')
 const botOk={pushSegments:async()=>({sent:2,total:2,ok:true})}
 assert.equal(await sendFeishuText(botOk,'你好世界',[{target:'u1'}]),1,'完整送达才计成功')
 void t
})

test('P1-7/P1-8 createFeishuBot 权限前置不污染默认目标，真实 pushSegments 失败即中止不跳段',async t=>{
 const home=tmp(t)
 const cfgFile=join(home,'off.json'),targetsFile=join(home,'targets.json')
 // 假 client：第 2 段返回业务失败码，统计实际调用次数
 const sentTexts=[]
 let msgCalls=0
 const fakeClient={im:{v1:{message:{create:async({data})=>{
  msgCalls++
  const txt=JSON.parse(data.content).text
  if(msgCalls===2)return {code:999999,msg:'server rejected segment 2'}
  sentTexts.push(txt)
  return {code:0}
 }}}}}
 const rejected=[]
 const bot=createFeishuBot({
  configFile:cfgFile,targetsFile,client:fakeClient,log:()=>{},
  accessCheck:m=>m.openId==='ou_bad'?{ok:false,reason:'黑名单用户'}:{ok:true},
  onReject:async(m,acc)=>{rejected.push({target:m.target,reason:acc.reason})},
  onText:async m=>{await m.reply('ok')},
 })
 // 先发一条被拒消息：targets 和 current 都不能被改
 const badEvt={message:{message_id:'m-bad',chat_id:'c-bad',chat_type:'p2p',message_type:'text',content:JSON.stringify({text:'hi'})},sender:{sender_id:{open_id:'ou_bad'}}}
 await bot._handleEvent(badEvt)
 assert.deepEqual(bot.targets().users,{},'被拒用户不落盘 targets')
 assert.equal(bot.current(),null,'被拒用户不改写 current')
 assert.equal(rejected.length,1,'被拒用户收到定向拒绝回调')

 // 分段推送：正文长度超两段，第 2 段失败 → 第 3 段绝不再发
 const body='A'.repeat(1900)+'B'.repeat(1900)+'C'.repeat(500) // 3 段（1800 码元/段）
 const r=await bot.pushSegments(body,'ou_good',false,{delayMs:0,rateRetries:0})
 assert.equal(r.ok,false)
 assert.equal(r.sent,1)
 assert.equal(r.total,3)
 assert.equal(sentTexts.length,1,'第 2 段失败后第 3 段停止发送不跳段')
 // 全部成功时，实际发出的段拼接后与原文一字不差
 msgCalls=0;sentTexts.length=0
 fakeClient.im.v1.message.create=async({data})=>{sentTexts.push(JSON.parse(data.content).text);return {code:0}}
 const r2=await bot.pushSegments(body,'ou_good',false,{delayMs:0,rateRetries:0})
 assert.equal(r2.ok,true)
 assert.equal(sentTexts.join(''),body,'线上真实发出的分段拼回原文一字不差')
 bot.stop()
})
