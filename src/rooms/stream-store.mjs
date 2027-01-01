import {randomUUID} from 'node:crypto'
const PAGE=32768
export function store(db,room){
 db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;')
 db.exec(`CREATE TABLE IF NOT EXISTS stream_pages(room TEXT,id TEXT,seq INTEGER,data BLOB,PRIMARY KEY(room,id,seq)) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS runs_stream(room TEXT,id TEXT,state TEXT,pid INTEGER,pages INTEGER,updated INTEGER,PRIMARY KEY(room,id));
 CREATE TABLE IF NOT EXISTS stream_tail(id TEXT,n INTEGER,data BLOB,PRIMARY KEY(id,n));
 CREATE TABLE IF NOT EXISTS stream_ack(id TEXT,reader TEXT,pos INTEGER,PRIMARY KEY(id,reader));`)
 const sql=s=>db.prepare(s)
 function atomic(fn){
  db.exec('SAVEPOINT stream_write')
  try{const v=fn();db.exec('RELEASE stream_write');return v}
  catch(e){db.exec('ROLLBACK TO stream_write; RELEASE stream_write');throw e}
 }
 const get=sql('SELECT * FROM runs_stream WHERE room=? AND id=?')
 const save=sql('INSERT INTO stream_pages VALUES(?,?,?,?)')
 const add=sql('INSERT INTO stream_tail VALUES(?,?,?)')
 const clear=sql('DELETE FROM stream_tail WHERE id=?')
 const update=sql('UPDATE runs_stream SET state=?,pages=?,updated=? WHERE room=? AND id=?')
 function page(id,seq){
  const row=sql('SELECT data FROM stream_pages WHERE room=? AND id=? AND seq=?').get(room,id,seq)
  if(row)return Buffer.from(row.data).toString('utf16le')
  if(get.get(room,id)?.pages!==seq)return null
  const parts=sql('SELECT data FROM stream_tail WHERE id=? ORDER BY n').all(id)
  return parts.length?Buffer.concat(parts.map(x=>x.data)).toString('utf16le'):null
 }
 function open(){
  const id=randomUUID();let tail='',seq=0,n=0,ended=false
  sql('INSERT INTO runs_stream VALUES(?,?,?,?,0,?)').run(room,id,'OPEN',process.pid,Date.now())
  function write(fn){
   if(ended)throw Error('closed')
   try{return atomic(()=>{if(get.get(room,id)?.state!=='OPEN')throw Error('closed');return fn()})}
   catch(e){ended=true;throw e}
  }
  function flush(){if(tail){save.run(room,id,seq++,Buffer.from(tail,'utf16le'));clear.run(id);tail='';n=0}}
  return {id,append(s){return write(()=>{
   while(s.length){const len=Math.min(PAGE-tail.length,s.length),part=s.slice(0,len)
    tail+=part;s=s.slice(len)
    if(tail.length===PAGE){const carry=/[\uD800-\uDBFF]$/.test(tail)?tail.slice(-1):'';if(carry)tail=tail.slice(0,-1);flush();tail=carry;if(carry)add.run(id,n++,Buffer.from(carry,'utf16le'))}
    else add.run(id,n++,Buffer.from(part,'utf16le'))
   }
   update.run('OPEN',seq,Date.now(),room,id)
  })},cancel(){if(!ended)write(()=>{update.run('CANCELLED',seq,Date.now(),room,id);ended=true})},
  finish(partial=false){return write(()=>{
   const short=!seq&&!partial?tail:null
   flush();update.run(partial?'INTERRUPTED':'COMPLETED',seq,Date.now(),room,id);ended=true
   return short??`${partial?'未完成':'长正文'} · ${seq} 页 · /page ${id} 1`
  })}}
 }
 function recover(){return atomic(()=>{
  for(const x of sql("SELECT * FROM runs_stream WHERE room=? AND state='OPEN'").all(room)){
   try{process.kill(x.pid,0)}catch(e){if(e.code==='ESRCH')update.run('INTERRUPTED',x.pages,Date.now(),room,x.id)}
  }
  return sql("SELECT * FROM runs_stream WHERE room=? AND state='INTERRUPTED'").all(room)
 })}
 // One-based durable page cursor. Never acknowledge a mutable tail.
 function next(id,reader){
  const x=get.get(room,id);if(!x||!reader)return null
  const pos=sql('SELECT pos FROM stream_ack WHERE id=? AND reader=?').get(id,reader)?.pos??0
  if(pos>=x.pages&&x.state!=='INTERRUPTED')return null
  const text=page(id,pos);return text===null?null:{number:pos+1,text}
 }
 function ack(id,reader,number){return atomic(()=>{
  if(next(id,reader)?.number!==number||!Number.isSafeInteger(number))return false
  sql('INSERT OR REPLACE INTO stream_ack VALUES(?,?,?)').run(id,reader,number);return true
 })}
 function collect(retentionMs=7*86400000){return atomic(()=>{
  if(!Number.isSafeInteger(retentionMs)||retentionMs<0)throw Error('retention')
  const rows=sql("SELECT id FROM runs_stream WHERE room=? AND state='CANCELLED' AND updated<=?").all(room,Date.now()-retentionMs)
  for(const {id} of rows){clear.run(id);sql('DELETE FROM stream_pages WHERE room=? AND id=?').run(room,id);sql('DELETE FROM stream_ack WHERE id=?').run(id);sql("UPDATE runs_stream SET state='ABANDONED' WHERE room=? AND id=?").run(room,id)}
  return rows.length
 })}
 return {open,page,recover,next,ack,collect}
}
