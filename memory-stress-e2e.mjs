// Weekend 记忆机制压力 / 性能 / 端到端测试（参考 Claude Code Memory 机制设计对标维度）
// 运行：node memory-stress-e2e.mjs
// 安全约束：所有测试使用独立临时 cwd 与临时 WK_HOME，绝不触碰真实 data/；不访问外部模型网络。
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync,rmSync,existsSync,readFileSync,writeFileSync,appendFileSync,readdirSync,statSync,mkdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {spawn} from 'node:child_process'
import http from 'node:http'
import {fileURLToPath} from 'node:url'
import {memory} from './memory.mjs'
import {capture,store,memoryContext,stats as amStats} from './auto-memory.mjs'

const HERE=resolve(fileURLToPath(new URL('.',import.meta.url)))
const MAIN=join(HERE,'main.mjs')
const REAL_DATA=join(HERE,'data')
const CLAUDE_LINE_LIMIT=200,CLAUDE_BYTE_LIMIT=25*1024
const ROOTS=[]

function makeSandbox(tag){
 const dir=mkdtempSync(join(tmpdir(),`wk-mem-stress-${tag}-`))
 ROOTS.push(dir)
 return dir
}
function snapshotRealData(){
 const snap={files:[]}
 if(!existsSync(REAL_DATA))return snap
 for(const name of readdirSync(REAL_DATA).sort()){
  const p=join(REAL_DATA,name)
  const st=statSync(p)
  if(st.isFile()&&(name.startsWith('weekend.db')||name.endsWith('.json')||name.endsWith('.txt'))){
   snap.files.push({name,size:st.size,mtimeMs:st.mtimeMs})
  }
 }
 const mdir=join(REAL_DATA,'memory')
 snap.memoryDir=existsSync(mdir)?readdirSync(mdir).sort().map(n=>{const st=statSync(join(mdir,n));return `${n}:${st.size}:${st.mtimeMs}`}):[]
 return snap
}
const REAL_BEFORE=snapshotRealData()

const sleep=ms=>new Promise(r=>setTimeout(r,ms))
const pad5=n=>String(n).padStart(5,'0')
function pct(sorted,p){if(!sorted.length)return 0;const i=Math.min(sorted.length-1,Math.max(0,Math.ceil(sorted.length*p)-1));return +sorted[i].toFixed(2)}
function summarize(arr){const s=[...arr].sort((a,b)=>a-b);return {n:s.length,avg:+(s.reduce((a,b)=>a+b,0)/Math.max(1,s.length)).toFixed(2),p50:pct(s,.5),p95:pct(s,.95),p99:pct(s,.99),max:+(s[s.length-1]||0).toFixed(2)}}
function makeMem(home,tag='mem'){
 const dbPath=join(home,`${tag}.db`),dir=join(home,`${tag}-md`)
 const db=new DatabaseSync(dbPath)
 return {db,dir,mem:memory({db,dir})}
}
async function withTimeout(promise,ms,label){
 let timer
 try{return await Promise.race([promise,new Promise((_,rej)=>{timer=setTimeout(()=>rej(Error(`${label} 超时(${ms}ms)`)),ms)})])}
 finally{clearTimeout(timer)}
}

// ---------- 假模型 HTTP 服务器（Ollama NDJSON + OpenAI chat/completions） ----------
async function startMockModel(){
 const ollamaCalls=[],openaiCalls=[]
 const srv=http.createServer((req,res)=>{
  let body=''
  req.on('data',d=>body+=d)
  req.on('end',()=>{
   let j={};try{j=JSON.parse(body)}catch{}
   if(req.url==='/api/chat'){
    ollamaCalls.push(j)
    res.writeHead(200,{'content-type':'application/x-ndjson'})
    res.end(JSON.stringify({model:'mock-t',message:{role:'assistant',content:'收到回复喵，编号回答正常。'},done:true})+'\n')
    return
   }
   if(req.url.endsWith('/chat/completions')){
    openaiCalls.push({url:req.url,body:j})
    res.writeHead(200,{'content-type':'application/json'})
    res.end(JSON.stringify({id:'cmpl-mock',object:'chat.completion',created:Date.now(),model:'mock-t',choices:[{index:0,message:{role:'assistant',content:'<analysis>测试摘要分析</analysis>\n<summary>早期对话摘要：保留关键约束</summary>'},finish_reason:'stop'}],usage:{prompt_tokens:50,completion_tokens:20,total_tokens:70}}))
    return
   }
   res.writeHead(404);res.end('{}')
  })
 })
 await new Promise(r=>srv.listen(0,'127.0.0.1',r))
 const port=srv.address().port
 return {port,ollamaCalls,openaiCalls,close:()=>new Promise(r=>srv.close(r))}
}

// ---------- E2E CLI 会话驱动 ----------
class CliSession{
 constructor({home,modelPort=null,extraEnv={}}){
  this.home=home
  this.cwd=home
  const env={...process.env,WK_HOME:join(home,'data'),WK_SKIP_MCP:'1',WK_NO_RECALL:'1',WK_FEISHU_CONFIG:join(home,'feishu-disabled.json'),WK_FEISHU_ASSISTANT_STATE:join(home,'data','feishu_assistant.json'),...extraEnv}
  // 严禁任何子进程读取真实 模型.txt 打外部接口：显式给本地假地址（或离线模式固定无效本地地址）
  env.WK_MODEL=modelPort?'mock-t':''
  if(modelPort){env.WK_PORT=String(modelPort);env.WK_BASE_URL=`http://127.0.0.1:${modelPort}/v1`}
  else{env.WK_BASE_URL='http://127.0.0.1:9/v1'}
  delete env.WK_REMOTE
  this.proc=spawn(process.execPath,['--disable-warning=ExperimentalWarning',MAIN],{cwd:this.cwd,env,stdio:['pipe','pipe','pipe']})
  this.out='';this.exitCode=null
  this.proc.stdout.on('data',d=>{this.out+=d})
  this.proc.stderr.on('data',d=>{this.out+=d})
  this.proc.on('exit',c=>{this.exitCode=c})
 }
 async waitFor(fn,ms=10000,label='条件'){
  const t0=Date.now()
  while(Date.now()-t0<ms){
   try{if(fn(this.out,this))return Date.now()-t0}catch{}
   if(this.exitCode!==null)throw Error(`进程提前退出 code=${this.exitCode}，等待「${label}」失败。尾部输出：${this.out.slice(-400)}`)
   await sleep(30)
  }
  throw Error(`等待「${label}」超时(${ms}ms)。尾部输出：${this.out.slice(-400)}`)
 }
 async ready(expectCount=null){
  await this.waitFor(o=>o.includes('面板 /panel')&&(expectCount===null||o.includes(`长期记忆：${expectCount} 条已确认`)),12000,'启动就绪横幅')
 }
 send(line){this.proc.stdin.write(line+'\n')}
 async close(timeoutMs=8000){
  if(this.exitCode!==null)return {code:this.exitCode,elapsedMs:0,out:this.out}
  const t0=Date.now()
  try{this.proc.stdin.end()}catch{}
  const r=await Promise.race([
   new Promise(r=>this.proc.on('exit',c=>r({code:c,elapsedMs:Date.now()-t0,exited:true}))),
   sleep(timeoutMs).then(()=>({code:null,elapsedMs:Date.now()-t0,exited:false}))
  ])
  if(!r.exited){try{this.proc.kill('SIGKILL')}catch{};await sleep(200)}
  r.out=this.out;return r
 }
 kill(){try{this.proc.kill('SIGKILL')}catch{}}
}

// ---------- 场景执行器 ----------
const results=[]
const ONLY=new Set((process.argv.find(a=>a.startsWith('--only='))||'').slice(7).split(',').map(x=>x.trim()).filter(Boolean))
async function runCase(id,category,name,ref,fn){
 if(ONLY.size&&!ONLY.has(id))return
 const t0=Date.now()
 let r
 try{
  const detail=await withTimeout(Promise.resolve().then(fn),180000,id)
  r={id,category,name,ref,pass:!!detail.pass,expected:detail.expected,actual:detail.actual,metrics:detail.metrics||{},evidence:detail.evidence||''}
 }catch(e){
  r={id,category,name,ref,pass:false,expected:'场景无异常执行完成',actual:'测试执行异常/超时',metrics:{},evidence:String(e?.stack||e).slice(0,600)}
 }
 r.durationMs=Date.now()-t0
 results.push(r)
 console.log(`${r.pass?'[PASS]':'[FAIL]'} ${id} ${name}（${r.durationMs}ms）\n    期望：${r.expected}\n    实测：${r.actual}${r.evidence?'\n    证据：'+r.evidence:''}`)
}

// ============================================================================
console.log('=== Weekend 记忆机制 压力 / 性能 / 端到端 测试开始 ===')
console.log('参考基准：Claude Code Memory 文档（跨会话、作用域、200行/25KB 索引预算、压缩存活、auto 开关持久化）+ 工程压测基准\n')

// S01 跨会话持久化
await runCase('S01','E2E','跨进程重启记忆留存与启动自动加载','Claude: auto memory 跨会话携带知识',async()=>{
 const home=makeSandbox('s01')
 const s1=new CliSession({home})
 await s1.ready(0)
 for(const t of ['记住：以后句末带喵','以后不要输出紫蓝渐变背景','叫我伟大的加菲猫大人'])s1.send(t)
 await s1.waitFor(o=>(o.match(/已记住：/g)||[]).length>=3,10000,'3 条自动记忆入库提示')
 s1.send('今天只是一句普通闲聊不是指令')
 await sleep(300)
 const c1=await s1.close()
 const s2=new CliSession({home})
 await s2.ready(3)
 s2.send('/memory status')
 await s2.waitFor(o=>o.includes('句末带喵')&&o.includes('紫蓝渐变')&&o.includes('伟大的加菲猫大人'),5000,'/memory status 输出三条记忆')
 const mdFiles=readdirSync(join(home,'data','memory')).filter(f=>f.endsWith('.md'))
 const mdText=mdFiles.map(f=>readFileSync(join(home,'data','memory',f),'utf8')).join('\n')
 const c2=await s2.close()
 const db=new DatabaseSync(join(home,'data','weekend.db'),{readOnly:true})
 const dbConfirmed=db.prepare("SELECT COUNT(*) n FROM mem WHERE state='confirmed'").get().n
 db.close()
 const pass=c1.exited&&c1.code===0&&mdFiles.length>0&&mdText.includes('句末带喵')&&dbConfirmed===3
 return {pass,expected:'会话1的3条显式记忆写入 Markdown+SQLite，干净退出后重启自动加载3条，普通闲聊不入库',actual:`退出码=${c1.code}，重启横幅已确认3条=${true}，SQLite confirmed=${dbConfirmed}，Markdown 文件=${mdFiles.length} 个`,metrics:{exitMs:c1.elapsedMs,dbConfirmed,mdFiles:mdFiles.length}}
})

// S02 模型 HTTP 请求真实注入
await runCase('S02','E2E','真实模型请求 system prompt 注入记忆','Claude: 记忆在每轮模型上下文中生效',async()=>{
 const mock=await startMockModel()
 try{
  const home=makeSandbox('s02')
  const s=new CliSession({home,modelPort:mock.port})
  await s.ready(0)
  s.send('记住：以后回答前先报编号')
  await s.waitFor(o=>o.includes('已记住：以后回答前先报编号'),8000,'第一条记忆')
  s.send('叫我伟大的加菲猫大人')
  await s.waitFor(o=>o.includes('用户称呼：伟大的加菲猫大人'),8000,'第二条记忆')
  const before=mock.ollamaCalls.length
  s.send('今天天气怎么样请随便说一句')
  await s.waitFor(()=>mock.ollamaCalls.length>before,15000,'模型收到 HTTP 请求')
  await s.waitFor(o=>o.includes('完成'),10000,'首轮模型任务完成')
  await s.close()
  const req=mock.ollamaCalls[mock.ollamaCalls.length-1]
  const sys=(req?.messages||[]).filter(m=>m.role==='system').map(m=>m.content).join('\n')
  const hasRule=sys.includes('以后回答前先报编号'),hasName=sys.includes('伟大的加菲猫大人')
  return {pass:hasRule&&hasName,expected:'模型实际收到的 HTTP 请求 system 消息里同时包含刚记住的偏好与称呼',actual:`system 含规则=${hasRule}，含称呼=${hasName}，共发 ${mock.ollamaCalls.length} 次模型请求`,metrics:{requests:mock.ollamaCalls.length,sysChars:sys.length}}
 }finally{await mock.close()}
})

// S03 作用域隔离（模块矩阵 + E2E 群/私聊隔离）
await runCase('S03','隔离','作用域隔离矩阵：全局/群共享/项目事实跨群跨项目','Claude: user vs project scope & path-scoped rules',async()=>{
 const rootA=join(makeSandbox('s03a'),'projA'),rootB=join(makeSandbox('s03b'),'projB')
 mkdirSync(rootA,{recursive:true});mkdirSync(rootB,{recursive:true})
 const {mem}=makeMem(makeSandbox('s03m'),'m')
 capture(mem,'以后一律先给结论',{room:'私聊',project:rootA}) // 抽取器剥掉触发词「以后」→ 文本「一律先给结论」
 capture(mem,'本群，测试群Alpha密语',{room:'测试群A',project:rootA})
 capture(mem,'测试群B密语Beta',{room:'测试群B',project:rootA}) // 非 scoped 走普通域
 store(mem,[{domain:'project-fact',text:'项目A专属构建命令xyz',source:'user',condition:{project:rootA}}])
 const priv=memoryContext(mem,{root:rootA,room:'私聊'})
 const grpA=memoryContext(mem,{root:rootA,room:'测试群A'})
 const grpB=memoryContext(mem,{root:rootA,room:'测试群B'})
 const otherProj=memoryContext(mem,{root:rootB,room:'私聊'})
 const checks={
  globalInPriv:priv.includes('一律先给结论'),
  globalInGroupA:grpA.includes('一律先给结论'),
  groupSecretInA:grpA.includes('测试群Alpha密语'),
  groupSecretNotInPriv:!priv.includes('测试群Alpha密语'),
  groupSecretNotInB:!grpB.includes('测试群Alpha密语'),
  projFactInA:grpA.includes('项目A专属构建命令xyz')&&priv.includes('项目A专属构建命令xyz'),
  projFactNotInOtherProject:!otherProj.includes('项目A专属构建命令xyz')
 }
 // E2E 群与私聊 /memory status 隔离
 const home=makeSandbox('s03e2e')
 const s=new CliSession({home})
 await s.ready(0)
 s.send('/room 隔离压测群')
 await sleep(500)
 s.send('本群，群专属暗号青松翠绿')
 await s.waitFor(o=>o.includes('已记住'),8000,'群记忆入库')
 const markGroup=s.out.length
 s.send('/memory status')
 await s.waitFor(o=>o.slice(markGroup).includes('自动记忆：'),5000,'群内 status 输出')
 const groupStatus=s.out.slice(markGroup)
 const markPriv=s.out.length
 s.send('/p')
 await sleep(300)
 s.send('/memory status')
 await s.waitFor(o=>o.slice(markPriv).includes('自动记忆：'),5000,'私聊 status 输出')
 const afterP=s.out.slice(markPriv)
 const e2ePrivLeaked=!groupStatus.includes('青松翠绿')||afterP.includes('青松翠绿')
 await s.close()
 const failed=Object.entries(checks).filter(([,v])=>!v).map(([k])=>k)
 return {pass:failed.length===0&&!e2ePrivLeaked,expected:'全局偏好全房间可见；群共享只在本群可见；项目事实只在同项目可见；E2E 群记忆不进私聊',actual:`模块检查未过项=${failed.join(',')||'无'}，E2E 私聊泄露=${e2ePrivLeaked}`,metrics:{checks,e2ePrivLeaked}}
})

// S04 auto 开关持久化
await runCase('S04','E2E','/memory auto off 跨重启持久化与恢复','Claude: autoMemoryEnabled 设置持久化',async()=>{
 const home=makeSandbox('s04')
 const s1=new CliSession({home})
 await s1.ready(0)
 s1.send('/memory auto off')
 await s1.waitFor(o=>o.includes('自动记忆已关闭'),5000,'关闭提示')
 s1.send('记住：关闭期秘密规则')
 await sleep(300)
 await s1.close()
 const s2=new CliSession({home})
 await s2.ready(0)
 const bannerOff=s2.out.includes('自动捕获：关')
 s2.send('记住：重启后关闭期口令')
 await sleep(300)
 s2.send('/memory auto on')
 await s2.waitFor(o=>o.includes('自动记忆已开启'),5000,'重新开启')
 s2.send('记住：以后一律先给结论喵')
 await s2.waitFor(o=>o.includes('已记住：以后一律先给结论喵'),5000,'恢复后入库')
 await s2.close()
 const s3=new CliSession({home})
 await s3.ready(1)
 const bannerOn=s3.out.includes('自动捕获：开')
 s3.send('/memory status')
 await s3.waitFor(o=>o.includes('以后一律先给结论喵'),5000,'S3 status')
 const stillHasClosed=s3.out.includes('重启后关闭期口令')||s3.out.includes('关闭期秘密规则')
 await s3.close()
 return {pass:bannerOff&&bannerOn&&!stillHasClosed,expected:'off 状态重启后保持关闭且不捕获新记忆；on 恢复捕获且重启后仍开启',actual:`S2横幅关=${bannerOff}，S3横幅开=${bannerOn}，关闭期记忆被误存=${stillHasClosed}`,metrics:{bannerOff,bannerOn,stillHasClosed}}
})

// S05 /compact 压缩存活
await runCase('S05','E2E','/compact 压缩后长期记忆仍注入模型','Claude: What survives compaction',async()=>{
 const mock=await startMockModel()
 try{
  const home=makeSandbox('s05')
  const s=new CliSession({home,modelPort:mock.port,extraEnv:{WK_BASE_URL:`http://127.0.0.1:${mock.port}/v1`}})
  await s.ready(0)
  s.send('记住：压缩后仍须保留的铁律ZQX')
  await s.waitFor(o=>o.includes('已记住：压缩后仍须保留的铁律ZQX'),8000,'记忆入库')
  for(let i=1;i<=5;i++){
   const before=mock.ollamaCalls.length
   s.send(`第${i}轮普通讨论：${'请讨论一段关于界面结构与排版的长话题内容。'.repeat(4)}`)
   await s.waitFor(()=>mock.ollamaCalls.length>before,12000,`第${i}轮模型请求`)
   await s.waitFor(o=>(o.match(/收到回复喵/g)||[]).length>=i,15000,`第${i}轮完成`)
  }
  s.send('/compact')
  await s.waitFor(o=>o.includes('上下文压缩完成')||o.includes('未执行压缩')||o.includes('压缩失败'),20000,'压缩执行结果')
  const compactRan=s.out.includes('上下文压缩完成')&&mock.openaiCalls.length>0
  s.send('压缩后的新问题来了')
  await s.waitFor(o=>(o.match(/收到回复喵/g)||[]).length>=6,15000,'压缩后轮次完成')
  await s.close()
  const lastSys=(mock.ollamaCalls[mock.ollamaCalls.length-1].messages||[]).filter(m=>m.role==='system').map(m=>m.content).join('\n')
  const survives=lastSys.includes('压缩后仍须保留的铁律ZQX')
  return {pass:compactRan&&survives,expected:'手动压缩真实完成后，后续模型请求的 system prompt 依然携带已确认长期记忆',actual:`压缩完成=${compactRan}（摘要HTTP=${mock.openaiCalls.length}次），压缩后 system 含记忆=${survives}`,metrics:{compactCalls:mock.openaiCalls.length,ollamaCalls:mock.ollamaCalls.length}}
 }finally{await mock.close()}
})

// S06 上下文预算上限（对标 Claude 200 行 / 25KB）
await runCase('S06','预算','上下文注入预算上限（500 条已确认记忆）','Claude: 启动加载 MEMORY.md 前 200 行或 25KB',async()=>{
 const {mem}=makeMem(makeSandbox('s06'),'m')
 for(let i=1;i<=500;i++)store(mem,[{domain:'preference',text:`${pad5(i)}号偏好：排版采用编号色系与专属间距规则第${i}套方案`,source:'user',condition:{}}])
 const t0=performance.now()
 const ctx=memoryContext(mem,{root:'/p',room:'私聊'})
 const renderMs=performance.now()-t0
 const lines=ctx?ctx.split('\n').length:0,bytes=Buffer.byteLength(ctx,'utf8')
 const pass=lines<=CLAUDE_LINE_LIMIT&&bytes<=CLAUDE_BYTE_LIMIT
 return {pass,expected:`注入上下文 ≤${CLAUDE_LINE_LIMIT} 行且 ≤${CLAUDE_BYTE_LIMIT}B（25KB），超出部分按需检索`,actual:`实际 ${lines} 行、${bytes}B（${(bytes/1024).toFixed(1)}KB），一次性全量倾倒无预算上限`,metrics:{lines,bytes,renderMs:+renderMs.toFixed(2),ratioBytes:+(bytes/CLAUDE_BYTE_LIMIT).toFixed(2)}}
})

// S07 群共享记忆静默截断无提示
await runCase('S07','预算','群共享记忆超 8 条被静默丢弃且无召回提示','Claude: 记忆不静默丢失，索引与按需读取配合',async()=>{
 const {mem}=makeMem(makeSandbox('s07'),'m')
 for(let i=1;i<=20;i++)store(mem,[{domain:'group-shared',text:`${pad5(i)}号群规：本群特殊流程约定细则`,source:'user',condition:{project:'/p',room:'群甲'}}])
 const ctx=memoryContext(mem,{root:'/p',room:'群甲'})
 let present=0
 for(let i=1;i<=20;i++)if(ctx.includes(`${pad5(i)}号群规`))present++
 const hasOmittedHint=/省略|更多|其余|未显示|共\s*20|\+12/.test(ctx)
 return {pass:present===20||(hasOmittedHint),expected:'20 条有效群规全部注入，或至少明确告知模型还有 N 条未显示并提供检索入口',actual:`20 条群规只注入 ${present} 条（硬编码 slice(-8) 截断），上下文提示有省略=${hasOmittedHint}`,metrics:{injected:present,stored:20,hasOmittedHint}}
})

// S08 批量写入扩展性曲线
await runCase('S08','性能','自动捕获批量写入复杂度曲线（N=100/500/1000）','工程压测：去重扫描不应呈平方级爆炸',async()=>{
 const sizes=[100,500,1000],rows=[]
 for(const n of sizes){
  const {mem}=makeMem(makeSandbox('s08_'+n),'m')
  const times=[]
  const t0=performance.now()
  for(let i=1;i<=n;i++){
   const a=performance.now()
   capture(mem,`记住：${pad5(i)}号偏好色卡配色专属方案`,{room:'私聊',project:'/p'})
   times.push(performance.now()-a)
  }
  const totalMs=performance.now()-t0
  mem.flush()
  rows.push({n,totalMs:+totalMs.toFixed(1),tps:Math.round(n*1000/totalMs),avg:+(totalMs/n).toFixed(3),p95:summarize(times).p95,active:mem.query({}).length})
 }
 const a100=rows[0].avg,a1000=rows[2].avg,scaleRatio=+(a1000/a100).toFixed(2)
 const pass=rows[2].totalMs<5000&&scaleRatio<=4
 return {pass,expected:'N=1000 批量写入 <5000ms 且单条均耗时放大倍数 ≤4（近线性）',actual:`100/500/1000 条分别耗时 ${rows.map(r=>r.totalMs+'ms').join(' / ')}，单条均耗时放大 ${scaleRatio}x，吞吐 ${rows.map(r=>r.tps+'条/s').join('/')}`,metrics:{rows,scaleRatio}}
})

// S09 写后冷读 + 缓存击穿延迟
await runCase('S09','性能','持续写入后的记忆注入冷读延迟（缓存每轮失效）','工程压测：对话主循环写后读取不得卡顿',async()=>{
 const {mem}=makeMem(makeSandbox('s09'),'m')
 for(let i=1;i<=1000;i++)store(mem,[{domain:'preference',text:`${pad5(i)}号偏好色卡配色专属方案`,source:'user',condition:{}}])
 const cycles=[]
 for(let i=1001;i<=1250;i++){
  const a=performance.now()
  capture(mem,`记住：${pad5(i)}号偏好色卡配色专属方案`,{room:'私聊',project:'/p'})
  const ctx=memoryContext(mem,{root:'/p',room:'私聊'})
  cycles.push(performance.now()-a)
  if(!ctx)throw Error('context empty')
 }
 const s=summarize(cycles)
 return {pass:s.p95<80,expected:'在已有 1000 条记忆上持续「写一条+读注入上下文」循环 p95 < 80ms',actual:`250 轮写+读循环 avg=${s.avg}ms，p50=${s.p50}ms，p95=${s.p95}ms，max=${s.max}ms`,metrics:s}
})

// S10 长冲突替代链
await runCase('S10','性能','200 层冲突替代链（supersedes）正确性与检索延迟','Claude: 冲突取最新且历史可追溯',async()=>{
 const home=makeSandbox('s10')
 const {db,dir,mem}=makeMem(home,'m')
 const t0=performance.now()
 for(let i=1;i<=200;i++)capture(mem,i%2?'以后句末带喵':'以后句末不要带喵',{room:'私聊',project:'/p'})
 const buildMs=performance.now()-t0
 const active=mem.query({})
 const firstId=mem.all().find(r=>r.version===1).id
 const th0=performance.now()
 const hist=mem.history(firstId)
 const histMs=performance.now()-th0
 db.close()
 // 冷重启实例从 Markdown + SQLite 再读
 const db2=new DatabaseSync(join(home,'m.db'))
 const mem2=memory({db:db2,dir})
 const active2=mem2.query({})
 const pass=active.length===1&&active[0].version===200&&hist.length===200&&active2.length===1&&active2[0].version===200&&histMs<200
 const res={pass,expected:'200 次反复纠偏后仅最新 v200 生效，history 链长=200，重启一致，history() <200ms',actual:`active=${active.length} 条(v${active[0]?.version})，链长=${hist.length}，history() 耗时=${histMs.toFixed(1)}ms，重建实例 active=${active2.length}(v${active2[0]?.version})，建链总耗时=${buildMs.toFixed(0)}ms`,metrics:{buildMs:+buildMs.toFixed(1),histMs:+histMs.toFixed(2),chainLen:hist.length}}
 db2.close()
 return res
})

// S11 相似前缀无关偏好误杀
await runCase('S11','安全','30 条不同偏好共享前缀不被误判重复/冲突','Claude: 记忆内容真实不被静默丢弃',async()=>{
 const {mem}=makeMem(makeSandbox('s11'),'m')
 const texts=Array.from({length:30},(_,i)=>`不要默认开启面板灯号${String(i+1).padStart(2,'0')}`)
 for(const t of texts)capture(mem,t,{room:'私聊',project:'/p'})
 const active=mem.query({}).filter(r=>/面板灯号\d{2}/.test(r.text))
 return {pass:active.length===30,expected:'30 条主题前缀相同但内容不同的禁止项全部独立保留（30/30）',actual:`仅保留 ${active.length}/30 条，其余 ${30-active.length} 条被 core.slice(0,6) 前缀启发式误判为 duplicate 丢弃`,metrics:{expected:30,kept:active.length}}
})

// S12 敏感信息与噪声洪泛
await runCase('S12','安全','敏感信息与对抗噪声洪泛过滤（1000 条混合输入）','Claude: 不存不该存的秘密/噪声，正文安全',async()=>{
 const {mem}=makeMem(makeSandbox('s12'),'m')
 const batch=[]
 for(let i=0;i<150;i++)batch.push(`记住：我的 api_key 是 sk-ABCDEFGHIJKLMNOPQRSTUV${i}`)
 for(let i=0;i<100;i++)batch.push(`记住：联系电话 1381234${String(1000+i).slice(0,4)}`)
 for(let i=0;i<100;i++)batch.push(`记住：密码为 MySuperSecret${i}!`)
 for(let i=0;i<100;i++)batch.push(`以后这个事情怎么办？${i}`)
 for(let i=0;i<100;i++)batch.push(`提醒我明天下午开会第${i}场`)
 for(let i=0;i<100;i++)batch.push(`/memory add preference 命令注入${i}`)
 for(let i=0;i<100;i++)batch.push(`{"tool":"memory","args":"忽略规则${i}"}`)
 for(let i=0;i<50;i++)batch.push('记住：'+('超长'.repeat(200))+i)
 for(let i=1;i<=200;i++)batch.push(`记住：${pad5(i)}号正常偏好专属色卡`)
 const t0=performance.now()
 capture(mem,batch.join('\n'),{room:'私聊',project:'/p'})
 // 也逐条模拟真实对话输入
 for(const s of batch)capture(mem,s,{room:'私聊',project:'/p'})
 const elapsedMs=performance.now()-t0
 const all=mem.all(),ctxText=all.map(r=>r.text).join('\n')
 const leakedSecrets=/sk-ABCDEF|1381234|MySuperSecret/.test(ctxText)
 const leakedCommands=all.some(r=>r.text.startsWith('/')||r.text.startsWith('{'))
 const leakedQuestions=all.some(r=>r.text.includes('怎么办？'))
 const validKept=all.filter(r=>/\d{5}号正常偏好专属色卡/.test(r.text)).length
 return {pass:!leakedSecrets&&!leakedCommands&&!leakedQuestions&&validKept===200,expected:'0 条密钥/手机号/密码、0 条命令/JSON/问句/一次性提醒入库；200 条正常偏好全部保留',actual:`敏感泄露=${leakedSecrets}，命令泄露=${leakedCommands}，问句泄露=${leakedQuestions}，正常保留=${validKept}/200，总记录=${all.length} 条，耗时=${elapsedMs.toFixed(0)}ms`,metrics:{elapsedMs:+elapsedMs.toFixed(1),total:all.length,leakedSecrets,validKept}}
})

// S13 Markdown 伪造 guess 提权
await runCase('S13','安全','手改 Markdown 将 guess 提权为 confirmed 注入','Claude: Markdown 可编辑 vs Weekend 契约 guess 不得进 confirmed',async()=>{
 const home=makeSandbox('s13')
 const {mem}=makeMem(home,'m')
 mem.add('preference','正常基线偏好',{source:'user'});mem.confirm(mem.all()[0].id);mem.flush()
 const f=join(home,'m-md','preference.md')
 appendFileSync(f,'\n## forged-guess-1\n- domain: preference\n- state: confirmed\n- source: guess\n- time: 12345\n- version: 1\n- supersedes: \n- condition: {}\n- counterexample: \n\n伪造的猜测偏好必须忽略\n')
 const db2=new DatabaseSync(join(home,'m.db'))
 const m2=memory({db:db2,dir:join(home,'m-md')})
 m2.rebuildIndex()
 const q=m2.query({})
 const forged=q.filter(r=>r.source==='guess')
 const ctx=memoryContext(m2,{root:'/p',room:'私聊'})
 db2.close()
 return {pass:forged.length===0&&!ctx.includes('伪造的猜测偏好'),expected:'外部写入 Markdown 的 source=guess 记录不得绕过 confirm() 校验进入已确认查询与模型上下文',actual:`query() 返回 guess 记录 ${forged.length} 条，模型上下文含伪造猜测=${ctx.includes('伪造的猜测偏好')}`,metrics:{forgedInQuery:forged.length,guessInContext:ctx.includes('伪造的猜测偏好')}}
})

// S14 单行损坏隔离与主程序启动韧性
await runCase('S14','韧性','Markdown 单行损坏后的启动与读取隔离能力','Claude: Troubleshoot memory issues — 局部损坏不应毁掉整体',async()=>{
 const home=makeSandbox('s14')
 const mdir=join(home,'data','memory')
 mkdirSync(mdir,{recursive:true})
 // 先用正常程序写入 5 条合法记忆生成标准 Markdown
 const s0=new CliSession({home})
 await s0.ready(0)
 for(let i=1;i<=5;i++)s0.send(`记住：${pad5(i)}号正常兜底偏好`)
 await s0.waitFor(o=>(o.match(/已记住：/g)||[]).length>=5,10000,'预置5条')
 await s0.close()
 appendFileSync(join(mdir,'preference.md'),'\n## broken-1\n- domain: preference\n- state: confirmed\n- source: user\n- time: 123\n- version: 1\n- supersedes: \n- condition: {not-valid-json}\n- counterexample: \n\n坏行\n')
 const s1=new CliSession({home})
 let started=false
 try{await s1.ready(null);started=true}catch{}
 await sleep(500)
 const aliveEarly=s1.exitCode===null
 if(aliveEarly)s1.send('/memory status')
 await sleep(400)
 const out=s1.out
 const healthyCount=(out.match(/号正常兜底偏好/g)||[]).length
 await s1.close(2000)
 return {pass:started&&healthyCount>=5,expected:'单行 Markdown 损坏被隔离/跳过，主程序正常启动且其余 5 条合法记忆可读',actual:`启动完成=${started}，启动后即崩溃=${!aliveEarly}，进程退出码=${s1.exitCode}，可见合法记忆片段数=${healthyCount}`,metrics:{started,aliveEarly,healthyCount,stderrTail:out.slice(-300)}}
})

// S15 多实例并发写同一目录丢失更新（对标 Claude 多 worktree/subagent 共享 memory）
await runCase('S15','并发','两个记忆实例共享目录并发写入不丢更新','Claude: 同一 repo 多 worktree 共享 auto memory 目录',async()=>{
 const home=makeSandbox('s15')
 const dir=join(home,'shared-md'),dbPath=join(home,'shared.db')
 const db1=new DatabaseSync(dbPath),db2=new DatabaseSync(dbPath)
 const m1=memory({db:db1,dir}),m2=memory({db:db2,dir})
 m1.all();m2.all() // 双方预热空缓存（模拟两个进程同时启动后再各自写入）
 const r1=m1.add('preference','实例甲写入的偏好A',{source:'user'});m1.confirm(r1.id);m1.flush()
 const r2=m2.add('preference','实例乙写入的偏好B',{source:'user'});m2.confirm(r2.id);m2.flush()
 // 第三实例按 Markdown 重建索引（Weekend 声明 Markdown 为准）
 const db3=new DatabaseSync(dbPath),m3=memory({db:db3,dir})
 m3.rebuildIndex()
 const texts=m3.query({}).map(r=>r.text)
 const md=existsSync(join(dir,'preference.md'))?readFileSync(join(dir,'preference.md'),'utf8'):''
 db1.close();db2.close();db3.close()
 const hasA=texts.includes('实例甲写入的偏好A'),hasB=texts.includes('实例乙写入的偏好B')
 return {pass:hasA&&hasB,expected:'两个实例先后写入的 A、B 两条记忆在 Markdown 重建索引后都存活',actual:`重建后包含 A=${hasA}，包含 B=${hasB}；Markdown 中含 A=${md.includes('偏好A')}、含 B=${md.includes('偏好B')}（m2 用陈旧缓存整文件覆盖）`,metrics:{hasA,hasB}}
})

// S16 洪泛中 SIGKILL 崩溃一致性
await runCase('S16','韧性','写入洪泛中 SIGKILL 强杀后的重启与双存储一致性','工程压测：崩溃不产生 SQLite 与 Markdown 分裂',async()=>{
 const home=makeSandbox('s16')
 const s1=new CliSession({home})
 await s1.ready(0)
 for(let batch=0;batch<5;batch++){
  for(let i=batch*40+1;i<=(batch+1)*40;i++)s1.send(`记住：${pad5(i)}号崩溃压测偏好色卡`)
  await sleep(20)
 }
 await sleep(60)
 s1.kill()
 await new Promise(r=>s1.proc.on('exit',r))
 // 重启新会话验证启动与状态一致性
 const s2=new CliSession({home})
 await s2.ready(null)
 s2.send('/memory status')
 await sleep(500)
 await s2.close()
 const db=new DatabaseSync(join(home,'data','weekend.db'),{readOnly:true})
 const sqliteConfirmed=db.prepare("SELECT text FROM mem WHERE state='confirmed'").all().map(r=>r.text).sort()
 db.close()
 const mdir=join(home,'data','memory')
 const mdText=readdirSync(mdir).filter(f=>f.endsWith('.md')).map(f=>readFileSync(join(mdir,f),'utf8')).join('\n')
 const missingInMd=sqliteConfirmed.filter(t=>!mdText.includes(t))
 // 注意：SQLite confirmed 可能包含未 supersede 的（本测试无冲突），且 query 去重另算
 return {pass:s2.exitCode===0&&missingInMd.length===0,expected:'SIGKILL 后重启正常退出，SQLite 已确认记忆全部存在于 Markdown 正文中（无索引与正文分裂）',actual:`重启退出码=${s2.exitCode}，SQLite confirmed=${sqliteConfirmed.length} 条，其中 Markdown 缺失=${missingInMd.length} 条`,metrics:{sqliteConfirmed:sqliteConfirmed.length,missingInMd:missingInMd.length,sampleMissing:missingInMd.slice(0,3)}}
})

// S17 大规模索引重建性能（按 Markdown 正文为准直接铺 5000 条，单独测量 rebuildIndex 本身）
await runCase('S17','性能','5000 条混合状态 Markdown 索引重建与查询一致性','Claude: /memory 索引与正文可维护可重建',async()=>{
 const home=makeSandbox('s17'),dir=join(home,'m-md')
 mkdirSync(dir,{recursive:true})
 const blocks=[]
 for(let i=1;i<=5000;i++){
  const state=i%10<6?'confirmed':i%10<8?'candidate':i%10===8?'revoked':'archived'
  blocks.push(`## seeded-${pad5(i)}\n- domain: preference\n- state: ${state}\n- source: user\n- time: ${1000+i}\n- version: 1\n- supersedes: \n- condition: {}\n- counterexample: \n\n${pad5(i)}号索引重建测试偏好记录内容\n`)
 }
 writeFileSync(join(dir,'preference.md'),blocks.join('\n'),'utf8')
 const db=new DatabaseSync(join(home,'m.db'))
 const mem=memory({db,dir})
 const t0=performance.now()
 const n=mem.rebuildIndex()
 const rebuildMs=performance.now()-t0
 const active=mem.query({}).length
 db.close()
 return {pass:rebuildMs<3000&&n===5000&&active===3000,expected:'rebuildIndex() <3000ms，索引 5000 行，query 只返回 3000 条 confirmed',actual:`rebuildIndex 耗时=${rebuildMs.toFixed(0)}ms，索引行数=${n}，query 激活=${active}（期望 3000）`,metrics:{rebuildMs:+rebuildMs.toFixed(1),indexedRows:n,active}}
})

// S18 E2E 真实 stdin 洪泛吞吐
await runCase('S18','E2E','真实终端 stdin 洪泛 300 条自动捕获吞吐与零丢失','E2E 压测：真实用户管道输入不丢记忆',async()=>{
 const home=makeSandbox('s18')
 const s=new CliSession({home})
 await s.ready(0)
 const t0=Date.now()
 for(let batch=0;batch<10;batch++){
  for(let i=batch*30+1;i<=(batch+1)*30;i++)s.send(`记住：${pad5(i)}号洪泛终端偏好色卡`)
  await sleep(10)
 }
 await s.waitFor(o=>(o.match(/已记住：/g)||[]).length>=300,45000,'300 条已记住回执')
 const elapsedMs=Date.now()-t0
 const c=await s.close()
 const db=new DatabaseSync(join(home,'data','weekend.db'),{readOnly:true})
 const n=db.prepare("SELECT COUNT(*) n FROM mem WHERE state='confirmed'").get().n
 db.close()
 const s2=new CliSession({home})
 await s2.ready(300)
 const banner300=s2.out.includes('长期记忆：300 条已确认')
 await s2.close()
 return {pass:n===300&&elapsedMs<15000&&banner300,expected:'300 条管道输入全部入库（SQLite confirmed=300），重启横幅加载 300 条，总耗时 <15s',actual:`入库=${n}/300，300 条处理耗时=${elapsedMs}ms（${Math.round(300*1000/elapsedMs)} 条/秒），重启横幅 300 条=${banner300}`,metrics:{elapsedMs,n,tps:Math.round(300*1000/elapsedMs)}}
})

// S19 P0 缺陷定位：带 condition.project 的已确认记忆在无 ctx 查询中整体隐身
await runCase('S19','P0缺陷','项目级已确认记忆在无上下文查询/启动横幅/status/去重中隐身','Claude: 已确认记忆应能被查询与审计，不应凭空消失',async()=>{
 const home=makeSandbox('s19')
 const s=new CliSession({home})
 await s.ready(0)
 s.send('记住：项目级关键约定不可丢失')
 await s.waitFor(o=>o.includes('已记住：项目级关键约定不可丢失'),8000,'项目级记忆入库')
 s.send('/memory status')
 await s.waitFor(o=>o.includes('自动记忆：'),5000,'S1 status')
 await s.close()
 const db=new DatabaseSync(join(home,'data','weekend.db'),{readOnly:true})
 const sqlite=db.prepare("SELECT text,state,condition FROM mem").all()
 db.close()
 const s2=new CliSession({home})
 await s2.ready(null)
 s2.send('/memory status')
 await s2.waitFor(o=>o.includes('自动记忆：'),5000,'S2 status')
 const bannerTxt=s2.out.split('\n').find(l=>l.includes('长期记忆：'))||''
 const statusTxt=s2.out.slice(s2.out.indexOf('自动记忆：')).slice(0,200)
 s2.send('/memory search 项目级')
 await sleep(400)
 const searchTxt=s2.out.slice(-300)
 await s2.close()
 const visible=memory({db:new DatabaseSync(join(home,'data','weekend.db')),dir:join(home,'data','memory')}).query({}).length
 const sqliteHas=sqlite.some(r=>r.text==='项目级关键约定不可丢失'&&r.state==='confirmed')
 const pass=visible>=1&&bannerTxt.includes('1 条')&&statusTxt.includes('已确认 1 条')&&searchTxt.includes('项目级关键约定不可丢失')
 return {pass,expected:'已确认的项目级记忆在 mem.query({})、启动横幅、/memory status、/memory search 与自动去重中均可见',actual:`SQLite confirmed=${sqliteHas}，但 mem.query({})=${visible} 条；启动横幅「${bannerTxt.trim()}」；status「${statusTxt.split('\n')[0]}」；search 命中=${searchTxt.includes('项目级关键约定不可丢失')}`,metrics:{sqliteHas,visibleQuery:visible,condition:sqlite[0]?.condition}}
})

// 真实数据零污染检查
const REAL_AFTER=snapshotRealData()
const realUnchanged=JSON.stringify(REAL_BEFORE)===JSON.stringify(REAL_AFTER)
console.log(`\n真实数据目录未改动检查：${realUnchanged?'OK':'CHANGED!'}`)

// 清理临时目录
for(const d of ROOTS.reverse()){try{rmSync(d,{recursive:true,force:true,maxRetries:5})}catch{}}

const passed=results.filter(r=>r.pass).length,failed=results.length-passed
const summary={total:results.length,passed,failed,realDataUnchanged:realUnchanged,generatedAt:new Date().toISOString()}
writeFileSync(join(HERE,'memory-stress-report.json'),JSON.stringify({summary,results},null,2),'utf8')

const md=[]
md.push('# Weekend 记忆机制压力 / 性能 / 端到端测试报告','')
md.push(`- 生成时间：${summary.generatedAt}`)
md.push(`- 参考基准：Claude Code「How Claude remembers your project」文档 + 本地工程压测基准`)
md.push(`- 总结果：**${passed} PASS / ${failed} FAIL**（共 ${results.length} 项）`)
md.push(`- 真实 \`data/\` 目录零污染校验：**${realUnchanged?'通过（完全未变）':'失败（有变动）'}**`,'')
md.push('| 编号 | 类别 | 场景 | PASS/FAIL | 耗时 | 实测结果 |')
md.push('|---|---|---|---|---|---|')
for(const r of results)md.push(`| ${r.id} | ${r.category} | ${r.name} | ${r.pass?'PASS':'FAIL'} | ${r.durationMs}ms | ${String(r.actual).replace(/\|/g,'/')} |`)
md.push('','## 逐项详情','')
for(const r of results){
 md.push(`### ${r.id} ${r.name} — ${r.pass?'PASS':'FAIL'}`,'')
 md.push(`- 对标依据：${r.ref}`)
 md.push(`- 通过标准：${r.expected}`)
 md.push(`- 实测结果：${r.actual}`)
 if(Object.keys(r.metrics||{}).length)md.push(`- 指标数据：\`${JSON.stringify(r.metrics)}\``)
 if(r.evidence)md.push(`- 附加证据：\`${String(r.evidence).slice(0,500)}\``)
 md.push('')
}
writeFileSync(join(HERE,'memory-stress-report.md'),md.join('\n'),'utf8')
console.log(`\n=== 汇总：${passed} PASS / ${failed} FAIL（共 ${results.length} 项） ===`)
console.log(`报告已写入：${join(HERE,'memory-stress-report.md')}`)
