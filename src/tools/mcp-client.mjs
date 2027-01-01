// MCP 工具动态集成：多作用域配置 → 连接（stdio / HTTP）→ tools/list 发现 →
// 名称规范化 mcp__<server>__<tool> → 注入工具池 → 子 Agent 继承 → instructions 注入系统提示词。
// 连接状态：connected / needs-auth / pending / failed / disabled。
import {spawn} from 'node:child_process'
import {readFileSync,existsSync} from 'node:fs'
import path from 'node:path'

export function normalizeMcpToolName(server,tool){
 const s=String(server).replace(/[^a-zA-Z0-9_-]/g,'-')
 const t=String(tool).replace(/[^a-zA-Z0-9_]/g,'_')
 return `mcp__${s}__${t}`
}
export function isMcpToolName(name){return typeof name==='string'&&name.startsWith('mcp__')}

function readJson(file){
 if(!file||!existsSync(file))return null
 try{return JSON.parse(readFileSync(file,'utf8'))}catch{return null}
}
// 四种作用域：managed < user < project < local，后者覆盖前者。
export function loadMcpConfig({root,home,managed=null}={}){
 const scopes=[]
 if(managed&&typeof managed==='object')scopes.push(['managed',managed])
 if(home){const u=readJson(path.join(home,'mcp.json'));if(u)scopes.push(['user',u])}
 if(root){const p=readJson(path.join(root,'mcp.json'));if(p)scopes.push(['project',p])}
 if(root){const l=readJson(path.join(root,'.weekend','mcp.json'));if(l)scopes.push(['local',l])}
 const servers={}
 for(const [scope,doc] of scopes){
  const map=doc.mcpServers&&typeof doc.mcpServers==='object'?doc.mcpServers:doc
  if(!map||typeof map!=='object')continue
  for(const [name,cfg] of Object.entries(map)){
   if(!cfg||typeof cfg!=='object')continue
   if(!cfg.command&&!cfg.url)continue
   servers[name]={...cfg,scope,disabled:!!cfg.disabled,needsAuth:!!(cfg.needsAuth||cfg.oauth)}
  }
 }
 return servers
}

export function createMcpRegistry({root,home,managed=null,spawnFn=spawn,fetchFn=fetch,timeoutMs=5000}={}){
 const records=new Map()
 for(const [name,cfg] of Object.entries(loadMcpConfig({root,home,managed})))records.set(name,{name,config:cfg,scope:cfg.scope,state:cfg.disabled?'disabled':cfg.needsAuth?'needs-auth':'pending',error:null,tools:[],instructions:'',client:null})
 const toolMap=new Map()

 function buildIndex(){
  toolMap.clear()
  for(const rec of records.values()){
   if(rec.state!=='connected')continue
   rec.exposed=[]
   for(const t of rec.tools){
    const name=normalizeMcpToolName(rec.name,t.name)
    rec.exposed.push({name,raw:t.name,server:rec.name})
    toolMap.set(name,{server:rec.name,raw:t.name})
   }
  }
 }
 function specsFor(rec){
  return rec.tools.map(t=>({type:'function',function:{name:normalizeMcpToolName(rec.name,t.name),description:t.description||`MCP ${rec.name} 工具 ${t.name}`,parameters:t.inputSchema&&typeof t.inputSchema==='object'?t.inputSchema:{type:'object',properties:{}}}}))
 }

 // 极简 stdio 客户端：按行 JSON-RPC。
 function stdioClient(cfg){
  const child=spawnFn(cfg.command,Array.isArray(cfg.args)?cfg.args:[],{stdio:['pipe','pipe','pipe'],env:{...process.env,...(cfg.env||{})}})
  const pending=new Map();let seq=0,buf='',dead=false
  child.stderr?.resume();child.on('error',err=>{dead=true;for(const p of pending.values()){clearTimeout(p.timer);p.reject(err)}pending.clear()})
  child.stdout?.setEncoding?.('utf8')
  child.stdout?.on?.('data',d=>{
   buf+=d;let i
   while((i=buf.indexOf('\n'))>=0){
    const line=buf.slice(0,i);buf=buf.slice(i+1)
    if(!line.trim())continue
    let msg;try{msg=JSON.parse(line)}catch{continue}
    const p=pending.get(msg.id);if(!p)continue
    pending.delete(msg.id);clearTimeout(p.timer)
    if(!msg.error&&p.method==='initialize')child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n')
    msg.error?p.reject(Error(msg.error.message||'MCP error')):p.resolve(msg.result)
   }
  })
  child.on?.('exit',()=>{dead=true;for(const p of pending.values()){clearTimeout(p.timer);p.reject(Error('MCP 连接已断开'))}pending.clear()})
  function rpc(method,params){
   if(dead)return Promise.reject(Error('MCP 连接已断开'))
   return new Promise((resolve,reject)=>{
    if(method==='initialize')params={protocolVersion:'2024-11-05',clientInfo:{name:'Weekend',version:'1.0'},capabilities:{},...params}
    const id=++seq,p={resolve,reject,method}
    p.timer=setTimeout(()=>{if(pending.has(id)){pending.delete(id);reject(Error('MCP rpc 超时'))}},timeoutMs);p.timer.unref?.()
    pending.set(id,p)
    try{child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params:params??{}})+'\n')}catch(e){pending.delete(id);clearTimeout(p.timer);reject(e)}
   })
  }
  // 关掉一个 stdio server。Windows 上必须连树一起杀：我们把 server 包在 `cmd.exe /c npx …`
  // 里，child.kill() 只杀 cmd，真正的 node/python 会被过继给系统继续跑 ——
  // 每个 /quit 漏一个，几轮下来机器上就躺着一排僵尸 MCP。
  const killTree=()=>{
   if(process.platform==='win32'&&child.pid)return spawn('taskkill',['/pid',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'})
   return child.kill?.()
  }
  return {rpc,close(){try{killTree()}catch{}},alive:()=>!dead}
 }
 // HTTP（Streamable HTTP / SSE 响应体）客户端。
 function httpClient(cfg){
  let seq=0
  async function rpc(method,params){
   const ctrl=new AbortController(),timer=setTimeout(()=>ctrl.abort(),timeoutMs);timer.unref?.()
   try{
    const res=await fetchFn(cfg.url,{method:'POST',signal:ctrl.signal,headers:{'content-type':'application/json',accept:'application/json, text/event-stream',...(cfg.headers||{}),...(cfg.token?{authorization:'Bearer '+cfg.token}:{})},body:JSON.stringify({jsonrpc:'2.0',id:++seq,method,params:params??{}})})
    if(res.status===401||res.status===403)throw Object.assign(Error('MCP 需要认证'),{code:'NEEDS_AUTH'})
    if(!res.ok)throw Error('MCP HTTP '+res.status)
    const ct=res.headers.get('content-type')||'';const text=await res.text()
    let msg
    if(ct.includes('text/event-stream')){
     const datas=text.split(/\r?\n/).filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trim())
     for(const d of datas.reverse()){try{msg=JSON.parse(d);break}catch{}}
    }else msg=JSON.parse(text)
    if(!msg)throw Error('MCP 响应为空')
    if(msg.error)throw Error(msg.error.message||'MCP error')
    return msg.result
   }finally{clearTimeout(timer)}
  }
  return {rpc,close(){},alive:()=>true}
 }

 async function connect(name){
  const rec=records.get(name);if(!rec)throw Error('未知 MCP 服务器：'+name)
  if(rec.config.disabled){rec.state='disabled';return rec}
  if(rec.config.needsAuth){rec.state='needs-auth';return rec}
  rec.state='pending';rec.error=null
  try{
   const client=rec.config.url?httpClient(rec.config):stdioClient(rec.config)
   const init=await client.rpc('initialize',{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'weekend',version:'1.0.0'}})
   const list=await client.rpc('tools/list',{})
   rec.client=client;rec.instructions=typeof init?.instructions==='string'?init.instructions:''
   rec.tools=Array.isArray(list?.tools)?list.tools.filter(t=>t&&typeof t.name==='string'):[]
   rec.state='connected'
  }catch(e){
   rec.state=e.code==='NEEDS_AUTH'?'needs-auth':'failed';rec.error=e.message
   try{rec.client?.close()}catch{}
   rec.client=null;rec.tools=[];rec.instructions=''
  }
  buildIndex();return rec
 }
 async function start(){await Promise.allSettled([...records.keys()].filter(n=>records.get(n).state==='pending').map(connect));return states()}
 function states(){return [...records.values()].map(r=>({name:r.name,scope:r.scope,state:r.state,error:r.error,tools:r.state==='connected'?(r.exposed||[]).map(x=>x.name):[],instructions:!!r.instructions}))}
 function tools({servers=null}={}){
  const allow=servers?new Set(servers):null,out=[]
  for(const rec of records.values()){
   if(rec.state!=='connected')continue
   if(allow&&!allow.has(rec.name))continue
   out.push(...specsFor(rec))
  }
  return out
 }
 function instructions({servers=null}={}){
  const allow=servers?new Set(servers):null,parts=[]
  for(const rec of records.values()){
   if(rec.state!=='connected'||!rec.instructions)continue
   if(allow&&!allow.has(rec.name))continue
   parts.push(`## ${rec.name}\n${rec.instructions}`)
  }
  return parts.length?'\n# MCP Server Instructions（连接状态可能随时变化，不缓存）\n'+parts.join('\n'):''
 }
 async function call(name,args={},signal){
  const hit=toolMap.get(name)
  if(!hit)throw Error('未知 MCP 工具：'+name)
  const rec=records.get(hit.server)
  if(!rec||rec.state!=='connected'||!rec.client)throw Error('MCP 服务器未连接：'+hit.server)
  // 支持 AbortSignal：MCP 服务挂死不响应时，用户 /stop 或任务超时能立即中止等待，不再卡满 80 分钟
  const p=Promise.resolve(rec.client.rpc('tools/call',{name:hit.raw,arguments:args&&typeof args==='object'?args:{}}))
  if(!signal)return p
  signal.throwIfAborted?.()
  return new Promise((resolve,reject)=>{
   const onAbort=()=>{signal.removeEventListener('abort',onAbort);reject(signal.reason instanceof Error?signal.reason:Object.assign(Error('已中止'),{name:'AbortError'}))}
   signal.addEventListener('abort',onAbort,{once:true})
   p.then(v=>{signal.removeEventListener('abort',onAbort);resolve(v)},e=>{signal.removeEventListener('abort',onAbort);reject(e)})
  })
 }
 function disable(name){const r=records.get(name);if(!r)throw Error('未知 MCP 服务器：'+name);try{r.client?.close()}catch{};r.client=null;r.config.disabled=true;r.state='disabled';buildIndex();return r}
 async function enable(name){const r=records.get(name);if(!r)throw Error('未知 MCP 服务器：'+name);r.config.disabled=false;return connect(name)}
 async function reconnect(name){const r=records.get(name);if(!r)throw Error('未知 MCP 服务器：'+name);try{r.client?.close()}catch{};r.client=null;r.config.disabled=false;return connect(name)}
 function closeAll(){for(const r of records.values()){try{r.client?.close()}catch{};r.client=null;r.state=r.config.disabled?'disabled':r.config.needsAuth?'needs-auth':'pending';r.error=null}buildIndex()}

 return {start,connect,reconnect,disable,enable,states,tools,instructions,call,isMcpTool:isMcpToolName,closeAll,
  get servers(){return [...records.keys()]}}
}
