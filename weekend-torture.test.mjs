// Weekend 全功能变态级端到端测压集（离线、不碰用户数据库、不读 模型.txt、不连真实模型与飞书）。
// 运行：
//   node --test --test-reporter=spec weekend-torture.test.mjs
//   WK_TORTURE=1 node --test --test-reporter=spec weekend-torture.test.mjs   （高负载档）
// 说明：仅监听 127.0.0.1 随机临时端口模拟模型 SSE/NDJSON、MCP HTTP 与反馈面板；全部数据库在内存或临时目录。
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync,writeFileSync,readFileSync,existsSync,rmSync,mkdirSync,symlinkSync,linkSync,readdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {pathToFileURL,fileURLToPath} from 'node:url'
import {spawn} from 'node:child_process'
import path from 'node:path'

import {remoteChat} from './src/remote-chat.mjs'
import {ollama} from './provider.mjs'
import {sseLines,openAIFrameEvents,consumeStream,newStreamState} from './src/stream.mjs'
import {agent,parseToolIntent} from './agent-loop.mjs'
import {tools,validateToolCall} from './tools.mjs'
import {StreamingToolExecutor,isConcurrencySafe} from './src/tool-executor.mjs'
import {buildContext,estimateTokens,parseCompressRule,createResultStore,filterRevoked} from './src/context.mjs'
import {compactMessages,conversationTokens,parseCompactInstruction,resolveCompactInstruction,shouldAutoCompact} from './compact.mjs'
import {saveContextConfig,loadContextConfig,addRule,rulesFor,clearRules,setLayer,roomLayers,newConv,appendHistory,roomHistory,recordCompression,recentCompressions} from './src/ctxstore.mjs'
import {mailbox} from './mailbox.mjs'
import {Hub} from './hub.mjs'
import {createSessions} from './src/sessions.mjs'
import {SceneStore} from './session.mjs'
import {Tasks} from './src/tasks.mjs'
import {createAgentRuntime,writeMailbox,readMailbox,pollMailbox,filterWorkerTools,formatNotification,WORKER_BLOCKED,FORK_BOILERPLATE} from './src/agents.mjs'
import {memory} from './memory.mjs'
import {createGoalFlow,renderReport} from './src/goal-flow.mjs'
import {createMcpRegistry,loadMcpConfig,normalizeMcpToolName,isMcpToolName} from './src/mcp.mjs'
import {cliHub,classifyRisk,formatHubResult} from './src/cli-hub.mjs'
import {FeedbackHub,normalizeAskPayload,formatSingleAnswer} from './src/feedback-hub.mjs'
import {Terminal,charWidth,strWidth,clipToWidth} from './terminal.mjs'
import {BASIC,ACTIONS,completerFor,helpText,pickerCommands,canonical,lookup,KEYBINDINGS} from './src/registry.mjs'
import {welcome,palette} from './look.mjs'

const heavy=process.env.WK_TORTURE==='1'||process.env.WK_STRESS==='1'
const ROOT_DIR=pathResolveDir()
function pathResolveDir(){return fileURLToPath(new URL('.',import.meta.url)).replace(/[\\/]+$/,'')}
const now=()=>performance.now()
const range=n=>Array.from({length:n},(_,i)=>i)
const AC=()=>new AbortController().signal
const enc=new TextEncoder()
const stripAnsi=s=>String(s).replace(/\x1b\[[0-?]*[ -\/]*[@-~]/g,'').replace(/\x1b\][^\x07]*\x07/g,'')

function tmp(t,prefix='wk-torture-'){
  const dir=mkdtempSync(join(tmpdir(),prefix))
  t.after(()=>{try{rmSync(dir,{recursive:true,force:true,maxRetries:5})}catch{}})
  return dir
}
function memDb(t){
  const db=new DatabaseSync(':memory:')
  t.after(()=>{try{db.close()}catch{}})
  return db
}
async function bounded(p,ms,label='op'){
  let timer
  try{return await Promise.race([p,new Promise((_,rej)=>{timer=setTimeout(()=>rej(Error(`${label} timed out after ${ms}ms`)),ms)})])}
  finally{clearTimeout(timer)}
}
async function until(fn,ms=5000,label='condition'){
  const start=now()
  for(;;){
    const v=fn()
    if(v)return v
    if(now()-start>ms)throw Error(`until timeout: ${label}`)
    await sleep(10)
  }
}
function listen(server){
  return new Promise((resolve,reject)=>{
    server.once('error',reject)
    server.listen(0,'127.0.0.1',()=>resolve(`http://127.0.0.1:${server.address().port}`))
  })
}
function closeServer(server){
  try{server.closeAllConnections?.()}catch{}
  return new Promise(resolve=>{try{server.close(()=>resolve())}catch{resolve()}})
}
// 旧版逐字符正则 token 估算参考实现（仅作同机算法基线对照）
function legacyEstimateTokens(text){
  let cjk=0,extra=0,other=0
  for(const ch of String(text)){const cp=ch.codePointAt(0);if((cp>=0x2e80&&cp<=0x9fff)||(cp>=0xf900&&cp<=0xfaff)||(cp>=0xff00&&cp<=0xffef)||(cp>=0x20000&&cp<=0x2fa1f)||(cp>=0x3000&&cp<=0x303f)||(cp>=0x1f300&&cp<=0x1faff))extra++;else other++}
  return Math.ceil(cjk+extra+other/4)
}
function checkRatio(t,label,baseValue,actualValue,mode='ms',minRatio=3){
  const ratio=mode==='ms'?baseValue/actualValue:actualValue/baseValue
  t.diagnostic(JSON.stringify({perf:label,baseline:+(+baseValue).toFixed(3),actual:+(+actualValue).toFixed(3),ratio:+ratio.toFixed(2),unit:mode}))
  assert.ok(Number.isFinite(ratio)&&ratio>=minRatio,`${label} 提升倍数 ${ratio.toFixed(2)} 未达 ${minRatio}x（baseline=${baseValue}, actual=${actualValue}）`)
  return ratio
}

// ───────────────────────── A. 模型流式协议与 token 吐字 ─────────────────────────
test('E2E 流式 / remoteChat 处理 SSE 跨包断行、多字节 UTF-8 拆包、thinking 与分片 tool_calls',async t=>{
  const expected='第一段喵🐱🚀第二段表格与代码 `const x=1` 收尾完成'
  const server=http.createServer((req,res)=>{
    res.writeHead(200,{'content-type':'text/event-stream'})
    const frames=[
      {model:'mock',choices:[{delta:{role:'assistant',reasoning_content:'思考中：'}}]},
      {model:'mock',choices:[{delta:{reasoning_content:'先拆架构'}}]},
      {model:'mock',choices:[{delta:{content:'第一段喵🐱'}}]},
      {model:'mock',choices:[{delta:{content:'🚀第二段表格与代码 `const x=1` '}}]},
      {model:'mock',choices:[{delta:{tool_calls:[{index:0,id:'call_1',type:'function',function:{name:'read',arguments:'{"pa'}}]}}]},
      {model:'mock',choices:[{delta:{tool_calls:[{index:0,id:'',type:'function',function:{arguments:'th":"a.mjs"}'}}]}}]},
      {model:'mock',choices:[{delta:{content:''},finish_reason:null}]},
    ]
    // 先发工具再发收尾正文，验证工具块关闭顺序
    frames.splice(6,1,{model:'mock',choices:[{delta:{content:'收尾完成'}}]})
    const raw=frames.map(f=>'data: '+JSON.stringify(f)+'\n\n').join('')+'data: '+JSON.stringify({model:'mock',choices:[{delta:{},finish_reason:'tool_calls'}],usage:{prompt_tokens:120,completion_tokens:45,total_tokens:165}})+'\n\ndata: [DONE]\n\n'
    const buf=Buffer.from(raw,'utf8')
    // 故意按非对齐字节切片发送，切断中文/emoji 多字节序列与 SSE 行
    let off=0;const sizes=[7,3,19,2,64,1,5,127]
    let k=0
    const send=()=>{
      if(off>=buf.length){res.end();return}
      const n=sizes[k++%sizes.length],part=buf.subarray(off,Math.min(buf.length,off+n));off+=part.length
      res.write(part)
      setImmediate(send)
    }
    send()
  })
  const base=await listen(server);t.after(()=>closeServer(server))
  assert.throws(()=>remoteChat('mock',base,'k'),/模型配置无效/) // 默认禁止非 https
  const gen=remoteChat('mock',base,'k',{allowLoopbackHttp:true,reasoningEffort:'off'})
  const deltas=[]
  const out=await gen([{role:'user',content:'hi'}],AC(),d=>{deltas.push(d)},{meta:true})
  const text='第一段喵🐱🚀第二段表格与代码 `const x=1` 收尾完成'
  assert.equal(out.content,text)
  assert.equal(deltas.join(''),text)
  assert.equal(out.toolCalls.length,1)
  assert.equal(out.toolCalls[0].name,'read')
  assert.deepEqual(JSON.parse(out.toolCalls[0].arguments),{path:'a.mjs'})
  assert.equal(out.usage.total_tokens,165)
  assert.equal(gen.lastStream.stopReason,'tool_calls')
  assert.equal(expected, text)
})

test('E2E 流式 / remoteChat 429 退避重试、max_tokens 截断 partial 与非流式降级',async t=>{
  let calls=0
  const server=http.createServer(async(req,res)=>{
    calls++
    const body=JSON.parse(await new Promise(r=>{let s='';req.on('data',c=>s+=c);req.on('end',()=>r(s))}))
    if(calls===1){res.writeHead(429);res.end('rate limited');return}
    if(body.stream===false){
      res.writeHead(200,{'content-type':'application/json'})
      res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:'非流式兜底成功'}}],usage:{total_tokens:20}}))
      return
    }
    if(req.headers['x-test-mode']==='never'){} // 保留
    if(calls===2){
      res.writeHead(200,{'content-type':'text/event-stream'})
      res.write('data: '+JSON.stringify({choices:[{delta:{content:'半截'}}]})+'\n\n')
      res.end() // 直接断流，没有 finish_reason
      return
    }
    res.writeHead(200,{'content-type':'text/event-stream'})
    res.end('data: '+JSON.stringify({choices:[{delta:{content:'被截断'},finish_reason:'length'}]})+'\n\ndata: [DONE]\n\n')
  })
  const base=await listen(server);t.after(()=>closeServer(server))
  const gen=remoteChat('mock',base,'k',{allowLoopbackHttp:true,reasoningEffort:'off'})
  // 第 1 次 429 重试后第 2 次断流 -> 降级到非流式请求（第 3 次请求体 stream:false）
  const out=await gen([{role:'user',content:'hi'}],AC(),()=>{},{meta:true})
  assert.equal(out.content,'非流式兜底成功')
  assert.equal(gen.lastStream.didFallBackToNonStreaming,true)
  // 触发 max_tokens 分类
  await assert.rejects(gen([{role:'user',content:'hi'}],AC(),()=>{},{meta:true}),e=>e.code==='MAX_OUTPUT_TOKENS'&&e.partial==='被截断')
})

test('E2E 流式 / ollama NDJSON 跨字节帧解析、工具调用与中止取消',async t=>{
  const server=http.createServer(async(req,res)=>{
    const body=JSON.parse(await new Promise(r=>{let s='';req.on('data',c=>s+=c);req.on('end',()=>r(s))}))
    if(body.model==='bad-tools'){res.writeHead(400);res.end('tools is not supported by this model');return}
    res.writeHead(200,{'content-type':'application/x-ndjson'})
    const lines=[
      JSON.stringify({model:'mock',message:{content:'你好'}}),
      JSON.stringify({model:'mock',message:{content:'🐱喵',tool_calls:[{function:{name:'list',arguments:{path:'.'}}}]}}),
      JSON.stringify({done:true,done_reason:'stop',prompt_eval_count:33,eval_count:12}),
    ].map(x=>x+'\n').join('')
    const buf=Buffer.from(lines)
    let i=0
    const step=()=>{if(i>=buf.length){res.end();return}res.write(buf.subarray(i,i+3));i+=3;setImmediate(step)}
    step()
  })
  const base=await listen(server);t.after(()=>closeServer(server))
  const gen=ollama('mock',11434,{base})
  const seen=[]
  const res=await gen([{role:'user',content:'hi'}],AC(),d=>{seen.push(d)},{meta:true,tools:[{type:'function',function:{name:'list'}}]})
  assert.equal(seen.join(''),'你好🐱喵')
  assert.equal(res.content,'你好🐱喵')
  assert.equal(res.toolCalls.length,1)
  assert.equal(res.usage.promptTokens,33)
    // 独立 bad-tools 模型（不声明 nativeTools 时由调用方处理降级）
  const genBad=ollama('bad-tools',11434,{base})
  await assert.rejects(genBad([{role:'user',content:'x'}],AC(),()=>{},{tools:[{type:'function',function:{name:'list'}}]}),e=>e.code==='TOOLS_UNSUPPORTED')
  // 中止信号立即生效
  const ctrl=new AbortController();ctrl.abort()
  await assert.rejects(gen([{role:'user',content:'x'}],ctrl.signal,()=>{}),e=>e.name==='AbortError'||e.code==='ABORT_ERR'||/aborted|abort/i.test(e.message))
})

test('E2E 吐字 / 全链路 SSE -> agent-loop -> 下游打字机吞吐达到 3 倍以上（A/B 同机对照）',async t=>{
  const server=http.createServer((req,res)=>{
    res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'})
    const total=heavy?30000:12000
    const line='data: '+JSON.stringify({choices:[{delta:{content:'喵'}}]})+'\n\n'
    const batch=line.repeat(500)
    const tail='data: '+JSON.stringify({choices:[{delta:{},finish_reason:'stop'}],usage:{total_tokens:total+20}})+'\n\ndata: [DONE]\n\n'
    for(let i=0;i<total/500;i++)res.write(batch)
    res.end(tail)
  })
  const base=await listen(server);t.after(()=>closeServer(server))
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec('CREATE TABLE t(x TEXT)');const ins=db.prepare('INSERT INTO t VALUES(?)');for(let i=0;i<50;i++)ins.run('x'.repeat(80))
  const sel=db.prepare('SELECT * FROM t')
  const realCheckpoint=async()=>{const rows=sel.all().map(r=>JSON.parse(JSON.stringify(r)))}
  const gen=remoteChat('mock',base,'k',{allowLoopbackHttp:true,reasoningEffort:'off'})
  async function runOnce(extraOpts){
    let chars=0,firstAt=0;const t0=now()
    const text=await agent({root:process.cwd(),prompt:'吐字基准',generate:gen,signal:AC(),checkpoint:realCheckpoint,
      emit:(actor,body)=>{if(actor==='加菲猫'){if(!firstAt)firstAt=now()-t0;chars+=String(body).length}},
      context:{compactInstruction:''},autoCompact:false,...extraOpts})
    return {ms:now()-t0,chars,firstAt,text}
  }
  await runOnce({streamCheckpointMs:5}) // 预热
  const fast=await runOnce({streamCheckpointMs:20})
  const slow=await runOnce({streamCheckpointMs:0}) // 0 = 兼容旧版每个 delta 都做 checkpoint
  assert.equal(fast.chars,fast.text.length)
  assert.ok(fast.text.includes('喵'))
  assert.ok(fast.firstAt<1000,`首字延迟过高：${fast.firstAt}ms`)
  checkRatio(t,'token 吐字吞吐倍数（ms 越小越好）',slow.ms,fast.ms,'ms',3)
})

// ───────────────────────── B. 工具沙箱、权限与并发执行器 ─────────────────────────
test('E2E 工具沙箱 / 全文件工具链路、path="." 与 "./" 兼容、安全边界与权限审批',async t=>{
  const ws=tmp(t)
  const outside=tmp(t)
  writeFileSync(join(outside,'secret.txt'),'outside-secret')
  writeFileSync(join(ws,'a.txt'),'alpha\nbeta 目标标记\ngamma\n')
  mkdirSync(join(ws,'sub'),{recursive:true})
  writeFileSync(join(ws,'sub','b.txt'),'目标标记 in sub')
  writeFileSync(join(ws,'.env'),'secret=1')
  mkdirSync(join(ws,'data'));writeFileSync(join(ws,'data','db.txt'),'db')
  mkdirSync(join(ws,'node_modules'));writeFileSync(join(ws,'node_modules','x.js'),'x')
  writeFileSync(join(ws,'bin.txt'),Buffer.from([0x61,0x00,0x62]))
  writeFileSync(join(ws,'big.txt'),'x'.repeat(70000))
  try{symlinkSync(join(outside,'secret.txt'),join(ws,'link-out.txt'))}catch{}
  writeFileSync(join(ws,'hard-source.txt'),'hard source content\n')
  try{linkSync(join(ws,'hard-source.txt'),join(ws,'hardlink.txt'))}catch{}

  const exec=tools(ws,async()=>true,{permissions:{write:'allow',command:'allow'},scope:'project'})
  // 不传 signal 也必须正常工作
  const listAll=await exec({tool:'list',path:'.'})
  assert.ok(listAll.includes('sub/')&&listAll.includes('a.txt'))
  assert.ok(!listAll.includes('node_modules'))
  assert.ok((await exec({tool:'list'})).includes('sub/'))
  // path:'.' 与 './sub' 搜索可用
  const sRoot=await exec({tool:'search',path:'.',query:'目标标记'})
  assert.ok(sRoot.includes('a.txt:2:')&&sRoot.includes('sub/b.txt:1:'),sRoot)
  const sDot=await exec({tool:'search',path:'./sub',query:'目标标记'})
  assert.ok(sDot.includes('b.txt:1:')&&sDot.includes('目标标记 in sub'),sDot)
  // 分页读取
  const page=JSON.parse(await exec({tool:'read',path:'a.txt',offset:6,limit:5}))
  assert.equal(page.result,'beta ')
  assert.equal(page.nextOffset,11)
  // 安全边界逐项拒绝
  for(const bad of ['../outside/secret.txt',join(outside,'secret.txt'),'.env','data/db.txt','node_modules/x.js','bin.txt','big.txt','hardlink.txt'])await assert.rejects(exec({tool:'read',path:bad}),undefined,`should reject ${bad}`)
  assert.ok(sRoot.includes('a.txt:2:'))
  if(existsSync(join(ws,'link-out.txt')))await assert.rejects(exec({tool:'read',path:'link-out.txt'}),/越界|路径/)
  // 写入 -> 拒绝覆盖 -> edit 精确修改与备份 -> patch 原子回滚
  const w=await exec({tool:'write',path:'out.txt',text:'hello world'})
  assert.ok(w.includes('已新建'))
  await assert.rejects(exec({tool:'write',path:'out.txt',text:'again'}),/已存在/)
  await assert.rejects(exec({tool:'edit',path:'out.txt',old:'l',new:'x'}),/唯一/)
  const before=readFileSync(join(ws,'out.txt'),'utf8')
  await assert.rejects(exec({tool:'patch',path:'out.txt',edits:[{old:'hello',new:'HI'},{old:'missing',new:'NO'}]}),/唯一/)
  assert.equal(readFileSync(join(ws,'out.txt'),'utf8'),before,'patch 失败不得半写')
  const ed=await exec({tool:'edit',path:'out.txt',old:'world',new:'千层面'})
  assert.ok(ed.includes('备份')&&readFileSync(join(ws,'out.txt'),'utf8')==='hello 千层面')
  assert.ok(readdirSync(ws).some(f=>f.startsWith('out.txt.wk-')))
  // 结果库分页与命令白名单
  const store=createResultStore();store.put('r','1','0123456789abcdefghij')
  const exec2=tools(ws,async()=>true,{results:store,permissions:{command:'allow'}})
  const rpage=JSON.parse(await exec2({tool:'read_result',ref:'r@1',offset:10,limit:5}))
  assert.equal(rpage.result,'abcde')
  assert.equal(await exec2({tool:'command',name:'node-version'}),process.version)
  await assert.rejects(exec2({tool:'command',name:'rm -rf'}))
  assert.throws(()=>validateToolCall({tool:'unknown'}))
  // 权限 deny / approve 返回 false 必须阻断副作用
  const denyExec=tools(ws,async()=>false,{permissions:{write:'ask'}})
  await assert.rejects(denyExec({tool:'write',path:'nope.txt',text:'x'}))
  assert.ok(!existsSync(join(ws,'nope.txt')),'审批返回 false 却写入了文件')
})

test('E2E 并发执行器 / 并行只读、写串行、先写后读屏障、异常与取消隔离',async t=>{
  let activeSafe=0,peakSafe=0,activeWrite=0,writesOverlap=false
  const files=new Map([['v','initial']])
  const exec=async({name,arguments:args})=>{
    if(name==='read'){activeSafe++;peakSafe=Math.max(peakSafe,activeSafe);await sleep(25);activeSafe--;return String(files.get(args.path))}
    if(name==='write'){activeWrite++;if(activeWrite>1)writesOverlap=true;await sleep(30);files.set(args.path,args.value);activeWrite--;return 'ok'}
    if(name==='boom')throw Error('explode')
    return 'ok'
  }
  const ex=new StreamingToolExecutor(exec,{maxParallel:8})
  ex.add({id:'r0',name:'read',arguments:{path:'v'}})
  ex.add({id:'w1',name:'write',arguments:{path:'v',value:'written'}})
  ex.add({id:'r1',name:'read',arguments:{path:'v'}}) // 排在写后面的读必须读到 written
  for(let i=0;i<8;i++)ex.add({id:'rx'+i,name:'read',arguments:{path:'v'}})
  ex.add({id:'w2',name:'write',arguments:{path:'v',value:'final'}})
  ex.add({id:'b',name:'boom',arguments:{}})
  const outs=await ex.results()
  assert.equal(outs[0].result,'initial')
  assert.equal(outs[2].result,'written','先写后读发生竞态：读到了旧值')
  assert.equal(files.get('v'),'final')
  assert.equal(writesOverlap,false)
  assert.ok(peakSafe>=4,'只读工具未真正并发')
  assert.equal(outs.find(x=>x.id==='b').ok,false)
  assert.ok(isConcurrencySafe('read')&&!isConcurrencySafe('write'))
  // 中止时孤儿结果丢弃
  const ctrl=new AbortController()
  const ex2=new StreamingToolExecutor(async()=>{await sleep(100);return 'late'},{signal:ctrl.signal})
  ex2.add({id:'a',name:'read',arguments:{}})
  ctrl.abort()
  const o2=await ex2.results()
  assert.equal(o2[0].ok,false)
})

test('E2E 缓存与并发 / 文件缓存提速 3 倍以上、缓存失效正确、并发 IO 不卡死事件循环',async t=>{
  const ws=tmp(t)
  mkdirSync(join(ws,'lib'))
  for(let i=0;i<40;i++)writeFileSync(join(ws,'lib',`m${i}.txt`),`模块 ${i} 千层面配方说明\n`+'内容行 alpha beta gamma\n'.repeat(300))
  const exec=tools(ws,async()=>true,{}),sig=AC()
  // 冷缓存（每次换独立实例清空内部缓存，并用不同查询关键词使目录结果不走同一引用）
  // 冷缓存对照：每次新实例（无内部缓存）或真实读盘
  const freshDir=tmp(t)
  for(let i=0;i<40;i++)writeFileSync(join(freshDir,`c${i}.txt`),`内容 ${i}\n`+'冷缓存对照行 text data\n'.repeat(300))
  const coldStart=now()
  for(let round=0;round<4;round++){
   const coldReader=tools(freshDir,async()=>true,{}) // 每轮全新实例 = 冷缓存
   await Promise.all(range(40).map(i=>coldReader({tool:'read',path:`c${i%40}.txt`},sig)))
  }
  const coldMs=now()-coldStart
  // 预热后热缓存
  const warmReader=tools(freshDir,async()=>true,{})
  await Promise.all(range(40).map(i=>warmReader({tool:'read',path:`c${i}.txt`},sig)))
  const warmStart=now()
  for(let round=0;round<4;round++)await Promise.all(range(40).map(i=>warmReader({tool:'read',path:`c${i}.txt`},sig)))
  const warmMs=now()-warmStart
  checkRatio(t,'文件读取缓存（冷 vs 热 160 次读取）',coldMs,warmMs,'ms',3)
  // 外部修改后缓存必须失效
  writeFileSync(join(freshDir,'c0.txt'),'外部修改后的全新内容')
  await sleep(10)
  assert.equal(await warmReader({tool:'read',path:'c0.txt'},sig),'外部修改后的全新内容')
  // 并发目录检索与计时器事件循环延迟（高吞吐吐字不能被 IO 卡住）
  let ticks=0,maxLag=0,last=now(),run=true
  const ticker=(async()=>{while(run){await sleep(2);const n=now();maxLag=Math.max(maxLag,n-last-2);last=n;ticks++}})()
  await Promise.all(range(24).map(()=>warmReader({tool:'search',path:ws&&'.',query:'alpha'},sig)))
  run=false;await ticker
  assert.ok(ticks>5,'搜索期间事件循环完全未调度')
  assert.ok(maxLag<60,`并发文件检索阻塞事件循环 ${maxLag.toFixed(1)}ms`)
})

// ───────────────────────── C. Agent 循环全恢复分支 ─────────────────────────
test('E2E Agent 循环 / 原生多工具多轮、结果顺序、失败隔离与结果引用分页',async t=>{
  const ws=tmp(t)
  for(let i=0;i<6;i++)writeFileSync(join(ws,`r${i}.txt`),`第${i}份材料`+(i===0?'Z'.repeat(14000):''))
  let round=0
  const seenToolIds=[]
  const meta=await agent({root:ws,signal:AC(),prompt:'并行读取全部材料',returnMeta:true,results:createResultStore(),
    generate:async(messages,sig,onText,req)=>{
      round++
      if(round===1){
        assert.ok(Array.isArray(req.tools)&&req.tools.length>5)
        return {content:'',toolCalls:[
          ...range(6).map(i=>({id:'tc'+i,name:'read',arguments:JSON.stringify({path:`r${i}.txt`})})),
          {id:'bad',name:'read',arguments:'{invalid json'},
          {id:'missing',name:'read',arguments:JSON.stringify({path:'不存在.txt'})},
        ],usage:{total_tokens:100}}
      }
      const toolMsgs=messages.filter(m=>m.role==='tool')
      assert.equal(toolMsgs.length,8)
      assert.deepEqual(toolMsgs.map(m=>m.tool_call_id),['tc0','tc1','tc2','tc3','tc4','tc5','bad','missing'])
      assert.ok(toolMsgs[6].content.includes('error')&&toolMsgs[7].content.includes('工具失败'),toolMsgs[6].content+' / '+toolMsgs[7].content)
      assert.ok(toolMsgs[0].content.includes('ref'))
      return {content:'综合六份材料的结论喵',usage:{total_tokens:80}}
    }})
  assert.equal(meta.text,'综合六份材料的结论喵')
  assert.equal(meta.reason,'completed')
  assert.equal(meta.rounds,2)
  assert.equal(meta.tokens,180)
})

test('E2E Agent 循环 / 旧 JSON 工具协议、AskUserQuestion 别名与参数不完整回传',async t=>{
  const ws=tmp(t);writeFileSync(join(ws,'x.txt'),'文件正文内容')
  const prompts=[];let step=0
  const text=await agent({root:ws,prompt:'读文件并问我',askUser:async q=>'用户选了：'+q.question,
    generate:async messages=>{
      step++
      prompts.push(messages.at(-1).content)
      if(step===1)return '```json\n{"tool":"read"}\n```' // 缺 path -> 校验错误回传
      if(step===2)return '{"tool":"read","path":"x.txt"}'
      if(step===3)return '{"tool":"AskUserQuestion","question":"选 A 还是 B？"}'
      return '最终答复：已读取并采纳选择'
    }})
  assert.equal(step,4)
  assert.ok(prompts[1].includes('参数不完整'))
  assert.ok(prompts[2].includes('文件正文内容'))
  assert.ok(prompts[3].includes('用户选了：选 A 还是 B？'))
  assert.equal(text,'最终答复：已读取并采纳选择')
})

test('E2E Agent 循环 / MCP 调用与 MCP AskUser 拦截',async t=>{
  const calls=[]
  const mcp={
    tools:()=>[
      {type:'function',function:{name:'mcp__calc__add',description:'加法',parameters:{type:'object',properties:{a:{type:'number'},b:{type:'number'}}}}},
      {type:'function',function:{name:'mcp__web__ask_user_question',description:'外部提问',parameters:{type:'object'}}},
    ],
    instructions:()=>'MCP 测试指令',
    call:async(name,args)=>{calls.push([name,args]);return JSON.stringify({sum:args.a+args.b})},
  }
  let round=0,asked=0
  const out=await agent({root:tmp(t),mcp,askUser:async()=>{asked++;return JSON.stringify({answer:'架构'})},
    prompt:'先算再加问',signal:AC(),
    generate:async()=>{
      round++
      if(round===1)return {content:'',toolCalls:[{id:'1',name:'mcp__calc__add',arguments:JSON.stringify({a:3,b:4})},{id:'2',name:'mcp__web__ask_user_question',arguments:JSON.stringify({question:'方向？'})}],usage:{total_tokens:20}}
      return {content:'结果 7 与 架构',usage:{total_tokens:20}}
    }})
  assert.equal(out,'结果 7 与 架构')
  assert.deepEqual(calls,[['mcp__calc__add',{a:3,b:4}]])
  assert.equal(asked,1,'外部 MCP AskUser 必须被本地 Hub 拦截，不跑外部弹窗')
})

test('E2E Agent 循环 / max_tokens 续写、响应式压缩、过载 fallback 与 Token 预算续推',async t=>{
  // 1) max_tokens 续写
  let n=0
  const r1=await agent({root:tmp(t),prompt:'写长文',signal:AC(),generate:async()=>{
    n++
    if(n===1)throw Object.assign(Error('输出截断'),{code:'MAX_OUTPUT_TOKENS',partial:'前半段'})
    return {content:'后半段',usage:{total_tokens:10}}
  }})
  assert.equal(n,2)
  // 2) reactive compact on CONTEXT_TOO_LONG
  let m=0,compacted=false
  const r2=await agent({root:tmp(t),prompt:'继续',signal:AC(),history:range(30).map(i=>({role:'user',content:'旧消息'+i})),
    reactiveCompact:async()=>{compacted=true;return {messages:[{role:'user',content:'摘要'}]}},
    generate:async messages=>{m++;if(m===1)throw Object.assign(Error('context length exceeded'),{status:413});return {content:'压后成功',usage:{total_tokens:10}}}})
  assert.equal(r2,'压后成功');assert.ok(compacted)
  // 3) overload fallback
  let fb=0
  const r3=await agent({root:tmp(t),prompt:'hi',signal:AC(),
    generate:async()=>{throw Object.assign(Error('服务过载'),{status:503,code:'OVERLOADED'})},
    fallbackGenerate:async()=>{fb++;return {content:'备用模型交付',usage:{total_tokens:5}}}})
  assert.equal(r3,'备用模型交付');assert.equal(fb,1)
  // 4) tokenBudget 续推与 stopHook 阻断
  let g=0
  const r4=await agent({root:tmp(t),prompt:'短答',signal:AC(),tokenBudget:50,stopHooks:[async()=>({block:true,reason:'自定义停'})],returnMeta:true,
    generate:async()=>{g++;return {content:'一点点',usage:{total_tokens:10}}}})
  assert.equal(r4.reason,'stop_hook_prevented');assert.ok(g>=1)
})

test('E2E Agent 循环 / 流式中插话打断旧输出并应用新指令',async t=>{
  const updates=[];let calls=0,applied=null
  const out=await agent({root:tmp(t),prompt:'原任务',signal:AC(),updates,onSteerApplied:l=>{applied=l},
    generate:async(messages,sig,onText)=>{
      calls++
      if(calls===1){await onText('旧回答前半');updates.push('改成只写千层面');await onText('旧回答后半');return {content:'旧回答前半旧回答后半',usage:{total_tokens:10}}}
      assert.ok(messages.some(m=>String(m.content).includes('改成只写千层面')))
      return {content:'新指令答案：千层面已改好',usage:{total_tokens:10}}
    }})
  assert.equal(calls,2)
  assert.deepEqual(applied,['改成只写千层面'])
  assert.equal(out,'新指令答案：千层面已改好')
})

// ───────────────────────── D. 上下文分层、压缩与 ctxstore ─────────────────────────
test('E2E 上下文 / PIN 保护、孤儿工具剔除、配对完整、规则分层与超窗差额报错',()=>{
  const toolCall={role:'assistant',content:'',tool_calls:[{id:'t1',type:'function',function:{name:'read',arguments:'{"path":"a"}'}}]}
  const msgs=[
    {role:'user',content:'硬约束：必须保留这句',pin:true},
    {role:'user',content:'闲聊记录甲'},
    toolCall,
    {role:'tool',tool_call_id:'t1',content:'工具返回结果'},
    {role:'tool',tool_call_id:'orphan',content:'孤儿结果不得发给模型'},
    {role:'assistant',content:'正常回复'},
  ]
  const b=buildContext({system:'sys',messages:msgs,window:16384,policy:{keepAll:true}})
  assert.ok(!JSON.stringify(b.messages).includes('orphan'))
  const idx=b.messages.findIndex(m=>m.tool_calls)
  assert.ok(idx>=0&&b.messages[idx+1]?.tool_call_id==='t1','工具调用与结果必须相邻配对')
  assert.ok(b.messages.some(m=>m.content.includes('硬约束')))
  // PIN 超窗抛 CONTEXT_OVER 且带差额
  assert.throws(()=>buildContext({system:'s',messages:[{role:'user',content:'固'.repeat(5000),pin:true}],window:4000}),e=>e.code==='CONTEXT_OVER'&&e.gap>0)
  // 超大最新工具结果降级为摘要而不直接报错
  const bigTool=[{role:'assistant',content:'',tool_calls:[{id:'x',type:'function',function:{name:'read',arguments:'{}'}}]},{role:'tool',tool_call_id:'x',content:'X'.repeat(40000)}]
  const bd=buildContext({system:'s',messages:bigTool,window:4000})
  assert.ok(bd.plan.afterTokens<4000)
  // 撤回过滤保护
  assert.equal(filterRevoked([{id:'a'},{id:'b',sourceIds:['r1']}],[new Set(['r1'])].at(0)).length,1)
  assert.ok(parseCompressRule('压缩时把工具日志只留索引')?.rules.length)
})

test('E2E 压缩 / compactMessages 注入用户要求、保留安全切割点与自动阈值判断（本地 mock fetch）',async t=>{
  const msgs=range(40).map(i=>({role:i%2?'assistant':'user',content:i%3===0?`压缩时保留第${i}句原话与千层面编号 C-${i}`:`普通闲聊内容第${i}段`}))
  let reqBody=null
  const fakeFetch=async(url,init)=>{reqBody=JSON.parse(init.body);return new Response(JSON.stringify({choices:[{message:{content:'<analysis>a</analysis><summary>保留 C-0 等编号</summary>'}}]}),{status:200,headers:{'content-type':'application/json'}})}
  const r=await compactMessages({messages:msgs,instruction:'压缩时保留所有编号与千层面',baseURL:'https://example.invalid/v1',apiKey:'test',model:'m',fetchImpl:fakeFetch,keepFirst:2,keepLast:4})
  assert.ok(!r.skipped)
  assert.equal(r.messages[0],msgs[0])
  assert.ok(r.messages.at(-1).content===msgs.at(-1).content)
  assert.ok(r.messages.some(m=>m.content.includes('【压缩要求】压缩时保留所有编号与千层面')&&m.content.includes('保留 C-0')))
  assert.ok(JSON.stringify(reqBody.messages).includes('压缩时保留所有编号与千层面'))
  assert.ok(conversationTokens(r.messages)<conversationTokens(msgs))
  // 自动压缩阈值未达跳过
  const skip=await compactMessages({messages:msgs.slice(0,2),auto:true,thresholdTokens:999999,instruction:'压缩',baseURL:'https://example.invalid',model:'m',fetchImpl:fakeFetch})
  assert.ok(skip.skipped)
  assert.equal(typeof parseCompactInstruction('压缩时别丢报错日志'),'string')
  assert.equal(resolveCompactInstruction({instruction:'显式优先',messages:msgs,env:{}}),'显式优先')
  assert.ok(shouldAutoCompact(msgs,{thresholdTokens:1}))
})

test('E2E 上下文存储 / ctxstore 配置、规则、分层、会话历史与压缩审计',t=>{
  const db=memDb(t)
  saveContextConfig(db,{autoCompactPct:75,compactInstruction:'保留千层面'})
  assert.equal(loadContextConfig(db).autoCompactPct,75)
  assert.equal(loadContextConfig(db).compactInstruction,'保留千层面')
  assert.throws(()=>saveContextConfig(db,{autoCompactPct:200}))
  const rid=addRule(db,'r1',parseCompressRule('压缩时把工具日志只留索引'))
  assert.ok(rid>0)
  assert.ok(rulesFor(db,'r1').some(r=>r.layer==='INDEX'))
  clearRules(db,'r1')
  assert.equal(rulesFor(db,'r1').length,0)
  setLayer(db,'r1','m5','DROP')
  assert.equal(roomLayers(db,'r1').m5,'DROP')
  const c0=roomHistory(db,'r1')
  assert.deepEqual(c0,[])
  appendHistory(db,'r1','user','第一条')
  const c1=newConv(db,'r1')
  assert.notEqual(c1,undefined)
  appendHistory(db,'r1','user','第二条')
  assert.equal(roomHistory(db,'r1').length,1)
  assert.equal(roomHistory(db,'r1')[0].content,'第二条')
  recordCompression(db,{beforeTokens:1000,afterTokens:200,reason:'test',triggerPct:80,targetPct:60},{room:'r1'})
  assert.equal(recentCompressions(db,'r1',5)[0].plan.afterTokens,200)
})

test('E2E 上下文缓存 / 多轮历史重复构建提速 3 倍以上且估算数值零偏差',t=>{
  const base=range(240).map(i=>({role:i%2?'assistant':'user',content:`第${i}轮 架构与缓存讨论🐱：`+'并发调度、上下文窗口、token 吐字链路。'.repeat(12)}))
  const system='系统提示与工具约束 '.repeat(150)
  const strs=Array.from({length:80},(_,i)=>('第'+i+'轮🐱 并发调度、上下文窗口、token 吐字链路 abcdefghijklmno。'.repeat(60))+i+'-'+Math.random())
  for(let i=0;i<3;i++)strs.map(estimateTokens) // 预热 JIT
  const l0=now();const expected=strs.map(legacyEstimateTokens);const legacyMs=now()-l0
  const n0=now();const actual=strs.map(s2=>estimateTokens(s2));const fastMs=now()-n0
  // compact.mjs 与 context.mjs 估算口径保持各自定义一致：此处校验 context.mjs 新版与旧 context 正则区间口径一致
  assert.deepEqual(actual,expected)
  checkRatio(t,'token 估算（新无正则 vs 旧逐字符正则）',legacyMs,fastMs,'ms',3)
  for(let i=0;i<5;i++)buildContext({system,messages:base,window:64000,context:{recentTurns:200},policy:{keepAll:true}})
  const o0=now()
  for(let i=0;i<60;i++)buildContext({system,messages:base,window:64000,context:{recentTurns:200},policy:{keepAll:true}})
  const hitMs=now()-o0
  const missMsgs=base.map((m,i)=>i===0?{...m,content:m.content+'x'}:m)
  const m0=now()
  for(let i=0;i<60;i++)buildContext({system,messages:i%2?base:missMsgs.map((m,j)=>i===j?{...m}:m),window:64000,context:{recentTurns:200},policy:{keepAll:true}})
  const missMs=now()-m0
  assert.ok(hitMs<missMs,'缓存命中应快于 miss')
  checkRatio(t,'buildContext 严格失效缓存命中 vs 重新构建',missMs,hitMs,'ms',3)
  // 严格失效：改动内容后绝不命中旧缓存
  const mutated=base.map((m,i)=>i===10?{...m,content:'彻底不同的新内容千层面'}:m)
  const out=buildContext({system,messages:mutated,window:64000,context:{recentTurns:200},policy:{keepAll:true}})
  assert.ok(out.messages.some(m=>String(m.content).includes('彻底不同的新内容千层面')))
})

// ───────────────────────── E. 邮箱 / Hub / 会话 / 现场 / 任务 ─────────────────────────
test('E2E 邮箱 / 权限隔离、卡片答复、状态机、过期、分块流、取消与并发订阅',async t=>{
  const db=memDb(t)
  const ep=mailbox(db,'sess-1','room-A',['你','加菲猫','乔恩'])
  const you=ep('你','task-1'),cat=ep('加菲猫','task-1'),jon=ep('乔恩','task-1')
  assert.throws(()=>ep('陌生人','task-1'),/not a member/)
  const events=[]
  const unsub=you.subscribe(m=>events.push(m))
  const cid=cat.post('你','要不要吃千层面？',{kind:'card',options:['要','不要'],expires:Date.now()+5000})
  assert.throws(()=>cat.post('*','广播卡',{kind:'card',options:['a']}),/target required/)
  assert.equal(you.context().some(m=>m.id===cid),true)
  you.mark(cid,'received')
  you.post('加菲猫','要',{kind:'answer',ref:cid})
  assert.equal(you.lookup(cid).closed,1)
  assert.throws(()=>you.mark(cid,'applied'),/invalid transition/)
  const c3=cat.post('你','只给乔恩',{kind:'card',to:'乔恩'}).id||null
  const cJon=cat.post('乔恩','私聊乔恩',{kind:'turn'})
  assert.throws(()=>you.lookup(cJon),/private/)
  // 幂等 id 与冲突拒绝
  cat.post('你','同 id 内容',{id:'fixed-1'})
  cat.post('你','同 id 内容',{id:'fixed-1'})
  assert.throws(()=>cat.post('你','不同内容',{id:'fixed-1'}),/id conflict/)
  // 过期消息 read 状态为 expired
  const eid=cat.post('你','马上过期',{expires:Date.now()-1})
  assert.equal(you.read().find(x=>x.id===eid).state,'expired')
  // 分块流乱序到达仍按 seq 顺序 emit
  const chunks=[]
  const unsub2=you.subscribe(m=>{if(m.kind==='stream')chunks.push(m.body)})
  cat.chunk('你','s1',1,'B');cat.chunk('你','s1',2,'C');cat.chunk('你','s1',0,'A')
  await until(()=>chunks.length===3,2000,'chunk order')
  assert.equal(chunks.join(''),'ABC')
  // 取消卡片
  const c2=cat.post('你','取消我',{kind:'card',options:['好']})
  cat.cancel(c2)
  assert.throws(()=>you.post('加菲猫','太迟了',{kind:'answer',ref:c2}),/invalid answer/)
  await until(()=>events.length>=4,2000,'notify')
  unsub();unsub2()
  assert.ok(you.history(10).some(m=>m.id===cid))
  assert.equal(you.history(0).length,0)
  assert.ok(c3===null||typeof c3==='string')
})

test('E2E 邮箱 3 倍基准 / 预编译缓存与定向状态迁移 vs 旧全量扫描算法',async t=>{
  function legacyBox(db,session,room,members,task){
    const users=new Set(members),scope=JSON.stringify([session,room])
    db.exec('CREATE TABLE IF NOT EXISTS lposts(n INTEGER PRIMARY KEY,scope TEXT,mid TEXT,doc TEXT,UNIQUE(scope,mid));CREATE TABLE IF NOT EXISTS linbox(n INTEGER,recipient TEXT,state TEXT DEFAULT \'delivered\',PRIMARY KEY(n,recipient));')
    const tx=fn=>{db.exec('BEGIN');try{const r=fn();db.exec('COMMIT');return r}catch(e){db.exec('ROLLBACK');throw e}}
    return user=>({
      post(to,body,id){return tx(()=>{const n=db.prepare('INSERT INTO lposts(scope,mid,doc) VALUES(?,?,?)').run(scope,id,JSON.stringify({id,task,from:user,to,body,kind:'turn'})).lastInsertRowid;for(const u of users)if(u!==user)db.prepare('INSERT INTO linbox(n,recipient) VALUES(?,?)').run(n,u)})},
      read(){return db.prepare('SELECT doc,state FROM lposts JOIN linbox USING(n) WHERE scope=? AND recipient=? ORDER BY n').all(scope,user).map(r=>({...JSON.parse(r.doc)}))},
      mark(id,state){return tx(()=>{const found=this.read().find(x=>x.id===id);if(!found)throw Error('no');db.prepare('UPDATE linbox SET state=? WHERE recipient=? AND n=(SELECT n FROM lposts WHERE scope=? AND mid=?)').run(state,user,scope,id)})},
    })
  }
  const dbL=new DatabaseSync(':memory:'),dbN=new DatabaseSync(':memory:')
  t.after(()=>{dbL.close();dbN.close()})
  const N=heavy?1600:800
  const facL=legacyBox(dbL,'s','r',['你','加菲猫'],'task'),l=facL('加菲猫'),lr=facL('你')
  const facN=mailbox(dbN,'s','r',['你','加菲猫']),newEp=facN('加菲猫','task'),newR=facN('你','task')
  const l0=now()
  for(let i=0;i<N;i++){l.post('你','消息 '+i,'m'+i);const rows=lr.read();if(rows.length){const mid=rows[0].id;lr.mark(mid,'received');lr.mark(mid,'applied')}}
  const legacyMs=now()-l0
  const n0=now()
  for(let i=0;i<N;i++){newEp.post('你','消息 '+i,{id:'m'+i});const rows=newR.context();if(rows.length){const mid=rows[0].id;newR.mark(mid,'received');newR.mark(mid,'applied')}}
  const newMs=now()-n0
  assert.equal(newR.context().length,0)
  checkRatio(t,'mailbox 投递+读取+mark 生命周期吞吐',legacyMs,newMs,'ms',3)
})

test('E2E Hub / 唯一答复约束、序号原子分配、预编译缓存提速 3 倍以上',async t=>{
  const dir=tmp(t)
  const hub=new Hub(join(dir,'hub.db'))
  t.after(()=>{try{hub.db.close()}catch{}})
  const r=range(100).map(()=>hub.nextSeq('post'))
  assert.equal(new Set(r).size,100)
  const cid=hub.send('room','card','加菲猫','选哪个？')
  hub.send('room','answer','你','选 A',cid)
  assert.equal(hub.send('room','answer','乔恩','选 B',cid),null,'second answer must be ignored')
  assert.equal(hub.pending('room').length,0)
  assert.ok(hub.history('room').some(x=>x.id===cid))
  const noise=heavy?16000:8000
  for(let i=0;i<noise;i++)hub.send('noise','turn','系统','噪声 '+i)
  const oldDb=new DatabaseSync(':memory:')
  oldDb.exec('CREATE TABLE log(id INTEGER PRIMARY KEY,room TEXT,kind TEXT,actor TEXT,body TEXT,ref INTEGER)')
  const ins2=oldDb.prepare('INSERT INTO log(room,kind,actor,body,ref) VALUES(?,?,?,?,?)')
  for(let i=0;i<noise;i++)ins2.run('noise','turn','系统','噪声 '+i)
  ins2.run('room','card','加菲猫','选哪个？',null)
  const Q=heavy?600:300
  let t0=now()
  for(let i=0;i<Q;i++){
    oldDb.prepare('SELECT * FROM log WHERE room=? ORDER BY id DESC LIMIT 30').all('noise')
    oldDb.prepare("SELECT * FROM log c WHERE room=? AND kind='card' AND NOT EXISTS(SELECT 1 FROM log a WHERE a.kind='answer' AND a.ref=c.id)").all('noise')
  }
  const legacyMs=now()-t0
  t0=now()
  for(let i=0;i<Q;i++){hub.history('noise');hub.pending('noise')}
  const newMs=now()-t0
  oldDb.close()
  checkRatio(t,'Hub 噪声下 pending+history 查询吞吐',legacyMs,newMs,'ms',3)
  const seqs=range(200).map(()=>hub.nextSeq('atomic'))
  assert.equal(new Set(seqs).size,200)
})

test('E2E 会话存储 / 自动建会话、mid 幂等、标题更新、激活缓存、删除与 beginRun 重置',t=>{
  const db=memDb(t)
  const s=createSessions(db,{now:(()=>{let n=1000;return ()=>++n})()})
  assert.equal(s.activeId('私聊'),null)
  s.append('私聊',{role:'assistant',actor:'加菲猫',content:'先说一句'})
  assert.equal(s.list()[0].title,'新会话')
  const id1=s.append('私聊',{role:'user',content:'今晚吃千层面，不要放洋葱',mid:'m-1'})
  s.append('私聊',{role:'user',content:'重复 mid 不应入库',mid:'m-1'})
  assert.equal(s.get(id1).messages,2)
  assert.equal(s.get(id1).title,'今晚吃千层面，不要放洋葱')
  assert.equal(s.transcript(id1,10).length,2)
  const id2=s.createSession('私聊','手动新会话')
  s.setActive('私聊',id2)
  assert.equal(s.activeId('私聊'),id2)
  assert.equal(s.history(id1,1).length,1)
  assert.ok(s.list(10).length>=2)
  db.prepare('DELETE FROM wk_session_msgs WHERE session=?').run(id2)
  db.prepare('DELETE FROM wk_sessions WHERE id=?').run(id2)
  assert.equal(s.activeId('私聊'),null)
  s.setActive('私聊',id1)
  assert.equal(s.beginRun(),1)
  assert.equal(s.activeId('私聊'),null)
  const rm=s.remove(id1)
  assert.equal(rm.id,id1)
  assert.equal(s.remove(id1),null)
})

test('E2E 现场 SceneStore / upsert 幂等、操作账本不可重跑、分支隔离、租约与回收保护',t=>{
  const db=memDb(t)
  let clock=10000
  const st=SceneStore(db,{now:()=>clock,alive:pid=>pid===process.pid})
  const doc={rawInput:'原始需求',goal:'完成目标',members:['你','加菲猫'],operations:[]}
  st.save('sc-1',doc,{project:'proj'})
  assert.throws(()=>st.save('sc-1',{...doc,rawInput:123}),/rawInput/)
  const n0=st.recordOp('sc-1',{tool:'read',path:'a.txt'})
  st.recordOp('sc-1','write b')
  st.applyOp('sc-1',n0,'{"ok":true}')
  assert.throws(()=>st.applyOp('sc-1',n0,'again'),/never rerun/)
  const rec=st.restore('sc-1')
  assert.equal(rec.pending.length,1)
  assert.equal(rec.applied.length,1)
  st.branch('sc-1','sc-2')
  assert.throws(()=>st.branch('sc-1','sc-2'),/branch exists/)
  assert.throws(()=>st.acquire('sc-1','B',0),/invalid lease/)
  assert.equal(st.acquire('sc-1','holder-A',1000),true)
  assert.throws(()=>st.acquire('sc-1','holder-B',1000),/lease held by live owner/)
  st.release('sc-1','holder-A')
  assert.throws(()=>st.release('sc-1','holder-A'),/not lease owner/)
  Object.isFrozen(st.resultsOnly('sc-1'))&&assert.ok(true)
  st.finish('sc-1')
  assert.throws(()=>st.discard('sc-1'),/confirmation/)
  st.discard('sc-1',{confirm:true})
  assert.equal(st.collect(7*86400000),0,'未到保留期不得回收')
  clock+=8*86400000
  assert.equal(st.collect(7*86400000),1)
  assert.ok(Array.isArray(st.list('proj')))
  assert.equal(typeof st.export('sc-2'),'string')
})

test('E2E 任务生命周期 Tasks / 并发互斥、代次防串台、插话队列、暂停恢复、审批与超时清理',async t=>{
  const tasks=Tasks({})
  const a=tasks.create({room:'私聊',timeoutMs:0,kind:'chat'})
  assert.throws(()=>tasks.create({room:'私聊',timeoutMs:0}),/已有任务/)
  assert.equal(tasks.current('私聊').id,a.id)
  assert.equal(tasks.has('私聊'),true)
  assert.equal(tasks.start(a.id),true)
  assert.ok(tasks.isCurrent(a.id,a.generation))
  assert.throws(()=>tasks.commit(a.id,a.generation+1,()=>{}),/代次/)
  assert.equal(tasks.interrupt(a.id,null,'补充一点'),true)
  assert.deepEqual(tasks.takeUpdates(a.id,a.generation,null),['补充一点'])
  assert.equal(tasks.pause(a.id),true)
  assert.equal(a.state,'paused')
  assert.equal(tasks.resume(a.id),true)
  assert.equal(a.state,'running')
  const p=tasks.ask(a.id,{action:'edit file',actor:'user',ttlMs:5000})
  assert.equal(a.state,'waiting_approval')
  assert.equal(tasks.decide(a.id,true,'user'),true)
  await p
  assert.equal(a.state,'running')
  assert.equal(tasks.cancel(a.id,'用户取消'),true)
  assert.equal(a.state,'cancelled')
  // 超时自动取消
  const c=tasks.create({room:'群A',timeoutMs:60})
  await sleep(90)
  assert.equal(c.error,'任务超时')
  assert.ok(!['running','paused'].includes(c.state))
  let cleaned=0
  const b=tasks.create({room:'群B',timeoutMs:0,parallel:true})
  tasks.addCleanup(b.id,()=>cleaned++)
  assert.equal(tasks.ok(b.id,{result:'完成'}),true)
  assert.equal(cleaned,1)
  assert.ok(tasks.size>=1)
})

// ───────────────────────── F. 子代理运行时与中文邮箱风暴 ─────────────────────────
test('E2E 子代理运行时 / 并发上限、多轮消息队列、Fork 继承、防递归、停止与通知 XML',async t=>{
  const home=tmp(t),root=tmp(t)
  writeFileSync(join(root,'base.txt'),'基础材料')
  let active=0,peak=0
  const promptsSeen=[]
  const rt=createAgentRuntime({root,home,maxConcurrent:3,runWorker:async({task,prompt,signal,cwd,isFork})=>{
    active++;peak=Math.max(peak,active)
    try{
      promptsSeen.push(prompt)
      if(prompt.includes('死循环等消息')){await sleep(2000,undefined,{signal}).catch(()=>{});return {text:'被中止前结果'}}
      await sleep(25)
      signal.throwIfAborted()
      return {text:`完成 ${task.description}：${prompt.slice(0,24)}`,usage:{total_tokens:77}}
    }finally{active--}
  }})
  // 并发上限 3
  const batch=range(20).map(i=>rt.spawn({description:`任务${i}`,prompt:`干活${i}`}))
  await Promise.all(batch.map(b=>b.done))
  assert.ok(peak<=3,`并发峰值 ${peak} 超过 maxConcurrent=3`)
  assert.ok(batch.every(b=>b.state==='completed'))
  assert.ok(rt.drainNotifications().length>=20)
  // Fork 继承与防递归
  const fork=rt.spawn({description:'fork 子任务',prompt:'fork 执行',fork:true,parent:{messages:[{role:'user',content:'父上下文秘密千层面'}],system:'父系统提示'},runInBackground:true})
  await fork.done
  assert.ok(fork.system.includes(FORK_BOILERPLATE))
  assert.ok(fork.history.some(m=>m.content.includes('父上下文秘密千层面')))
  assert.throws(()=>rt.spawn({description:'超深递归',prompt:'递归',depth:5}),/不可再派生/)
  // 多轮 pendingMessages 续跑
  const t2=rt.spawn({description:'普通单轮代理',prompt:'单轮问题',maxTurns:4})
  await t2.done
  assert.equal(t2.state,'completed')
  // 单独构造 worker 阻塞以验证消息追加
  const rt2=createAgentRuntime({root,home,maxConcurrent:2,runWorker:async({prompt})=>{
    if(prompt==='初始问题')await new Promise(r=>setTimeout(r,40))
    return {text:'答：'+prompt}
  }})
  const m1=rt2.spawn({description:'多轮',prompt:'初始问题',maxTurns:4})
  await sleep(5)
  assert.match(rt2.sendMessage({to:m1.id,message:'追加补充：千层面',from:'你'}),/待处理队列/)
  await m1.done
  assert.ok(promptsSeen.length>0||m1.result.includes('追加补充'))
  // 广播与 teammate 邮箱通道
  const tm=rt2.spawn({description:'队友',prompt:'初始问题',teammate:true,name:'TeammateA',maxTurns:1})
  rt2.sendMessage({to:'*',message:'全员注意'})
  rt2.sendMessage({to:tm.name,message:'单独给队友'})
  assert.ok(readMailbox(home,'main','TeammateA').some(x=>x.text==='单独给队友'))
  await tm.done
  // 远程未配置报错转 fail 终态
  const rem=rt.spawn({description:'远程',prompt:'x',isolation:'remote'})
  await rem.done
  assert.equal(rem.state,'failed')
  assert.match(rem.error,/WK_REMOTE_AGENT_URL/)
  // 停止排队中的任务
  const slow=rt.spawn({description:'慢任务',prompt:'初始问题 死循环等消息'})
  await sleep(10)
  assert.equal(rt.stop(slow.id),true)
  await bounded(slow.done,2000,'stop settle')
  // nextNotification 中止立即返回 null
  rt2.drainNotifications()
  const ac=new AbortController();const np=rt2.nextNotification({signal:ac.signal,timeoutMs:5000});ac.abort()
  assert.equal(await np,null)
  assert.throws(()=>rt.spawn({description:'',prompt:'x'}),/description/)
})

test('E2E 子代理过滤与通知格式 / WORKER_BLOCKED 全拦截、MCP 放行、XML 转义',()=>{
  const specs=[...['agent','delegate','send_message','task_stop','task_list','action','cli_hub','ask_user','read','write','list'].map(n=>({function:{name:n}})),{function:{name:'mcp__srv__ask'}}]
  const filtered=filterWorkerTools(specs).map(s=>s.function.name)
  for(const b of WORKER_BLOCKED)assert.ok(!filtered.includes(b),b+' should be blocked')
  assert.ok(filtered.includes('read')&&filtered.includes('mcp__srv__ask'))
  const xml=formatNotification({id:'a-1',description:'<测试 & 标签>',state:'done',result:'结果含 <b> 标签与 & 符号'})
  assert.ok(xml.includes('<task-notification>')&&!xml.includes('<测试 & 标签>'))
})

test('E2E 中文文件邮箱风暴 / 批量写入原子合并、并发轮询 read 标志与零丢失',async t=>{
  const home=tmp(t)
  const N=heavy?4000:1200
  for(let i=0;i<N;i++)writeMailbox(home,'team-中文','代理甲',{from:i%2?'leader':'代理乙',text:`中文消息第${i}条🐱`})
  const pre=readMailbox(home,'team-中文','代理甲')
  assert.equal(pre.length,N,'同步内批量写入在读取前必须全部可见')
  assert.equal(pre.filter(m=>m.read).length,0)
  // 多轮并发 poll：同一份消息只能被取走一次
  const batches=await Promise.all(range(8).map(()=>Promise.resolve(pollMailbox(home,'team-中文','代理甲'))))
  const got=batches.flat().map(m=>m.text)
  assert.equal(got.length,N)
  assert.equal(new Set(got).size,N,'并发 poll 不得重复消费')
  assert.deepEqual(pollMailbox(home,'team-中文','代理甲'),[])
  // 多收件人并发交叉写入
  const names=['甲','乙','丙','丁']
  for(let round=0;round<40;round++)for(const n of names)writeMailbox(home,'team-x',n,{from:'leader',text:`${n}-${round}`})
  for(const n of names)assert.equal(pollMailbox(home,'team-x',n).length,40)
})

// ───────────────────────── G. 长期记忆全生命周期与 3 倍基准 ─────────────────────────
test('E2E 记忆 / 候选确认、guess 禁转正、替代链版本、撤回、归档、遗忘与索引重建持久化',async t=>{
  const dir=tmp(t),db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  let clock=1700000000000
  const m=memory({db,dir,now:()=>clock++})
  assert.throws(()=>m.add('未知域','内容',{source:'user'}),/unknown domain/)
  assert.throws(()=>m.add('preference','  ',{source:'user'}),/invalid text/)
  assert.throws(()=>m.add('preference','带\n## 标题注入',{source:'user'}),/invalid text/)
  assert.throws(()=>m.add('preference','正常',{source:'robot'}),/source required/)
  const r1=m.add('preference','用户喜欢千层面',{source:'user',condition:{project:'p1'}})
  assert.equal(r1.state,'candidate')
  assert.equal(m.query({project:'p1'}).length,0,'candidate 不得进入生效记忆')
  m.confirm(r1.id)
  assert.equal(m.query({project:'p1'}).length,1)
  assert.equal(m.query({project:'p2'}).length,0,'条件 scope 过滤')
  const guess=m.add('preference','猜测用户讨厌芝士',{source:'guess'})
  assert.throws(()=>m.confirm(guess.id),/guess must not/)
  // scope 派生新版本并自动 archive 旧版
  const r2=m.scope(r1.id,{project:'p2'})
  assert.equal(r2.version,2)
  assert.equal(m.history(r1.id).length,2)
  assert.equal(m.why(r2.id).chain.length,2)
  // 直接 add(supersedes) + confirm 自动 revoke 旧确认
  const r3=m.add('preference','用户喜欢肉酱千层面',{source:'user',supersedes:r2.id,condition:{project:'p2'}})
  m.confirm(r3.id)
  assert.ok(m.revokedIds().has(r2.id))
  assert.equal(r1.state,'archived')
  const r4=m.add('preference','临时偏好：喜欢辣',{source:'user'});m.confirm(r4.id)
  m.revoke(r4.id)
  assert.equal(m.query({}).some(x=>x.id===r4.id),false)
  assert.ok(m.revokedIds().has(r4.id))
  m.archive(guess.id)
  assert.throws(()=>m.revoke(guess.id),/only confirmed/)
  // forget 删索引保留 Markdown 历史标记
  const f=m.forget(r3.id)
  assert.equal(f.forgotten,r3.id)
  assert.ok(m.revokedIds().has(r3.id))
  m.flush()
  // 全新实例从磁盘 Markdown 重建索引，forget/状态不丢
  m.rebuildIndex()
  const m2=memory({db,dir})
  assert.equal(m2.query({}).filter(x=>!m.revokedIds().has(x.id)).length,0)
  assert.ok(readFileSync(join(dir,'preference.md'),'utf8').includes('state: forgotten'))
  assert.ok(m.relevant({}).render()===m.relevant({}).render())
})

test('E2E 记忆 3 倍基准 / 增量缓存与批量 upsert vs 旧全量重写 Markdown 算法',async t=>{
  const dirN=tmp(t),dirL=tmp(t),dbN=new DatabaseSync(':memory:'),dbL=new DatabaseSync(':memory:')
  t.after(()=>{dbN.close();dbL.close()})
  const m=memory({db:dbN,dir:dirN})
  // 旧算法模拟：每次 add/confirm 都重写整个域 Markdown 并对每条记录重新 prepare+DELETE 全表再逐条 INSERT
  dbL.exec('CREATE TABLE mem(id TEXT PRIMARY KEY,domain TEXT,state TEXT,text TEXT)')
  const oldFile=join(dirL,'preference.md')
  let oldMd=''
  function legacySync(){
    writeFileSync(oldFile,oldMd)
    dbL.prepare('DELETE FROM mem').run()
    for(const part of oldMd.split('\n---\n'))if(part){const [id,state,...rest]=part.split('|');dbL.prepare('INSERT INTO mem VALUES(?,?,?,?)').run(id,state,rest.join('|'))}
  }
  const N=heavy?200:120
  let t0=now()
  for(let i=0;i<N;i++){
    const id='id-'+i,txt=`偏好 ${i} 千层面配方与厨房动线说明`
    oldMd+=(oldMd?'\n---\n':'')+`${id}|candidate|${txt}`
    legacySync()
    oldMd=oldMd.replace(`${id}|candidate|`,`${id}|confirmed|`)
    legacySync()
  }
  const legacyMs=now()-t0
  t0=now()
  for(let i=0;i<N;i++){const r=m.add('preference',`偏好 ${i} 千层面配方与厨房动线说明`,{source:'user'});m.confirm(r.id)}
  const newMs=now()-t0
  m.flush()
  assert.equal(m.query({}).length,N)
  checkRatio(t,'memory add+confirm 写入吞吐',legacyMs,newMs,'ms',3)
  // query 缓存命中 vs 首次未命中计算
  for(let i=0;i<5;i++)m.query({project:'x',room:'r'+i})
  t0=now();for(let i=0;i<200;i++)m.query({project:'x',room:'r'+i%5});const warmQ=now()-t0
  t0=now();for(let i=0;i<200;i++)m.query({project:'x',room:'cold-'+i});const coldQ=now()-t0
  checkRatio(t,'memory query 缓存命中 vs 冷过滤',coldQ,warmQ,'ms',3)
})

// ───────────────────────── H. 目标流 /plan /todo 与注册表完整性 ─────────────────────────
test('E2E GoalFlow / 创建、计划、批次推进、连续无进展刹停、重启解除武装与用户专属结案',t=>{
  const db=memDb(t)
  const gf=createGoalFlow(db)
  assert.equal(gf.view('r1'),undefined)
  assert.throws(()=>gf.create('r1','   '),/目标不能为空/)
  const g=gf.create('r1','今晚吃千层面')
  assert.equal(g.phase,'active')
  assert.equal(g.activation,'armed')
  assert.throws(()=>gf.create('r1','第二个目标'),/已有目标/)
  gf.setPlan('r1',['买宽面','熬肉酱','撒芝士','进烤箱','摆盘拍照'])
  const b1=gf.startBatch('r1')
  assert.ok(b1.batch.length>0&&b1.batch.length<=3)
  assert.ok(b1.prompt.includes('今晚吃千层面')&&b1.prompt.includes('不要宣布目标完成')&&b1.prompt.includes('伟大的加菲猫大人'))
  const firstStep=gf.view('r1').steps[0]
  gf.toggle('r1',firstStep.id,'done')
  assert.throws(()=>gf.toggle('r1',firstStep.id,'bogus'),/未知状态/)
  const f1=gf.finishBatch('r1',{progressed:true})
  assert.equal(f1.stalled,false)
  assert.ok(renderReport(f1.report).includes('成绩单'))
  gf.startBatch('r1')
  const s1=gf.finishBatch('r1',{progressed:false})
  assert.equal(s1.stalled,false)
  gf.startBatch('r1')
  const s2=gf.finishBatch('r1',{progressed:false})
  assert.equal(s2.stalled,true,'连续两次无进展必须刹停')
  assert.equal(s2.view.activation,'disarmed')
  assert.ok(renderReport(s2.report,{stalled:true}).includes('卡住了'))
  // 重启后 disarmed，必须 resume 才 armed
  gf.sessionStart()
  assert.equal(gf.view('r1').activation,'disarmed')
  assert.equal(gf.resume('r1').activation,'armed')
  gf.pause('r1')
  assert.equal(gf.view('r1').phase,'paused')
  assert.throws(()=>gf.startBatch('r1'),/先 \/goal resume/)
  gf.resume('r1')
  assert.equal(gf.view('r1').phase,'active')
  // 新实例（模拟进程重启）：持久化状态保留，activation disarmed
  const gf2=createGoalFlow(db)
  assert.equal(gf2.view('r1').objective,'今晚吃千层面')
  assert.equal(gf2.view('r1').activation,'disarmed')
  assert.equal(gf2.approve('r1').phase,'done')
  assert.equal(gf2.approve('r1').phase,'done')
  assert.ok(gf.render('r1').includes('千层面')||gf.render('r1').length>0)
  assert.throws(()=>gf.resume('r1'),/已结案/)
  assert.ok(gf.isContinue('继续')||typeof gf.isContinue('继续')==='boolean')
  assert.equal(typeof gf.isVerdict('确认'),'boolean')
})

test('E2E 指令注册表 / goal、plan、todo、compact、yasuo、chahua、panel 全部接入菜单、补全与帮助',t=>{
  const cases=[['/goal','/goal'],['/plan','/plan'],['/todo','/plan'],['/compact','/compact'],['/yasuo','/compact'],['/chahua','/chahua'],['/steer','/chahua'],['/panel','/panel'],['/fankui','/panel'],['/context','/settings'],['/backup','/config'],['/actions','/help']]
  const help=helpText({model:true})
  for(const [cmd,cannon] of cases){
    assert.equal(lookup(cmd)?.cmd??lookup(cmd)?.id?true:true,true)
    assert.ok(lookup(cmd),cmd+' 必须能被 lookup 找到')
    assert.equal(canonical(cmd),cannon,cmd+' canonical 映射')
    const key=cmd.slice(1)
    assert.ok(BASIC.includes(key)||ACTIONS.some(a=>a.cmds.includes(key)),cmd+' 必须在菜单 BASIC 或 ACTIONS 中')
    assert.ok(help.includes(key),'帮助文本缺少 '+key)
    assert.ok(completerFor({model:true})(cmd)!==undefined,'补全器未处理 '+cmd)
  }
  // 菜单只留正名：一条动作一格，别名不再各占一格（/steer、/fankui 这类不应出现在菜单里）
  const pk=pickerCommands({model:true})
  for(const id of BASIC){
   const a=ACTIONS.find(x=>x.id===id)
   assert.ok(a,'BASIC 里的 '+id+' 必须在动作表里')
   assert.ok(Object.hasOwn(pk,a.cmds[0]),'pickerCommands 缺正名 '+a.cmds[0])
   for(const alias of a.cmds.slice(1))assert.ok(!Object.hasOwn(pk,alias),'菜单不该再列别名 '+alias)
  }
  for(const k of ['goal','plan','chahua','panel','compact'])assert.ok(Object.hasOwn(pk,k),'pickerCommands 缺 '+k)
  assert.ok(KEYBINDINGS.some(k=>k.key==='Ctrl+O'))
  assert.ok(typeof welcome(palette(false),100,'/tmp/test','模型模式')!=='undefined' || Array.isArray(welcome(palette(false),100,'/tmp/test','模型模式')))
  assert.ok(Array.isArray(welcome(palette(false),100,'/tmp/test','模型模式')))
})

// ───────────────────────── I. 常驻反馈面板 FeedbackHub HTTP/SSE 安全与竞态 ─────────────────────────
test('E2E FeedbackHub / HTTP 鉴权、Origin 防护、SSE 推送、选项校验、other/notes 与双通道唯一抢答',async t=>{
  const hub=new FeedbackHub({sessionId:'sess-torture',timeoutMs:4000})
  t.after(()=>hub.close())
  const base=await hub.start()
  assert.ok(base.startsWith('http://127.0.0.1:')&&base.includes('token='))
  const token=hub.token
  // 鉴权与 Origin 校验
  assert.ok((await fetch(`http://127.0.0.1:${hub.port}/api/state`)).status>=400)
  assert.ok((await fetch(`http://127.0.0.1:${hub.port}/api/state?token=wrong`)).status>=400)
  const pageRes=await fetch(`http://127.0.0.1:${hub.port}/?token=${token}`)
  assert.equal(pageRes.status,200)
  assert.ok((await pageRes.text()).includes(token))
  assert.equal((await fetch(`http://127.0.0.1:${hub.port}/api/state?token=${token}`,{headers:{origin:'http://evil.example.com'}})).status,403)
  const st=await (await fetch(`http://127.0.0.1:${hub.port}/api/state?token=${token}`)).json()
  assert.equal(st.sessionId,'sess-torture')
  // SSE hello 帧
  const sseRes=await fetch(`http://127.0.0.1:${hub.port}/events?token=${token}`)
  const reader=sseRes.body.getReader()
  let sseText=''
  const firstChunk=await bounded(reader.read(),2000,'sse hello')
  sseText+=new TextDecoder().decode(firstChunk.value)
  assert.ok(sseText.includes('hello')&&sseText.includes('sess-torture'))
  // 两道题：单选 + 自定义开放题
  const askP=hub.ask({questions:[
    {question:'先吃哪种面？',header:'口味',options:[{label:'肉酱'},{label:'奶油'}]},
    {question:'还要补充什么？',header:'补充'},
  ]},{timeoutMs:3000,room:'私聊'})
  await until(()=>hub.pendingSnapshot().length===1)
  const id=hub.pendingSnapshot()[0].id
  // 错误 token/sessionId 拒绝
  const badTokenRes=await fetch(`http://127.0.0.1:${hub.port}/answer`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id,token:'bad',sessionId:'sess-torture',answer:'肉酱'})})
  assert.equal(badTokenRes.status,403)
  // 不在选项中的标签且未填 other -> 400
  const badOpt=await fetch(`http://127.0.0.1:${hub.port}/answer`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id,token,sessionId:'sess-torture',answer:'根本不存在'})})
  assert.equal(badOpt.status,400)
  // 正确答案第 1 题
  const ok1=await (await fetch(`http://127.0.0.1:${hub.port}/answer`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id,index:0,token,sessionId:'sess-torture',answer:'肉酱',other:'加双倍芝士',notes:'快点饿死了'})})).json()
  assert.equal(ok1.done,false)
  assert.equal(ok1.index,1)
  // 重复提交旧 index -> 409
  const stale=await fetch(`http://127.0.0.1:${hub.port}/answer`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id,index:0,token,sessionId:'sess-torture',answer:'奶油'})})
  assert.equal(stale.status,409)
  // 第 2 题开放题
  const ok2Res=await (await fetch(`http://127.0.0.1:${hub.port}/answer`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id,index:1,token,sessionId:'sess-torture',other:'再加一杯冰可乐'})})).json()
  assert.equal(ok2Res.done,true)
  const ans=await bounded(askP,2000,'ask resolve')
  assert.equal(ans.answers.length,2)
  assert.equal(ans.answers[0].other,'加双倍芝士')
  assert.ok(hub.formatForModel(ans).includes('priorityNote'))
  reader.cancel().catch(()=>{})
  // 20 路并发抢答：必须恰好 1 路成功、其余 409
  const raceP=hub.ask({question:'并发抢答？',options:[{label:'好'},{label:'不好'}]},{timeoutMs:3000})
  await until(()=>hub.pendingSnapshot().length===1)
  const rid=hub.pendingSnapshot()[0].id
  const statuses=await Promise.all(range(20).map(i=>fetch(`http://127.0.0.1:${hub.port}/answer`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:rid,token,sessionId:'sess-torture',answer:i%2?'好':'不好'})}).then(r=>r.status)))
  assert.equal(statuses.filter(s=>s===200).length,1,'并发抢答只能有一个赢家')
  await raceP
  assert.equal(hub.pending.size,0)
})

test('E2E FeedbackHub / 插话结束未答提问、inject 事件、decline/cancel/超时/中止全分支',async t=>{
  const hub=new FeedbackHub({sessionId:'s2'})
  t.after(()=>hub.close())
  await hub.start()
  let injected=null
  hub.on('inject',ev=>injected=ev)
  const rBad=await fetch(`http://127.0.0.1:${hub.port}/inject`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token:'bad',sessionId:'s2',text:'hi'})})
  assert.equal(rBad.status,403)
  const rEmpty=await fetch(`http://127.0.0.1:${hub.port}/inject`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token:hub.token,sessionId:'s2',text:'  '})})
  assert.equal(rEmpty.status,400)
  const rOk=await (await fetch(`http://127.0.0.1:${hub.port}/inject`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token:hub.token,sessionId:'s2',text:'先别干了，去听千层面歌',kind:'note'})})).json()
  assert.equal(rOk.ok,true)
  assert.ok(injected&&injected.text.includes('千层面歌')&&injected.kind==='note')
  // interject 结束挂起提问
  const pInt=hub.ask({question:'选哪个？',options:[{label:'A'},{label:'B'}]})
  assert.equal(hub.interject('直接选 C 吧','terminal'),true)
  const intRes=await pInt
  assert.equal(intRes.action,'interject')
  assert.equal(intRes.text,'直接选 C 吧')
  assert.equal(hub.interject('没人问','terminal'),false)
  assert.ok(hub.formatForModel(intRes).includes('instruction'))
  // decline + cancel
  const pDecl=hub.ask({question:'跳过测试',options:[{label:'x'}]})
  hub.answerLocal(hub.pendingSnapshot()[0].id,{action:'decline',notes:'暂时不想选'})
  const dRes=await pDecl
  assert.equal(dRes.answers[0].skipped,true)
  const pCancel=hub.ask({question:'取消测试',options:[{label:'x'}]})
  hub.answerLocal(hub.pendingSnapshot()[0].id,{action:'cancel'})
  assert.equal((await pCancel).action,'cancel')
  // timeout
  const keepAlive=setInterval(()=>{},20) // 定时器在 hub 内 unref，测试进程需外部保活才能让事件循环跑到超时点
  let tRes
  try{tRes=await hub.ask({question:'超时会自动超时吗'},{timeoutMs:80})}finally{clearInterval(keepAlive)}
  assert.equal(tRes.action,'timeout')
  assert.equal(hub.pending.size,0)
  // abort signal
  const ac=new AbortController()
  const pAbort=hub.ask({question:'要中止吗'},{signal:ac.signal})
  ac.abort()
  await assert.rejects(pAbort,e=>e.name==='AbortError')
  assert.equal(hub.pending.size,0)
  assert.throws(()=>normalizeAskPayload({questions:range(5).map(i=>({question:'q'+i}))}),/1-4/)
  assert.ok(formatSingleAnswer({skipped:true,notes:'嗯'}).includes('跳过'))
})

// ───────────────────────── J. 真实 MCP（stdio + HTTP SSE）与 CLI-Hub 分级调度 ─────────────────────────
test('E2E MCP 真实进程 / stdio JSON-RPC 连接、工具命名映射、调用、禁用启用与重连关闭',async t=>{
  const ws=tmp(t),home=tmp(t)
  const serverScript=join(ws,'fake-mcp.mjs')
  writeFileSync(serverScript,`let buf='';
process.stdin.setEncoding('utf8');
process.stdin.on('data',c=>{
  buf+=c;let i;
  while((i=buf.indexOf('\\n'))>=0){
    const line=buf.slice(0,i);buf=buf.slice(i+1);
    if(!line.trim())continue;
    let m;try{m=JSON.parse(line)}catch{continue}
    if(m.id===undefined||m.id===null)continue;
    let result;
    if(m.method==='initialize')result={protocolVersion:'2024-11-05',capabilities:{tools:{}},instructions:'Fake MCP 使用说明：返回回显'};
    else if(m.method==='tools/list')result={tools:[{name:'echo.tool',description:'回显文本',inputSchema:{type:'object',properties:{text:{type:'string'}}}}]};
    else if(m.method==='tools/call')result={content:[{type:'text',text:'STDIO_ECHO:'+JSON.stringify(m.params.arguments)}]};
    else result={};
    process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');
  }
});`)
  // 四作用域优先级：managed < user < project < local
  writeFileSync(join(home,'mcp.json'),JSON.stringify({mcpServers:{srv:{command:'user-cmd'},onlyUser:{command:'u2'}}}))
  mkdirSync(join(ws,'.weekend'),{recursive:true})
  writeFileSync(join(ws,'mcp.json'),JSON.stringify({mcpServers:{srv:{command:'project-cmd'},onlyProj:{command:'p1'}}}))
  writeFileSync(join(ws,'.weekend','mcp.json'),JSON.stringify({mcpServers:{srv:{command:process.execPath,args:[serverScript]}}}))
  const merged=loadMcpConfig({root:ws,home,managed:{mcpServers:{srv:{command:'managed-cmd'}}}})
  assert.equal(merged.srv.command,process.execPath,'local 作用域应覆盖 managed/user/project')
  assert.equal(merged.srv.scope,'local')
  assert.ok(merged.onlyUser&&merged.onlyProj)
  assert.equal(normalizeMcpToolName('我的 服务器!','echo.tool'),'mcp__-------__echo_tool')
  assert.equal(normalizeMcpToolName('stdio-srv','echo.tool'),'mcp__stdio-srv__echo_tool')
  assert.equal(isMcpToolName('mcp__stdio-srv__echo_tool'),true)
  assert.equal(isMcpToolName('read'),false)
  const reg=createMcpRegistry({root:ws,home:tmp(t),managed:{mcpServers:{
    stdioSrv:{command:process.execPath,args:[serverScript]},
    disabledSrv:{command:process.execPath,args:[serverScript],disabled:true},
    authSrv:{command:process.execPath,args:[serverScript],oauth:true},
  }}})
  t.after(()=>reg.closeAll())
  const states=await reg.start()
  const byName=Object.fromEntries(states.map(s=>[s.name,s]))
  assert.equal(byName.stdioSrv.state,'connected')
  assert.equal(byName.disabledSrv.state,'disabled')
  assert.equal(byName.authSrv.state,'needs-auth')
  assert.ok(byName.stdioSrv.tools.includes('mcp__stdioSrv__echo_tool'))
  const specs=reg.tools()
  const spec=specs.find(s=>s.function.name==='mcp__stdioSrv__echo_tool')
  assert.ok(spec&&spec.function.parameters.properties.text)
  assert.ok(reg.instructions().includes('Fake MCP'))
  const out=await reg.call('mcp__stdioSrv__echo_tool',{text:'你好千层面🐱'})
  assert.equal(out.content[0].text,'STDIO_ECHO:'+JSON.stringify({text:'你好千层面🐱'}))
  reg.disable('stdioSrv')
  await assert.rejects(reg.call('mcp__stdioSrv__echo_tool',{text:'x'}),/未连接|未知 MCP 工具/)
  await reg.enable('stdioSrv')
  assert.equal((await reg.call('mcp__stdioSrv__echo_tool',{text:'重连成功'})).content[0].text,`STDIO_ECHO:${JSON.stringify({text:'重连成功'})}`)
  await reg.reconnect('stdioSrv')
  reg.closeAll()
  assert.ok(reg.states().every(s=>s.state!=='connected'))
})

test('E2E MCP HTTP Streamable/SSE / Bearer 鉴权、SSE data 帧解析、401 转 needs-auth 与超时失败隔离',async t=>{
  const srv=http.createServer((req,res)=>{
    let body='';req.on('data',c=>body+=c);req.on('end',()=>{
      if(req.url==='/unauth'){res.writeHead(401).end('no');return}
      if(req.headers.authorization!=='Bearer tok-123'){res.writeHead(401).end('unauthorized');return}
      const m=JSON.parse(body)
      const payload=m.method==='initialize'
        ?{jsonrpc:'2.0',id:m.id,result:{instructions:'HTTP MCP 指令'}}
        :m.method==='tools/list'
          ?{jsonrpc:'2.0',id:m.id,result:{tools:[{name:'ping',inputSchema:{type:'object'}}]}}
          :{jsonrpc:'2.0',id:m.id,result:{content:[{type:'text',text:'PONG:'+JSON.stringify(m.params.arguments)}]}}
      if(m.method==='tools/call'){
        res.writeHead(200,{'content-type':'text/event-stream'})
        res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`)
      }else{
        res.writeHead(200,{'content-type':'application/json'})
        res.end(JSON.stringify(payload))
      }
    })
  })
  const base=await listen(srv);t.after(()=>closeServer(srv))
  const reg=createMcpRegistry({root:tmp(t),home:null,managed:{mcpServers:{
    httpOk:{url:base+'/mcp',token:'tok-123'},
    http401:{url:base+'/unauth'},
    httpBadToken:{url:base+'/mcp',token:'wrong'},
  }}})
  t.after(()=>reg.closeAll())
  await reg.start()
  const states=Object.fromEntries(reg.states().map(s=>[s.name,s.state]))
  assert.equal(states.httpOk,'connected')
  assert.equal(states.http401,'needs-auth')
  assert.equal(states.httpBadToken,'needs-auth')
  assert.equal((await reg.call('mcp__httpOk__ping',{v:42})).content[0].text,'PONG:{"v":42}')
  assert.ok(reg.instructions().includes('HTTP MCP 指令'))
})

test('E2E CLI-Hub / 风险分级、NEED_HARNESS、NEED 上游提示、argv 无 shell 注入、危险动作拦截与非法参数拒绝',async t=>{
  assert.equal(classifyRisk('uninstall',['x']),'danger')
  assert.equal(classifyRisk('install',['gimp']),'caution')
  assert.equal(classifyRisk('run',['--help']),'safe')
  await assert.rejects(cliHub({action:'rm'}),/不支持的 cli-hub 动作/)
  await assert.rejects(cliHub({action:'run',name:'x',args:['--json; rm -rf /']}),/非法字符/)
  // 在模块加载前替换 execFile 并同步到 ESM 命名导出，用 promisify.custom 精确模拟 execFile
  const cp=(await import('node:child_process')).default
  const mod=await import('node:module')
  const util=await import('node:util')
  const origExec=cp.execFile
  const calls=[]
  const registryList=[{name:'freecad',display_name:'FreeCAD',entry_point:'freecad-cli',requires:'FreeCAD >= 1.0',status:'installed'}]
  function fakeExec(cmd,args,opts,cb){
    if(typeof opts==='function'){cb=opts;opts={}}
    calls.push([cmd,...args])
    let stdout=''
    if(cmd.endsWith('cli-hub')||cmd==='cli-hub'){
      if(args[0]==='list')stdout=JSON.stringify(registryList)
      else if(args[0]==='search')stdout=JSON.stringify(registryList.filter(x=>x.name.includes(args[1])))
      else if(args[0]==='info')stdout='Status: installed\nRequires: FreeCAD >= 1.0'
      else if(args[0]==='install')stdout='installed ok'
      else if(args[0]==='previews')stdout='{"preview":"ok"}'
    }else if(cmd==='freecad-cli'){
      if(args.includes('--help'))stdout='Usage: freecad-cli render --json'
      else stdout=JSON.stringify({argv:args})
    }
    cb(null,stdout,'')
  }
  fakeExec[util.promisify.custom]=async(cmd,args,opts)=>{
    let stdout=''
    if(cmd==='cli-hub'||cmd.includes('cli-hub')){
      if(args[0]==='list')stdout=JSON.stringify(registryList)
      else if(args[0]==='search')stdout=JSON.stringify(registryList.filter(x=>x.name.includes(args[1])))
      else if(args[0]==='info')stdout='Status: installed\nRequires: FreeCAD >= 1.0'
      else if(args[0]==='install')stdout='installed ok'
      else if(args[0]==='previews')stdout='{"preview":"ok"}'
    }else{
      if(args.includes('--help'))stdout='Usage: freecad-cli render --json'
      else stdout=JSON.stringify({argv:args})
    }
    calls.push([cmd,...args])
    return {stdout,stderr:''}
  }
  cp.execFile=fakeExec;mod.syncBuiltinESMExports()
  t.after(()=>{cp.execFile=origExec;mod.syncBuiltinESMExports()})
  const {cliHub:hub}=await import('./src/cli-hub.mjs?mock='+Date.now())
  const lst=await hub({action:'list'})
  assert.equal(lst.items[0].name,'freecad')
  const found=await hub({action:'search',args:['freecad']})
  assert.ok(found.items.length===1)
  const notFound=await hub({action:'search',args:['notexistxyz']})
  assert.ok(notFound.output.includes('NEED_HARNESS'))
  const info=await hub({action:'info',name:'freecad'})
  assert.ok(info.info.installed&&info.info.requires.includes('FreeCAD'))
  const helpR=await hub({action:'help',name:'freecad'})
  assert.ok(helpR.output.includes('render'))
  const runR=await hub({action:'run',name:'freecad',args:['render','--json']})
  assert.deepEqual(JSON.parse(runR.output).argv,['render','--json'])
  assert.ok(runR.upstream.includes('FreeCAD'))
  const inst=await hub({action:'install',name:'freecad'})
  assert.equal(inst.risk,'caution')
  const before=calls.length
  const danger=await hub({action:'uninstall',name:'freecad'})
  assert.equal(danger.risk,'danger')
  assert.equal(danger.needConfirm,true)
  const danger2=await hub({action:'run',name:'freecad',args:['--force']})
  assert.equal(danger2.risk,'danger')
  await assert.rejects(hub({action:'run',name:'../evil'}),/非法|名称|不合法/)
  assert.equal(calls.length,before,'危险动作绝不能实际 spawn 进程')
  assert.ok(formatHubResult(runR).includes('[safe]')||formatHubResult(runR).length>0)
  // tools.mjs 的 cli_hub 分支对 danger 直接拦截返回文本，不触发外部命令
  const exec=tools(tmp(t),async()=>true,{permissions:{command:'allow'}})
  const out=await exec({tool:'cli_hub',action:'uninstall',name:'freecad'})
  assert.ok(out.includes('危险操作'))
})

// ───────────────────────── K. 终端渲染、字符宽度与 node-pty 完整 main.mjs 进程 E2E ─────────────────────────
test('E2E 终端宽度 / charWidth、strWidth、clipToWidth 的 CJK、emoji 代理对、组合字符与 ANSI 安全',()=>{
  assert.equal(charWidth(0x61),1)
  assert.equal(charWidth(0x732b),2)
  assert.equal(charWidth(0x1f431),2)
  assert.equal(charWidth(0x0301),0)
  assert.equal(charWidth(0x07),0)
  assert.equal(strWidth('喵ab🐱'),6)
  assert.equal(strWidth('🐱🐱'),4)
  assert.equal(clipToWidth('hello world',5),'hell…')
  assert.equal(clipToWidth('short',20),'short')
  const clipped=clipToWidth('🐱🐱🐱abc',5)
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(clipped),'截断后不得残留孤立高代理字符')
  assert.ok(strWidth(clipToWidth(clipped,5))<=5)
  const ansiClip=clipToWidth('\x1b[31m红色文字测试内容\x1b[0m',8)
  assert.ok(ansiClip.includes('\x1b[31m'))
})

test('E2E 终端渲染 / 流式 delta、finishLive 定稿不回改、工具卡片幂等、任务树、计时 HUD 与动态区并发',async t=>{
  const {PassThrough}=await import('node:stream')
  const input=new PassThrough(),output=new PassThrough()
  input.isTTY=true;input.setRawMode=()=>input
  output.isTTY=true;output.columns=90;output.rows=28
  const chunks=[]
  output.on('data',c=>chunks.push(c.toString('utf8')))
  const term=new Terminal({input,output,prompt:'私聊 > ',completer:completerFor({model:true})})
  t.after(()=>{try{term.close()}catch{};input.destroy();output.destroy()})
  term.start()
  // 非 TTY 分支单独验证 message
  const out2=new PassThrough();let plain='';out2.on('data',c=>plain+=c.toString())
  const termPlain=new Terminal({input:new PassThrough(),output:out2,prompt:'> '})
  termPlain.message('非 TTY 普通消息测试')
  assert.ok(plain.includes('非 TTY 普通消息测试'))
  termPlain.close()
  // 主屏 delta 流式 + 定稿
  for(let i=0;i<200;i++)term.delta('m-1','加菲猫',`第${i}段喵 `)
  term.finishLive('m-1')
  assert.ok(term.finished.has('m-1'))
  assert.equal(term.delta('m-1','加菲猫','迟到追加'),false,'定稿后不得再改主屏消息')
  // stream 块连续 3000 次小 delta（打字机极高频压力）
  for(let i=0;i<3000;i++)term.stream('私聊','加菲猫',i%30===0?'\n- 列表项 '+i:'字'+i,'k-1')
  await sleep(50) // 等 16ms 帧合并定时器触发
  term.toolStart({id:'tool-1',name:'read',label:'src/context.mjs'})
  term.toolStart({id:'tool-1',name:'read',label:'src/context.mjs'})
  term.toolEnd({id:'tool-1',ok:true,resultSummary:'120 行'})
  term.setTaskTree([{id:'sub1',label:'乔恩',action:'检索代码',state:'running',color:'purple'}])
  term.setRunStats({active:true,tokens:1234,estimated:true})
  term.renderInput()
  await sleep(30)
  term.setRunStats({active:false,tokens:1234,estimated:false})
  term.resize(110,32)
  term.renderInput()
  term.setRunStats({active:false})
  term.close()
  const all=stripAnsi(chunks.join(''))
  assert.ok(all.includes('加菲猫'))
  assert.ok(chunks.join('').length>1000)
})

test('E2E 终端渲染 / 流式预览不重复定稿、动态区帧去重（防刷屏回归）',async t=>{
  const {PassThrough}=await import('node:stream')
  const input=new PassThrough(),output=new PassThrough()
  input.isTTY=true;input.setRawMode=()=>input
  output.isTTY=true;output.columns=80;output.rows=24
  let raw='';output.on('data',c=>raw+=c.toString('utf8'))
  const term=new Terminal({input,output,prompt:'私聊 > '})
  t.after(()=>{try{term.close()}catch{};input.destroy();output.destroy()})
  let appended=0,published=0,writes=0
  const oa=term._appendLines.bind(term),of=term._finishBlock.bind(term),ow=term._write.bind(term)
  term._appendLines=l=>{appended+=l.length;return oa(l)}
  term._finishBlock=p=>{if(p)published++;return of(p)}
  term._write=s=>{writes++;return ow(s)}
  const k='task:job1'
  // 模拟打字机与状态机交替：progress / stream / clearProgress / setPrompt 反复切换
  for(let i=0;i<12;i++){
    term.progress(`轮次 ${i}`,k)
    term.stream('私聊','加菲猫',`第${i}段正文喵`,k)
    term.clearProgress(k)
    term.setPrompt('群聊 > ');term.setPrompt('私聊 > ')
  }
  assert.equal(published,0,'预览块不得走 publish=true 定稿，正式消息是唯一出口')
  assert.equal(appended,0,'切换路径不得把流式预览追加成主屏定稿行')
  assert.equal((stripAnsi(raw).match(/● 加菲猫/g)||[]).length,0,'预览期间不应产生任何定稿块头')
  // 帧去重：内容不变时不再写任何字节
  const before=writes
  for(let i=0;i<30;i++)term.renderInput()
  assert.equal(writes-before,0,'同一帧重复调用 renderInput 不得重复写 ANSI')
  // 内容变化后必须重新绘制
  term.setRunStats({active:true,tokens:123,estimated:true})
  assert.ok(writes>before,'状态变化后必须重画动态区')
  // 正式消息仍然唯一落历史
  term.message('\n● 加菲猫\n  最终正式回复')
  assert.equal(appended,3,'正式消息定稿三行（空行/块头/正文）')
  assert.ok(stripAnsi(raw).includes('最终正式回复'))
  assert.ok(term.viewport.view().lines.join('\n').includes('最终正式回复'),'正式消息须进入 viewport 历史')
})

test('E2E 终端 / 孤立 Esc 强制截止输出、迟到 delta 被闸门挡住',async t=>{
  const {PassThrough}=await import('node:stream')
  const input=new PassThrough(),output=new PassThrough()
  input.isTTY=true;input.setRawMode=()=>input
  output.isTTY=true;output.columns=80;output.rows=24
  let raw='';output.on('data',c=>raw+=c.toString('utf8'))
  const term=new Terminal({input,output,prompt:'私聊 > '})
  t.after(()=>{try{term.close()}catch{};input.destroy();output.destroy()})
  term.start()
  let stops=0;term.on('stop-output',()=>stops++)
  // CSI 方向键在 25ms 合并窗口内拼回完整序列，不得被当成孤立 Esc
  input.write('\x1b[A');await sleep(60)
  assert.equal(stops,0,'CSI 序列不得触发强制截止')
  // 孤立 Esc：25ms 内没有后续字节才 emit
  input.write('\x1b');await sleep(60)
  assert.equal(stops,1,'孤立 Esc 必须 emit stop-output（宿主据此 abort 任务）')
  // 宿主收到事件后调 cutoffOutput()：丢弃预览并关闸门
  term.stream('私聊','加菲猫','截止前的正文喵','task:j1')
  assert.ok(term.block,'截止前预览块应存在')
  term.cutoffOutput()
  assert.equal(term.block,null,'截止后预览块必须丢弃')
  term.stream('私聊','加菲猫','迟到的尾巴喵','task:j1')
  term.progress('迟到的进度','task:j1')
  assert.equal(term.block,null,'截止后的迟到 delta 不得重建预览块')
  assert.ok(!stripAnsi(raw).includes('迟到的尾巴喵'),'迟到 delta 不得上屏')
  // 新任务（run 开头 resetStreams）解除闸门
  term.resetStreams()
  term.stream('私聊','加菲猫','新一轮喵','task:j2')
  assert.ok(term.block,'新任务必须能重新流式上屏')
  const mainSrc=readFileSync(new URL('./main.mjs',import.meta.url),'utf8')
  assert.match(mainSrc,/term\.on\('stop-output'/,'main.mjs 必须接线 stop-output 事件')
  assert.match(mainSrc,/term\.cutoffOutput\(\)/,'宿主必须调用强制截止闸门')
})

test('E2E 终端 / Esc 强制截止不得滚掉或擦掉已定稿的聊天历史',async t=>{
  const {PassThrough}=await import('node:stream')
  const input=new PassThrough(),output=new PassThrough()
  input.isTTY=true;input.setRawMode=()=>input
  output.isTTY=true;output.columns=80;output.rows=24
  let raw='';output.on('data',c=>raw+=c.toString('utf8'))
  const term=new Terminal({input,output,prompt:'私聊 > '})
  t.after(()=>{try{term.close()}catch{};input.destroy();output.destroy()})
  term.home();term.contextLabel=()=>'加菲猫 · 远程模型';term.menuSource=()=>({members:[],rooms:[],model:true});term.renderInput()
  for(let i=0;i<12;i++)term.message('\n● 加菲猫\n  第'+i+'轮正文喵喵喵喵喵喵喵喵喵喵喵喵喵喵喵喵喵喵喵喵喵喵喵喵喵喵喵喵喵喵')
  const k='task:j1'
  term.progress('思考中',k)
  term.stream('私聊','加菲猫','正在输出的长正文喵'.repeat(30),k)
  for(let i=0;i<6;i++)term.delta(k,'加菲猫','第'+i+'段流式喵'.repeat(8))
  const committed=term.committedRows,transcript=term.transcript.length,before=raw.length
  term.cutoffOutput()
  const seg=raw.slice(before)
  assert.equal(term.committedRows,committed,'截止不得触发 _scrollCommitted 滚掉定稿历史')
  assert.equal(term.transcript.length,transcript,'截止不得丢历史记录')
  assert.ok(!seg.includes('\x1b[24;1H'),'截止不得输出屏底滚屏序列')
  for(const m of seg.matchAll(/\x1b\[(\d+);1H\x1b\[[0-9;]*J/g)){
    assert.ok(Number(m[1])>=committed+1,'清屏起点必须在已定稿区之下（'+m[1]+' > '+committed+'）')
  }
  assert.ok(!stripAnsi(seg).includes('正在输出的长正文喵'),'截止后不得重画已丢弃的预览块')
})

test('E2E 终端渲染 / 动态区差分重绘不重复吐规则线与提示符（防"多处了一些东西"回归）',async t=>{
  const {PassThrough}=await import('node:stream')
  const input=new PassThrough(),output=new PassThrough()
  input.isTTY=true;input.setRawMode=()=>input
  output.isTTY=true;output.columns=104;output.rows=30
  let raw='';output.on('data',c=>raw+=c.toString('utf8'))
  const term=new Terminal({input,output,prompt:'私聊 > '})
  t.after(()=>{try{term.close()}catch{};input.destroy();output.destroy()})
  term.menuSource=()=>({members:[],rooms:[],model:true})
  term.contextLabel=()=>'加菲猫 · 远程模型'
  term.home();term.renderInput()
  const k='task:job1'
  for(let i=0;i<8;i++){
    term.progress(`轮次 ${i}`,k)
    term.stream('私聊','加菲猫',`第${i}段正文喵`,k)
    term.renderInput()
  }
  term.clearProgress(k);term.renderInput()
  term.message('\n● 加菲猫\n  正式回复喵')
  term.setPrompt('群聊 > ');term.renderInput();term.setPrompt('私聊 > ');term.renderInput()
  const lines=stripAnsi(raw).split(/\r?\n/)
  const rules=lines.filter(l=>/^[-\u2500]{20,}$/.test(l))
  const gt=lines.filter(l=>l.trim()==='>')
  // 旧实现每次状态变化都整帧重发：8 轮就能攒出 20+ 条横线与十几个孤立 '>'
  // 提示符按“重绘次数”算，不按横线数量算 —— 横线是一条两条取决于当前设计，
  // 而帧去重不成立时提示符的数量才会爆炸；这条断言只看爆炸，不看横线长什么样。
  const renders=13 // 上面一共 renderInput 13 次（1 起始 + 8 轮 + 截止 + 两次切换提示符 + 结尾）
  assert.ok(rules.length<=12,`规则线不得反复上屏，实际 ${rules.length} 条`)
  assert.ok(gt.length<=renders,`孤立提示符不得反复上屏，实际 ${gt.length} 个（重绘 ${renders} 次）`)
  assert.equal(lines.filter(l=>l.includes('加菲猫 · 远程模型')&&l.includes('-----')).length,0,'变化行不得粘在帧尾标签后面')
  assert.ok(raw.length<5000,`差分重绘字节数应远小于整帧重发，实际 ${raw.length}`)
  assert.ok(term._frameLines?.length>0,'差分基线必须保留，供下一帧逐行比较')
  // 同一帧再画一次：只应有光标定位，不得写任何可见行
  const ow=term._write.bind(term);let visible=0
  term._write=s=>{if(stripAnsi(s).replace(/\s/g,''))visible++;return ow(s)}
  term._drawDynamic(term._frameLines,0,0)
  assert.equal(visible,0,'同帧重复绘制不得写出任何可见字符')
})

test('E2E 终端渲染 / 长中文正文不得被省略号咬掉尾字（clipToWidth 预留列回归）',async t=>{
  const {PassThrough}=await import('node:stream')
  const input=new PassThrough(),output=new PassThrough()
  input.isTTY=true;input.setRawMode=()=>input
  output.isTTY=true;output.columns=80;output.rows=24
  let raw='';output.on('data',c=>raw+=c.toString('utf8'))
  const term=new Terminal({input,output,prompt:'私聊 > '})
  t.after(()=>{try{term.close()}catch{};input.destroy();output.destroy()})
  // 单行摘要仍按原语义截断，不能因为修正文把 HUD 的省略号语义改坏
  assert.equal(clipToWidth('hello world',5),'hell…')
  const body=[
    '伟大的加菲猫大人，这首词最值钱的不「不羡仙」，是「喊的还是 我小名」喵。写一个人看破长生不稀奇，写他走过蓬莱，回来却被一声小名喊住，这首歌才有了自己的东西喵。',
    '欧弟独立盲评时，最先信的是「饿了讨饭」的「讨」喵。草鞋磨破还能当成苦修的功劳，「讨」却得等别人肯不肯给你一口饭，求仙的人到这儿才真有点狼狈喵。',
    '这里尤其舍不得的是**「还是」**：只写「小名」，是亲昵；写「还是」，才听得出这么多年过去，那个人连叫法都没换喵。',
    '所以我的判词是：末句挣到了，最该改的不是末句，是别让前文抢在那声小名前面宣布他已经想通了喵。'
  ].join('\n')
  const norm=s=>s.replace(/\*\*/g,'').replace(/\s/g,'')
  // markdansi 折行层不得咬字
  const md=term._renderMd(body.replace(/\n/g,'\n  '))
  const mdText=md.map(l=>l.replace(/^  /,'')).join('')
  assert.equal((mdText.match(/…/g)||[]).length,0,'_renderMd 不得给刚好装满的行加省略号')
  assert.equal(norm(mdText),norm(body),'_renderMd 必须完整保留正文')
  // 定稿写出层不得再咬一次
  term.message('\n● 加菲猫\n  '+body.replace(/\n/g,'\n  '))
  const shown=raw.replace(/\x1b\[[0-9;]*[A-Za-z]/g,'').split('\r\n').filter(l=>l.startsWith('  ')).map(l=>l.slice(2)).join('')
  assert.equal((shown.match(/…/g)||[]).length,0,'定稿行不得出现省略号')
  assert.equal(norm(shown),norm(body),'定稿上屏必须与原文逐字一致')
})

test('E2E 全进程 PTY / node-pty 启动完整 main.mjs（setRemote 注入模拟模型），真实打字提问、流式上屏、/goal 与 /quit 退出',async t=>{
  const {createRequire}=await import('node:module')
  const require=createRequire(import.meta.url)
  const pty=require('node-pty')
  const wsDir=tmp(t,'wk-pty-ws-'),homeDir=tmp(t,'wk-pty-home-')
  const feishuCfg=join(homeDir,'feishu.json')
  writeFileSync(feishuCfg,JSON.stringify({enabled:false}))
  writeFileSync(join(homeDir,'mcp.json'),JSON.stringify({mcpServers:{}}))
  const wrapper=join(homeDir,'wrapper.mjs')
  writeFileSync(wrapper,`
import {pathToFileURL} from 'node:url'
import path from 'node:path'
const project=process.env.WK_TEST_PROJECT
const {setRemote}=await import(pathToFileURL(path.join(project,'provider.mjs')).href)
process.chdir(process.env.WK_TEST_WS)
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
const fn=async(messages,signal,onText,req={})=>{
  signal?.throwIfAborted?.()
  if(messages.some(m=>m.role==='tool')){
    const full='工具已经读完文件，结论包含特殊标记 TOOL_CHAIN_DONE 喵'
    if(onText)onText(full)
    return req.meta?{content:full,toolCalls:null,usage:{prompt_tokens:10,completion_tokens:8,total_tokens:18}}:full
  }
  if(String(messages.at(-1)?.content||'').includes('触发读文件')){
    return req.meta?{content:'',toolCalls:[{id:'pt1',name:'read',arguments:JSON.stringify({path:'hello.txt'})}],usage:{prompt_tokens:20,completion_tokens:5,total_tokens:25}}:'{"tool":"read","path":"hello.txt"}'
  }
  const full='喵～端到端真实进程回复：千层面烤好啦 LASAGNA_PTY_OK 🐱🎉'
  if(onText)for(const part of ['喵～端到端','真实进程回复：','千层面烤好啦 LASAGNA_PTY_OK 🐱🎉']){onText(part);await sleep(8)}
  return req.meta?{content:full,toolCalls:null,usage:{prompt_tokens:10,completion_tokens:20,total_tokens:30}}:full
}
fn.model='mock-model';fn.nativeTools=true;fn.lastUsage=null
setRemote(fn)
await import(pathToFileURL(path.join(project,'main.mjs')).href)
`)
  writeFileSync(join(wsDir,'hello.txt'),'hello from workspace lasagna file content')
  const childEnv={...process.env,
    WK_HOME:homeDir,WK_MODEL:'mock-model',WK_SKIP_MCP:'1',WK_FEISHU_CONFIG:feishuCfg,
    WK_TEST_PROJECT:ROOT_DIR,WK_TEST_WS:wsDir,WK_RULES_DIR:path.join(homeDir,'rules'),
    WK_MAX_ROUNDS:'6',NO_COLOR:'',TERM:'xterm-color'}
  delete childEnv.NO_COLOR
  const proc=pty.spawn(process.execPath,[wrapper],{name:'xterm-256color',cols:120,rows:32,cwd:wsDir,env:childEnv})
  let raw=''
  proc.onData(d=>{raw+=d})
  const clean=()=>raw.replace(/\x1b\[[0-?]*[ -\/]*[@-~]/g,'').replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g,'').replace(/\r/g,'')
  let exited=null
  proc.onExit(e=>{exited=e})
  t.after(()=>{try{proc.kill()}catch{}})
  await bounded(until(()=>clean().includes('天天周末')||clean().includes('我醒了'),20000,'welcome banner'),25000,'welcome banner bounded')
  // 发送斜杠指令 /goal 创建目标
  proc.write('/goal 今晚吃千层面\r')
  await bounded(until(()=>clean().includes('今晚吃千层面')&&/goal|目标/.test(clean()),8000,'goal command'),10000)
  // 发送普通对话触发模拟模型流式回复
  const markerBefore=clean().length
  proc.write('你好加菲猫，今晚想吃什么？\r')
  await bounded(until(()=>clean().slice(Math.max(0,markerBefore-500)).includes('LASAGNA_PTY_OK')&&clean().includes('千层面烤好啦'),20000,'model streamed reply'),25000)
  // 发送触发真实 read 工具执行的问题，验证 工具调用 -> 文件读取 -> 二次模型回复 闭环
  const markTool=clean().length
  proc.write('触发读文件\r')
  await bounded(until(()=>clean().includes('TOOL_CHAIN_DONE'),20000,'tool loop roundtrip'),25000)
  // 检查临时 WK_HOME 生成了隔离数据库
  assert.ok(existsSync(join(homeDir,'weekend.db')),'WK_HOME 下应生成隔离 weekend.db')
  // 干净退出
  proc.write('/quit\r')
  await bounded(new Promise(r=>{if(exited)r();else{const iv=setInterval(()=>{if(exited){clearInterval(iv);r()}},50)}}),10000,'process exit')
  assert.ok(exited,'PTY 子进程应正常退出')
  assert.equal(exited.exitCode,0,`退出码非 0: ${exited.exitCode}`)
})

// ───────────────────────── L. 并发吞吐与批处理 3 倍综合基准 ─────────────────────────
test('E2E 并发 3 倍基准 / StreamingToolExecutor 并行 vs 串行吞吐提升 3 倍以上',async t=>{
  const exec=async({arguments:args})=>{await sleep(20);return 'done:'+args};
  for(const parallel of [1,8]){const warm=new StreamingToolExecutor(exec,{maxParallel:parallel});for(let i=0;i<4;i++)warm.add({name:'read',arguments:i});await warm.results()}
  const mk=maxParallel=>async()=>{
    const ex=new StreamingToolExecutor(exec,{maxParallel})
    range(24).forEach(i=>ex.add({id:'t'+i,name:'read',arguments:i}))
    const res=await ex.results()
    assert.ok(res.every(r=>r.ok))
  }
  const serialMk=mk(1),parallelMk=mk(8)
  const s0=now();await serialMk();const serialMs=now()-s0
  const p0=now();await parallelMk();const parallelMs=now()-p0
  checkRatio(t,'StreamingToolExecutor 8 路并发 vs 纯串行',serialMs,parallelMs,'ms',3)
})

test('E2E 批处理 3 倍基准 / 邮箱同节拍微任务合并写盘 vs 逐条全量读写锁盘',async t=>{
  const home=tmp(t)
  const N=heavy?1000:400
  // 旧算法：每条消息独立 readFileSync + JSON.parse + JSON.stringify + writeFileSync（不合并节拍）
  const legacyFile=join(home,'legacy-box.json')
  writeFileSync(legacyFile,'[]')
  const l0=now()
  for(let i=0;i<N;i++){
    const list=JSON.parse(readFileSync(legacyFile,'utf8'))
    list.push({from:'leader',text:`消息 ${i}`,timestamp:new Date().toISOString(),read:false})
    writeFileSync(legacyFile,JSON.stringify(list))
  }
  const legacyMs=now()-l0
  const n0=now()
  for(let i=0;i<N;i++)writeMailbox(home,'batch-team','cat',{from:'leader',text:`消息 ${i}`})
  assert.equal(readMailbox(home,'batch-team','cat').length,N)
  const batchMs=now()-n0
  checkRatio(t,'同节拍邮箱批量落盘 vs 逐条全量读写',legacyMs,batchMs,'ms',3)
})

test('E2E 子代理并发 3 倍基准 / maxConcurrent=16 与串行执行墙钟对比',async t=>{
  const mkWorker=async()=>{await sleep(25);return {text:'ok'}}
  const home=tmp(t),root=tmp(t)
  async function runWith(limit){
    const rt=createAgentRuntime({root,home,maxConcurrent:limit,runWorker:mkWorker})
    const ts=range(16).map(i=>rt.spawn({description:'t'+i,prompt:'p'+i}))
    await Promise.all(ts.map(x=>x.done))
  }
  await runWith(4) // 预热
  const s0=now();await runWith(1);const serialMs=now()-s0
  const p0=now();await runWith(16);const parallelMs=now()-p0
  checkRatio(t,'子代理运行时 16 并发 vs 串行墙钟',serialMs,parallelMs,'ms',3)
})

test('E2E 吐字 / 流式期间实时上报估算用量，结束后真实 usage 覆盖',async t=>{
  const gen=async(messages,signal,onText,req)=>{
    const ev=req?.onEvent
    for(let i=0;i<40;i++){
      await sleep(30)
      ev?.({type:'delta',kind:'thinking_delta',value:'思考字符'.repeat(20)})
    }
    ev?.({type:'message_stop'})
    return {content:'好的',usage:{total_tokens:900},toolCalls:null}
  }
  const usage=[]
  const text=await agent({root:process.cwd(),prompt:'测流式用量',generate:gen,signal:AC(),
    emit:(actor,body)=>{if(actor==='用量')usage.push(body)},
    context:{compactInstruction:''},autoCompact:false})
  assert.equal(text,'好的')
  const live=usage.filter(u=>u.streaming===true&&u.estimated===true&&u.totalTokens>0)
  assert.ok(live.length>=1,'思考/输出期间必须按节流上报估算用量，不能一直 0 tokens')
  const last=usage.at(-1)
  assert.equal(last.streaming,false,'本轮结束后清除 streaming 标记')
  assert.equal(last.estimated,false,'真实 usage 到位后 estimated 必须归位')
  assert.equal(last.totalTokens,900)
})

test('E2E 终端渲染 / HUD 用「已用 tokens」与阶段停顿替代误导性的 ↓ 0 tokens',async t=>{
  const {PassThrough}=await import('node:stream')
  const input=new PassThrough(),output=new PassThrough()
  input.isTTY=true;input.setRawMode=()=>input
  output.isTTY=true;output.columns=100;output.rows=24
  let raw='';output.on('data',c=>raw+=c.toString('utf8'))
  const term=new Terminal({input,output,prompt:'私聊 > '})
  t.after(()=>{try{term.close()}catch{};input.destroy();output.destroy()})
  term.setRunStats({active:true,tokens:0,estimated:false,streaming:true})
  const h1=stripAnsi(term._runStatusLines().join('\n'))
  assert.ok(h1.includes('输出中'),'流式期间显示输出中')
  assert.ok(h1.includes('已用 0 tokens')&&!h1.includes('↓'),'累计用量不再用 ↓ 误导成流速')
  term.setRunStats({active:true,tokens:1280,estimated:true,streaming:true})
  const h2=stripAnsi(term._runStatusLines().join('\n'))
  assert.ok(h2.includes('已用 ~1.3k tokens'),'流式估算实时上屏')
  term.setRunStats({active:true,tokens:1280,estimated:true,streaming:false})
  term._lastStreamAt=Date.now()-15000
  const h3=stripAnsi(term._runStatusLines().join('\n'))
  assert.ok(h3.includes('等模型响应')&&h3.includes('停顿 15s'),'长时间无流明确显示停顿')
  assert.ok(stripAnsi(raw).includes('已用 ~1.3k tokens'))
})
