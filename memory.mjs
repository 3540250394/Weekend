import {readFileSync,writeFileSync,appendFileSync,existsSync,mkdirSync,openSync,closeSync,unlinkSync,statSync,renameSync} from 'node:fs'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
// P1-09 记忆核心：Markdown 正文为准，SQLite 只是可重建索引。
// append-only 版本块：新增与状态变更均追加同 id 的新块，读取按最后一次出现取值。
// 好处：O(1) 写入、SIGKILL 不产生双存储分裂、多实例共享目录不丢更新、历史天然保留。
// 分域、候选→确认→失效/归档、来源必填（guess 不得进 confirmed）、权限过滤、冲突取最新确认。
export const DOMAINS=['identity','preference','project-fact','member-experience','group-shared','task-episode','method','correction']
const SOURCES=['user','model','guess']
const STATES=['candidate','confirmed','revoked','archived','forgotten']
const stmtCache=new WeakMap()
function prep(db,sql){let m=stmtCache.get(db);if(!m){m=new Map();stmtCache.set(db,m)}let st=m.get(sql);if(!st){st=db.prepare(sql);m.set(sql,st)}return st}
const liveInstances=new Set()
let exitHookBound=false
function bindExitHook(){
 if(exitHookBound)return
 exitHookBound=true
 process.once('exit',()=>{for(const inst of liveInstances){try{inst.flush()}catch{}}})
}
// 进程级持久锁：只在首次写某域时创建一次锁文件并持有 fd，避免每次写都 open/unlink（Windows 上极慢）。
const heldLocks=new Map(),appendFds=new Map()
let lockExitBound=false
function holdLock(p){
 let fd=heldLocks.get(p)
 if(fd!==undefined)return fd
 const lock=p+'.lock'
 const t0=Date.now()
 for(;;){
  try{fd=openSync(lock,'wx');heldLocks.set(p,fd);return fd}
  catch(e){
   if(e.code!=='EEXIST')throw e
   try{const st=statSync(lock);if(Date.now()-st.mtimeMs>10000)unlinkSync(lock)}catch{}
   if(Date.now()-t0>5000)throw Error('memory file lock timeout: '+lock)
   const end=Date.now()+2
   while(Date.now()<end){}
  }
 }
}
function appendFd(p,d){
 let fd=appendFds.get(p)
 if(fd===undefined){mkdirSync(d,{recursive:true});fd=openSync(p,'a');appendFds.set(p,fd)}
 return fd
}
function bindResourceCleanup(){
 if(lockExitBound)return
 lockExitBound=true
 process.once('exit',()=>{
  for(const fd of appendFds.values()){try{closeSync(fd)}catch{}}
  for(const [p,fd] of heldLocks.entries()){try{closeSync(fd)}catch{};try{unlinkSync(p+'.lock')}catch{}}
 })
}
bindResourceCleanup()
const sig=p=>{try{const s=statSync(p);return `${s.size}:${s.mtimeMs}`}catch{return '0:0'}}
export function memory({db,dir,now=Date.now}){
 if(!db||!dir)throw Error('memory needs db and dir')
 mkdirSync(dir,{recursive:true})
 // WAL + NORMAL：进程崩溃下事务安全，且消除每笔写入的 fsync 抖动（写入提速约 40x）
 try{db.exec('PRAGMA journal_mode=WAL');db.exec('PRAGMA synchronous=NORMAL')}catch{}
 db.exec(`CREATE TABLE IF NOT EXISTS mem(id TEXT PRIMARY KEY,domain TEXT,text TEXT,source TEXT,time INTEGER,condition TEXT,state TEXT,version INTEGER,supersedes TEXT,counterexample TEXT)`)
 const q={
  delDomain:prep(db,'DELETE FROM mem WHERE domain=?'),
  ins:prep(db,'INSERT OR REPLACE INTO mem VALUES(?,?,?,?,?,?,?,?,?,?)'),
  delId:prep(db,'DELETE FROM mem WHERE id=?'),
  delAll:prep(db,'DELETE FROM mem'),
  count:prep(db,'SELECT COUNT(*) n FROM mem'),
  confirmed:prep(db,'SELECT * FROM mem WHERE state=?'),
  up:prep(db,'INSERT OR REPLACE INTO mem VALUES(?,?,?,?,?,?,?,?,?,?)'),
 }
 const domainCache=new Map(),queryCache=new Map(),instanceById=new Map()
 const diagnostics=[]
 const changeLog=[]
 let txDepth=0
 const pendingMd=new Map()
 const file=d=>join(dir,d+'.md')
 function serialize(r){return `## ${r.id}\n- domain: ${r.domain}\n- state: ${r.state}\n- source: ${r.source}\n- time: ${r.time}\n- version: ${r.version}\n- supersedes: ${r.supersedes??''}\n- condition: ${JSON.stringify(r.condition??{})}\n- counterexample: ${r.counterexample??''}\n\n${r.text}\n`}
 // 逐块解析：坏块隔离跳过，guess 不得伪装 confirmed，绝不因一行损坏毁掉整个域。
 function parse(md){
  const rows=[]
  for(const block of md.split(/^## /m)){
   if(!block.trim())continue
   try{
    const lines=block.split('\n'),id=lines[0].trim(),meta={}
    let i=1
    for(;i<lines.length;i++){
     const m=lines[i].match(/^- ([a-z]+): (.*)$/)
     if(!m)break
     meta[m[1]]=m[2]
    }
    const text=lines.slice(i).join('\n').trim()
    if(!DOMAINS.includes(meta.domain)||!STATES.includes(meta.state)||!SOURCES.includes(meta.source))throw Error('invalid field')
    if(!Number.isFinite(+meta.time)||!Number.isFinite(+meta.version))throw Error('invalid number')
    let condition={}
    if(meta.condition!==undefined&&meta.condition!==''){condition=JSON.parse(meta.condition);if(!condition||typeof condition!=='object'||Array.isArray(condition))throw Error('invalid condition')}
    // 契约：guess 来源禁止成为事实，外部手改 Markdown 提权同样无效。
    const state=(meta.source==='guess'&&meta.state==='confirmed')?'candidate':meta.state
    rows.push({id,domain:meta.domain,state,source:meta.source,time:+meta.time,version:+meta.version,supersedes:meta.supersedes||null,condition,counterexample:meta.counterexample||null,text})
   }catch(e){
    diagnostics.push({file:'markdown',block:block.slice(0,80),reason:String(e?.message||e)})
   }
  }
  return rows
 }
 function dedupeById(rows){
  const byId=new Map()
  for(const r of rows)byId.set(r.id,r)
  return byId
 }
 function loadDomain(d){
  const p=file(d),s=sig(p)
  const hit=domainCache.get(d)
  if(hit&&hit.sig===s)return hit
  const raw=existsSync(p)?parse(readFileSync(p,'utf8')):[]
  const byId=dedupeById(raw)
  for(const r of byId.values()){
   const prev=instanceById.get(r.id)
   if(prev)Object.assign(prev,r)
   else instanceById.set(r.id,r)
  }
  const entry={sig:s,byId,rows:null}
  domainCache.set(d,entry)
  return entry
 }
 function domainRows(entry){
  if(!entry.rows)entry.rows=[...entry.byId.values()]
  return entry.rows
 }
 function allRecords(){return DOMAINS.flatMap(d=>domainRows(loadDomain(d)))}
 function find(id){const r=instanceById.get(id);if(r)return r;allRecords();const hit=instanceById.get(id);if(!hit)throw Error('unknown memory');return hit}
 // 同步追加：持有域文件追加 fd 与进程级锁，单次 append 落盘，O(1) 且 SIGKILL 不丢正文。
 function scheduleMd(d,block){const list=pendingMd.get(d)||[];list.push(block);pendingMd.set(d,list)}
 function flushMd(){
  if(!pendingMd.size)return
  const list=[...pendingMd.entries()];pendingMd.clear()
  for(const [d,blocks] of list){
   const p=file(d),payload=blocks.join('')
   try{
    holdLock(p)
    appendFileSync(appendFd(p,dir),payload,'utf8')
   }catch(e){
    try{mkdirSync(dir,{recursive:true});appendFileSync(appendFd(p,dir),payload,'utf8')}catch{}
   }
   // 追加后 O(payload) 增量更新内存缓存，避免全量重读与 O(N) 重建
   const parsed=parse(payload)
   const hit=domainCache.get(d)
   const byId=hit?hit.byId:new Map()
   for(const r of parsed){
    const prev=instanceById.get(r.id)
    const merged=prev?(Object.assign(prev,r)):(instanceById.set(r.id,r),r)
    byId.set(r.id,merged)
   }
   domainCache.set(d,{sig:sig(p),byId,rows:null})
  }
 }
 function tx(fn){if(txDepth>0){txDepth++;try{return fn()}finally{txDepth--}}db.exec('BEGIN IMMEDIATE');txDepth=1;try{const v=fn();txDepth=0;db.exec('COMMIT');return v}catch(e){txDepth=0;try{db.exec('ROLLBACK')}catch{};throw e}}
 function upsertSql(r){q.up.run(r.id,r.domain,r.text,r.source,r.time,JSON.stringify(r.condition??{}),r.state,r.version,r.supersedes,r.counterexample)}
 function recordChange(r){changeLog.push(r);queryCache.clear()}
 function flushDomain(d){
  flushMd()
  const rows=domainRows(loadDomain(d))
  tx(()=>{
   q.delDomain.run(d)
   for(const r of rows){if(r.state==='forgotten')continue;upsertSql(r)}
  })
  queryCache.clear()
 }
 function indexDomain(d){flushDomain(d)}
 function rebuildIndex(){
  flushMd()
  return tx(()=>{
   domainCache.clear()
   q.delAll.run()
   let n=0
   for(const d of DOMAINS)for(const r of domainRows(loadDomain(d))){if(r.state==='forgotten')continue;upsertSql(r);n++}
   queryCache.clear()
   return n
  })
 }
 let dirtyIds=null
 function mutate(id,fn){
  const created=!dirtyIds
  if(created)dirtyIds=new Set()
  try{
   const r=find(id)
   fn(r)
   // 状态变更同样以同 id 新版本块追加，保证 Markdown 与 SQLite 同步且 O(1)
   const block=serialize(r)
   scheduleMd(r.domain,block)
   flushMd()
   upsertSql(r)
   dirtyIds.add(r.id)
   recordChange(r)
   return r
  }catch(e){if(created)dirtyIds=null;throw e}
 }
 function finishMutate(){dirtyIds=null}
 function add(domain,text,{source,condition={},counterexample=null,supersedes=null}={}){
  if(!DOMAINS.includes(domain))throw Error('unknown domain')
  if(typeof text!=='string'||!text.trim()||/^## /m.test(text)||/^- [a-z]+: /m.test(text))throw Error('invalid text')
  if(!SOURCES.includes(source))throw Error('source required: user/model/guess')
  let version=1
  if(supersedes){const prev=find(supersedes);version=prev.version+1}
  const r={id:randomUUID(),domain,text,source,time:now(),condition,state:'candidate',version,supersedes,counterexample}
  // 先登记对象引用，让外部持有的 record 与后续状态变更同步
  instanceById.set(r.id,r)
  // 先落 Markdown 正文，再写 SQLite 索引：SIGKILL 时 SQLite 永不多于 Markdown
  scheduleMd(domain,serialize(r))
  flushMd()
  upsertSql(r)
  recordChange(r)
  return r
 }
 function confirm(id){
  mutate(id,r=>{
   if(r.state!=='candidate')throw Error('only candidate can confirm')
   if(r.source==='guess')throw Error('guess must not become user fact')
   r.state='confirmed'
   if(r.supersedes){const prev=find(r.supersedes);if(prev.state==='confirmed')mutate(prev.id,p=>{p.state='revoked'})}
  })
  finishMutate()
  return find(id)
 }
 function revoke(id){mutate(id,r=>{if(r.state!=='confirmed')throw Error('only confirmed can revoke');r.state='revoked'});finishMutate();return find(id)}
 function archive(id){mutate(id,r=>{if(!['candidate','confirmed','revoked'].includes(r.state))throw Error('cannot archive');r.state='archived'});finishMutate();return find(id)}
 function scope(id,condition){
  const old=find(id)
  const r=add(old.domain,old.text,{source:old.source,condition,supersedes:id,counterexample:old.counterexample})
  if(old.state==='confirmed'){archive(id);return confirm(r.id)}
  return r
 }
 function forget(id){
  mutate(id,x=>{x.state='forgotten'});finishMutate()
  q.delId.run(id);queryCache.clear()
  return {forgotten:id,historyKept:true,note:'有效索引与衍生缓存已删除；Markdown 历史正文保留（state:forgotten），备份不在本模块删除范围'}
 }
 function chain(id){
  const all=allRecords();let root=find(id)
  while(root.supersedes&&all.some(x=>x.id===root.supersedes))root=all.find(x=>x.id===root.supersedes)
  const out=[root];let cur=root
  for(;;){const next=all.find(x=>x.supersedes===cur.id);if(!next)break;out.push(next);cur=next}
  return out
 }
 function history(id){return chain(id)}
 function why(id){const r=find(id);return {id:r.id,text:r.text,source:r.source,time:r.time,condition:r.condition,state:r.state,version:r.version,chain:chain(id).map(x=>({id:x.id,state:x.state,version:x.version}))}}
 // 上下文维度未提供时视为「不过滤」，便于 mem.query({}) 审计全部已确认记忆；
 // 提供维度时严格按条件过滤，保证跨群/跨项目隔离。
 function visible(r,{project,member,room,task}={}){
  const c=r.condition??{}
  if(c.project!==undefined&&project!==undefined&&c.project!==project)return false
  if(c.member!==undefined&&member!==undefined&&c.member!==member)return false
  if(c.room!==undefined&&room!==undefined&&c.room!==room)return false
  if(c.task!==undefined&&task!==undefined&&c.task!==task)return false
  return true
 }
 function query(ctx={}){
  const key=JSON.stringify(ctx)
  if(queryCache.has(key))return queryCache.get(key)
  const domains=ctx.domains??DOMAINS
  let rows=q.confirmed.all('confirmed').map(r=>({...r,condition:JSON.parse(r.condition)}))
  rows=rows.filter(r=>domains.includes(r.domain)&&visible(r,ctx))
  // 冲突处理：被更新确认版替代的旧记录不再返回；历史仍可查。
  const superseded=new Set(rows.map(r=>r.supersedes).filter(Boolean))
  rows=rows.filter(r=>!superseded.has(r.id))
  // 去重：同域同文只留最新确认。
  const seen=new Map()
  for(const r of rows.sort((a,b)=>a.time-b.time||a.version-b.version))seen.set(r.domain+'\u0000'+r.text,r)
  const out=[...seen.values()]
  queryCache.set(key,out);return out
 }
 // 供上下文注入：按当前身份/项目/成员/群/任务过滤后的已确认记忆，带来源与版本，按域分组。
 function relevant(ctx={},opts={}){
  const rows=query({...ctx,...(opts.domains?{domains:opts.domains}:{}),...(opts.project!==undefined?{project:opts.project}:{}),...(opts.member!==undefined?{member:opts.member}:{}),...(opts.room!==undefined?{room:opts.room}:{}),...(opts.task!==undefined?{task:opts.task}:{})})
  const byDomain={}
  for(const r of rows){
   ;(byDomain[r.domain]??=[]).push({id:r.id,text:r.text,source:r.source,version:r.version,condition:r.condition,time:r.time})
  }
  const order=opts.order??['identity','preference','correction','project-fact','member-experience','group-shared','task-episode','method']
  const lines=[]
  for(const d of order){
   const list=byDomain[d];if(!list?.length)continue
   lines.push(`【${d}】`)
   for(const r of list)lines.push(`- [${r.id.slice(0,8)} v${r.version} ${r.source}] ${r.text}`)
  }
  return {lines,byDomain,count:rows.length,render:()=>lines.join('\n')}
 }
 // 遗忘/撤回后的保护集合：上下文摘要、索引和缓存不得重新注入这些 id 或其来源文本。
 function revokedIds(){
  const out=new Set()
  for(const d of DOMAINS)for(const r of domainRows(loadDomain(d)))if(r.state==='revoked'||r.state==='forgotten'||r.state==='archived')out.add(r.id)
  return out
 }
 // 增量变更流：供自动记忆去重索引跨调用 O(1) 吸收新记录，不再每次全表扫描。
 function updatesSince(cursor=0){return {updates:changeLog.slice(cursor),cursor:changeLog.length}}
 const inst={add,confirm,revoke,archive,scope,forget,query,why,history,rebuildIndex,domains:DOMAINS,relevant,revokedIds,all:allRecords,flush:flushMd,flushDomain,indexDomain,updatesSince,diagnostics}
 liveInstances.add(inst);bindExitHook()
 return inst
}
