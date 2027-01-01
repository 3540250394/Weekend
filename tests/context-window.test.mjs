import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import {DatabaseSync} from 'node:sqlite'
import {buildContext,defaultWindowTokens,defaultOutputReserve,estimateTokens} from '../src/core/context.mjs'
import {readContextConfig,loadContextConfig,saveContextConfig} from '../src/core/context-store.mjs'
import {agent} from '../src/core/agent-loop.mjs'
import {remoteChat} from '../src/core/remote-chat.mjs'

const AC=()=>AbortSignal.timeout(8000)
function withEnv(patch,fn){
 const prev={}
 for(const k of Object.keys(patch)){prev[k]=process.env[k];if(patch[k]===undefined)delete process.env[k];else process.env[k]=patch[k]}
 try{return fn()}finally{for(const k of Object.keys(prev)){if(prev[k]===undefined)delete process.env[k];else process.env[k]=prev[k]}}
}

test('窗口解析：远程模型按大窗口算，显式环境变量与设置优先',()=>{
 assert.equal(defaultWindowTokens({}),16384)
 assert.equal(defaultWindowTokens({WK_REMOTE:'1'}),128000)
 assert.equal(defaultWindowTokens({WK_REMOTE:'1',WK_WINDOW_TOKENS:'65536'}),65536)
 assert.equal(defaultWindowTokens({WK_REMOTE:'1',WK_CONTEXT_WINDOW:'32768'}),32768)
 // 请求带 max_tokens=16384 时输出预留不能只留 1024
 assert.equal(defaultOutputReserve({WK_REMOTE:'1'},128000),16384)
 assert.equal(defaultOutputReserve({WK_REMOTE:'1',WK_MAX_TOKENS:'8192'},128000),8192)
 assert.equal(defaultOutputReserve({},16384),1024)
 withEnv({WK_REMOTE:'1',WK_WINDOW_TOKENS:undefined,WK_CONTEXT_WINDOW:undefined,WK_MAX_TOKENS:undefined},()=>{
  const cfg=readContextConfig({})
  assert.equal(cfg.windowTokens,128000)
  assert.equal(cfg.outputReserve,16384)
  const db=new DatabaseSync(':memory:')
  try{
   assert.equal(loadContextConfig(db).windowTokens,128000)
   saveContextConfig(db,{windowTokens:200000})
   assert.equal(loadContextConfig(db).windowTokens,200000)
  }finally{db.close()}
 })
})

test('复现修复：远程默认窗口下 9.7k token 长输入正常进入模型，不再报超窗',async()=>{
 const env={WK_REMOTE:'1'}
 const win=defaultWindowTokens(env)
 const prompt='Q: 核心关键词：燕山、珠峰、算电协同……\n'+'字'.repeat(9600)
 assert.ok(estimateTokens(prompt)>9000)
 let seen=null
 const out=await agent({root:process.cwd(),prompt,
  history:[{role:'user',pin:true,content:'固定原文'.repeat(60)}],
  signal:AC(),context:{windowTokens:win,outputReserve:defaultOutputReserve(env,win)},autoCompact:false,
  generate:async msgs=>{seen=msgs;return {content:'收到长文',usage:{total_tokens:10}}}})
 assert.equal(out,'收到长文')
 assert.ok(seen.some(m=>m.role==='user'&&m.content===prompt),'长输入必须原样进入请求')
})

test('上下文构建：真超窗时给出可操作提示，临界时下调保守预留而不是硬拒',()=>{
 const longPrompt='字'.repeat(9600)
 const sys='系统设定'.repeat(1500)
 const pin={role:'user',pin:true,content:'固定'.repeat(80)}
 // 旧窗口 16384 下 14k token 长文确实塞不下：应明确差额并给恢复路径
 const huge='字'.repeat(14000)
 assert.throws(()=>buildContext({system:sys,messages:[pin,{role:'user',content:huge}],window:16384,context:{windowTokens:16384}}),
  e=>e.code==='CONTEXT_OVER'&&/本轮最新内容约/.test(e.message)&&/拆成更小的几段/.test(e.message)&&/windowTokens/.test(e.message))
 // 同样系统提示 + 9.7k 长文换到真实远程窗口：正常构建且长文原样保留（softCap 关掉才纯按窗口）
 const ok=buildContext({system:sys,messages:[pin,{role:'user',content:longPrompt}],window:128000,context:{windowTokens:128000,outputReserve:16384,softCapTokens:0}})
 assert.ok(ok.messages.some(m=>m.content===longPrompt))
 assert.equal(ok.meta.limit,128000)
 // 软上限：窗口 12.8 万也不许一轮全塞进去，默认 6.4 万就把发送量摁住（聊天不烧冤枉钱）
 const capped=buildContext({system:'s',messages:[{role:'user',content:'字'.repeat(2000)}],window:128000,context:{windowTokens:128000,softCapTokens:64000}})
 assert.equal(capped.meta.limit,64000,'softCap 必须压过窗口')
 const off=buildContext({system:'s',messages:[{role:'user',content:'字'.repeat(2000)}],window:128000,context:{windowTokens:128000,softCapTokens:0}})
 assert.equal(off.meta.limit,128000,'0 表示关掉软上限')
 // 临界：3000 token 最新块在 4000 窗口下只靠下调输出/安全预留就能放下（旧逻辑会直接抛）
 const tight='字'.repeat(2996)
 const b=buildContext({system:'s',messages:[{role:'user',content:tight}],window:4000,context:{windowTokens:4000}})
 assert.ok(b.messages.some(m=>m.content===tight))
 assert.equal(b.meta.outputReserve,512)
 assert.ok(b.plan.afterTokens<4000)
})

test('软上限真的会把 13 万历史压下去，不是只改个数',()=>{
 // 130 条 × 1000 字 ≈ 13 万 token，正是用户那张账单里的量级
 const history=Array.from({length:130},(_,i)=>({role:i%2?'assistant':'user',content:'汉字'.repeat(500)+i}))
 const b=buildContext({system:'系统',messages:history,window:128000,context:{windowTokens:128000,softCapTokens:64000,outputReserve:16384}})
 assert.ok(b.plan.beforeTokens>64000,'压之前确实超过软上限：'+b.plan.beforeTokens)
 assert.ok(b.plan.afterTokens<64000,'压完必须低于软上限，实际 '+b.plan.afterTokens)
 assert.ok(b.plan.compressed,'必须真的压过，不能只是算了个数')
})

test('自动压缩只压本轮之前的历史，本轮提问原文不被摘要吞掉',async()=>{
 let compactArgs=null,seen=null
 const history=Array.from({length:20},(_,i)=>({role:i%2?'assistant':'user',content:'旧历史'+i+' '+'旧内容'.repeat(120)}))
 const out=await agent({root:process.cwd(),prompt:'本轮提问原文XYZ',history,signal:AC(),
  context:{windowTokens:12000,outputReserve:1024},autoCompact:true,autoCompactPct:5,
  reactiveCompact:async args=>{compactArgs=args;return {messages:[{role:'user',content:'【历史摘要】'}]}},
  generate:async msgs=>{seen=msgs;return {content:'压缩后正常回答',usage:{total_tokens:10}}}})
 assert.equal(out,'压缩后正常回答')
 assert.ok(compactArgs,'历史超过水位应触发自动压缩')
 assert.ok(!compactArgs.messages.some(m=>m.content==='本轮提问原文XYZ'),'提交给摘要器的历史不得包含本轮提问')
 assert.ok(seen.some(m=>m.role==='user'&&m.content==='本轮提问原文XYZ'),'本轮提问必须原样发给模型')
 assert.ok(seen.some(m=>String(m.content).includes('【历史摘要】')))
})

test('响应式压缩只压旧历史，重试仍保留本轮提问原文',async()=>{
 let calls=0,second=null,compactArgs=null
 const out=await agent({root:process.cwd(),prompt:'本轮不能丢ABC',history:[{role:'user',content:'旧历史'.repeat(100)}],signal:AC(),
  reactiveCompact:async args=>{compactArgs=args;return {messages:[{role:'user',content:'摘要'}]}},
  generate:async msgs=>{calls++;if(calls===1)throw Object.assign(Error('context_length_exceeded'),{code:'CONTEXT_TOO_LONG'});second=msgs;return {content:'重试成功',usage:{total_tokens:10}}}})
 assert.equal(out,'重试成功')
 assert.equal(calls,2)
 assert.ok(compactArgs&&!compactArgs.messages.some(m=>m.content==='本轮不能丢ABC'))
 assert.ok(second.some(m=>m.role==='user'&&m.content==='本轮不能丢ABC'))
})

test('远程 400 上下文超限：不瞎降级重试，识别为 CONTEXT_TOO_LONG 并保留服务端说明',async t=>{
 let hits=0
 const server=http.createServer((req,res)=>{
  hits++
  res.writeHead(400,{'content-type':'application/json'})
  res.end(JSON.stringify({error:{message:"This model's maximum context length is 8192 tokens. However, you requested 12000 tokens."}}))
 })
 await new Promise(r=>server.listen(0,'127.0.0.1',r))
 t.after(()=>new Promise(r=>server.close(r)))
 const base='http://127.0.0.1:'+server.address().port
 const gen=remoteChat('mock-model',base,'test-key',{allowLoopbackHttp:true,reasoningEffort:'high',maxTokens:1024})
 await assert.rejects(()=>gen([{role:'user',content:'超长'}],AC(),()=>{}, {meta:true,tools:[{type:'function',function:{name:'x'}}]}),
  e=>e.code==='CONTEXT_TOO_LONG'&&/HTTP 400/.test(e.message)&&/maximum context length/.test(e.message))
 assert.equal(hits,1,'上下文超限不能再摘掉参数重试一次')
})
