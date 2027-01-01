// P0-05 会话与现场：四分路径、TOML 总配置、JSON 连接器/快捷键、SQLite 迁移、可逆备份。
// 纯函数 + 明确错误，不写 CLI；程序目录只读源，个人世界独立持久。
import {DatabaseSync} from 'node:sqlite'
import {createHash} from 'node:crypto'
import {dirname,join,resolve,sep,basename} from 'node:path'
import {homedir,tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {existsSync,mkdirSync,readdirSync,readFileSync,writeFileSync,renameSync,copyFileSync,rmSync,statSync,lstatSync} from 'node:fs'

export const CACHE_PREFIX='wk-cache-'
export const CONFIG_SECTIONS=['general','preferences','models','permissions','aliases']
export const FORBIDDEN_KEYS=new Set(['__proto__','constructor','prototype'])
const BARE=/^[A-Za-z0-9_-]+$/,SHORTCUT_KEY=/^(?:(?:Ctrl|Alt|Shift|Meta)\+)+[A-Za-z0-9/]$/
const isPlain=o=>o!==null&&typeof o==='object'&&!Array.isArray(o)&&Object.getPrototypeOf(o)===Object.prototype
const cmp=(a,b)=>a<b?-1:a>b?1:0
const sha=b=>createHash('sha256').update(b).digest('hex')
const norm=p=>resolve(process.platform==='win32'?String(p).toLowerCase():String(p))
const isInside=(p,parent)=>{const a=norm(p),b=norm(parent);return a!==b&&a.startsWith(b+sep)}
const clone=v=>Array.isArray(v)?v.map(clone):isPlain(v)?Object.fromEntries(Object.keys(v).sort(cmp).map(k=>[k,clone(v[k])])):v
function validateTomlValue(v){
 if(typeof v==='string'||typeof v==='boolean')return
 if(typeof v==='number'){if(!Number.isSafeInteger(v))throw Error('TOML 仅支持安全整数');return}
 if(Array.isArray(v)){for(const x of v){if(isPlain(x))throw Error('TOML 数组不支持内联表');validateTomlValue(x)};return}
 if(isPlain(v)){for(const k of Object.keys(v)){if(FORBIDDEN_KEYS.has(k))throw Error('禁止键 '+k);validateTomlValue(v[k])};return}
 throw Error('不支持的 TOML 值类型: '+(v===null?'null':typeof v))
}
function writeAtomic(file,text){
 mkdirSync(dirname(file),{recursive:true})
 const tmp=file+'.tmp-'+process.pid
 writeFileSync(tmp,text,'utf8');renameSync(tmp,file)
}

// ── 四分路径 ─────────────────────────────────────────────────────────
export function assertSeparation(paths){
 const pairs=[['home',resolve(paths.home)],['project',resolve(paths.project)],['program',resolve(paths.program)],['cache',resolve(paths.cache)]]
 for(let i=0;i<pairs.length;i++)for(let j=i+1;j<pairs.length;j++){
  const [na,a]=pairs[i],[nb,b]=pairs[j]
  if(norm(a)===norm(b)||isInside(a,b)||isInside(b,a))throw Error(`四分路径不得重合或包含: ${na}=${a} 与 ${nb}=${b}`)
 }
 return true
}
export function resolvePaths({home,projectRoot,programDir,cacheDir,env=process.env,homedir:homeFn=homedir,tmpdir:tmpFn=tmpdir}={}){
 const h=home??env.WK_HOME
 if(h!==undefined&&(typeof h!=='string'||!h.trim()))throw Error('WK_HOME 不能为空')
 const personal=resolve(h??join(homeFn(),'.weekend'))
 const root=resolve(projectRoot??process.cwd())
 const prog=resolve(programDir??join(dirname(fileURLToPath(import.meta.url)),'..','..'))
 const tmp=resolve(tmpFn())
 const key=createHash('sha256').update(personal+'\u0000'+root).digest('hex').slice(0,12)
 const cache=resolve(cacheDir??join(tmp,CACHE_PREFIX+key))
 const paths={home:personal,project:join(root,'.weekend'),program:prog,cache,cachePrefix:CACHE_PREFIX,tmpRoot:tmp,
  files:{config:join(personal,'config.toml'),connectors:join(personal,'connectors.json'),shortcuts:join(personal,'shortcuts.json'),
   db:join(personal,'weekend.db'),memory:join(personal,'memory')}}
 assertSeparation(paths)
 return paths
}
export function assertUpgradeSafe({from,to,home}){
 const a=resolve(from),b=resolve(to),h=resolve(home)
 if(norm(a)===norm(h)||isInside(a,h)||isInside(h,a))throw Error('升级来源目录与个人世界冲突')
 if(norm(b)===norm(h)||isInside(b,h)||isInside(h,b))throw Error('程序升级不得覆盖个人世界: '+b)
 resolvePaths({home:h,programDir:b,projectRoot:dirname(h)})
 return {from:a,to:b,home:h,safe:true,changed:norm(a)!==norm(b)}
}
export function clearCache(paths){
 const c=resolve(paths.cache),tmp=resolve(paths.tmpRoot??tmpdir())
 if(norm(dirname(c))!==norm(tmp)||!basename(c).startsWith(CACHE_PREFIX))throw Error('拒绝清理非隔离缓存目录: '+c)
 if(!existsSync(c))return {removed:false,dir:c}
 rmSync(c,{recursive:true,force:true})
 return {removed:true,dir:c}
}

// ── TOML 子集纯解析与序列化 ─────────────────────────────────────────
function tFail(line,msg){throw Error(`TOML 第 ${line} 行: ${msg}`)}
function skipWs(s,i){while(i<s.length&&(s[i]===' '||s[i]==='\t'))i++;return i}
function quoteString(v){
 let out='"'
 for(const ch of v){
  const m={'\\':'\\\\','"':'\\"','\b':'\\b','\f':'\\f','\n':'\\n','\r':'\\r','\t':'\\t'}[ch]
  if(m){out+=m;continue}
  const cp=ch.codePointAt(0)
  if(cp<0x20||cp===0x7f)out+='\\u'+cp.toString(16).padStart(4,'0')
  else out+=ch
 }
 return out+'"'
}
function parseQuoted(line,s,i){
 if(s[i]==='"'){
  let out='',j=i+1
  for(;;){
   if(j>=s.length)tFail(line,'字符串未闭合')
   const c=s[j]
   if(c==='"')return [out,j+1]
   if(c==='\\'){
    const e=s[j+1],m={'\\':'\\','"':'"','b':'\b','f':'\f','n':'\n','r':'\r','t':'\t'}
    if(Object.hasOwn(m,e)){out+=m[e];j+=2;continue}
    if(e==='u'||e==='U'){
     const n=e==='u'?4:8,hex=s.slice(j+2,j+2+n)
     if(!new RegExp('^[0-9a-fA-F]{'+n+'}$').test(hex))tFail(line,'非法 Unicode 转义')
     const cp=parseInt(hex,16)
     if(cp>0x10ffff||(cp>=0xd800&&cp<=0xdfff))tFail(line,'非法 Unicode 码点')
     out+=String.fromCodePoint(cp);j+=2+n;continue
    }
    tFail(line,'非法转义 \\'+e)
   }
   if(c.charCodeAt(0)<0x20||c==='\x7f')tFail(line,'字符串含未转义控制字符')
   out+=c;j++
  }
 }
 if(s[i]==="'"){
  const end=s.indexOf("'",i+1)
  if(end<0)tFail(line,'字面字符串未闭合')
  const lit=s.slice(i+1,end)
  if(/[\x00-\x08\x0a-\x1f\x7f]/.test(lit))tFail(line,'字面字符串含控制字符')
  return [lit,end+1]
 }
 return null
}
function parseKey(line,s,i){
 const q=parseQuoted(line,s,i)
 if(q){
  if(!q[0])tFail(line,'键名不能为空')
  if(FORBIDDEN_KEYS.has(q[0]))tFail(line,'禁止键 '+q[0])
  return q
 }
 const m=/^[A-Za-z0-9_-]+/.exec(s.slice(i))
 if(!m)tFail(line,'非法键名')
 if(FORBIDDEN_KEYS.has(m[0]))tFail(line,'禁止键 '+m[0])
 return [m[0],i+m[0].length]
}
function parseDottedKey(line,s,i){
 const path=[]
 for(;;){
  const r=parseKey(line,s,i);path.push(r[0]);i=skipWs(s,r[1])
  if(s[i]==='.'){i=skipWs(s,i+1);continue}
  return [path,i]
 }
}
function parseValue(line,s,i){
 i=skipWs(s,i)
 if(i>=s.length||s[i]==='#')tFail(line,'缺少值')
 const q=parseQuoted(line,s,i)
 if(q)return q
 if(s[i]==='['){
  const arr=[];i=skipWs(s,i+1)
  if(s[i]===']')return [arr,i+1]
  for(;;){
   let v;i=skipWs(s,i)
   if(s[i]==='['){const r=parseValue(line,s,i);v=r[0];i=r[1]}
   else if(s[i]==='"'||s[i]==="'"){const r=parseQuoted(line,s,i);v=r[0];i=r[1]}
   else{
    const rest=s.slice(i),m=/^(true|false)(?=[ \t#,\]]|$)/.exec(rest)
    if(m){v=m[1]==='true';i+=m[1].length}
    else{
     const n=/^([+-]?(?:0|[1-9]\d*)(?:_\d+)*)(?=[ \t#,\]]|$)/.exec(rest)
     if(!n)tFail(line,'非法数组元素')
     v=Number(n[1].replace(/_/g,''))
     if(!Number.isSafeInteger(v))tFail(line,'整数超出安全范围')
     i+=n[1].length
    }
   }
   arr.push(v);i=skipWs(s,i)
   if(i>=s.length)tFail(line,'数组未闭合')
   if(s[i]===','){i=skipWs(s,i+1);if(s[i]===']')return [arr,i+1];continue}
   if(s[i]===']')return [arr,i+1]
   tFail(line,'数组缺少逗号或右括号')
  }
 }
 const rest=s.slice(i)
 const b=/^(true|false)(?=[ \t#]|$)/.exec(rest)
 if(b)return [b[1]==='true',i+b[1].length]
 const n=/^([+-]?(?:0|[1-9]\d*)(?:_\d+)*)(?=[ \t#]|$)/.exec(rest)
 if(n){
  const v=Number(n[1].replace(/_/g,''))
  if(!Number.isSafeInteger(v))tFail(line,'整数超出安全范围')
  return [v,i+n[1].length]
 }
 tFail(line,'非法值或不支持的类型: '+rest.slice(0,24))
}
function setPath(root,path,v,line){
 let cur=root
 for(const p of path.slice(0,-1)){
  if(!Object.hasOwn(cur,p))cur[p]={}
  else if(!isPlain(cur[p]))tFail(line,'键路径与标量冲突: '+p)
  cur=cur[p]
 }
 const last=path.at(-1)
 if(Object.hasOwn(cur,last))tFail(line,'重复键: '+path.join('.'))
 cur[last]=v
}
export function parseToml(text){
 if(typeof text!=='string')throw Error('TOML 输入必须是字符串')
 const normalized=text.replace(/\r\n/g,'\n')
 if(normalized.includes('\r'))throw Error('TOML 不支持孤立回车')
 const lines=normalized.split('\n'),root={},explicit=new Set()
 let cur=root
 for(let li=0;li<lines.length;li++){
  const line=li+1,s=lines[li],i=skipWs(s,0)
  if(i>=s.length||s[i]==='#')continue
  if(s[i]==='['){
   const r=parseDottedKey(line,s,i+1)
   let j=skipWs(s,r[1])
   if(s[j]!==']')tFail(line,'表头缺少右方括号')
   j=skipWs(s,j+1)
   if(j<s.length&&s[j]!=='#')tFail(line,'表头后有非法字符')
   const key=r[0].join('\u0000')
   if(explicit.has(key))tFail(line,'重复定义表: ['+r[0].join('.')+']')
   let node=root
   for(const p of r[0]){
    if(!Object.hasOwn(node,p))node[p]={}
    else if(!isPlain(node[p]))tFail(line,'表与标量冲突: '+p)
    node=node[p]
   }
   explicit.add(key);cur=node;continue
  }
  const k=parseDottedKey(line,s,i)
  let j=skipWs(s,k[1])
  if(s[j]!=='=')tFail(line,'键值对缺少等号')
  const v=parseValue(line,s,j+1)
  j=skipWs(s,v[1])
  if(j<s.length&&s[j]!=='#')tFail(line,'值后有非法字符')
  setPath(cur,k[0],v[0],line)
 }
 return root
}
export function serializeToml(obj){
 if(!isPlain(obj))throw Error('TOML 根必须是对象')
 validateTomlValue(obj)
 const out=[]
 const emit=(o,prefix)=>{
  const keys=Object.keys(o).sort(cmp)
  for(const k of keys)if(!isPlain(o[k]))out.push(`${BARE.test(k)?k:quoteString(k)} = ${serializeValue(o[k])}`)
  for(const k of keys)if(isPlain(o[k])){
   const p=prefix?prefix+'.'+(BARE.test(k)?k:quoteString(k)):(BARE.test(k)?k:quoteString(k))
   if(out.length)out.push('')
   out.push(`[${p}]`);emit(o[k],p)
  }
 }
 const serializeValue=v=>typeof v==='string'?quoteString(v):Array.isArray(v)?'['+v.map(serializeValue).join(', ')+']':String(v)
 emit(obj,'')
 return out.join('\n')+'\n'
}

// ── TOML 总配置：general / preferences / models / permissions / aliases ──
export function defaultConfig(){return clone({
 general:{name:'Weekend',version:1,locale:'zh-CN',color:'auto'},
 preferences:{callMe:'伟大的加菲猫大人',style:'concise',confirmBeforeWrite:true},
 models:{default:'',temperature:0,timeoutMs:120000},
 permissions:{read:'ask',write:'ask',command:'ask',network:'deny'},
 aliases:{help:'/help',resume:'/resume'}
})}
export function validateConfig(cfg){
 if(!isPlain(cfg))throw Error('配置必须是对象')
 const out={}
 for(const k of Object.keys(cfg).sort(cmp)){
  if(!CONFIG_SECTIONS.includes(k))throw Error('未知配置节: '+k)
  if(!isPlain(cfg[k]))throw Error('配置节必须是表: '+k)
  validateTomlValue(cfg[k]);out[k]=clone(cfg[k])
 }
 return out
}
const deepMerge=(a,b)=>{const out=clone(a);for(const k of Object.keys(b).sort(cmp)){
 if(isPlain(b[k])&&isPlain(out[k]))out[k]=deepMerge(out[k],b[k])
 else out[k]=clone(b[k])
}return out}
export function readConfig(paths){
 const base=defaultConfig()
 if(!existsSync(paths.files.config))return base
 const parsed=parseToml(readFileSync(paths.files.config,'utf8'))
 return deepMerge(base,validateConfig(parsed))
}
export function writeConfig(paths,config){
 const cfg=validateConfig(config)
 writeAtomic(paths.files.config,serializeToml(cfg))
 return cfg
}
export function updateConfig(paths,patch){
 const p=validateConfig(patch)
 return writeConfig(paths,deepMerge(readConfig(paths),p))
}
export function readSection(paths,section){
 if(!CONFIG_SECTIONS.includes(section))throw Error('未知配置节: '+section)
 return clone(readConfig(paths)[section])
}
export function writeSection(paths,section,value){
 if(!CONFIG_SECTIONS.includes(section))throw Error('未知配置节: '+section)
 if(!isPlain(value))throw Error('配置节必须是表: '+section)
 validateTomlValue(value)
 const cfg=readConfig(paths);cfg[section]=clone(value)
 writeConfig(paths,cfg)
 return cfg[section]
}

// ── JSON 连接器与快捷键 ────────────────────────────────────────────
export function validateConnectors(doc){
 if(!isPlain(doc))throw Error('连接器文件必须是对象')
 for(const k of Object.keys(doc))if(k!=='version'&&k!=='connectors')throw Error('连接器文件含未知字段: '+k)
 if(doc.version!==1)throw Error('连接器格式版本必须为 1')
 if(!Array.isArray(doc.connectors))throw Error('connectors 必须是数组')
 const ids=new Set(),items=[]
 for(const c of doc.connectors){
  if(!isPlain(c))throw Error('连接器条目必须是对象')
  for(const k of Object.keys(c))if(!['id','name','kind','enabled','scopes'].includes(k))throw Error('连接器条目未知字段: '+k)
  if(typeof c.id!=='string'||!c.id.trim())throw Error('连接器 id 必须是非空字符串')
  if(ids.has(c.id))throw Error('连接器 id 重复: '+c.id)
  if(typeof c.name!=='string'||!c.name.trim())throw Error('连接器 name 必须是非空字符串')
  if(typeof c.kind!=='string'||!c.kind.trim())throw Error('连接器 kind 必须是非空字符串')
  if(typeof c.enabled!=='boolean')throw Error('连接器 enabled 必须是布尔')
  if(!Array.isArray(c.scopes)||c.scopes.some(x=>typeof x!=='string'||!x.trim()))throw Error('连接器 scopes 必须是非空字符串数组')
  ids.add(c.id);items.push({id:c.id,name:c.name,kind:c.kind,enabled:c.enabled,scopes:[...c.scopes]})
 }
 items.sort((a,b)=>cmp(a.id,b.id))
 return {version:1,connectors:items}
}
export function validateShortcuts(doc){
 if(!isPlain(doc))throw Error('快捷键文件必须是对象')
 for(const k of Object.keys(doc))if(k!=='version'&&k!=='bindings')throw Error('快捷键文件含未知字段: '+k)
 if(doc.version!==1)throw Error('快捷键格式版本必须为 1')
 if(!isPlain(doc.bindings))throw Error('bindings 必须是对象')
 const bindings={}
 for(const k of Object.keys(doc.bindings).sort(cmp)){
  if(!SHORTCUT_KEY.test(k))throw Error('非法快捷键: '+k)
  const a=doc.bindings[k]
  if(typeof a!=='string'||!a.trim())throw Error('快捷键动作必须是非空字符串')
  bindings[k]=a
 }
 return {version:1,bindings}
}
const defaultConnectors=()=>({version:1,connectors:[]})
const defaultShortcuts=()=>({version:1,bindings:{'Ctrl+K':'/help','Ctrl+S':'/scene save'}})
function readJsonFile(file,fallback,validate){
 if(!existsSync(file))return validate(fallback)
 let txt;try{txt=readFileSync(file,'utf8')}catch(e){throw Error('读取 JSON 失败 '+file+': '+e.message)}
 let v;try{v=JSON.parse(txt)}catch(e){throw Error('JSON 语法错误 '+file+': '+e.message)}
 return validate(v)
}
function writeJsonFile(file,doc,validate){
 const v=validate(doc);writeAtomic(file,JSON.stringify(v,null,2)+'\n');return v
}
export const readConnectors=paths=>readJsonFile(paths.files.connectors,defaultConnectors(),validateConnectors)
export const writeConnectors=(paths,doc)=>writeJsonFile(paths.files.connectors,doc,validateConnectors)
export const readShortcuts=paths=>readJsonFile(paths.files.shortcuts,defaultShortcuts(),validateShortcuts)
export const writeShortcuts=(paths,doc)=>writeJsonFile(paths.files.shortcuts,doc,validateShortcuts)

// ── SQLite 有序迁移：版本表 + 单事务原子升级 ───────────────────────
export const DEFAULT_MIGRATIONS=[
 {version:1,name:'init',up(db){db.exec(`CREATE TABLE wk_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
 CREATE TABLE wk_config(section TEXT PRIMARY KEY, doc TEXT NOT NULL);
 INSERT OR IGNORE INTO wk_meta(key,value) VALUES('created_by','P0-05');`)}},
 {version:2,name:'audit',up(db){db.exec(`CREATE TABLE wk_audit(id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, detail TEXT, time INTEGER NOT NULL);`)}},
 {version:3,name:'cache',up(db){db.exec(`CREATE TABLE wk_cache(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated INTEGER NOT NULL);`)}},
]
function checkMigrations(migrations){
 if(!Array.isArray(migrations)||!migrations.length)throw Error('迁移列表不能为空')
 let last=0;const names=new Set()
 for(const m of migrations){
  if(!isPlain(m)||!Number.isSafeInteger(m.version)||m.version!==last+1)throw Error('迁移版本必须从 1 起连续递增')
  if(typeof m.name!=='string'||!m.name.trim()||names.has(m.name))throw Error('迁移名称必须唯一且非空')
  if(typeof m.up!=='function')throw Error('迁移缺少 up(db) 函数')
  last=m.version;names.add(m.name)
 }
 return migrations
}
const versionTable=table=>{if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table))throw Error('非法版本表名: '+table);return table}
export function migrationStatus(db,migrations=DEFAULT_MIGRATIONS,{table='wk_schema_version'}={}){
 checkMigrations(migrations);versionTable(table)
 const exists=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
 const rows=exists?db.prepare(`SELECT version,name,applied FROM ${table} ORDER BY version`).all():[]
 const applied=rows.map(r=>({version:r.version,name:r.name,applied:r.applied}))
 const have=new Set(applied.map(x=>x.version))
 return {version:applied.length?Math.max(...applied.map(x=>x.version)):0,applied,
  pending:migrations.filter(m=>!have.has(m.version)).map(m=>({version:m.version,name:m.name}))}
}
export function migrate(db,migrations=DEFAULT_MIGRATIONS,{now=Date.now,table='wk_schema_version'}={}){
 checkMigrations(migrations);versionTable(table)
 db.exec('BEGIN IMMEDIATE')
 try{
  db.exec(`CREATE TABLE IF NOT EXISTS ${table}(version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied INTEGER NOT NULL)`)
  const row=db.prepare(`SELECT MAX(version) v FROM ${table}`).get()
  const from=row?.v??0,top=migrations.at(-1).version
  if(from>top)throw Error(`数据库版本 ${from} 高于程序支持的 ${top}，禁止降级打开`)
  const ts=typeof now==='function'?now():now
  if(!Number.isSafeInteger(ts))throw Error('迁移时间戳必须是整数')
  const pending=migrations.filter(m=>m.version>from)
  for(const m of pending){m.up(db);db.prepare(`INSERT INTO ${table}(version,name,applied) VALUES(?,?,?)`).run(m.version,m.name,ts)}
  db.exec('COMMIT')
  const to=from+pending.length
  return {from,to,version:to,applied:pending.map(m=>({version:m.version,name:m.name}))}
 }catch(e){try{db.exec('ROLLBACK')}catch{};throw e}
}
export function openPersonalDb(paths,migrations=DEFAULT_MIGRATIONS){
 mkdirSync(paths.home,{recursive:true})
 const db=new DatabaseSync(paths.files.db)
 try{migrate(db,migrations);return db}catch(e){db.close();throw e}
}

// ── 可逆备份：独立目录 + 可核对清单 + 恢复到新目录 ─────────────────
function walk(dir,rel=''){
 const entries=readdirSync(join(dir,rel),{withFileTypes:true}).sort((a,b)=>cmp(a.name,b.name))
 const out=[]
 for(const e of entries){
  const r=rel?rel+'/'+e.name:e.name,full=join(dir,r)
  if(e.isSymbolicLink())throw Error('备份拒绝符号链接: '+r)
  if(e.isDirectory()){
   if(r==='cache'||r==='.git')continue
   out.push(...walk(dir,r))
  }else if(e.isFile()){
   if(/(?:-wal|-shm|-journal)$/.test(e.name)||e.name.endsWith('.tmp'))continue
   out.push({rel:r,abs:full})
  }else throw Error('备份遇到不支持的文件类型: '+r)
 }
 return out
}
const classify=rel=>/\.(?:db|sqlite|sqlite3)$/i.test(rel)?'database':rel.endsWith('.toml')?'toml':rel.endsWith('.json')?'json':rel.endsWith('.md')?'memory':'other'
function snapshotDb(file){
 let ro
 try{ro=new DatabaseSync(file,{readOnly:true});return Buffer.from(ro.serialize())}
 catch(e){throw Error('数据库一致快照失败 '+file+': '+e.message)}
 finally{try{ro?.close()}catch{}}
}
function schemaVersionOf(file){
 if(!existsSync(file))return null
 let ro
 try{
  ro=new DatabaseSync(file,{readOnly:true})
  if(!ro.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='wk_schema_version'").get())return null
  return ro.prepare('SELECT MAX(version) v FROM wk_schema_version').get().v??0
 }catch(e){throw Error('读取数据库版本失败 '+file+': '+e.message)}
 finally{try{ro?.close()}catch{}}
}
function readManifest(dir){
 const file=join(dir,'manifest.json')
 if(!existsSync(file))throw Error('备份清单不存在: '+file)
 try{const m=JSON.parse(readFileSync(file,'utf8'));if(m?.format!=='weekend-backup'||m.version!==1||!Array.isArray(m.files))throw Error('格式非法');return m}
 catch(e){throw Error('备份清单损坏 '+file+': '+e.message)}
}
export function backupPersonalWorld(paths,{target,now=Date.now}={}){
 if(typeof target!=='string'||!target.trim())throw Error('备份需要独立目录 target')
 const dest=resolve(target),home=resolve(paths.home),prog=resolve(paths.program)
 if(norm(dest)===norm(home)||isInside(dest,home))throw Error('备份目录不能位于个人世界内: '+dest)
 if(norm(dest)===norm(prog)||isInside(dest,prog))throw Error('备份目录不能位于程序目录内: '+dest)
 if(existsSync(dest)){
  if(!lstatSync(dest).isDirectory()||readdirSync(dest).length)throw Error('备份目录已存在且非空: '+dest)
 }else mkdirSync(dest,{recursive:true})
 const files=[]
 for(const {rel,abs} of walk(home)){
  const kind=classify(rel),bytes=kind==='database'?snapshotDb(abs):readFileSync(abs)
  const out=join(dest,...rel.split('/'))
  mkdirSync(dirname(out),{recursive:true});writeFileSync(out,bytes)
  files.push({path:rel,size:bytes.length,sha256:sha(bytes),kind})
 }
 const created=typeof now==='function'?now():now
 const manifest={format:'weekend-backup',version:1,created,source:home,schemaVersion:schemaVersionOf(paths.files.db),count:files.length,files}
 writeFileSync(join(dest,'manifest.json'),JSON.stringify(manifest,null,2)+'\n')
 writeFileSync(join(dest,'MANIFEST.txt'),files.map(f=>`${f.sha256}  ${String(f.size).padStart(10)}  ${f.path}`).join('\n')+(files.length?'\n':''))
 return {dir:dest,manifest}
}
export function verifyBackup(target){
 const dir=resolve(target),m=readManifest(dir),missing=[],mismatched=[]
 for(const f of m.files){
  const p=join(dir,...f.path.split('/'))
  if(!existsSync(p)){missing.push(f.path);continue}
  const bytes=readFileSync(p)
  if(bytes.length!==f.size||sha(bytes)!==f.sha256)mismatched.push(f.path)
 }
 return {ok:!missing.length&&!mismatched.length,dir,source:m.source,count:m.files.length,checked:m.files.length,missing,mismatched}
}
export function restoreBackup(target,{dir}={}){
 const v=verifyBackup(target),m=readManifest(v.dir)
 const dest=dir?resolve(dir):mkdtempSync(join(tmpdir(),'wk-restore-'))
 const live=resolve(m.source)
 if(norm(dest)===norm(live)||isInside(dest,live))throw Error('恢复目标不得覆盖 live 个人世界: '+dest)
 if(norm(dest)===norm(v.dir)||isInside(dest,v.dir))throw Error('恢复目标不得位于备份目录内: '+dest)
 if(existsSync(dest)&&(!statSync(dest).isDirectory()||readdirSync(dest).length))throw Error('恢复目标已存在且非空: '+dest)
 mkdirSync(dest,{recursive:true})
 for(const f of m.files){
  const src=join(v.dir,...f.path.split('/'))
  if(!existsSync(src))throw Error('备份文件缺失或核对失败: '+f.path)
  const bytes=readFileSync(src)
  if(bytes.length!==f.size||sha(bytes)!==f.sha256)throw Error('备份文件核对失败: '+f.path)
  const out=join(dest,...f.path.split('/'))
  mkdirSync(dirname(out),{recursive:true});writeFileSync(out,bytes)
 }
 for(const extra of ['manifest.json','MANIFEST.txt']){
  const s=join(v.dir,extra);if(existsSync(s))writeFileSync(join(dest,extra),readFileSync(s))
 }
 return {dir:dest,restored:m.files.length,verified:true,source:live,schemaVersion:m.schemaVersion}
}
