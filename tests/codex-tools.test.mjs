// 断点测试：Codex 5 工具适配层。node --test codex-tools.test.mjs
// 每个 BP 是一个独立断点：单条失败不影响其余断点定位。
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,rmSync,mkdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {tools} from '../src/tools/local-tools.mjs'
import {createResultStore} from '../src/core/context.mjs'
import {
 CODEX_TOOL_SPECS,CODEX_NATIVE_TOOLS,CODEX_TOOL_NAMES,CODEX_CONCURRENCY_SAFE,
 normaliseCodexArgs,validateCodexToolCall,createCodexTools,attachCodexTools,
 createSessionRegistry,listSessions,killSession,killAllSessions,
 createPlanState,updatePlan,summarizePlan,renderPlan,createRequestUserInput,sniffImageMime,sniffDimensions,
} from '../src/tools/codex-tools.mjs'

function sandbox(t){
 const home=mkdtempSync(join(tmpdir(),'wk-codex-'))
 t.after(async()=>{killAllSessions();await sleep(250);rmSync(home,{recursive:true,force:true,maxRetries:5})})
 return home
}
const png=()=>{
 const b=Buffer.alloc(24)
 b.set([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a],0)
 b.write('IHDR',12,'ascii');b.writeUInt32BE(3,16);b.writeUInt32BE(7,20)
 return b
}
const gif=()=>{const b=Buffer.alloc(10);b.write('GIF89a',0,'ascii');b.writeUInt16LE(11,6);b.writeUInt16LE(13,8);return b}
const shell=process.platform==='win32'?'cmd.exe':'/bin/bash'
const allow=()=>({codex:{allowShell:true,shell},permissions:{read:'allow',command:'allow'}})

test('BP1 注册表完整且并发分类正确',()=>{
 assert.equal(CODEX_TOOL_SPECS.length,6)
 assert.equal(CODEX_NATIVE_TOOLS.length,6)
 assert.equal(CODEX_TOOL_NAMES.size,6)
 for(const n of ['exec_command','write_stdin','update_plan','request_user_input','view_image'])assert.ok(CODEX_TOOL_NAMES.has(n))
 for(const t of CODEX_NATIVE_TOOLS)assert.equal(t.type,'function')
 assert.ok(CODEX_CONCURRENCY_SAFE.has('view_image')&&CODEX_CONCURRENCY_SAFE.has('update_plan'))
 assert.ok(!CODEX_CONCURRENCY_SAFE.has('exec_command')&&!CODEX_CONCURRENCY_SAFE.has('write_stdin'))
})

test('BP2 参数归一 snake/camel 双向',()=>{
 const a=normaliseCodexArgs({tool:'write_stdin',session_id:'s1',yield_time_ms:50,wait_for_exit:true,append_newline:true})
 assert.equal(a.sessionId,'s1');assert.equal(a.yieldTimeMs,50);assert.equal(a.waitForExit,true);assert.equal(a.appendNewline,true)
 const b=normaliseCodexArgs({tool:'exec_command',sessionId:'x',cmd:'echo'})
 assert.equal(b.sessionId,'x');assert.equal(b.cmd,'echo')
 assert.equal(b.session_id,undefined)
})

test('BP3 参数校验拒绝非法调用',()=>{
 const bad=q=>assert.throws(()=>validateCodexToolCall(q))
 bad({tool:'exec_command'})
 bad({tool:'exec_command',cmd:'echo',yield_time_ms:0})
 bad({tool:'write_stdin'})
 bad({tool:'write_stdin',session_id:'x',pattern:'['})
 bad({tool:'update_plan',todos:[{text:'a',status:'in_progress'},{text:'b',status:'in_progress'}]})
 bad({tool:'update_plan',todos:[{text:'a',status:'done'}]})
 bad({tool:'request_user_input',questions:[]})
 bad({tool:'request_user_input',questions:[{question:'q',header:'h',options:[{label:'a',description:'d'}]}]})
 bad({tool:'view_image'})
 bad({tool:'view_image',path:'a.png',detail:'ultra'})
 assert.equal(validateCodexToolCall({tool:'exec_command',cmd:'echo hi'}),true)
})

test('BP4 attachCodexTools 非 Codex 工具原样委托',async t=>{
 const home=sandbox(t)
 writeFileSync(join(home,'a.txt'),'hi')
 const base=tools(home,async()=>true,{permissions:{read:'allow'}})
 const exec=attachCodexTools(base,{root:home,opts:allow()})
 const ac=new AbortController()
 assert.equal(await exec({tool:'read',path:'a.txt'},ac.signal),'hi')
})

test('BP5 request_user_input 别名到 Weekend askUser',async t=>{
 const home=sandbox(t)
 let seen=null
 const exec=createCodexTools({root:home,opts:{askUser:async(q)=>{seen=q;return '用户选了 A'}}})
 const out=await exec({tool:'request_user_input',questions:[{question:'先做啥',header:'方向',options:[{label:'A',description:'甲'},{label:'B',description:'乙'}]}]})
 assert.equal(out,'用户选了 A')
 assert.equal(seen.tool,'ask_user')
 assert.equal(seen.questions.length,1)
 await assert.rejects(()=>createCodexTools({root:home})({tool:'request_user_input',questions:[{question:'q',header:'h',options:[{label:'a',description:'d'},{label:'b',description:'d'}]}]}),/提问面板未连接/)
})

test('BP6 Codex provider 的 answered/cancel/decline',async()=>{
 const answered=await createRequestUserInput({provider:{ask:async(q,i)=>({action:'answer',answer:q.options[0].label,annotation:i===0?{note:'x'}:null})}})({
  questions:[{question:'q1',header:'h',options:[{label:'a',description:'d'},{label:'b',description:'d'}]}]})
 assert.equal(answered.status,'answered');assert.equal(answered.answers.q1,'a');assert.deepEqual(answered.annotations,{q1:{note:'x'}})
 const cancelled=await createRequestUserInput({provider:{ask:async()=>({action:'cancel'})}})({questions:[{question:'q',header:'h',options:[{label:'a'},{label:'b'}]}]})
 assert.equal(cancelled.status,'cancelled')
 const declined=await createRequestUserInput({provider:{ask:async()=>({action:'decline'})}})({questions:[{question:'q',header:'h',options:[{label:'a'},{label:'b'}]}]})
 assert.equal(declined.status,'declined')
})

test('BP7 update_plan 整表替换 + onPlan + render',async t=>{
 const home=sandbox(t)
 let pushed=null
 const exec=createCodexTools({root:home,opts:{codex:{onPlan:s=>{pushed=s}}}})
 const r1=JSON.parse(await exec({tool:'update_plan',todos:[{text:'甲',status:'in_progress'},{text:'乙'}]}))
 assert.equal(r1.items.length,2);assert.equal(r1.summary,'0/2 done · 1 in_progress · 1 pending');assert.match(r1.render,/✳ 甲/)
 assert.equal(pushed.items.length,2)
 const r2=JSON.parse(await exec({tool:'update_plan',todos:[{text:'丙',status:'completed'}]}))
 assert.equal(r2.items.length,1);assert.match(r2.render,/✓ 丙/)
 const st=createPlanState();updatePlan(st,{todos:[]});assert.equal(renderPlan(st),'(empty plan)');assert.equal(summarizePlan(st),'0/0 done · 0 in_progress · 0 pending')
})

test('BP8 view_image 元数据 + 引用 + 不内联 data_url',async t=>{
 const home=sandbox(t)
 writeFileSync(join(home,'p.png'),png())
 writeFileSync(join(home,'g.gif'),gif())
 const store=createResultStore()
 const exec=createCodexTools({root:home,opts:{results:store,permissions:{read:'allow'}}})
 const r=JSON.parse(await exec({tool:'view_image',path:'p.png'}))
 assert.equal(r.mime,'image/png');assert.equal(r.width,3);assert.equal(r.height,7);assert.equal(r.bytes,24)
 assert.equal(r.data_url,undefined);assert.ok(r.data_url_ref)
 const full=JSON.parse(store.get(r.data_url_ref))
 assert.match(full.data_url,/^data:image\/png;base64,/)
 const g=JSON.parse(await exec({tool:'view_image',path:'g.gif',detail:'high'}))
 assert.equal(g.mime,'image/gif');assert.equal(g.width,11);assert.equal(g.height,13);assert.equal(g.detail,'high')
 const inline=createCodexTools({root:home,opts:{codex:{includeDataUrl:true},permissions:{read:'allow'}}})
 const inl=JSON.parse(await inline({tool:'view_image',path:'p.png'}))
 assert.match(inl.data_url,/^data:image\/png;base64,/)
 assert.equal(sniffImageMime(png()),'image/png');assert.equal(sniffImageMime(Buffer.from('nope')),'application/octet-stream')
 assert.deepEqual(sniffDimensions(png(),'image/png'),{width:3,height:7})
})

test('BP9 view_image 沙箱拒绝越界/隐藏/非图片',async t=>{
 const home=sandbox(t)
 mkdirSync(join(home,'data'),{recursive:true})
 mkdirSync(join(home,'.hidden'),{recursive:true})
 writeFileSync(join(home,'a.txt'),'plain text')
 const exec=createCodexTools({root:home,opts:{permissions:{read:'allow'}}})
 const bad=p=>assert.rejects(()=>exec({tool:'view_image',path:p}),/路径不可用|越界|unsupported|not a file/)
 await bad('../outside.png')
 await bad('/etc/passwd')
 await bad('data/x.png')
 await bad('node_modules/x.png')
 await bad('.hidden/p.png')
 await bad('a.txt')
})

test('BP10 任意 shell 默认关闭，审批可拦下',async t=>{
 const home=sandbox(t)
 const off=createCodexTools({root:home})
 await assert.rejects(()=>off({tool:'exec_command',cmd:'echo hi'}),/未启用任意 shell/)
 let asked=null
 const on=createCodexTools({root:home,approve:async(d)=>{asked=d;return false},opts:{codex:{allowShell:true,shell},permissions:{command:'ask'}}})
 await assert.rejects(()=>on({tool:'exec_command',cmd:'echo hi'}),/操作未获批准/)
 assert.match(asked,/运行 echo hi/)
 await assert.rejects(()=>createCodexTools({root:home,opts:{codex:{allowShell:true,shell},permissions:{command:'deny'}}})({tool:'exec_command',cmd:'echo hi'}),/权限拒绝/)
})

test('BP11 exec_command 短命令与长跑会话',async t=>{
 const home=sandbox(t)
 const exec=createCodexTools({root:home,opts:allow()})
 const short=JSON.parse(await exec({tool:'exec_command',cmd:'echo hello',yield_time_ms:5000}))
 let shortOut=short.output
 if(short.session_id){
  const done=JSON.parse(await exec({tool:'write_stdin',session_id:short.session_id,yield_time_ms:5000,wait_for_exit:true}))
  shortOut=done.output
 }
 assert.match(shortOut,/hello/)
 const longCmd=`"${process.execPath.replace(/\\/g,'/')}" -e "process.stdin.on('data',d=>{console.log('got:'+d.toString().trim());process.exit(0)})"`
 const long=JSON.parse(await exec({tool:'exec_command',cmd:longCmd,yield_time_ms:200}))
 assert.ok(long.session_id);assert.equal(long.closed,false)
 const got=JSON.parse(await exec({tool:'write_stdin',session_id:long.session_id,chars:'ping',append_newline:true,yield_time_ms:4000,wait_for_exit:true}))
 assert.match(got.output,/got:ping/);assert.equal(got.exit_code,0)
 await assert.rejects(()=>exec({tool:'write_stdin',session_id:'nope'}),/unknown session_id/)
})

test('BP12 write_stdin 的 pattern 与会话清理',async t=>{
 const home=sandbox(t)
 const cmd=`"${process.execPath.replace(/\\/g,'/')}" -e "setTimeout(()=>{console.log('READY')},300);setTimeout(()=>process.exit(0),3000)"`
 const exec=createCodexTools({root:home,opts:allow()})
 const r=JSON.parse(await exec({tool:'exec_command',cmd,yield_time_ms:100}))
 assert.ok(r.session_id)
 const p=JSON.parse(await exec({tool:'write_stdin',session_id:r.session_id,yield_time_ms:4000,pattern:'READY'}))
 assert.equal(p.reason,'pattern');assert.match(p.output,/READY/)
 assert.ok(listSessions().some(s=>s.session_id===r.session_id))
 assert.equal(killSession(r.session_id),true)
 assert.equal(killSession(r.session_id),false)
 await sleep(50)
 assert.equal(listSessions().some(s=>s.session_id===r.session_id),false)
})

test('BP13 AbortSignal 中止会话并 kill 子进程',async t=>{
 const home=sandbox(t)
 const cmd=`"${process.execPath.replace(/\\/g,'/')}" -e "setInterval(()=>{},1000)"`
 const exec=createCodexTools({root:home,opts:allow()})
 const ac=new AbortController()
 const r=JSON.parse(await exec({tool:'exec_command',cmd,yield_time_ms:100},ac.signal))
 assert.ok(r.session_id)
 ac.abort()
 await sleep(100)
 assert.equal(listSessions().some(s=>s.session_id===r.session_id),false)
})

test('BP14 与 Weekend 原生 execute 组合后两条协议都通',async t=>{
 const home=sandbox(t)
 writeFileSync(join(home,'a.txt'),'weekend native')
 writeFileSync(join(home,'p.png'),png())
 const base=tools(home,async()=>true,{permissions:{read:'allow'}})
 const exec=attachCodexTools(base,{root:home,opts:{results:createResultStore(),...allow()}})
 assert.equal(await exec({tool:'read',path:'a.txt'}),'weekend native')
 const img=JSON.parse(await exec({tool:'view_image',path:'p.png'}))
 assert.equal(img.mime,'image/png')
 const short=JSON.parse(await exec({tool:'exec_command',cmd:'echo combo',yield_time_ms:3000}))
 assert.match(short.output,/combo/)
 const plan=JSON.parse(await exec({tool:'update_plan',todos:[{text:'收工'}]}))
 assert.equal(plan.items.length,1)
})

test('BP16 接线后 Weekend 原生链路认得并跑通 5 个工具',async t=>{
 const home=sandbox(t)
 const {validateToolCall,TOOL_SPECS}=await import('../src/tools/local-tools.mjs')
 const {parseToolIntent}=await import('../src/core/agent-loop.mjs')
 const {NATIVE_TOOLS}=await import('../src/llm/model-provider.mjs')
 const {CONCURRENCY_SAFE,isConcurrencySafe}=await import('../src/tools/tool-executor.mjs')
 assert.equal(TOOL_SPECS.length,27)
 assert.equal(NATIVE_TOOLS.length,27)
 assert.ok(NATIVE_TOOLS.some(x=>x.function.name==='memory_manage')&&NATIVE_TOOLS.some(x=>x.function.name==='runtime_inspect'))
 assert.equal(validateToolCall({tool:'exec_command',cmd:'echo x'}),true)
 assert.throws(()=>validateToolCall({tool:'exec_command'}))
 assert.ok(parseToolIntent('{"tool":"update_plan","todos":[]}'))
 assert.ok(NATIVE_TOOLS.some(x=>x.function.name==='view_image'))
 assert.ok(isConcurrencySafe('view_image')&&!isConcurrencySafe('exec_command'))
 assert.ok(CONCURRENCY_SAFE.has('update_plan'))
 const exec=tools(home,async()=>true,{permissions:{read:'allow'},askUser:async()=>'面板答了 A'})
 const out=await exec({tool:'request_user_input',questions:[{question:'q',header:'h',options:[{label:'A',description:'d'},{label:'B',description:'d'}]}]})
 assert.equal(out,'面板答了 A')
 const plan=JSON.parse(await exec({tool:'update_plan',todos:[{text:'接线',status:'completed'}]}))
 assert.equal(plan.items.length,1);assert.match(plan.render,/✓ 接线/)
 await assert.rejects(()=>exec({tool:'exec_command',cmd:'echo x'}),/未启用任意 shell/)
})

test('BP15 独立 registry 互不串会话',async t=>{
 const home=sandbox(t)
 const a=createSessionRegistry(),b=createSessionRegistry()
 const ea=createCodexTools({root:home,opts:allow(),registry:a})
 const eb=createCodexTools({root:home,opts:allow(),registry:b})
 const cmd=`"${process.execPath.replace(/\\/g,'/')}" -e "setInterval(()=>{},1000)"`
 const ra=JSON.parse(await ea({tool:'exec_command',cmd,yield_time_ms:100}))
 const rb=JSON.parse(await eb({tool:'exec_command',cmd,yield_time_ms:100}))
 assert.notEqual(ra.session_id,rb.session_id)
 assert.equal(a.list().length,1);assert.equal(b.list().length,1)
 a.killAll();b.killAll();await sleep(250)
 assert.equal(a.list().length,0);assert.equal(b.list().length,0)
})

test('BP17 默认 yield 一次收完短命令，不再拆成两轮模型往返',async t=>{
 const home=sandbox(t)
 const exec=createCodexTools({root:home,opts:allow()})
 const r=JSON.parse(await exec({tool:'exec_command',cmd:'echo once'}))
 assert.equal(r.session_id,null,'短命令应在默认 yield 内直接结束，无需 write_stdin')
 assert.match(r.output,/once/)
 assert.equal(r.exit_code,0)
})

test('BP18 web_fetch 同域连撞两次网络墙即短路，不反复烧审批与轮次',async t=>{
 const home=sandbox(t)
 let approvals=0
 const exec=createCodexTools({root:home,
  approve:async()=>{approvals++;return true},
  opts:{...allow(),codex:{allowShell:true,shell,allowPrivateFetch:true}}})
 const url='http://127.0.0.1:1/dead'
 await assert.rejects(()=>exec({tool:'web_fetch',url}))
 await assert.rejects(()=>exec({tool:'web_fetch',url}))
 const third=JSON.parse(await exec({tool:'web_fetch',url}))
 assert.equal(third.short_circuited,true)
 assert.match(third.error,/已短路/)
 assert.equal(approvals,2,'短路后不再弹审批')
})
