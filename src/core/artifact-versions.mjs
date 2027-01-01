import {randomUUID} from 'node:crypto'
import {diffLines} from '../tools/edit-diff.mjs'
// P2-11 成品版本核心：成品独立于聊天，版本链 parent→v，乐观锁并发冲突，
// 快照/差异/预览/导出、按段采纳、历史恢复成新版本、交接。历史只追加不改写。
export function artifacts(db){
 db.exec(`PRAGMA journal_mode=WAL;
 CREATE TABLE IF NOT EXISTS artifacts(id TEXT PRIMARY KEY,head INTEGER,created INTEGER);
 CREATE TABLE IF NOT EXISTS artifact_versions(id TEXT,v INTEGER,parent INTEGER,author TEXT,text TEXT,source TEXT,time INTEGER,PRIMARY KEY(id,v));
 CREATE TABLE IF NOT EXISTS artifact_handoffs(id TEXT,n INTEGER,actor TEXT,recipient TEXT,version INTEGER,time INTEGER,PRIMARY KEY(id,n));`)
 const sql=s=>db.prepare(s)
 function tx(fn){db.exec('BEGIN IMMEDIATE');try{const v=fn();db.exec('COMMIT');return v}catch(e){db.exec('ROLLBACK');throw e}}
 function head(id){const r=sql('SELECT * FROM artifacts WHERE id=?').get(id);if(!r)throw Error('unknown artifact');return r.head}
 function version(id,v){const r=sql('SELECT * FROM artifact_versions WHERE id=? AND v=?').get(id,v);if(!r)throw Error('unknown version');return r}
 function get(id){head(id);return {id,head:head(id),versions:sql('SELECT v,parent,author,text,source,time FROM artifact_versions WHERE id=? ORDER BY v').all(id)}}
 function insert(id,v,parent,author,text,source){
  sql('INSERT INTO artifact_versions VALUES(?,?,?,?,?,?,?)').run(id,v,parent,author,text,source,Date.now())
  sql('UPDATE artifacts SET head=? WHERE id=?').run(v,id)
 }
 function create(text,{author='user',source='chat',id=randomUUID()}={}){
  if(typeof text!=='string'||!text.length)throw Error('empty artifact')
  tx(()=>{sql('INSERT INTO artifacts VALUES(?,?,?)').run(id,1,Date.now());sql('INSERT INTO artifact_versions VALUES(?,?,?,?,?,?,?)').run(id,1,null,author,text,source,Date.now())})
  return get(id)
 }
 // 乐观锁：parent 必须等于当前 head，否则冲突。历史不可改写。
 function commit(id,text,{author,parent,source='edit'}={}){
  if(typeof text!=='string'||!text.length)throw Error('empty text')
  return tx(()=>{const h=head(id)
   if(parent!==h)throw Error(`conflict: head is v${h}, edit based on v${parent}`)
   insert(id,h+1,parent,author??'user',text,source);return get(id)})
 }
 function snapshot(id,v){return {...version(id,v)}}
 function preview(id,v=head(id)){return version(id,v).text}
 function exportText(id,v=head(id)){return version(id,v).text}
 // 行级 LCS 差异，输出 =/-/+ 序列（复用 edit-diff 的 LCS，不限制行数）。
 function diff(id,a,b){
  return diffLines(version(id,a).text,version(id,b).text,{max:Infinity}).map(r=>({t:r.sign===' '?'=':r.sign,line:r.text}))
 }
 function paragraphs(text){return text.split(/\n{2,}/)}
 // 按段采纳：只取指定版本的若干段生成新版本（如 v2 后两段 → v4）。
 function adopt(id,{from,tail,pick,author='user'}={}){
  return tx(()=>{const h=head(id),src=version(id,from)
   const ps=paragraphs(src.text)
   let chosen
   if(Number.isSafeInteger(tail)&&tail>0)chosen=ps.slice(-tail)
   else if(Array.isArray(pick)&&pick.length)chosen=pick.map(i=>{if(!Number.isSafeInteger(i)||i<0||i>=ps.length)throw Error('segment out of range');return ps[i]})
   else throw Error('adopt needs tail or pick')
   const text=chosen.join('\n\n')
   insert(id,h+1,h,author,text,`adopt:v${from}:${tail?'tail'+tail:'pick'+pick.join(',')}`)
   return get(id)})
 }
 // 历史恢复成新版本，绝不覆盖或截断历史。
 function restore(id,v,{author='user'}={}){
  return tx(()=>{const h=head(id),old=version(id,v)
   insert(id,h+1,h,author,old.text,`restore:v${v}`);return get(id)})
 }
 function handoff(id,to,{actor='user'}={}){
  return tx(()=>{const h=head(id)
   if(typeof to!=='string'||!to.trim())throw Error('handoff needs recipient')
   const n=(sql('SELECT MAX(n) m FROM artifact_handoffs WHERE id=?').get(id).m??-1)+1
   sql('INSERT INTO artifact_handoffs VALUES(?,?,?,?,?,?)').run(id,n,actor,to,h,Date.now())
   return {id,to,version:h,text:version(id,h).text}})
 }
 function handoffs(id){head(id);return sql('SELECT * FROM artifact_handoffs WHERE id=? ORDER BY n').all(id)}
 function list(){return sql('SELECT id,head,created FROM artifacts ORDER BY created').all()}
 return {create,commit,get,snapshot,preview,export:exportText,diff,adopt,restore,handoff,handoffs,list}
}