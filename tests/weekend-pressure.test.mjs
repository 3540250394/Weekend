// Node 24: node --test weekend-pressure.test.mjs
// WK_STRESS=1 increases load. No network, no live model, no user database.
// Performance ceilings are local regression targets, not provider SLAs.
import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as sleep,setImmediate as tick} from 'node:timers/promises'
import {Worker} from 'node:worker_threads'
import {createAgentRuntime,pollMailbox,readMailbox} from '../src/agents/subagent-runtime.mjs'
import {mailbox} from '../src/rooms/room-mailbox.mjs'
import {conversationTokens} from '../src/core/context-compact.mjs'

const heavy=process.env.WK_STRESS==='1'
const range=n=>Array.from({length:n},(_,i)=>i)
const now=()=>performance.now()
const check=(name,fn)=>test(name,{timeout:heavy?90000:15000},fn)
function limit(key,value,base){
  const ceiling=Number(process.env['WK_TEST_'+key]??base)
  assert.ok(Number.isFinite(value)&&value<=ceiling,`${key}: ${value} > ${ceiling}`)
}
function stats(t,label,values){
  const sorted=[...values].sort((a,b)=>a-b)
  const q=p=>+sorted[Math.ceil(sorted.length*p)-1].toFixed(3)
  const data={label,n:values.length,p50:q(.5),p95:q(.95),p99:q(.99),max:q(1)}
  t.diagnostic(JSON.stringify(data));return data
}
function sandbox(t){
  const home=mkdtempSync(join(tmpdir(),'wk-pressure-'))
  t.after(()=>rmSync(home,{recursive:true,force:true,maxRetries:5}))
  return home
}
function pool(t,maxConcurrent,runWorker){
  const home=sandbox(t)
  return createAgentRuntime({root:home,home,maxConcurrent,runWorker})
}
const spawn=(r,name,opts={})=>r.spawn({description:name,name,prompt:'job:'+name,...opts})
const finish=tasks=>Promise.all(tasks.map(x=>x.done))
const idOf=xml=>xml.match(/<task-id>(.*?)<\/task-id>/)[1]
async function bounded(p,ms,label){
  let timer
  try{return await Promise.race([p,new Promise((_,reject)=>{
    timer=setTimeout(()=>reject(Error(`${label}: unresolved after ${ms}ms`)),ms)
  })])}finally{clearTimeout(timer)}
}
function verify(r,tasks){
  assert.equal(r.activeCount(),0)
  const notes=r.drainNotifications()
  assert.deepEqual(notes.map(idOf).sort(),tasks.map(x=>x.id).sort())
  for(const xml of notes){
    const task=r.get(idOf(xml))
    assert.ok(xml.includes(`<status>${task.state}</status>`))
    assert.ok(task.endedAt>=task.createdAt)
  }
  assert.equal(r.drainNotifications().length,0)
}

for(const width of [1,2,4,8,16,32,64]){
  check(`scheduler / ${width} slots / saturation, FIFO, queue and service latency`,async t=>{
    const n=width*(heavy?40:4)+1
    const started=[],wait=[],service=[],end=[]
    let active=0,peak=0
    const r=pool(t,width,async({task})=>{
      const at=now();wait.push(at-start);started.push(task.name)
      peak=Math.max(peak,++active)
      await sleep(12);active--;service.push(now()-at)
      return {text:task.name,usage:{total_tokens:7}}
    })
    r.onNotify=()=>end.push(now()-start)
    const start=now(),names=range(n).map(i=>'w'+i)
    const tasks=names.map(name=>spawn(r,name))
    await finish(tasks)
    const elapsed=now()-start
    stats(t,'queue_ms',wait);stats(t,'worker_ms',service);stats(t,'notification_ms',end)
    t.diagnostic(JSON.stringify({peak,tasksPerSecond:Math.round(1000*n/elapsed)}))
    assert.equal(peak,width);assert.equal(active,0);assert.deepEqual(started,names)
    assert.deepEqual(tasks.map(x=>x.result),names)
    assert.equal(r.list().reduce((s,x)=>s+x.tokens,0),7*n)
    verify(r,tasks)
    limit('WAVE_MS',elapsed/Math.ceil(n/width),40)
  })
}

check('speedup / same 64 delayed workers, serial vs eight slots, median of three',async t=>{
  async function run(width){
    const r=pool(t,width,async()=>{await sleep(8);return {text:'done'}})
    const at=now(),jobs=range(64).map(i=>spawn(r,'j'+i))
    await finish(jobs);const elapsed=now()-at
    verify(r,jobs);assert.ok(jobs.every(x=>x.result==='done'));return elapsed
  }
  const ratios=[]
  for(const i of range(3)){
    const a=await run(i%2?8:1),b=await run(i%2?1:8)
    ratios.push(i%2?b/a:a/b)
  }
  const median=stats(t,'speedup_x',ratios).p50
  assert.ok(median>=4,`expected >=4x, got ${median}x`)
})

for(const teammate of [false,true])for(const width of [1,8,32]){
  check(`routing / ${teammate?'file':'memory'} / ${width} recipients / ordered burst + broadcast`,async t=>{
    const count=heavy?100:12,seen=new Map(),sent=new Map(),latency=[]
    const gate=Promise.withResolvers()
    const r=pool(t,width,async({task,prompt,history})=>{
      if(!history){await gate.promise;return {text:'first',usage:{totalTokens:11}}}
      latency.push(now()-sent.get(task.id))
      assert.deepEqual(history.map(x=>x.content),[task.prompt,'first'])
      const lines=prompt.split('\n').slice(1).map(x=>x.replace(/^\[leader\] /,''))
      seen.set(task.id,lines);return {text:'ack',usage:{total_tokens:17}}
    })
    const jobs=range(width).map(i=>spawn(r,'peer-'+i,{teammate}))
    await tick()
    const at=now()
    for(const j of jobs){
      sent.set(j.id,now())
      for(const i of range(count))r.sendMessage({to:i%2?j.name:j.id,message:`${j.name}:${i}:猫🐈`})
    }
    r.sendMessage({to:'*',message:'commit'})
    gate.resolve();await finish(jobs)
    assert.equal(seen.size,width)
    for(const j of jobs){
      assert.deepEqual(seen.get(j.id),[...range(count).map(i=>`${j.name}:${i}:猫🐈`),'commit'])
      assert.equal(j.rounds,2);assert.equal(j.usage.total_tokens,28)
      assert.equal(j.result,'ack');assert.equal(j.pendingMessages.length,0)
      assert.throws(()=>r.sendMessage({to:j.id,message:'late'}))
    }
    verify(r,jobs)
    stats(t,'first_send_to_followup_ms',latency)
    limit(teammate?'FILE_BATCH_MS':'RAM_BATCH_MS',(now()-at)/(width*(count+1)),teammate?5:1)
  })
}

check('routing / queued recipients receive updates even before slot acquisition',async t=>{
  const r=pool(t,1,async({prompt})=>({text:prompt.split('\n').at(-1)}))
  const jobs=range(100).map(i=>spawn(r,'q'+i))
  jobs.forEach((x,i)=>r.sendMessage({to:x.id,message:'receipt-'+i}))
  await finish(jobs);verify(r,jobs)
  assert.deepEqual(jobs.map(x=>x.result),range(100).map(i=>'receipt-'+i))
})

check('routing / leader broadcast excludes other teams',async t=>{
  const r=pool(t,2,async({prompt})=>({text:prompt}))
  const a=spawn(r,'a'),b=spawn(r,'b',{team:'other'})
  r.sendMessage({to:'*',message:'main-only'});await finish([a,b])
  assert.match(a.result,/main-only/);assert.equal(b.result,'job:b')
})

check('routing / distinct Chinese teammate names must not share inbox',async t=>{
  const r=pool(t,2,async({prompt})=>({text:prompt.split('\n').at(-1)}))
  const jobs=['甲','乙'].map(name=>spawn(r,name,{teammate:true}))
  for(const j of jobs)r.sendMessage({to:j.id,message:'only-'+j.name})
  await finish(jobs)
  for(const j of jobs){assert.ok(j.result.endsWith('only-'+j.name));assert.equal(j.rounds,2)}
})

check('routing / last-turn acceptance must not silently discard a message',async t=>{
  const r=pool(t,1,async({prompt})=>({text:prompt}))
  const j=spawn(r,'last',{maxTurns:1});await tickBeforeCompletion()
  function tickBeforeCompletion(){
    try{r.sendMessage({to:j.id,message:'correction'});return true}
    catch{return false}
  }
  await j.done
  assert.ok(j.state!=='completed'||j.result.includes('correction')||j.pendingMessages.length>0,'accepted correction vanished')
})

check('notification / waiting consumer does not replay the same XML on drain',async t=>{
  const r=pool(t,1,async()=>({text:'answer'}))
  const next=r.nextNotification({timeoutMs:500}),j=spawn(r,'one')
  assert.equal(idOf(await next),j.id);await j.done
  assert.deepEqual(r.drainNotifications(),[],'duplicate result consumes coordinator context')
})

check('notification / already aborted wait returns immediately',async t=>{
  const r=pool(t,1,async()=>({text:'unused'}))
  const at=now();assert.equal(await r.nextNotification({signal:AbortSignal.abort(),timeoutMs:300}),null)
  limit('ABORT_MS',now()-at,100)
})

check('notification / foreground jobs never enqueue background output',async t=>{
  const r=pool(t,4,async()=>({text:'<A&B>'}))
  const tasks=await Promise.all(range(64).map(i=>spawn(r,'fg'+i,{runInBackground:false})))
  assert.ok(tasks.every(x=>x.result==='<A&B>'));assert.deepEqual(r.drainNotifications(),[])
})

check('cancellation / pending done settles and terminal notification arrives once',async t=>{
  const calls=[],r=pool(t,1,async({task})=>{calls.push(task.name);await tick();return {text:'done'}})
  const jobs=range(32).map(i=>spawn(r,'c'+i))
  for(const j of jobs.slice(1,-1))assert.equal(r.stop(j.id),true)
  await jobs.at(-1).done;assert.deepEqual(calls,['c0','c31'])
  await bounded(finish(jobs),300,'cancelled queued task.done');verify(r,jobs)
})

check('cancellation / running abort frees slot, late output never wins',async t=>{
  const entered=Promise.withResolvers()
  const r=pool(t,1,async({signal,task})=>{
    if(task.name==='slow'){entered.resolve();await sleep(5000,null,{signal})}
    return {text:'done'}
  })
  const a=spawn(r,'slow'),b=spawn(r,'quick');await entered.promise
  assert.ok(r.stop(a.id));assert.equal(r.stop(a.id),false)
  await bounded(finish([a,b]),500,'slot handoff');verify(r,[a,b])
  assert.equal(a.state,'killed');assert.equal(a.result,null);assert.equal(b.result,'done')
})

check('recovery / mixed throws, empty outputs and slow jobs do not poison pool',async t=>{
  const r=pool(t,8,async({task})=>{
    const i=Number(task.name.slice(1));if(i%7===0)throw Error('fixture-error')
    if(i%5===0)return {text:'  '}
    if(i%3===0)await tick();return {text:'<done>&'+i}
  })
  const jobs=range(heavy?5000:300).map(i=>spawn(r,'f'+i))
  await finish(jobs);verify(r,jobs)
  jobs.forEach((j,i)=>{
    assert.equal(j.state,i%7===0||i%5===0?'failed':'completed')
    if(j.state==='completed')assert.ok(j.notification.includes(`<result>&lt;done&gt;&amp;${i}</result>`))
  })
})

for(const fork of [false,true])check(`context / fork=${fork} / parent history cost and isolation`,async t=>{
  const messages=range(80).map(i=>({role:i%2?'assistant':'user',content:`${i}:`+'上下文'.repeat(80)}))
  const parent={messages,system:'parent-system'},before=structuredClone(messages)
  let cost=0
  const r=pool(t,8,async({history=[],prompt})=>{
    assert.deepEqual(history,fork?before:[])
    cost+=conversationTokens([...history,{role:'user',content:prompt}])
    if(history.length)history[0].content='changed'
    return {text:'ok'}
  })
  const jobs=range(16).map(i=>spawn(r,'ctx'+i,{fork,parent}))
  await finish(jobs);assert.ok(jobs.every(x=>x.result==='ok'));assert.deepEqual(messages,before)
  const standalone=jobs.reduce((s,j)=>s+conversationTokens([{role:'user',content:j.prompt}]),0)
  t.diagnostic(JSON.stringify({estimatedInputTokens:cost,standalone,parentCopies:fork?jobs.length:0}))
  assert.equal(cost,standalone+(fork?jobs.length*conversationTokens(before):0))
  if(!fork)limit('FRESH_INPUT_TOKENS',cost,256)
})

for(const turns of [2,6,12])check(`token / ${turns} interactive turns / replay budget`,async t=>{
  const inputs=[]
  const r=pool(t,1,async({history=[],task,prompt})=>{
    inputs.push(conversationTokens([...history,{role:'user',content:prompt}]))
    if(inputs.length<turns)r.sendMessage({to:task.id,message:'delta-'+inputs.length})
    return {text:'res-'+inputs.length,usage:{total_tokens:inputs.at(-1)+5}}
  })
  const job=spawn(r,'loop',{maxTurns:turns});await job.done
  const total=inputs.reduce((a,b)=>a+b,0)
  t.diagnostic(JSON.stringify({estimatedInputs:inputs,total}))
  assert.equal(job.rounds,turns);assert.equal(job.usage.total_tokens,total+5*turns)
  assert.ok(job.notification.includes(`<total_tokens>${job.usage.total_tokens}</total_tokens>`))
  limit('MEAN_INPUT_TOKENS',total/turns,180)
})

check('file mailbox / four independent writer threads contend on one inbox',async t=>{
  const home=sandbox(t),n=heavy?100:20
  const url=new URL('../src/agents/subagent-runtime.mjs',import.meta.url).href
  const writers=range(4).map(i=>new Worker(`
    const {workerData:d}=require('node:worker_threads');
    import(d.url).then(({writeMailbox})=>{
      for(let j=0;j<d.n;j++)writeMailbox(d.home,'main','shared',{from:String(d.i),text:d.i+':'+j})
    }).catch(e=>{console.error(e);process.exitCode=1})`,{eval:true,workerData:{url,home,n,i}}))
  t.after(()=>Promise.all(writers.map(w=>w.terminate())))
  await Promise.all(writers.map(w=>new Promise((resolve,reject)=>{
    w.once('error',reject);w.once('exit',code=>code?reject(Error('writer exit '+code)):resolve())
  })))
  const all=pollMailbox(home,'main','shared');assert.equal(all.length,n*4)
  for(const i of range(4))assert.deepEqual(all.filter(m=>m.from===String(i)).map(m=>m.text),range(n).map(j=>i+':'+j))
  assert.deepEqual(pollMailbox(home,'main','shared'),[])
  assert.ok(readMailbox(home,'main','shared').every(m=>m.read))
})

function room(t){
  const db=new DatabaseSync(':memory:');t.after(()=>db.close())
  return mailbox(db,'session','room',['lead','a','b'])
}
for(const n of [16,128,512])check(`sqlite / ${n} posts / retry dedup, subscriber order, delivery latency`,async t=>{
  const open=room(t),a=open('a','run'),b=open('b','run'),lead=open('lead','run')
  const ids=range(n).map(i=>'m'+i),received=[],latency=[],start=new Map()
  const off=b.subscribe(async m=>{
    if(received.length%32===0)await tick()
    received.push(m.id);latency.push(now()-start.get(m.id))
  })
  const done=Promise.withResolvers()
  // A sentinel on the same subscription must follow every payload.
  const stop=b.subscribe(m=>{if(m.id===ids.at(-1))done.resolve()})
  for(const id of ids){start.set(id,now());a.post('b',id,{id});a.post('b',id,{id})}
  await bounded(done.promise,3000,'subscriber sentinel')
  const until=now()+3000;while(received.length<n&&now()<until)await tick()
  off();stop();assert.deepEqual(received,ids);assert.deepEqual(b.read().map(m=>m.id),ids)
  assert.deepEqual(lead.context(),[]);assert.throws(()=>a.post('b','different',{id:ids[0]}),/conflict/)
  limit('SQL_P95_MS',stats(t,'post_to_callback_ms',latency).p95,1000)
})

check('sqlite / applied messages leave context; expired interrupts stay out',t=>{
  const open=room(t),a=open('a','run'),b=open('b','run')
  const id=a.post('b','work');a.post('b','old',{kind:'interrupt',expires:Date.now()-1})
  assert.deepEqual(b.context().map(m=>m.id),[id]);assert.throws(()=>b.mark(id,'applied'))
  b.mark(id,'received');b.mark(id,'applied');assert.deepEqual(b.context(),[])
})

check('sqlite / visible history survives unrelated task flood',t=>{
  const open=room(t),a=open('a','run'),b=open('b','run')
  const id=a.post('b','keep-me');const noise=open('lead','other')
  for(const i of range(200))noise.post('a','noise'+i)
  assert.deepEqual(b.history(10).map(m=>m.id),[id])
})

check('end-to-end / SQLite request -> worker fanout -> reply -> acknowledged context',async t=>{
  const open=room(t),leader=open('lead','work'),peers=['a','b']
  const r=pool(t,2,async({task})=>{
    const ep=open(task.name,'work'),[req]=ep.context()
    ep.mark(req.id,'received');await tick()
    const result=ep.post('lead','ack:'+req.body,{kind:'reply',ref:req.id})
    ep.mark(req.id,'applied');return {text:result}
  })
  const requests=peers.map(p=>leader.post(p,'job:'+p))
  const jobs=peers.map(p=>spawn(r,p));await finish(jobs);verify(r,jobs)
  const replies=leader.context();assert.equal(replies.length,2)
  jobs.forEach((j,i)=>{
    const msg=replies.find(m=>m.id===j.result);assert.equal(msg.ref,requests[i]);assert.equal(msg.body,'ack:'+j.prompt)
    leader.mark(msg.id,'received');leader.mark(msg.id,'applied')
    assert.deepEqual(open(j.name,'work').context(),[])
  })
  assert.deepEqual(leader.context(),[])
})
