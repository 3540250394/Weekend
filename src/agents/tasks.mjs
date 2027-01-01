// 统一任务生命周期注册表：所有作业（普通对话、读文件、长文、群聊、专项）共用一套
// 启动 / 插话 / 审批 / 暂停 / 恢复 / 取消 / 超时 / 提交 / 清理，并以执行代次阻止旧输出覆盖新版本。
import {randomUUID} from 'node:crypto'
const ACTIVE=['queued','running','paused','waiting_approval']
export function isActive(t){return !!t&&ACTIVE.includes(t.state)}
export function Tasks({now=Date.now,onChange=()=>{},maxRetired=64,setTimeoutFn=setTimeout,clearTimeoutFn=clearTimeout}={}){
 const tasks=new Map(),byRoom=new Map(),retired=[]
 let gen=0
 const notify=(t,type,detail)=>{try{onChange(t,type,detail)}catch{}}
 function activeIds(room){return (byRoom.get(room)||[]).filter(id=>{const t=tasks.get(id);return t&&isActive(t)})}
 function detach(t){
  const list=(byRoom.get(t.room)||[]).filter(id=>id!==t.id)
  if(list.length)byRoom.set(t.room,list);else byRoom.delete(t.room)
 }
 function tombstone(t){
  t.timers.forEach(clearTimeoutFn);t.timers.clear()
  t.cleanup.forEach(fn=>{try{fn()}catch{}});t.cleanup=[]
 }
 function retire(t){
  tombstone(t);detach(t)
  retired.push(t.id)
  while(retired.length>maxRetired){const old=retired.shift(),x=tasks.get(old);if(x&&!isActive(x))tasks.delete(old)}
 }
 function create({kind='chat',room,project='',session='',branch='main',members=[],timeoutMs=180000,meta={},parallel=false,queue=false,key=null}={}){
  if(!room||typeof room!=='string')throw Error('任务需要频道')
  const active=activeIds(room).map(id=>tasks.get(id))
  if(!parallel&&active.length)throw Error('该频道已有任务')
  const id=randomUUID(),generation=++gen
  const t={id,key:key||kind,kind,room,project,session,branch,generation,members:[...members],state:queue&&active.length?'queued':'queued',ctrl:new AbortController(),
   paused:false,updates:[],streams:new Map(),started:now(),ended:now(),timers:new Set(),cleanup:[],meta,
   decision:null,decisionMeta:null,finished:new Set(),waiting:new Map(),received:new Set(),executed:new Set(),delivered:new Set(),timeoutMs,result:undefined,error:null,parallel}
  t.ended=null;t.signal=t.ctrl.signal
  if(timeoutMs>0){const timer=setTimeoutFn(()=>{if(isActive(t)){t.error='任务超时';notify(t,'timeout');cancel(t.id,'任务超时')}},timeoutMs);timer.unref?.();t.timers.add(timer)}
  tasks.set(id,t);const list=byRoom.get(room)||[];list.push(id);byRoom.set(room,list);notify(t,'created');return t
 }
 function get(id){return tasks.get(id)??null}
 function current(room){const ids=activeIds(room);if(!ids.length)return null;const started=ids.map(id=>tasks.get(id));started.sort((a,b)=>(b.state!=='queued')-(a.state!=='queued')||b.started-a.started);return started[0]}
 function all(room){return activeIds(room).map(id=>tasks.get(id))}
 function activeTasks(){return [...tasks.values()].filter(isActive)}
 function has(room,kind){const list=all(room);return kind?list.some(t=>t.kind===kind):list.length>0}
 function start(id){const t=get(id);if(!t||t.state!=='queued')return false;t.state='running';t.started=now();notify(t,'started');return true}
 function isCurrent(id,generation){const t=get(id);return !!t&&t.generation===generation&&isActive(t)}
 function commit(id,generation,fn){
  const t=get(id)
  if(!t||t.generation!==generation||!isActive(t))throw Error('旧执行代次或任务已结束，拒绝写入')
  return typeof fn==='function'?fn(t):undefined
 }
 function mark(t,phase,member){
  if(!t)return
  const set=phase==='received'?t.received:phase==='executed'?t.executed:t.delivered
  if(member)set.add(member)
  notify(t,phase,member)
 }
 // 插话：member 为空表示发给任务全部成员；{member:null} 记录为任务级更新
 function interrupt(id,member,body){
  const t=get(id);if(!t||!isActive(t))return false
  const entry={member:member??null,body,at:now()}
  t.updates.push(entry);if(member)t.received.add(member)
  notify(t,'interrupt',member);return true
 }
 function takeUpdates(id,generation,member){
  const t=get(id);if(!t||t.generation!==generation)return []
  const hit=t.updates.filter(x=>(x.member??null)===member)
  t.updates=t.updates.filter(x=>(x.member??null)!==member)
  return hit.map(x=>x.body)
 }
 function pause(id,member){
  const t=get(id);if(!t||!isActive(t))return false
  if(member){const s=t.streams.get(member);if(s&&!s.done&&!s.signal.aborted){s.paused=true;t.waiting.set(member,'paused');notify(t,'paused',member);return true}return false}
  t.paused=true;if(t.state==='running')t.state='paused';notify(t,'paused');return true
 }
 function resume(id,member){
  const t=get(id);if(!t||!isActive(t))return false
  if(member){const s=t.streams.get(member);if(s&&!s.done&&!s.signal.aborted){s.paused=false;t.waiting.delete(member);notify(t,'resumed',member);return true}return false}
  t.paused=false;if(t.state==='paused')t.state='running';notify(t,'resumed');return true
 }
 // 审批：绑定任务、操作者、动作描述、参数、目标版本与有效期；普通聊天/卡片不能代答。
 function ask(id,{member=null,actor='user',action='',params=null,version=null,signal=null,ttlMs=120000,generation=null,detail=null}={}){
  const t=get(id);if(!t)return Promise.reject(Error('任务不存在'))
  return new Promise((resolve,reject)=>{
   if(!isActive(t)||(generation!==null&&t.generation!==generation))return reject(Object.assign(Error('任务已结束'),{code:'CANCELLED'}))
   const prev=t.state,meta={id:randomUUID(),actor,action,params,version,detail,expires:now()+ttlMs,room:t.room,taskId:t.id}
   t.state='waiting_approval';t.decisionMeta=meta;if(member)t.waiting.set(member,'approval');notify(t,'waiting_approval',meta)
   const settle=()=>{clearTimeout(timer);t.decision=null;t.decisionMeta=null;if(member)t.waiting.delete(member);if(t.state==='waiting_approval')t.state=t.paused?'paused':'running'}
   const onAbort=()=>{settle();reject(signal?.reason??Error('已取消'))}
   signal?.addEventListener('abort',onAbort,{once:true})
   const timer=setTimeoutFn(()=>{settle();reject(Object.assign(Error('审批过期，未执行'),{code:'EXPIRED'}))},ttlMs);timer.unref?.();t.timers.add(timer)
   t.decision=ok=>{signal?.removeEventListener('abort',onAbort);t.timers.delete(timer);settle()
    if(ok)resolve(meta);else reject(Object.assign(Error('操作未获批准，未执行'),{code:'DENIED'}))}
  })
 }
 function decide(id,ok,actor='user'){const t=get(id);if(!t?.decision)return false;if(t.decisionMeta&&t.decisionMeta.actor!==actor)return false;const fn=t.decision;fn(!!ok);return true}
 function cancel(id,reason='已停止'){
  const t=get(id);if(!t||!isActive(t))return false
  t.error=t.error||reason
  try{t.ctrl.abort(Error(reason))}catch{}
  finish(id,'cancelled',undefined)
  return true
 }
 function fail(id,error){const t=get(id);if(!t||!isActive(t))return false;t.error=error?.message||String(error);finish(id,t.error==='任务超时'?'timeout':'failed');return true}
 function ok(id,result){return finish(id,'done',result)}
 function finish(id,state,result){
  const t=get(id);if(!t||!isActive(t))return false
  t.state=state;t.ended=now();t.result=result
  retire(t);notify(t,'finished',state);return true
 }
 function list({activeOnly=false,room=null}={}){return [...tasks.values()].filter(t=>(!activeOnly||isActive(t))&&(!room||t.room===room)).map(t=>({id:t.id,kind:t.kind,key:t.key,room:t.room,state:t.state,members:[...t.members],generation:t.generation,started:t.started,ended:t.ended,paused:t.paused,updates:t.updates.length,waiting:[...t.waiting.keys()],error:t.error}))}
 function addCleanup(id,fn){const t=get(id);if(t&&isActive(t)){t.cleanup.push(fn);return ()=>{const i=t.cleanup.indexOf(fn);if(i>=0)t.cleanup.splice(i,1)}}return ()=>{}}
 function retime(id,ms){const t=get(id);if(!t||!isActive(t))return false;t.timers.forEach(clearTimeoutFn);t.timers.clear();if(ms>0){const timer=setTimeoutFn(()=>{if(isActive(t)){t.error='任务超时';notify(t,'timeout');cancel(t.id,'任务超时')}},ms);timer.unref?.();t.timers.add(timer)}return true}
 return {create,get,current,all,activeTasks,has,start,isCurrent,commit,mark,interrupt,takeUpdates,pause,resume,ask,decide,cancel,fail,ok,finish,list,addCleanup,retime,get size(){return tasks.size},rooms:()=>[...byRoom.keys()]}
}
