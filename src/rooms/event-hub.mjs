import {DatabaseSync} from 'node:sqlite'
import {EventEmitter} from 'node:events'
const stmtCache=new WeakMap()
function prep(db,sql){let m=stmtCache.get(db);if(!m){m=new Map();stmtCache.set(db,m)}let st=m.get(sql);if(!st){st=db.prepare(sql);m.set(sql,st)}return st}
export class Hub extends EventEmitter {
 constructor(file){
  super();this.db=new DatabaseSync(file)
  this.db.exec(`PRAGMA busy_timeout=3000;
  PRAGMA journal_mode=WAL;
  PRAGMA synchronous=NORMAL;
  CREATE TABLE IF NOT EXISTS log(id INTEGER PRIMARY KEY,room TEXT,kind TEXT,actor TEXT,body TEXT,ref INTEGER,at TEXT DEFAULT CURRENT_TIMESTAMP);
  CREATE UNIQUE INDEX IF NOT EXISTS one_reply ON log(ref) WHERE kind='answer';
  CREATE INDEX IF NOT EXISTS log_room_id ON log(room,id);
  CREATE INDEX IF NOT EXISTS log_room_kind ON log(room,kind);
  CREATE TABLE IF NOT EXISTS wk_seq(name TEXT PRIMARY KEY,val INTEGER NOT NULL);`)
  this._q={
   seq:prep(this.db,`INSERT INTO wk_seq(name,val) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET val=MAX(val+1,excluded.val) RETURNING val`),
   ins:prep(this.db,'INSERT OR IGNORE INTO log(room,kind,actor,body,ref) VALUES(?,?,?,?,?)'),
   checkCard:prep(this.db,`SELECT c.id AS id FROM log c WHERE c.room=? AND c.id=? AND c.kind='card' AND NOT EXISTS(SELECT 1 FROM log a WHERE a.kind='answer' AND a.ref=c.id)`),
   pending:prep(this.db,`SELECT * FROM log c WHERE room=? AND kind='card' AND NOT EXISTS(SELECT 1 FROM log a WHERE a.kind='answer' AND a.ref=c.id)`),
   hist:prep(this.db,'SELECT * FROM log WHERE room=? ORDER BY id DESC LIMIT 30'),
  }
 }
 // 原子分配序号：由数据库事务自增，不依赖进程内先查最大值再加一。
 nextSeq(name='post',floor=0){
  const db=this.db
  db.exec('BEGIN IMMEDIATE')
  try{
   const n=Number.isSafeInteger(Number(floor))&&Number(floor)>0?Number(floor)+1:1
   const row=this._q.seq.get(name,n)
   db.exec('COMMIT');return row.val
  }catch(e){try{db.exec('ROLLBACK')}catch{};throw e}
 }
 send(room,kind,actor,body,ref=null){
  if(kind==='answer'&&!this._q.checkCard.get(room,ref))return null
  const r=this._q.ins.run(room,kind,actor,body,ref)
  if(!r.changes)return null
  const row={room,kind,actor,body,ref,id:r.lastInsertRowid}
  this.emit('event',row);return row.id
 }
 pending(room){return this._q.pending.all(room)}
 history(room){return this._q.hist.all(room).reverse()}
 stream(room,actor,body){this.emit('event',{room,actor,body,kind:'stream'})}
}

export {mailbox} from "./room-mailbox.mjs"
