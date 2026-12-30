// 开机聊天记忆：纯函数还原逻辑的离线测试，不连网、不碰真实数据库。
import test from 'node:test'
import assert from 'node:assert/strict'
import {chatHistoryFromPosts} from './src/sessions.mjs'

const row=(n,m)=>({n,doc:JSON.stringify({session:'weekend:test',room:'私聊',...m})})

test('开机记忆：只取聊天轮次，剔除系统/工具/卡片/坏 JSON/空正文',()=>{
 const rows=[
  row(1,{kind:'turn',from:'你',body:'上次我们聊到哪里了'}),
  row(2,{kind:'turn',from:'加菲猫',body:'聊到飞书手机一键'}),
  row(3,{kind:'turn',from:'系统',body:'任务完成'}),
  row(4,{kind:'card',from:'加菲猫',body:'模型提问'}),
  row(5,{kind:'handoff',from:'你',body:'交接卡'}),
  row(6,{kind:'turn',from:'加菲猫',body:'   '}),
  {n:7,doc:'{坏json'},
  row(8,{kind:'reply',from:'加菲猫',body:'补一句'}),
 ]
 assert.deepEqual(chatHistoryFromPosts(rows),[
  {role:'user',content:'上次我们聊到哪里了'},
  {role:'assistant',content:'聊到飞书手机一键'},
  {role:'assistant',content:'补一句'}
 ])
})

test('开机记忆：按传入顺序取最后 N 条，兼容已解析对象与坏 limit',()=>{
 const msgs=[1,2,3,4,5].map(i=>({kind:'turn',from:i%2?'你':'加菲猫',body:'第'+i+'句'}))
 assert.deepEqual(chatHistoryFromPosts(msgs,2),[
  {role:'assistant',content:'第4句'},{role:'user',content:'第5句'}
 ])
 assert.deepEqual(chatHistoryFromPosts(msgs,0),[])
 assert.deepEqual(chatHistoryFromPosts(null,10),[])
 assert.equal(chatHistoryFromPosts(msgs,'3').length,3)
})
