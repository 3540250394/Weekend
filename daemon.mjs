// P2-13 后台守护核心：Windows 当前用户命名管道，不监听公网。
// 任务持久化、优先级、预算、心跳、多客户端重接、崩溃恢复、安全停机。
// 退出界面 ≠ 停止服务；shutdown 默认等运行中任务完成，force 才中止。
import net from 'node:net'
import {randomUUID} from 'node:crypto'
export const pipeName=(user=process.env.USERNAME||process.env.USER||'user')=>`\\\\.\\pipe\\weekend-${user}`
export class Daemon{
 constructor({db,name=pipeName(),handler,heartbeatMs=1000}={}){
  this.db=db;this.name=name;this.handler=handler;this.heartbeatMs=heartbeatMs
  this.clients=new Set();this.running=null;this.stopping=false;this.server=null
  db.exec(`CREATE TABLE IF NOT EXISTS wk_jobs(id TEXT PRIMARY KEY,room TEXT,priority INTEGER,budget INTEGER,state TEXT,payload TEXT,result TEXT,heartbeat INTEGER,created INTEGER,updated INTEGER)`)
 }
 sql(s){return this.db.prepare(s)}
 recover(){
  const now=Date.now()
  for(const j of this.sql(`SELECT * FROM wk_jobs WHERE state='running'`).all()){
   if(now-j.heartbeat>this.heartbeatMs*3)this.sql(`UPDATE wk_jobs SET state='pending',updated=? WHERE id=?`).run(now,j.id)
  }
  return this.sql(`SELECT COUNT(*) n FROM wk_jobs WHERE state='pending'`).get().n
 }
 submit({room='默认',payload,priority=0,budget=60000}){
  if(!payload)throw Error('缺任务内容')
  const id=randomUUID(),now=Date.now()
  this.sql(`INSERT INTO wk_jobs(id,room,priority,budget,state,payload,heartbeat,created,updated) VALUES(?,?,?,?, 'pending',?,?,?,?)`).run(id,room,priority,budget,payload,now,now,now)
  this.broadcast({event:'submitted',id});this.pump();return id
 }
 cancel(id){
  const j=this.sql(`SELECT * FROM wk_jobs WHERE id=?`).get(id);if(!j)throw Error('没有这个任务')
  if(j.state==='pending'){this.sql(`UPDATE wk_jobs SET state='cancelled',updated=? WHERE id=?`).run(Date.now(),id);this.broadcast({event:'cancelled',id});return true}
  if(j.state==='running'&&this.running?.id===id){this.running.ctrl.abort();return true}
  throw Error('任务已结束')
 }
 status(id){return id?this.sql(`SELECT * FROM wk_jobs WHERE id=?`).get(id):this.sql(`SELECT id,room,state,priority,result FROM wk_jobs ORDER BY created DESC LIMIT 50`).all()}
 broadcast(msg){const line=JSON.stringify(msg)+'\n';for(const c of this.clients)try{c.write(line)}catch{}}
 pump(){
  if(this.running||this.stopping)return
  const j=this.sql(`SELECT * FROM wk_jobs WHERE state='pending' ORDER BY priority DESC,created ASC LIMIT 1`).get()
  if(!j)return
  const ctrl=new AbortController(),timer=setTimeout(()=>ctrl.abort(Error('预算耗尽')),j.budget)
  const hb=setInterval(()=>this.sql(`UPDATE wk_jobs SET heartbeat=? WHERE id=?`).run(Date.now(),j.id),this.heartbeatMs)
  this.sql(`UPDATE wk_jobs SET state='running',heartbeat=?,updated=? WHERE id=?`).run(Date.now(),Date.now(),j.id)
  this.running={id:j.id,ctrl};this.broadcast({event:'running',id:j.id})
  Promise.resolve(this.handler(j,ctrl.signal)).then(result=>{
   this.sql(`UPDATE wk_jobs SET state='done',result=?,updated=? WHERE id=?`).run(String(result??''),Date.now(),j.id)
   this.broadcast({event:'done',id:j.id})
  }).catch(e=>{
   const state=ctrl.signal.aborted?'cancelled':'failed'
   const msg=(ctrl.signal.aborted&&ctrl.signal.reason?.message)||e.message
   this.sql(`UPDATE wk_jobs SET state=?,result=?,updated=? WHERE id=?`).run(state,msg,Date.now(),j.id)
   this.broadcast({event:state,id:j.id,error:msg})
  }).finally(()=>{clearTimeout(timer);clearInterval(hb);this.running=null;this.pump();if(this.stopping&&!this.running)this.finishStop()})
 }
 start(){
  return new Promise((resolve,reject)=>{
   this.server=net.createServer(sock=>{
    this.clients.add(sock);let buf=''
    sock.on('data',d=>{buf+=d;let i;while((i=buf.indexOf('\n'))>=0){const line=buf.slice(0,i);buf=buf.slice(i+1)
     try{const m=JSON.parse(line);this.command(m,sock)}catch(e){sock.write(JSON.stringify({error:e.message})+'\n')}}})
    sock.on('error',()=>{});sock.on('close',()=>this.clients.delete(sock))
    sock.write(JSON.stringify({event:'hello',name:this.name})+'\n')
   })
   this.server.on('error',reject);this.server.listen(this.name,()=>{this.pump();resolve(this.name)})
  })
 }
 command(m,sock){
  if(m.cmd==='submit')sock.write(JSON.stringify({id:this.submit(m)})+'\n')
  else if(m.cmd==='status')sock.write(JSON.stringify({jobs:this.status(m.id)})+'\n')
  else if(m.cmd==='cancel')sock.write(JSON.stringify({ok:this.cancel(m.id)})+'\n')
  else if(m.cmd==='attach')sock.write(JSON.stringify({ok:true})+'\n')
  else if(m.cmd==='shutdown'){this.shutdown(!!m.force);sock.write(JSON.stringify({ok:true})+'\n')}
  else sock.write(JSON.stringify({error:'未知命令'})+'\n')
 }
 shutdown(force=false){
  this.stopping=true
  if(force&&this.running)this.running.ctrl.abort()
  if(!this.running)this.finishStop()
 }
 finishStop(){
  const s=this.server;this.server=null
  for(const c of this.clients)try{c.end()}catch{}
  this.clients.clear();this.stopping=false
  if(s)s.close(()=>this.onstop?.());else this.onstop?.()
 }
}
export function connect(name=pipeName()){
 return new Promise((resolve,reject)=>{
  const sock=net.connect(name);const listeners=new Set();let buf=''
  sock.on('data',d=>{buf+=d;let i;while((i=buf.indexOf('\n'))>=0){const line=buf.slice(0,i);buf=buf.slice(i+1);try{const m=JSON.parse(line);for(const f of listeners)f(m)}catch{}}})
  sock.on('error',reject)
  const api={
   sock,on(f){listeners.add(f);return ()=>listeners.delete(f)},
   send(m){sock.write(JSON.stringify(m)+'\n')},
   wait(pred,timeout=10000){return new Promise((res,rej)=>{const t=setTimeout(()=>{off();rej(Error('等待事件超时'))},timeout);const off=api.on(m=>{if(pred(m)){clearTimeout(t);off();res(m)}})})},
   close(){sock.end()}
  }
  sock.on('connect',()=>resolve(api))
 })
}