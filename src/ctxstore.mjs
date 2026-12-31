// 只追加的压缩记录：保存前后用量、原因、来源和版本，供 /context show 与恢复路径查看。
import {defaultWindowTokens,defaultOutputReserve} from './context.mjs'
const ctxReady=new WeakSet(),histReady=new WeakSet(),layerReady=new WeakSet(),stmtCache=new WeakMap()
function prep(db,sql){let m=stmtCache.get(db);if(!m){m=new Map();stmtCache.set(db,m)}let st=m.get(sql);if(!st){st=db.prepare(sql);m.set(sql,st)}return st}
export function ensureContextTables(db){
 if(ctxReady.has(db))return
 ctxReady.add(db)
 db.exec(`CREATE TABLE IF NOT EXISTS wk_ctx_compressions(n INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT, reason TEXT, source TEXT, at INTEGER, before_tokens INTEGER, after_tokens INTEGER, trigger_pct INTEGER, target_pct INTEGER, plan TEXT, version INTEGER DEFAULT 1);
 CREATE TABLE IF NOT EXISTS wk_ctx_rules(n INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT, original TEXT, rules TEXT, active INTEGER DEFAULT 0, at INTEGER);
 CREATE TABLE IF NOT EXISTS wk_ctx_config(k TEXT PRIMARY KEY, v TEXT);`)
}
export function recordCompression(db,plan,{room=''}={}){
 // 明确未发生压缩的计划绝不入库（防止 wk_ctx_compressions 被普通对话刷爆）；
 // 10 秒内完全相同的 before/after 结果做去重节流，避免多轮循环重复写同一份大 plan。
 if(!db||!plan||plan.compressed===false)return null
 ensureContextTables(db)
 try{
  const last=prep(db,'SELECT before_tokens,after_tokens,at FROM wk_ctx_compressions WHERE room=? ORDER BY n DESC LIMIT 1').get(room)
  const now=Number(plan.at)||Date.now()
  if(last&&Number(last.before_tokens)===Number(plan.beforeTokens||0)&&Number(last.after_tokens)===Number(plan.afterTokens||0)&&now-Number(last.at)<10000)return null
 }catch{}
 const version=Number(prep(db,'SELECT COALESCE(MAX(version),0)+1 v FROM wk_ctx_compressions WHERE room=?').get(room)?.v)||1
 const full={...(plan||{}),room,version}
 const row=prep(db,'INSERT INTO wk_ctx_compressions(room,reason,source,at,before_tokens,after_tokens,trigger_pct,target_pct,plan,version) VALUES(?,?,?,?,?,?,?,?,?,?)').run(room,full.reason||'',full.source||'auto',full.at||Date.now(),full.beforeTokens??0,full.afterTokens??0,full.triggerPct??0,full.targetPct??0,JSON.stringify(full),version)
 return Number(row.lastInsertRowid)
}
export function recentCompressions(db,room=null,limit=10){
 try{return (room?prep(db,'SELECT * FROM wk_ctx_compressions WHERE room=? ORDER BY n DESC LIMIT ?').all(room,limit):prep(db,'SELECT * FROM wk_ctx_compressions ORDER BY n DESC LIMIT ?').all(limit)).map(r=>({...r,plan:JSON.parse(r.plan||'{}')}))}catch{return []}
}
export function addRule(db,room,parsed){
 ensureContextTables(db)
 const r=prep(db,'INSERT INTO wk_ctx_rules(room,original,rules,active,at) VALUES(?,?,?,1,?)').run(room||'',parsed.original,JSON.stringify(parsed.rules),Date.now())
 return Number(r.lastInsertRowid)
}
export function listRules(db,room=null){
 try{return (room?prep(db,'SELECT * FROM wk_ctx_rules WHERE room=? AND active=1 ORDER BY n').all(room):prep(db,'SELECT * FROM wk_ctx_rules WHERE active=1 ORDER BY n').all()).map(r=>({...r,rules:JSON.parse(r.rules)}))}catch{return []}
}
export function clearRules(db,room=null){
 ensureContextTables(db)
 return room?prep(db,'UPDATE wk_ctx_rules SET active=0 WHERE room=? AND active=1').run(room).changes:prep(db,'UPDATE wk_ctx_rules SET active=0 WHERE active=1').run().changes
}
// 当前频道可用的压缩规则：全局规则（room=''）在先，频道规则覆盖同 target 的旧规则。
export function rulesFor(db,room=''){
 const byTarget=new Map()
 for(const row of [...(room?listRules(db,''):[]),...listRules(db,room)])for(const rule of row.rules||[])byTarget.set(`${rule.target}:${rule.layer}`,{...rule,enabled:rule.enabled!==false})
 return [...byTarget.values()]
}
// 全量上下文设置（自动压缩开关、触发水位、压后目标、最近完整轮数、窗口、按层规则）读写 preferences 下的 context 表。
export function readContextConfig(cfg){
 const c=(cfg&&cfg.preferences&&cfg.preferences.context)||{}
 const win=defaultWindowTokens()
 const d={enabled:true,triggerPct:80,targetPct:60,recentTurns:4,windowTokens:win,outputReserve:defaultOutputReserve(process.env,win),toolReserve:512,safety:256,summaryChars:240,autoCompact:true,autoCompactPct:80,compactInstruction:'',softCapTokens:+(process.env.WK_SOFT_CAP_TOKENS??64000)||0,layers:{}}
 const out={...d}
 if(typeof c.enabled==='boolean')out.enabled=c.enabled
 if(typeof c.autoCompact==='boolean')out.autoCompact=c.autoCompact
 if(typeof c.compactInstruction==='string')out.compactInstruction=c.compactInstruction
 for(const k of ['triggerPct','targetPct','recentTurns','windowTokens','outputReserve','toolReserve','safety','summaryChars','autoCompactPct','softCapTokens'])if(Number.isFinite(c[k]))out[k]=c[k]
 if(c.layers&&typeof c.layers==='object')out.layers={...c.layers}
 return out
}
export function normalizeContextPatch(patch){
 const out={}
 for(const [k,v] of Object.entries(patch||{})){
  if(['enabled','autoCompact'].includes(k))out[k]=!!v
  else if(['triggerPct','targetPct','autoCompactPct'].includes(k)){const n=Number(v);if(!Number.isFinite(n)||n<5||n>100)throw Error(k+' 需在 5–100 之间');out[k]=Math.round(n)}
  else if(k==='compactInstruction'){const s=String(v??'').trim();if(s.length>2000)throw Error('压缩要求不得超过 2000 字');out[k]=s}
  else if(['recentTurns','windowTokens','outputReserve','toolReserve','safety','summaryChars','softCapTokens'].includes(k)){const n=Number(v);if(!Number.isSafeInteger(n)||n<0)throw Error(k+' 需为非负整数');out[k]=n}
  else if(k==='layers'&&v&&typeof v==='object')out.layers=v
  else throw Error('未知上下文设置：'+k)
 }
 return out
}
// 运行时设置：文件/默认值为底，SQLite wk_ctx_config 的修改覆盖其上（换库重启仍保留）。
export function loadContextConfig(db,base={}){
 const defaults=readContextConfig({preferences:{context:base||{}}})
 try{ensureContextTables(db);const out={...defaults,layers:{...defaults.layers}};for(const r of prep(db,'SELECT k,v FROM wk_ctx_config').all()){try{const v=JSON.parse(r.v);if(r.k==='layers'&&v&&typeof v==='object')out.layers={...out.layers,...v};else if(r.k in out)out[r.k]=v}catch{}}return out}catch{return defaults}
}
export function saveContextConfig(db,patch){
 const norm=normalizeContextPatch(patch);ensureContextTables(db)
 for(const [k,v] of Object.entries(norm))prep(db,'INSERT OR REPLACE INTO wk_ctx_config(k,v) VALUES(?,?)').run(k,JSON.stringify(v))
 return norm
}
export function activateRule(db,room=null,n=null){
 ensureContextTables(db)
 const rows=room?prep(db,'SELECT * FROM wk_ctx_rules WHERE room=? AND active=0 ORDER BY n').all(room):prep(db,'SELECT * FROM wk_ctx_rules WHERE active=0 ORDER BY n').all()
 const row=n===null||n===undefined?rows.at(-1):rows.find(r=>r.n===Number(n))
 if(!row)return null
 prep(db,'UPDATE wk_ctx_rules SET active=1 WHERE n=?').run(row.n)
 return {id:Number(row.n),rules:JSON.parse(row.rules),original:row.original}
}
export function listAllRules(db,room=null){
 try{return (room?prep(db,'SELECT * FROM wk_ctx_rules WHERE room=? ORDER BY n').all(room):prep(db,'SELECT * FROM wk_ctx_rules ORDER BY n').all()).map(r=>({...r,active:!!r.active,rules:JSON.parse(r.rules)}))}catch{return []}
}
export function setLayer(db,room,id,layer){
 ensureContextTables(db)
 if(!layerReady.has(db)){layerReady.add(db);db.exec('CREATE TABLE IF NOT EXISTS wk_ctx_layers(room TEXT,id TEXT,layer TEXT,at INTEGER,PRIMARY KEY(room,id))')}
 if(!layer||layer==='clear'){prep(db,'DELETE FROM wk_ctx_layers WHERE room=? AND id=?').run(room,id);return null}
 prep(db,'INSERT OR REPLACE INTO wk_ctx_layers VALUES(?,?,?,?)').run(room,id,layer,Date.now());return layer
}
export function roomLayers(db,room){
 try{return Object.fromEntries(prep(db,'SELECT id,layer FROM wk_ctx_layers WHERE room=?').all(room).map(r=>[r.id,r.layer]))}catch{return {}}
}
export function ensureHistory(db){
 if(histReady.has(db))return
 histReady.add(db)
 db.exec('CREATE TABLE IF NOT EXISTS wk_history(n INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT, conv TEXT, role TEXT, content TEXT, flags TEXT, at INTEGER); CREATE TABLE IF NOT EXISTS wk_conv(room TEXT PRIMARY KEY, conv TEXT, v INTEGER DEFAULT 1);')
}
export function currentConv(db,room){
 try{const r=prep(db,'SELECT conv FROM wk_conv WHERE room=?').get(room);if(r)return r.conv;const conv='c1';prep(db,'INSERT OR REPLACE INTO wk_conv VALUES(?,?,1)').run(room,conv);return conv}catch{return 'c1'}
}
export function newConv(db,room){
 ensureHistory(db)
 const v=(prep(db,'SELECT v FROM wk_conv WHERE room=?').get(room)?.v??1)+1,conv='c'+v
 prep(db,'INSERT OR REPLACE INTO wk_conv VALUES(?,?,?)').run(room,conv,v);return conv
}
export function roomHistory(db,room,limit=60){
 ensureHistory(db)
 const conv=currentConv(db,room)
 return prep(db,'SELECT * FROM wk_history WHERE room=? AND conv=? ORDER BY n DESC LIMIT ?').all(room,conv,limit).reverse().map(r=>({id:'h'+r.n,role:r.role,content:r.content,...(JSON.parse(r.flags||'{}'))}))
}
export function appendHistory(db,room,role,content,flags={}){
 ensureHistory(db)
 const conv=currentConv(db,room)
 prep(db,'INSERT INTO wk_history(room,conv,role,content,flags,at) VALUES(?,?,?,?,?,?)').run(room,conv,role,content,JSON.stringify(flags),Date.now())
}
