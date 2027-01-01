import {randomUUID} from 'node:crypto'
// P0-05 现场恢复核心：持久现场 + 操作账本 + 租约 + 保留期 + 导出。
// 操作账本是权威：applied 永不重跑，重启恢复只返回 pending。
const ARRAYS=['members','operations','results','refusals','corrections']
const MAPS=['materialVersions','pendingCards','unread','offsets','evidence']
const SCALARS=['rawInput','goal','immutable','acceptance','branch','nextAction']
export const SCENE_FIELDS=[...SCALARS,...ARRAYS,...MAPS]
export function SceneStore(db,{now=Date.now,alive=pid=>{try{process.kill(pid,0);return true}catch(e){return e.code!=='ESRCH'}}}={}){
 db.exec(`PRAGMA journal_mode=WAL;
 CREATE TABLE IF NOT EXISTS scenes(id TEXT PRIMARY KEY,project TEXT,doc TEXT,updated INTEGER,state TEXT DEFAULT 'ACTIVE',discarded INTEGER DEFAULT 0);
 CREATE TABLE IF NOT EXISTS scene_ops(scene TEXT,n INTEGER,op TEXT,state TEXT,result TEXT,PRIMARY KEY(scene,n));
 CREATE TABLE IF NOT EXISTS scene_leases(scene TEXT PRIMARY KEY,pid INTEGER,holder TEXT,expires INTEGER);`)
 const sql=s=>db.prepare(s)
 function tx(fn){db.exec('BEGIN IMMEDIATE');try{const v=fn();db.exec('COMMIT');return v}catch(e){db.exec('ROLLBACK');throw e}}
 function row(id){const r=sql('SELECT * FROM scenes WHERE id=?').get(id);if(!r)throw Error('unknown scene');return r}
 function docOf(id){const d=JSON.parse(row(id).doc);d.operations=ops(id);return d}
 function ops(id){return sql('SELECT n,op,state,result FROM scene_ops WHERE scene=? ORDER BY n').all(id)}
 function save(id,doc,{project='default'}={}){
  if(typeof id!=='string'||!id.trim())throw Error('missing scene id')
  if(!doc||typeof doc.rawInput!=='string'||typeof doc.goal!=='string')throw Error('scene needs rawInput and goal')
  const full={branch:'main'}
  for(const k of SCALARS)if(k!=='branch')full[k]=doc[k]??null
  full.branch=doc.branch??'main'
  for(const k of ARRAYS)full[k]=doc[k]??[]
  for(const k of MAPS)full[k]=doc[k]??{}
  if(doc.tail!==undefined)full.tail=doc.tail
  return tx(()=>{
   sql('INSERT INTO scenes(id,project,doc,updated) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET doc=excluded.doc,updated=excluded.updated').run(id,project,JSON.stringify(full),now())
   if(Array.isArray(doc.operations))for(const o of doc.operations){
    if(sql('SELECT 1 FROM scene_ops WHERE scene=? AND n=?').get(id,o.n))continue
    sql('INSERT INTO scene_ops VALUES(?,?,?,?,?)').run(id,o.n,o.op,o.state==='applied'?'applied':'pending',o.result??null)
   }
   return id
  })
 }
 function open(id){return docOf(id)}
 // 重启恢复：只返回 pending；applied 只作为对账证据，绝不重跑。
 function restore(id){const d=docOf(id);return {scene:d,pending:d.operations.filter(o=>o.state==='pending'),applied:d.operations.filter(o=>o.state==='applied')}}
 function recordOp(id,op){return tx(()=>{row(id);const n=(sql('SELECT MAX(n) m FROM scene_ops WHERE scene=?').get(id).m??-1)+1;sql('INSERT INTO scene_ops VALUES(?,?,?,?,NULL)').run(id,n,typeof op==='string'?op:JSON.stringify(op),'pending');sql('UPDATE scenes SET updated=? WHERE id=?').run(now(),id);return n})}
 function applyOp(id,n,result){return tx(()=>{
  const o=sql('SELECT * FROM scene_ops WHERE scene=? AND n=?').get(id,n)
  if(!o)throw Error('unknown operation')
  if(o.state==='applied')throw Error('already applied, never rerun')
  sql('UPDATE scene_ops SET state=?,result=? WHERE scene=? AND n=?').run('applied',result??null,id,n)
  sql('UPDATE scenes SET updated=? WHERE id=?').run(now(),id)
 })}
 function branch(id,newId){return tx(()=>{
  const r=row(id);if(sql('SELECT 1 FROM scenes WHERE id=?').get(newId))throw Error('branch exists')
  const d=JSON.parse(r.doc);d.branch=newId
  sql('INSERT INTO scenes(id,project,doc,updated) VALUES(?,?,?,?)').run(newId,r.project,JSON.stringify(d),now())
  for(const o of ops(id))sql('INSERT INTO scene_ops VALUES(?,?,?,?,?)').run(newId,o.n,o.op,o.state,o.result)
  return newId
 })}
 function resultsOnly(id){const rs=JSON.parse(row(id).doc).results;for(const r of rs)if(r&&typeof r==='object')Object.freeze(r);return Object.freeze(rs)}
 function acquire(id,holder,ttl=30000){return tx(()=>{
  row(id)
  if(!holder||!Number.isSafeInteger(ttl)||ttl<=0)throw Error('invalid lease')
  const l=sql('SELECT * FROM scene_leases WHERE scene=?').get(id)
  if(l&&l.holder!==holder&&l.expires>now()&&alive(l.pid))throw Error('lease held by live owner')
  sql('INSERT OR REPLACE INTO scene_leases VALUES(?,?,?,?)').run(id,process.pid,holder,now()+ttl)
  return true
 })}
 function release(id,holder){return tx(()=>{const l=sql('SELECT * FROM scene_leases WHERE scene=?').get(id);if(!l||l.holder!==holder)throw Error('not lease owner');sql('DELETE FROM scene_leases WHERE scene=?').run(id)})}
 function lease(id){return sql('SELECT * FROM scene_leases WHERE scene=?').get(id)??null}
 // 保留期：只有显式确认废弃（discarded=1）且到期的现场才回收；活动/完成稿不误删。
 function discard(id,{confirm=false}={}){if(confirm!==true)throw Error('discard needs explicit confirmation');return tx(()=>{row(id);sql('UPDATE scenes SET discarded=1,updated=? WHERE id=?').run(now(),id)})}
 function collect(retentionMs=7*86400000){return tx(()=>{
  if(!Number.isSafeInteger(retentionMs)||retentionMs<0)throw Error('retention')
  const rows=sql('SELECT id FROM scenes WHERE discarded=1 AND updated<=?').all(now()-retentionMs)
  for(const {id} of rows){sql('DELETE FROM scene_ops WHERE scene=?').run(id);sql('DELETE FROM scene_leases WHERE scene=?').run(id);sql('DELETE FROM scenes WHERE id=?').run(id)}
  return rows.length
 })}
 function finish(id,{partial=false}={}){return tx(()=>{row(id);sql('UPDATE scenes SET state=?,updated=? WHERE id=?').run(partial?'INTERRUPTED':'COMPLETED',now(),id)})}
 function list(project){return sql('SELECT id,project,state,updated,discarded FROM scenes WHERE project=? ORDER BY updated DESC').all(project)}
 function exportScene(id){const r=row(id);return JSON.stringify({id,project:r.project,state:r.state,scene:docOf(id)})}
 return {save,open,restore,recordOp,applyOp,branch,resultsOnly,acquire,release,lease,discard,collect,finish,list,export:exportScene}
}