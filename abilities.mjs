import {spawn} from 'node:child_process'
import {readFileSync,existsSync,readdirSync} from 'node:fs'
import {join,isAbsolute} from 'node:path'
// P1-10 能力中心核心：manifest 注册、发现≠安装≠启用≠授权、SKILL.md 兼容、
// MCP stdio 客户端（发现→询问→许可→调用→断开→重连→撤权→禁用→卸载→升级回退）。
// 新权限默认不继承；未知项目打开不自动执行；候选失败不替换正式能力。
export const TYPES=['Tool','Skill','Connector','Agent','Workflow','Knowledge','Extension']
const STATES=['discovered','installed','enabled','disabled','uninstalled']
export function abilities({db,dir,spawnFn=spawn,execPath=process.execPath}={}){
 if(!db)throw Error('abilities needs db')
 db.exec(`CREATE TABLE IF NOT EXISTS abilities(id TEXT PRIMARY KEY,version TEXT,type TEXT,scope TEXT,source TEXT,entry TEXT,deps TEXT,permissions TEXT,health TEXT,state TEXT,tests TEXT,granted TEXT,manifest TEXT,prev TEXT)`)
 const sql=s=>db.prepare(s),clients=new Map()
 function tx(fn){db.exec('BEGIN IMMEDIATE');try{const v=fn();db.exec('COMMIT');return v}catch(e){db.exec('ROLLBACK');throw e}}
 function get(id){const r=sql('SELECT * FROM abilities WHERE id=?').get(id);if(!r)throw Error('unknown ability');return {...r,deps:JSON.parse(r.deps),permissions:JSON.parse(r.permissions),tests:JSON.parse(r.tests),granted:JSON.parse(r.granted)}}
 function setState(id,state){sql('UPDATE abilities SET state=? WHERE id=?').run(state,id)}
 function validate(m){
  if(!m||typeof m.id!=='string'||!m.id.trim()||typeof m.version!=='string'||!m.version)throw Error('manifest needs id and version')
  if(!TYPES.includes(m.type))throw Error('unknown type')
  if(typeof m.scope!=='string'||typeof m.source!=='string'||typeof m.entry!=='string')throw Error('manifest needs scope/source/entry')
  if(!Array.isArray(m.permissions)||m.permissions.some(p=>typeof p!=='string'))throw Error('permissions must be string array')
  if(!Array.isArray(m.deps??[])||!Array.isArray(m.tests??[]))throw Error('deps/tests must be arrays')
  return {deps:[],tests:[],health:'unknown',...m}
 }
 function discover(manifest){
  const m=validate(manifest)
  return tx(()=>{
   if(sql('SELECT 1 FROM abilities WHERE id=?').get(m.id))throw Error('already registered, use upgrade')
   sql('INSERT INTO abilities VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)').run(m.id,m.version,m.type,m.scope,m.source,m.entry,JSON.stringify(m.deps),JSON.stringify(m.permissions),m.health,'discovered',JSON.stringify(m.tests),'[]',JSON.stringify(m))
   return get(m.id)
  })
 }
 function install(id){const a=get(id);if(a.state!=='discovered')throw Error('install requires discovered');setState(id,'installed');return get(id)}
 function enable(id){const a=get(id);if(!['installed','disabled'].includes(a.state))throw Error('enable requires installed/disabled');setState(id,'enabled');return get(id)}
 function disable(id){const a=get(id);if(a.state!=='enabled')throw Error('not enabled');disconnect(id);setState(id,'disabled');return get(id)}
 function authorize(id,perms){
  const a=get(id);if(a.state!=='enabled')throw Error('authorize requires enabled')
  if(!Array.isArray(perms)||!perms.length||perms.some(p=>!a.permissions.includes(p)))throw Error('permission not in manifest')
  sql('UPDATE abilities SET granted=? WHERE id=?').run(JSON.stringify([...new Set(perms)]),id);return get(id)
 }
 function revoke(id){const a=get(id);disconnect(id);sql("UPDATE abilities SET granted='[]' WHERE id=?").run(id);return get(id)}
 function uninstall(id){get(id);disconnect(id);setState(id,'uninstalled');sql("UPDATE abilities SET granted='[]' WHERE id=?").run(id);return get(id)}
 // 升级：候选健康检查失败不替换正式能力；成功则新权限不继承（只保留旧授权∩新清单）。
 function upgrade(id,manifest){
  const a=get(id),m=validate(manifest)
  if(m.id!==id)throw Error('id mismatch')
  if(m.health!=='ok')throw Error('candidate failed health check, official kept')
  if(a.state==='uninstalled')throw Error('uninstalled')
  disconnect(id)
  const granted=a.granted.filter(p=>m.permissions.includes(p))
  tx(()=>{sql('UPDATE abilities SET version=?,type=?,scope=?,source=?,entry=?,deps=?,permissions=?,health=?,tests=?,granted=?,manifest=?,prev=? WHERE id=?')
   .run(m.version,m.type,m.scope,m.source,m.entry,JSON.stringify(m.deps),JSON.stringify(m.permissions),m.health,JSON.stringify(m.tests),JSON.stringify(granted),JSON.stringify(m),a.manifest,id)})
  return {...get(id),newPermissions:m.permissions.filter(p=>!a.permissions.includes(p))}
 }
 function rollback(id){
  const a=get(id);if(!a.prev)throw Error('no previous version')
  const m=JSON.parse(a.prev);disconnect(id)
  const granted=a.granted.filter(p=>m.permissions.includes(p))
  tx(()=>{sql('UPDATE abilities SET version=?,type=?,scope=?,source=?,entry=?,deps=?,permissions=?,health=?,tests=?,granted=?,manifest=?,prev=NULL WHERE id=?')
   .run(m.version,m.type,m.scope,m.source,m.entry,JSON.stringify(m.deps),JSON.stringify(m.permissions),m.health,JSON.stringify(m.tests),JSON.stringify(granted),a.prev,id)})
  return get(id)
 }
 // MCP stdio JSON-RPC 客户端。仅连接已启用的 Connector；调用还需授权。
 async function connect(id){
  const a=get(id)
  if(a.type!=='Connector')throw Error('not a connector')
  if(a.state!=='enabled')throw Error('connect requires enabled')
  if(clients.has(id))throw Error('already connected')
  const entry=isAbsolute(a.entry)?a.entry:join(dir??'',a.entry)
  const child=spawnFn(execPath,[entry],{stdio:['pipe','pipe','pipe']})
  const pending=new Map();let seq=0,buf=''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data',d=>{buf+=d;let i
   while((i=buf.indexOf('\n'))>=0){const line=buf.slice(0,i);buf=buf.slice(i+1)
    if(!line.trim())continue
    let msg;try{msg=JSON.parse(line)}catch{continue}
    const p=pending.get(msg.id);if(!p)continue;pending.delete(msg.id)
    msg.error?p.reject(Error(msg.error.message)):p.resolve(msg.result)}})
  child.on('exit',()=>{for(const p of pending.values())p.reject(Error('disconnected'));pending.clear();if(clients.get(id)===client)clients.delete(id)})
  function rpc(method,params){return new Promise((resolve,reject)=>{
   const mid=++seq;pending.set(mid,{resolve,reject})
   const t=setTimeout(()=>{if(pending.has(mid)){pending.delete(mid);reject(Error('rpc timeout'))}},5000);t.unref()
   child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:mid,method,params})+'\n')
  })}
  const client={child,rpc,tools:null}
  clients.set(id,client)
  await rpc('initialize',{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'weekend',version:'0.0.0'}})
  client.tools=(await rpc('tools/list')).tools
  return client.tools
 }
 function disconnect(id){const c=clients.get(id);if(!c)return false;c.child.kill();clients.delete(id);return true}
 function connected(id){return clients.has(id)}
 async function call(id,tool,args={}){
  const a=get(id)
  if(a.state!=='enabled')throw Error('not enabled')
  if(!a.granted.includes(tool))throw Error('not authorized for '+tool)
  if(a.type==='Connector'){
   const c=clients.get(id);if(!c)throw Error('not connected')
   if(!c.tools.some(t=>t.name===tool))throw Error('unknown tool')
   return await c.rpc('tools/call',{name:tool,arguments:args})
  }
  throw Error('only Connector is executable in this core')
 }
 // SKILL.md 兼容：只解析 name/description；scripts/references 按需加载。
 function loadSkill(skillDir,{temporary=false}={}){
  const md=readFileSync(join(skillDir,'SKILL.md'),'utf8')
  const fm=md.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if(!fm)throw Error('SKILL.md needs frontmatter')
  const meta=Object.fromEntries(fm[1].split(/\r?\n/).map(l=>{const i=l.indexOf(':');return i<0?null:[l.slice(0,i).trim(),l.slice(i+1).trim()]}).filter(Boolean))
  if(!meta.name||!meta.description)throw Error('SKILL.md needs name and description')
  const id='skill:'+meta.name,old=sql('SELECT state FROM abilities WHERE id=?').get(id)
  if(old&&old.state!=='uninstalled')throw Error('skill already loaded')
  if(old)sql('DELETE FROM abilities WHERE id=?').run(id) // 已卸载的临时技能允许重新热加载
  discover({id,version:meta.version??'0.0.0',type:'Skill',scope:temporary?'temporary':'project',source:skillDir,entry:join(skillDir,'SKILL.md'),deps:[],permissions:[],health:'ok',tests:[]})
  install(id);enable(id)
  return {...get(id),description:meta.description,body:md.slice(fm[0].length).trim()}
 }
 function resource(id,name){
  const a=get(id);if(a.type!=='Skill')throw Error('not a skill')
  if(!/^(scripts|references|assets|examples|tests)[\\/][\w.\-\\/]+$/.test(name)||name.includes('..'))throw Error('invalid resource')
  return readFileSync(join(a.source,name),'utf8')
 }
 function unloadSkill(id){const a=get(id);if(a.scope!=='temporary')throw Error('only temporary skill can hot-unload');return uninstall(id)}
 // 未知项目打开：只发现，不安装、不启用、不执行。
 function openProject(projectDir){
  const mf=join(projectDir,'abilities.json')
  if(!existsSync(mf))return []
  const list=JSON.parse(readFileSync(mf,'utf8'))
  return list.map(m=>sql('SELECT 1 FROM abilities WHERE id=?').get(m.id)?get(m.id):discover(m))
 }
 function list(){return sql('SELECT id,version,type,state,granted FROM abilities').all().map(r=>({...r,granted:JSON.parse(r.granted)}))}
 return {discover,install,enable,disable,authorize,revoke,uninstall,upgrade,rollback,connect,disconnect,connected,call,loadSkill,resource,unloadSkill,openProject,get,list}
}