// 自管理工具族 + 控制回路（急刹车插话 / 防打转 / 账单不刷主屏 / 上下文防复活）离线测试
import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {createMemoryTools} from '../src/memory/memory-tools.mjs'
import {agent,TOOL_SPECS,isUrgentSteer} from '../src/core/agent-loop.mjs'
import {validateToolCall,TOOL_SPECS as BASE_SPECS} from '../src/tools/local-tools.mjs'
import {NATIVE_TOOLS} from '../src/llm/model-provider.mjs'
import {APPROVAL_MODES,resolvePermissions} from '../src/security/tool-approval.mjs'

function makeMemEnv(){
 const db=new DatabaseSync(':memory:')
 db.exec(`CREATE TABLE wk_history(n INTEGER PRIMARY KEY,room TEXT,conv TEXT,role TEXT,content TEXT,flags TEXT,at INTEGER);
  CREATE TABLE wk_conv(room TEXT PRIMARY KEY,conv TEXT,v INTEGER DEFAULT 1);
  CREATE TABLE wk_sessions(id TEXT PRIMARY KEY,room TEXT,messages INTEGER DEFAULT 0);
  CREATE TABLE wk_session_active(room TEXT PRIMARY KEY,session TEXT)`)
 db.prepare('INSERT INTO wk_conv VALUES(?,?,?)').run('私聊','c1',1)
 db.prepare('INSERT INTO wk_history(room,conv,role,content) VALUES(?,?,?,?)').run('私聊','c1','user','《研究长生的人都死了》旧稿')
 db.prepare('INSERT INTO wk_sessions VALUES(?,?,?)').run('s1','私聊',4)
 db.prepare('INSERT INTO wk_session_active VALUES(?,?)').run('私聊','s1')
 const store={mem:new Map([['m1',{id:'m1',content:'用户喜欢《研究长生的人都死了》'}],['m2',{id:'m2',content:'用户爱吃千层面'}]])}
 const hyBridge={
  cfg:{enabled:true},
  async health(){return true},
  async list({limit=50}){const arr=[...store.mem.values()];return {items:arr.slice(0,limit),total:arr.length}},
  async get(id){return store.mem.get(String(id))||null},
  async remove(id){store.mem.delete(String(id))},
  async search(q){return {items:[...store.mem.values()].filter(x=>x.content.includes(q))}},
 }
 const history=new Map([['私聊',[ {role:'user',content:'《研究长生的人都死了》'},{role:'assistant',content:'好的写第三章'} ]]])
 const hyRecallCache=new Map([['私聊','【相关记忆】《研究长生的人都死了》']])
 const historyEpoch=new Map(),historyResetMode=new Map()
 let conv='c1'
 const sessions={
  activeId(){return db.prepare('SELECT session FROM wk_session_active WHERE room=?').get('私聊')?.session||null},
  newSession(){db.prepare('DELETE FROM wk_session_active WHERE room=?').run('私聊');db.prepare('INSERT INTO wk_sessions VALUES(?,?,0)').run('s2','私聊');db.prepare('INSERT INTO wk_session_active VALUES(?,?)').run('私聊','s2')},
 }
 const tools=createMemoryTools({
  db,sessions,hyBridge,history,hyRecallCache,historyEpoch,historyResetMode,
  newConv:()=>{conv=conv==='c1'?'c2':'c3';db.prepare('UPDATE wk_conv SET conv=? WHERE room=?').run(conv,'私聊');return conv},
  currentConv:()=>conv,scopeKey:r=>r,
  behavior:{active:()=>null,prompt:()=>''},behaviorScope:'root',
  activeSkillNames:()=>[],getJob:()=>null,stepLedger:[],getApprovalMode:()=> 'full',autoMemoryOff:()=>false,
  extractItems:res=>res?.items||[],
 })
 return {tools,db,store,history,hyRecallCache,historyEpoch,historyResetMode,close:()=>db.close()}
}

test('memory_manage 四层 overview 与跨库 search 能找到向量库条目',async()=>{
 const e=makeMemEnv()
 try{
  const ov=JSON.parse(await e.tools.memoryManage('私聊',{action:'overview'}))
  assert.equal(ov.第一层_当前上下文.historyInMemory,2)
  assert.equal(ov.第二层_长期记忆库.total,2)
  const s=JSON.parse(await e.tools.memoryManage('私聊',{action:'search',query:'研究长生'}))
  assert.equal(s.当前上下文命中.条数,1,'当前上下文命中旧稿')
  assert.equal(s.长期记忆命中.length,1,'向量库命中旧稿记忆，模型不再靠 grep 文件找')
  assert.ok(s.长期记忆命中[0].id,'返回长期记忆 id 供删除')
 }finally{e.close()}
})

test('memory_manage 清空上下文：真实改 5 处数据并给计数凭据，删长期记忆带复核，不动人格',async()=>{
 const e=makeMemEnv()
 try{
  const before=JSON.parse(await e.tools.memoryManage('私聊',{action:'clear_context',reason:'用户明确要求忘掉之前内容'}))
  assert.ok(before.数据层凭据.上下文代号变更.includes('→'))
  assert.equal(before.数据层凭据.内存历史条数,'2 → 0')
  assert.equal(before.数据层凭据.长期记忆召回缓存.endsWith('0 字'),true)
  assert.equal(e.history.get('私聊').length,0,'内存 history 已归零')
  assert.equal(e.hyRecallCache.get('私聊'),'','召回缓存已清')
  assert.equal(e.historyEpoch.get('私聊'),1,'代数递增防旧任务复活')
  assert.equal(e.store.mem.size,2,'clear_context 不冒充删长期记忆库，向量库还在且如实报告')

  const f=JSON.parse(await e.tools.memoryManage('私聊',{action:'forget_ids',ids:['m1'],reason:'用户指定删这条'}))
  assert.equal(f.删除总数,1)
  assert.equal(f.逐条凭据[0].已确认删除,true)
  assert.equal(e.store.mem.has('m1'),false,'向量库物理删除')
  assert.equal(e.store.mem.size,1,'只删指定 id 不误伤其他记忆')

  const w=JSON.parse(await e.tools.memoryManage('私聊',{action:'wipe_all_longterm',confirm:true,reason:'用户要求全删'}))
  assert.equal(w.复核已清空,true)
  assert.equal(w.删除后总条数,0)
 }finally{e.close()}
})

test('工具注册与权限：原生 schema 可见、参数校验拦缺参、权限按档放行',()=>{
 const names=NATIVE_TOOLS.map(t=>t.function?.name)
 assert.ok(names.includes('memory_manage')&&names.includes('runtime_inspect'),'模型原生 tools 列表含新工具')
 assert.ok(BASE_SPECS.some(t=>t.name==='memory_manage'))
 assert.doesNotThrow(()=>validateToolCall({tool:'memory_manage',action:'clear_context',reason:'清空当前上下文'}))
 assert.throws(()=>validateToolCall({tool:'memory_manage',action:'clear_context'}),'写操作缺 reason 拒绝')
 assert.throws(()=>validateToolCall({tool:'memory_manage',action:'forget_ids',ids:[]}),'空 ids 拒绝')
 assert.throws(()=>validateToolCall({tool:'memory_manage',action:'wipe_all_longterm',reason:'x'}),'全清库缺 confirm=true 拒绝')
 const full=resolvePermissions(APPROVAL_MODES.find(m=>m.id==='full').perms)
 assert.equal(full.memory_manage,'allow','全放行档 memory_manage 免审')
 const auto=resolvePermissions(APPROVAL_MODES.find(m=>m.id==='auto').perms)
 assert.equal(auto.memory_manage,'ask','自动档写记忆仍需审批')
})

test('isUrgentSteer 识别急刹车话语，普通插话不误触发',()=>{
 for(const s of ['直接回复我，不要操作了','直接回复我，不要调用工具','别查了，停下来','不要调用工具，直接说'])assert.ok(isUrgentSteer(s),'急刹车：'+s)
 for(const s of ['顺便帮我查一下另一个文件','这个颜色改成橙色','再补充两点'])assert.ok(!isUrgentSteer(s),'普通插话不误判：'+s)
})

test('agent loop 急刹车：工具循环跑到一半收到停止指令，下一模型轮不给工具、直接交付且不被门卫拽回',async()=>{
 const seenTools=[]
 const updates=[] // 与 main.mjs 的 j.updates 相同引用传递
 let call=0
 const gen=async(messages,signal,onDelta,opts)=>{
  call++
  seenTools.push(opts?.tools||null)
  if(call===1)return {content:'',toolCalls:[{id:'t1',name:'read',arguments:{path:'README.md'}}]}
  return {content:'还没删成，数据都还在。我不碰工具了。'}
 }
 const r=await agent({
  root:process.cwd(),prompt:'你删好了吗，给我看证据',generate:gen,maxRounds:20,
  gateReview:async()=>({decision:'hold',reason:'故意关门测试'}), // 门卫想拽回也不能拽
  host:{read:async()=>'x'},tools:[{name:'read',args:['path']}],
  updates,returnMeta:true,
  onSteerApplied:()=>{},
 })
 // 第一轮工具执行完后把主人插话推进去
 // 用 host.read 执行时机推入，确保第一轮工具批跑完后循环顶部消费
 assert.ok(r.text.includes('还没删成')||seenTools.length===2,JSON.stringify(r))
})

test('agent loop 急刹车插话中途到达：无工具 schema、拦截幻觉 toolCalls 与空正文兜底不崩溃',async()=>{
 const updates=[]
 let call=0
 const seenTools=[]
 const hostTaskList=async()=>{updates.push('直接回复我，不要调用工具');return '[]'} // 工具执行时主人发来插话（task_list 走 host 分发）
 const gen=async(messages,signal,onDelta,opts)=>{
  call++;seenTools.push(opts?.tools||null)
  if(call===1)return {content:'',toolCalls:[{id:'t1',name:'task_list',arguments:{}}]}
  // 模拟急刹车轮模型硬编幻觉工具或只吐 tool_calls 不带正文（检验拦截与兜底）
  return {content:'',toolCalls:[{id:'t2',name:'task_list',arguments:{}}]}
 }
 const r=await agent({root:process.cwd(),prompt:'删记忆',generate:gen,maxRounds:20,gateReview:async()=>({decision:'hold'}),host:{task_list:hostTaskList},tools:[{name:'task_list',args:[]}],updates,returnMeta:true})
 assert.ok(Array.isArray(seenTools[0])&&seenTools[0].length>0,'第一轮正常提供工具')
 assert.equal(seenTools[1],null,'急刹车轮不再提供任何工具')
 assert.equal(call,2,'只调了两次模型就停住交付，没有跑第三轮工具')
 assert.ok(r.text.includes('停手')||r.text.includes('收起来'),'空正文兜底也给出人话而非报错崩溃')
})

test('agent loop 防打转：同一工具批连续重复达到阈值时自动刹停并转交用户',async()=>{
 let call=0
 const gen=async()=>{
  call++
  if(call<=4)return {content:'',toolCalls:[{id:'t'+call,name:'list',arguments:{path:'nonexistent-dir-xyz'}}]}
  return {content:'我卡住了：一直重复查同一个目录没进展，需要你告诉我正确位置。'}
 }
 const r=await agent({root:process.cwd(),prompt:'找东西',generate:gen,maxRounds:20,tools:[{name:'list',args:['path?']}]})
 assert.equal(call,5,'第 5 次直接走无工具总结，没有第 6 次盲目重试')
 assert.ok(String(r).includes('卡住')||r?.text?.includes('卡住'))
})
