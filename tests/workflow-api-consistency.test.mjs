// 工作流 API 一致性回归：续推闸门去重 + 审批挂起任务的 promise 可 await
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {agent} from '../src/core/agent-loop.mjs'
import {createAgentRuntime} from '../src/agents/subagent-runtime.mjs'

const tmp=t=>{const p=mkdtempSync(join(tmpdir(),'wk-api-'));t.after(()=>rmSync(p,{recursive:true,force:true}));return p}
const sleep=ms=>new Promise(r=>setTimeout(r,ms))

// 原断言把「prompt 含分析二字 + tokenBudget 未到」硬绑成 1+3 次强制续推，等于把预算上限当 KPI 逼模型烧钱（审计 P1-12）。
// 修正为：深挖提示共用 nudges<3 闸门时每轮最多新增 1 条 nudge；单纯 tokenBudget 未花满不再反复催模型扩写。
test('agent-loop / 预算续推与交付扩张共用闸门，同一轮不重复注入相似 nudge',async t=>{
 const root=tmp(t),ac=new AbortController()
 const seen=[]
 let calls=0
 const out=await agent({root,prompt:'完整深入分析这段代码',minDeepChars:500,signal:ac.signal,tokenBudget:1000,returnMeta:true,
  generate:async messages=>{
   calls++
   const nudges=messages.filter(m=>m.role==='user'&&/这轮交付太短|请检查一遍上述交付|低于预算/.test(String(m.content??'')))
   seen.push(nudges.length)
   assert.ok(nudges.length-(seen[calls-2]??0)<=1,'每轮新增最多一条推进指令')
   assert.ok(messages.filter(m=>m.role==='assistant'&&!String(m.content??'').trim()).length===0,'不得写入空 assistant 消息')
   return {content:'短答',usage:{total_tokens:10}}
  }})
 assert.equal(out.reason,'completed')
 assert.ok(calls<=4,'续推总次数不超过 1 次初答 + 3 次闸门上限')
 assert.deepEqual(seen,[0,1,2,3].slice(0,calls),'每轮新增 nudge 单调递增且每次最多 1 条')
})

test('agent-loop / tokenBudget 是预算上限而不是必须花够的 KPI',async t=>{
 const root=tmp(t),ac=new AbortController()
 let calls=0
 const out=await agent({root,prompt:'短答',signal:ac.signal,tokenBudget:1000,returnMeta:true,
  generate:async()=>{
    calls++
    return {content:'完整回答：事已办完。',usage:{total_tokens:10}}
   }})
 assert.equal(out.reason,'completed')
 assert.ok(calls<=2,'预算没花满最多触发 1 次完整性确认，绝不反复催模型烧钱')
})

test('createAgentRuntime / 审批挂起的 task.promise 可 await，批准后解析到终态',async t=>{
 const home=tmp(t)
 const rt=createAgentRuntime({root:home,home,runWorker:async()=>({text:'已完成',usage:{total_tokens:1}})})
 const task=rt.spawn({description:'清理缓存',prompt:'把缓存清掉',approval:{pending:true,answerId:'ans-ok'}})
 assert.equal(task.approvalPending,true)
 assert.equal(typeof task.promise?.then,'function','挂起任务必须提供可 await 的 promise')
 let resolved=false
 task.promise.then(()=>{resolved=true})
 await sleep(10)
 assert.equal(resolved,false,'审批批准前 promise 不得 resolve')
 assert.equal(rt.activeCount(),0,'挂起审批不占执行槽')
 assert.equal(rt.answerApproval('ans-ok','approved'),true)
 const done=await task.promise
 assert.equal(done.id,task.id)
 assert.equal(done.state,'completed')
 assert.equal(done.result,'已完成')
 assert.equal(resolved,true,'挂起期间的 await 必须随批准一并解析')
})

test('createAgentRuntime / 审批拒绝同样解析 task.promise 且标记 human_rejected',async t=>{
 const home=tmp(t)
 const rt=createAgentRuntime({root:home,home,runWorker:async()=>({text:'不该执行',usage:{total_tokens:1}})})
 const task=rt.spawn({description:'危险操作',prompt:'删除全部',approval:{pending:true,answerId:'ans-no'}})
 assert.equal(rt.answerApproval('ans-no','rejected'),true)
 const done=await task.promise
 assert.equal(done.id,task.id)
 assert.equal(done.state,'killed')
 assert.equal(done.error,'human_rejected')
})
