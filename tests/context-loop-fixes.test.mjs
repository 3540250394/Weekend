// Task #23 行为回归：上下文不硬删/不假报压缩、拒绝不连坐也不判死任务、
// max_tokens 恢复不锁死 64k、插话不丢 token 账、Coordinator abort 不谎报 completed。
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,rmSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {agent} from '../src/core/agent-loop.mjs'
import {buildContext} from '../src/core/context.mjs'
import {createAgentRuntime} from '../src/agents/subagent-runtime.mjs'

const tmp=t=>{const p=mkdtempSync(join(tmpdir(),'wk-t23-'));t.after(()=>rmSync(p,{recursive:true,force:true}));return p}

test('P0-2：超过 8 条历史但预算充足时不硬删、triggered=false 且 compressed=false',()=>{
 const history=[]
 for(let i=0;i<13;i++)history.push({role:'user',content:`问题 ${i}：千层面配方细节`},{role:'assistant',content:`回答 ${i}：番茄酱与奶酪比例`})
 const b=buildContext({system:'系统',messages:history,context:{windowTokens:64000,softCapTokens:0,outputReserve:1024},tools:[]})
 assert.equal(b.messages.length,26,'预算够时 26 条历史必须全部保留')
 assert.equal(b.plan.triggered,false)
 assert.equal(b.plan.compressed,false,'没有发生预算压缩时不许标 compressed:true')
})

test('P1-9：write 审批 DENIED 非致命回传模型，且同批排在后面的写命令不执行',async t=>{
 const root=tmp(t)
 let calls=0
 const out=await agent({
  root,prompt:'写两个文件',signal:new AbortController().signal,
  permissions:{write:'ask',read:'allow'},approve:async()=>false,returnMeta:true,
  generate:async messages=>{
   calls++
   if(calls===1)return {content:'',toolCalls:[
    {id:'w1',name:'write',arguments:{path:'a.txt',text:'A'}},
    {id:'w2',name:'write',arguments:{path:'b.txt',text:'B'}},
   ]}
   // 模型必须能看到两条失败/取消回包（tool_calls 配对完整），随后改用文字答复
   const toolMsgs=messages.filter(m=>m.role==='tool')
   assert.equal(toolMsgs.length,2,'被拒与被取消的两个 tool_call 都必须有对应回包')
   assert.ok(toolMsgs.every(m=>String(m.content).includes('error')||String(m.content).includes('失败')))
   return {content:'未获批准，已停止写入并向你说明。',usage:{total_tokens:20}}
  },
 })
 assert.equal(out.reason,'completed')
 assert.equal(existsSync(join(root,'a.txt')),false,'被拒绝的文件绝不能落地')
 assert.equal(existsSync(join(root,'b.txt')),false,'排在拒绝之后的串行写文件绝不能继续执行')
})

test('P1-11：max_tokens 截断首次恢复后成功即复位，后续轮不再带 64000',async t=>{
 const root=tmp(t),seen=[]
 let calls=0
 const out=await agent({
  root,prompt:'长文写作',signal:new AbortController().signal,minDeepChars:0,
  generate:async(_m,_s,_d,req)=>{
   seen.push(req?.maxOutputTokens??null)
   calls++
   if(calls===1)throw Object.assign(Error('模型输出截断'),{code:'MAX_OUTPUT_TOKENS',partial:'第一段开头'})
   if(calls===2)return {content:'完整正文第一段。',toolCalls:[{id:'r1',name:'list',arguments:{path:'.'}}],usage:{total_tokens:50}}
   return {content:'读完了，最终交付。',usage:{total_tokens:60}}
  },
  permissions:{read:'allow'},
 })
 assert.equal(out,'读完了，最终交付。')
 assert.deepEqual(seen,[null,64000,null],'只有截断后的第一次续写请求使用 64k，成功后立即复位')
})

test('P1-11：MAX_OUTPUT_TOKENS 且 partial 为空时不注入 mid-sentence 空气续写',async t=>{
 const root=tmp(t)
 let calls=0
 await agent({
  root,prompt:'写报告',signal:new AbortController().signal,minDeepChars:0,
  generate:async messages=>{
   calls++
   if(calls===1)throw Object.assign(Error('截断'),{code:'MAX_OUTPUT_TOKENS',partial:''})
   const joined=JSON.stringify(messages)
   assert.ok(!joined.includes('mid-sentence'),'partial 为空绝不出现 mid-sentence 续写指令')
   return {content:'重新完整输出。',usage:{total_tokens:10}}
  },
 })
 assert.equal(calls,2)
})

test('P1-13：模型生成期间收到插话，本轮 token 记账与已生成正文都保留',async t=>{
 const root=tmp(t),updates=[]
 let calls=0
 const meta=await agent({
  root,prompt:'原任务',updates,signal:new AbortController().signal,minDeepChars:0,returnMeta:true,
  generate:async()=>{
   calls++
   if(calls===1){updates.push('改成千层面');return {content:'旧方案半截答案',usage:{total_tokens:500}}}
   return {content:'千层面新答案',usage:{total_tokens:100}}
  },
 })
 assert.equal(meta.text,'千层面新答案')
 assert.equal(meta.tokens,600,'第一轮 500 tokens 即使被插话打断重跑也必须入账')
 assert.ok(meta.messages.some(m=>m.role==='assistant'&&m.content==='旧方案半截答案'),'已生成正文保留在历史里')
 assert.ok(meta.messages.some(m=>m.role==='user'&&String(m.content).includes('改成千层面')),'插话指令也进入历史')
})

test('Worker 报告工具可调用，下一轮读取白板且不写入聊天历史',async t=>{
 let calls=0,board=[]
 const meta=await agent({root:tmp(t),prompt:'核对断言',tools:[],returnMeta:true,
  reportInspiration:message=>{board=[{evidence:message}];return '已收录'},readInspiration:()=>board,
  generate:async wire=>{
   if(++calls===1)return {content:JSON.stringify({tool:'report_inspiration',message:'断言已失效'})}
   assert.ok(wire.some(m=>String(m.content).includes('当前任务白板')&&m.content.includes('断言已失效')))
   return {content:'已复核'}
  },
 })
 assert.equal(calls,2)
 assert.ok(!meta.messages.some(m=>String(m.content).includes('当前任务白板')))
})

test('子代理通知跨入口去重，保留反证和用户插话',async t=>{
 const original='<task-notification><task-id>a</task-id><result>旧断言成立</result></task-notification>'
 const correction=original.replace('旧断言成立','新证据推翻旧断言')
 const queue=[original,correction],updates=[]
 let first=true,wire
 await agent({root:tmp(t),prompt:'只改终端',updates,coordinator:true,autoCompact:false,
  agents:{activeCount:()=>queue.length,drainNotifications:()=>first?[original,original]:[],nextNotification:async()=>queue.shift()},
  generate:async messages=>{
   wire=messages
   if(first){first=false;updates.push('不能改数据契约')}
   return {content:'收到。',usage:{total_tokens:1}}
  },
 })
 const text=wire.map(m=>m.content).join('\n')
 assert.equal(queue.length,0,'不能因重复通知提前交卷')
 assert.equal(text.split(original).length-1,1)
 assert.ok(text.includes(correction))
 assert.ok(text.includes('不能改数据契约'))
})

test('P1-10：Coordinator 等待子代理通知时 abort 绝不报 completed',async t=>{
 const root=tmp(t),ac=new AbortController()
 // 模拟有后台 Worker 占用 activeCount，且 nextNotification 在收到 abort 信号时按契约 resolve(null)
 const fakeAgents={activeCount:()=>1,drainNotifications:()=>[],nextNotification:({signal})=>new Promise(res=>{signal?.addEventListener('abort',()=>res(null),{once:true})})}
 let rounds=0
 await assert.rejects(()=>agent({
  root,prompt:'调度',signal:ac.signal,coordinator:true,agents:fakeAgents,
  tools:[{name:'task_list',args:[]}],
  generate:async()=>{
   rounds++
   setTimeout(()=>ac.abort(Error('用户停止')),20)
   return {content:'还在等子代理'}
  },
 }),e=>e?.name==='AbortError'||e?.reason==='aborted_streaming'||/中止/.test(String(e?.message)))
})

test('子代理 Worker 提示词保留完整人格规矩（不低于 4000 字）且不塞 action 目录',async()=>{
 let sysLen=0,sysText=''
 const gen=async m=>{sysLen=m[0].content.length;sysText=m[0].content;return {content:'ok',usage:{total_tokens:1}}}
 gen.nativeTools=true
 await agent({root:process.cwd(),prompt:'干活',slashMenu:false,generate:gen})
 assert.ok(sysLen>=4000,'Worker system 不能瘦成光杆，实际 '+sysLen)
 assert.ok(sysText.includes('人格档案')&&sysText.includes('加菲猫专属对话规范'))
 assert.ok(!sysText.includes('内置功能（只用 action'))
})


test('B 脑：换路后拦住旧操作并保留目标',async t=>{
 const root=tmp(t)
 let calls=0,reviews=0
 const result=await agent({root,prompt:'核对文件，不得修改',autoCompact:false,
  routeReview:async()=>{reviews++;return {decision:'replan',next:'改读已知文件 good.txt'}},
  generate:async wire=>{
   const text=wire.map(m=>m.content).join('\n')
   calls++
   if(calls===3){
    assert.match(text,/乔恩路线交接/)
    assert.match(text,/不得修改/)
    writeFileSync(join(root,'missing.txt'),'旧路径现在可读，但不应再执行')
    writeFileSync(join(root,'good.txt'),'替代证据')
   }
   if(calls===4)assert.match(text,/重复失败的查证步骤已停用/)
   if(calls===5){assert.match(text,/替代证据/);return {content:'已按新路线核对'}}
   return {content:JSON.stringify({tool:'read',path:calls===4?'good.txt':'missing.txt'})}
  },
 })
 assert.equal(result,'已按新路线核对')
 assert.equal(reviews,1)
})
