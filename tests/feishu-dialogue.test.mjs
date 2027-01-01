// 飞书纯对话回归：只回原文纯文字到发起会话，无报告、无 md 打包、无附件、无助理残留。
import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync,existsSync} from 'node:fs'
import {addFeishuTarget,sendFeishuText} from '../src/feishu/feishu-dialogue.mjs'

test('回传目标绑定原会话并去重，终端任务不会获得目标',()=>{
 const j={fromFeishu:false,feishuTargets:[]}
 assert.equal(addFeishuTarget(j,'ou_u1',false),true)
 assert.equal(addFeishuTarget(j,'ou_u1',false),true)
 assert.equal(addFeishuTarget(j,'oc_g1',true),true)
 assert.equal(addFeishuTarget(j,'',false),false)
 assert.deepEqual(j.feishuTargets,[{target:'ou_u1',group:false},{target:'oc_g1',group:true}])
 assert.equal(j.fromFeishu,true)
 assert.equal(addFeishuTarget(null,'ou_u1',false),false)
})

test('长回答按原文纯文字直发：不打包文件、不带附件、不加报告前缀',async()=>{
 const calls=[],files=[]
 const bot={
  pushSegments:async(text,target,group)=>{calls.push({text,target,group});return 1},
  pushFile:async f=>{files.push(f);return true},
 }
 const long='第一段：千层面大于一切。\n'+Array.from({length:200},(_,i)=>`第 ${i} 行普通聊天内容`).join('\n')
 const n=await sendFeishuText(bot,long,[{target:'ou_u1',group:false},{target:'ou_u1',group:false},{target:'oc_g1',group:true}])
 assert.equal(n,2)
 assert.equal(calls.length,2,'同一目标去重后只发一轮')
 assert.equal(calls[0].text,long,'一字不差，无前后缀')
 assert.equal(calls[0].target,'ou_u1');assert.equal(calls[0].group,false)
 assert.equal(calls[1].target,'oc_g1');assert.equal(calls[1].group,true)
 assert.equal(files.length,0,'绝不发任何文件')
 assert.equal(await sendFeishuText(bot,'   ',[{target:'ou_u1'}]),0,'空白不推')
 assert.equal(await sendFeishuText(bot,'hello',[]),0,'终端任务无目标不推')
})

test('源码卫生：助理内核已删除，main.mjs 不再挂任何报告/镜像/事件推送',()=>{
 assert.equal(existsSync(new URL('../src/feishu-assistant.mjs',import.meta.url)),false)
 assert.equal(existsSync(new URL('./feishu-assistant.test.mjs',import.meta.url)),false)
 const src=readFileSync(new URL('../src/cli/cli.mjs',import.meta.url),'utf8')
 for(const bad of ['feishu-assistant','feishuAssistant','noteEvent','pushTurnAnswer','pushAnswerFiles','pushFile','.mirror('])assert.ok(!src.includes(bad),'main.mjs 残留：'+bad)
})
