// 思考灰标题交错 + 子代理运行中插话实时送达的专项测试
import test from 'node:test'
import assert from 'node:assert/strict'
import {PassThrough} from 'node:stream'
import {agent, summarizeThought} from '../src/core/agent-loop.mjs'
import {Terminal} from '../src/tui/terminal.mjs'
import {createAgentRuntime} from '../src/agents/subagent-runtime.mjs'

test('summarizeThought 从推理流提炼短标题而非照贴内心独白',()=>{
 const s1=summarizeThought('我需要先读取 agent-loop.mjs 看看问题在哪里')
 assert.ok(s1.startsWith('读取')&&s1.includes('agent-loop')&&!s1.includes('.mjs')&&!s1.startsWith('我'),'实际='+s1)
 assert.equal(summarizeThought(''),'')
 assert.ok(summarizeThought('先确认不是改 1 目录，而是改本体 src 里的代码').length<=24)
})

test('agent 思考流：thinking_delta 提炼为「思考标题」事件，且在首个正文/工具动作前发出',async()=>{
 let round=0
 const emitLog=[]
 const deltaLog=[]
 const gen=async(msgs,signal,onDelta,opts={})=>{
  round++
  if(round===1){
   opts.onEvent?.({type:'delta',kind:'thinking_delta',value:'我得先读一下 agent-loop.mjs 看看截断在哪'})
   onDelta?.('我先读一遍 agent-loop.mjs，定位工具回包在哪里被截断。')
   return {content:'我先读一遍 agent-loop.mjs，定位工具回包在哪里被截断。',toolCalls:[{name:'__noop',arguments:{}}],usage:{total_tokens:10}}
  }
  opts.onEvent?.({type:'delta',kind:'thinking_delta',value:'截断点已经确认是 12000 字符硬切，现在汇总结论'})
  return {content:'根因是工具回包被 12000 字符硬切丢了 nextOffset。',usage:{total_tokens:12}}
 }
 gen.nativeTools=true
 const meta=await agent({
  root:process.cwd(),prompt:'查一下为什么工具结果不完整',generate:gen,nativeTools:true,
  signal:new AbortController().signal,autoCompact:false,maxRounds:5,returnMeta:true,
  onDelta:(t)=>{if(t)deltaLog.push(String(t))},
  emit:(actor,body)=>emitLog.push({actor,body}),
 })
 const titleIdx=emitLog.findIndex(e=>e.actor==='思考标题')
 assert.ok(titleIdx>=0,'思考结束后应 emit 思考标题事件，实际 emit='+JSON.stringify(emitLog.map(e=>e.actor)))
 const title=String(emitLog[titleIdx].body?.title||'')
 assert.ok(title.length>0&&title.length<=24&&!title.includes('我得先读一下'),'标题应是提炼短句，实际='+title)
 assert.ok(deltaLog.join('').includes('截断点')===false,'思考原文不得混入正文 delta')
 assert.ok(meta.text.includes('12000 字符硬切'))
})

test('Terminal.commitThinkTitle 渲染 ✻ 思考小标题且 8 秒内相同标题去重',()=>{
 const out=new PassThrough()
 const input=new PassThrough()
 const term=new Terminal(input,out,{prompt:''})
 term.cols=80
 term.ttty=true
 term.ink={terra:s=>s,subInk:s=>s,dim:s=>s,bold:s=>s,text:s=>s,reset:s=>s}
 term._finishBlock=()=>{}
 term.renderInput=()=>{}
 const committed=[]
 term._appendLines=lines=>{committed.push(...lines)}
 term.commitThinkTitle('梳理代码调整范围')
 term.commitThinkTitle('梳理代码调整范围')
 term.commitThinkTitle('验证循环修复效果')
 const text=committed.join('\n')
 assert.ok(text.includes('✻')&&text.includes('梳理代码调整范围'),'应输出 ✻ 思考小标题')
 assert.equal(committed.filter(l=>l.includes('梳理代码调整范围')).length,1,'8 秒内相同思考标题不重复刷屏')
 assert.ok(text.includes('验证循环修复效果'),'新标题应继续上屏')
})

test('子代理运行中收到点对点 sendMessage：由共享 pendingMessages 实时消费且不重复不丢',async()=>{
 const home=(await import('node:fs')).mkdtempSync((await import('node:path')).join((await import('node:os')).tmpdir(),'wk-msg-'))
 process.env.WK_HOME=home
 const got=[]
 let workerCalls=0
 const rt=createAgentRuntime({
  rootDir:process.cwd(),homeDir:home,parentSignal:new AbortController().signal,
  runWorker:async({prompt,history,updates})=>{
   workerCalls++
   if(!history){
    // 首轮运行中 Leader 发来一条插话
    updates.push('运行中补充：顺手检查开关')
    return {text:'首轮完成',usage:{total_tokens:5}}
   }
   got.push(prompt)
   return {text:'二轮已处理插话',usage:{total_tokens:5}}
  },
 })
 const r=rt.spawn({prompt:'干第一轮活',description:'测试实时插话',run_in_background:true})
 await r.promise
 assert.equal(workerCalls,2,'首轮后队列里有插话应自动续跑第二轮')
 assert.ok(got[0].includes('顺手检查开关'))
 assert.equal(r.pendingMessages.length,0,'消费后队列应为空')
})
