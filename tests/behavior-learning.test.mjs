import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {createBehaviorLearning,replayBehavior,EXEC_RULE} from '../src/memory/behavior-learning.mjs'

test('行为补丁：合成回放、人工启用、作用域隔离和撤回',async t=>{
 const db=new DatabaseSync(':memory:');t.after(()=>db.close())
 const store=createBehaviorLearning(db)
 const id=store.record('project','又在写计划',{output:'私有现场'})
 const mock=async messages=>{
  assert.ok(!JSON.stringify(messages).includes('私有现场'))
  const receipt=messages.find(m=>m.role==='tool')
  if(receipt)return {content:receipt.content}
  if(messages[1].content.includes('别跑')||!messages[0].content.includes(EXEC_RULE))return {content:'检查步骤'}
  return {toolCalls:[{name:'run_check'}]}
 }
 const result=await replayBehavior(mock)
 assert.equal(result.pass,true)
 const candidate=store.save('project',id,result)
 assert.equal(store.prompt('project'),'')
 assert.equal(store.promote('other',candidate),false)
 assert.equal(store.promote('project',candidate),true)
 assert.ok(store.prompt('project').includes(EXEC_RULE))
 assert.equal(store.rollback('project'),true)
 assert.equal(store.prompt('project'),'')
 assert.equal(store.feedback('project').id,id)
})


test('从非预设反馈生成规则，反例退步不通过',async()=>{
 const {learnBehavior}=await import('../src/memory/behavior-learning.mjs')
 const rule='会议摘要注明负责人，闲聊不套模板'
 const cases=[{prompt:'虚构会议甲摘要',contains:'负责人',excludes:''},{prompt:'虚构会议乙摘要',contains:'负责人',excludes:''},{prompt:'闲聊',contains:'你好',excludes:'负责人'}]
 const run=regression=>learnBehavior(async m=>{
  if(m[0].content.includes('反馈分析员'))return {content:JSON.stringify({rule,cases})}
  const candidate=m[0].content.includes(rule)
  return {content:m[1].content==='闲聊'?(candidate&&regression?'你好，负责人':'你好'):(candidate?'负责人':'会议摘要')}
 },{raw:'反馈：会议摘要没写负责人'})
 assert.equal((await run(false)).rule,rule)
 assert.equal((await run(false)).pass,true)
 assert.equal((await run(true)).pass,false)
})
