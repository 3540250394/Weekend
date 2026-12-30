import {randomUUID} from 'node:crypto'
// Trusted host binds identities. Never expose db or arbitrary endpoints to a model.
const stmtCache=new WeakMap() // db -> Map<sql, StatementSync>，避免每条消息重复编译 SQL
function stmt(db,sql){
 let m=stmtCache.get(db);if(!m){m=new Map();stmtCache.set(db,m)}
 let st=m.get(sql);if(!st){st=db.prepare(sql);m.set(sql,st)}
 return st
}
export function mailbox(db,session,room,members){
 const required=x=>{if(typeof x!=='string'||!x.trim())throw Error('missing field');return x}
 const users=new Set(members.map(required)),scope=JSON.stringify([required(session),required(room)])
 const check=x=>{if(!users.has(x))throw Error('not a member')}
 db.exec(`CREATE TABLE IF NOT EXISTS posts(n INTEGER PRIMARY KEY,scope TEXT,mid TEXT,doc TEXT,closed INTEGER DEFAULT 0,UNIQUE(scope,mid));
 CREATE TABLE IF NOT EXISTS inbox(n INTEGER,recipient TEXT,state TEXT DEFAULT 'delivered',PRIMARY KEY(n,recipient));
 CREATE INDEX IF NOT EXISTS posts_scope_n ON posts(scope,n);
 CREATE INDEX IF NOT EXISTS inbox_recipient_n ON inbox(recipient,n);
 CREATE INDEX IF NOT EXISTS inbox_recipient_state ON inbox(recipient,state);`)
 const subs=new Set(),streams=new Map()
 const qInsPost=stmt(db,'INSERT INTO posts(scope,mid,doc) VALUES(?,?,?)')
 const qSelPostByMid=stmt(db,'SELECT * FROM posts WHERE scope=? AND mid=?')
 const qSelPostDoc=stmt(db,'SELECT doc FROM posts WHERE scope=? AND mid=?')
 const qSelN=stmt(db,'SELECT n FROM posts WHERE scope=? AND mid=?')
 const qInsInbox=stmt(db,'INSERT INTO inbox(n,recipient) VALUES(?,?)')
 const qClosePost=stmt(db,'UPDATE posts SET closed=1 WHERE scope=? AND mid=?')
 const qCloseInboxAll=stmt(db,'UPDATE inbox SET state=? WHERE n=?')
 const qRead=stmt(db,`SELECT doc,state FROM posts JOIN inbox USING(n) WHERE scope=? AND recipient=? ORDER BY n`)
 const qMarkRow=stmt(db,'SELECT n,doc,state FROM posts JOIN inbox USING(n) WHERE scope=? AND recipient=? AND mid=?')
 const qMarkUpd=stmt(db,'UPDATE inbox SET state=? WHERE recipient=? AND n=?')
 const qContext=stmt(db,`SELECT doc,state FROM posts JOIN inbox USING(n) WHERE scope=? AND recipient=? AND inbox.state IN ('delivered','received') ORDER BY n`)
 const qHistory=stmt(db,`SELECT p.doc AS doc,i.state AS state FROM posts p LEFT JOIN inbox i ON i.n=p.n AND i.recipient=? WHERE p.scope=? AND json_extract(p.doc,'$.task')=? AND (json_extract(p.doc,'$.to')='*' OR json_extract(p.doc,'$.to')=? OR json_extract(p.doc,'$.from')=?) ORDER BY p.n DESC LIMIT ?`)
 function tx(fn){db.exec('BEGIN IMMEDIATE');try{const v=fn();db.exec('COMMIT');return v}catch(e){db.exec('ROLLBACK');throw e}}
 function notify(m){for(const s of subs)if(s.task===m.task&&(m.to==='*'||s.user===m.to)){
  s.queue=s.queue.then(()=>s.fn(structuredClone(m))).catch(e=>console.warn('subscriber:',e.message))
 }}
 function endpoint(user,task){check(user);required(task)
  function lookup(id){const row=qSelPostByMid.get(scope,id)
   if(!row)throw Error('unknown reference');const m=JSON.parse(row.doc)
   if(m.task!==task||![user,'*'].includes(m.to)&&m.from!==user)throw Error('private');return {...m,closed:row.closed}}
  function post(to,body,{kind='turn',id=randomUUID(),ref=null,expires=null,options=null}={}){
   if(to!=='*')check(to);required(body);required(id)
   if(!['turn','card','answer','reply','quote','correct','handoff','interrupt'].includes(kind))throw Error('invalid kind')
   if(['card','handoff','interrupt'].includes(kind)&&to==='*')throw Error('target required')
   if(expires!==null&&!Number.isSafeInteger(expires))throw Error('invalid expiry')
   if(options!==null){if(kind!=='card'||!Array.isArray(options)||!options.length||options.some(x=>typeof x!=='string'||!x.trim()))throw Error('invalid options');options=[...options]}
   const m={session,room,task,id,from:user,to,body,kind,ref,expires,options},doc=JSON.stringify(m)
   const fresh=tx(()=>{
    const old=qSelPostDoc.get(scope,id)
    if(old){if(old.doc!==doc)throw Error('id conflict');return false}
    if(ref||['answer','reply','quote','correct'].includes(kind)){
     const p=lookup(required(ref));if(p.to!=='*'&&![p.from,p.to].includes(to))throw Error('private reference')
     if(kind==='answer'){
      if(p.kind!=='card'||p.to!==user||to!==p.from||p.closed||p.expires!==null&&p.expires<=Date.now())throw Error('invalid answer')
      close(ref,'applied')
     }
    }
    const n=qInsPost.run(scope,id,doc).lastInsertRowid
    if(to==='*'){for(const u of users)if(u!==user)qInsInbox.run(n,u)}
    else if(to!==user)qInsInbox.run(n,to)
    return true
   });if(fresh)notify(m);return id
  }
  // close 可能在 post/cancel 事务内嵌调用，自身不开事务（单连接内顺序执行，外层统一提交）
  function close(id,state){
   const row=qSelN.get(scope,id)
   if(!row)return
   qClosePost.run(scope,id);qCloseInboxAll.run(state,row.n)
  }
  function read(){
   const out=[],now=Date.now()
   for(const {doc,state} of qRead.all(scope,user)){const m=JSON.parse(doc);const st=state!=='applied'&&m.expires!==null&&m.expires<=now?'expired':state;const row={...m,state:st};if(row.task===task)out.push(row)}
   return out
  }
  // 现场回读：本人发言 + 可见消息，按序号；不泄漏他人定向私聊。
  function history(limit=50){const n=Math.max(0,Math.trunc(Number(limit)||0));if(!n)return [];return qHistory.all(user,scope,task,user,user,n).map(({doc,state})=>{const m=JSON.parse(doc);return {...m,state:state||(m.from===user?'sent':'delivered')}}).reverse()}
  // 状态迁移直查目标行，不再全量 read() 扫描收件箱
  function mark(id,state){
   const row=qMarkRow.get(scope,user,id)
   if(!row)throw Error('invalid transition')
   const parsed=JSON.parse(row.doc)
   const cur=row.state!=='applied'&&parsed.expires!==null&&parsed.expires<=Date.now()?'expired':row.state
   if(parsed.task!==task||!((state==='expired'&&parsed.kind==='interrupt'&&['delivered','received'].includes(cur))||(state==='received'&&cur==='delivered')||(state==='applied'&&cur==='received'&&parsed.kind!=='card')))throw Error('invalid transition')
   qMarkUpd.run(state,user,row.n)
   return undefined
  }
  return {post,read,history,mark,lookup,
  // context 是「现场待处理」集合：过期项不该再驱动 agent；read() 仍把它们显示为 expired，回读语义不变。
  context(){
   const out=[],now=Date.now()
   for(const {doc,state} of qContext.all(scope,user)){
    const m=JSON.parse(doc);if(m.task!==task)continue
    const st=state!=='applied'&&m.expires!==null&&m.expires<=now?'expired':state
    if(st==='expired')continue
    out.push({...m,state:st})
   }
   return out
  },
   cancel:id=>tx(()=>{const p=lookup(id);if(p.kind!=='card'||p.from!==user||p.closed)throw Error('invalid cancel');close(id,'expired')}),
   subscribe(fn){const s={user,task,fn,queue:Promise.resolve()};subs.add(s);return ()=>subs.delete(s)},
   chunk(to,id,seq,body){if(to!=='*')check(to);required(id);required(body);const key=JSON.stringify([task,user,to,id]);let s=streams.get(key)??{next:0,parts:new Map()};if(!Number.isSafeInteger(seq)||seq<0||seq>s.next+512)throw Error('sequence');if(seq<s.next)return;streams.set(key,s);if(!s.parts.has(seq))s.parts.set(seq,body);while(s.parts.has(s.next)){notify({session,room,task,from:user,to,id,kind:'stream',seq:s.next,body:s.parts.get(s.next)});s.parts.delete(s.next++)}}
  }
 }
 return endpoint
}
