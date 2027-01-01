// 自管理工具：让加菲猫直接读写自己的真实记忆/上下文/运行时账本，不再拿通用文件工具瞎翻数据库。
// 红线：只动会话上下文、Hy-Memory 长期记忆条目与本房间会话缓存；绝不动人格文件、权限配置、行为补丁库和源码。

const safeParse=s=>{try{return JSON.parse(s)}catch{return null}}
const clip=(s,n)=>String(s??'').replace(/\s+/g,' ').trim().slice(0,n)

export function createMemoryTools(deps){
 // deps: {db, sessions, hyBridge, history, hyRecallCache, historyEpoch, historyResetMode, newConv, currentConv, scopeKey, behavior, activeSkillNames, getJob, stepLedger, getApprovalMode, autoMemoryOff}
 const {db,sessions,hyBridge,history,hyRecallCache,historyEpoch,historyResetMode,newConv,currentConv,scopeKey}=deps
 const bScope=()=>String(typeof deps.behaviorScope==='function'?deps.behaviorScope():deps.behaviorScope||'project')
 const countWkHistory=(key,conv)=>{try{return Number(db.prepare('SELECT COUNT(*) c FROM wk_history WHERE room=? AND conv=?').get(key,conv)?.c)||0}catch{return -1}}
 const activeSessionInfo=room=>{
  try{const id=sessions.activeId(room);if(!id)return {sessionId:null,messages:0};const row=db.prepare('SELECT messages FROM wk_sessions WHERE id=?').get(id);return {sessionId:id,messages:Number(row?.messages)||0}}catch{return {sessionId:null,messages:0}}
 }
 async function longtermStatus(){
  if(!hyBridge?.cfg?.enabled)return {enabled:false,note:'Hy-Memory 已被配置关闭'}
  try{
   if(typeof hyBridge.health==='function'&&!(await hyBridge.health(600)))return {enabled:true,service:'offline',total:null,note:'本地记忆服务当前没在跑（不影响清当前上下文；要删向量库条目先 /memory start）'}
   const {total}=await hyBridge.list({limit:1})
   return {enabled:true,service:'online',total}
  }catch(e){return {enabled:true,service:'error',total:null,error:String(e?.message||e).slice(0,120)}}
 }
 function contextSnapshot(room){
  const key=scopeKey(room),list=history.get(key)||[],conv=currentConv(db,key)
  return {conv,historyInMemory:list.length,wkHistoryRows:countWkHistory(key,conv),chars:list.reduce((n,m)=>n+String(m?.content||'').length,0),session:activeSessionInfo(room),recallCacheChars:(hyRecallCache.get(room)||'').length}
 }
 function bumpReset(key,mode){historyEpoch.set(key,(historyEpoch.get(key)||0)+1);if(historyResetMode)historyResetMode.set(key,mode)}

 async function memoryOverview(room){
  const ctx=contextSnapshot(room),lt=await longtermStatus()
  let behaviorSummary={activePatch:deps.behavior?.active?.(bScope())??null,feedbackRows:0}
  try{behaviorSummary.feedbackRows=Number(db.prepare('SELECT COUNT(*) c FROM wk_behavior_feedback').get()?.c)||0}catch{}
  return JSON.stringify({
   说明:'猫的真实记忆分四层：①当前上下文（history 内存 + wk_history + 当前 session 消息）②长期记忆库（Hy-Memory 向量库，每轮按话题召回注入）③人格档案（只读，本工具不删）④行为补丁与意识流。',
   当前房间:room,
   第一层_当前上下文:ctx,
   第二层_长期记忆库:{...lt,本轮召回缓存字数:ctx.recallCacheChars,自动记忆:deps.autoMemoryOff?.()?'关':'开'},
   第三层_人格档案:'存在且启用（本工具不提供删除，防止误删加菲猫人格本身）',
   第四层_行为补丁与意识流:behaviorSummary,
   下一步建议:lt.service!=='online'&&lt.enabled?'Hy-Memory 离线时只能清第一层上下文；要删长期记忆库先让用户敲 /memory start 拉起本地服务':'删当前对话历史用 clear_context（或 purge_history 物理删旧 conv）；删某几条长期记忆先 search 拿 id 再 forget_ids',
  })
 }

 async function memorySearch(room,query){
  const key=scopeKey(room),list=history.get(key)||[]
  const matched=list.map((m,i)=>({i,text:String(m?.content||'')})).filter(x=>x.text.includes(query))
  const out={query,当前上下文命中:{条数:matched.length,conv:currentConv(db,key),片段:matched.slice(-5).map(x=>clip(x.text,90))},长期记忆命中:[]}
  if(hyBridge?.cfg?.enabled){
   try{
    const res=await hyBridge.search(query,{limit:8})
    const items=deps.extractItems?deps.extractItems(res):(res?.items||res?.memories||res?.results||[])
    out.长期记忆命中=items.map(it=>({id:it.memory_id||it.id,内容:clip(it.content||it.text,140)}))
   }catch(e){out.长期记忆检索失败=String(e?.message||e).slice(0,140)}
  }
  return JSON.stringify(out)
 }

 async function memoryForgetIds(ids,reason){
  const results=[]
  for(const rawId of ids){
   const id=String(rawId||'').trim()
   if(!id)continue
   let existed=false,beforeSnippet=''
   try{const g=await hyBridge.get(id);existed=!!g;beforeSnippet=clip(g?.content||g?.text||'',60)}catch{existed=false}
   if(!existed){results.push({id,删除前存在:false,结果:'该 id 不存在或已不在库里，未删除任何条目'});continue}
   await hyBridge.remove(id)
   let stillThere=false
   try{stillThere=!!(await hyBridge.get(id))}catch{stillThere=false} // 404/空返回即已删除
   results.push({id,删除前存在:true,删除后复核仍存在:stillThere,已确认删除:existed&&!stillThere,删前内容片段:beforeSnippet})
  }
  hyRecallCache.clear() // 防召回缓存里还残留刚删的记忆
  return JSON.stringify({reason,删除总数:results.filter(r=>r.已确认删除).length,逐条凭据:results,说明:'已同步清空长期记忆召回缓存，下一轮不会再把删掉的条目捞回来。'})
 }

 async function memoryClearContext(room,physical,reason){
  const key=scopeKey(room),before=contextSnapshot(room)
  const convBefore=before.conv
  const convAfter=newConv(db,key)
  history.set(key,[])
  sessions.newSession(room)
  hyRecallCache.set(room,'')
  // 防「正在跑的旧任务结束回写时把旧 prior 复活」：标记代数已跳变
  bumpReset(key,'keep-turn')
  let deletedRows=0
  if(physical){
   try{deletedRows=Number(db.prepare('DELETE FROM wk_history WHERE room=? AND conv!=?').run(key,convAfter).changes)||0}catch{}
  }
  const after=contextSnapshot(room)
  return JSON.stringify({
   reason,
   数据层凭据:{
    上下文代号变更:`${convBefore} → ${convAfter}`,
    内存历史条数:`${before.historyInMemory} → ${after.historyInMemory}`,
    当前会话session:'已切换为新会话（旧消息不再注入模型）',
    长期记忆召回缓存:`${before.recallCacheChars} 字 → ${after.recallCacheChars} 字`,
    ...(physical?{物理删除wk_history旧conv行数:deletedRows}:{}),
   },
   诚实边界:physical?'旧上下文行已从 wk_history 删除；但 Hub 原始消息流与历史会话存档未动（避免毁掉其他功能记录）。':'下一轮注入模型的历史已物理归零；旧对话仍保留在本地存档，不会出现在上下文里。若要删长期记忆库里的条目请另用 forget_ids。',
  })
 }

 async function memoryWipeAllLongterm(reason){
  const before=await longtermStatus()
  if(before.service!=='online')return JSON.stringify({ok:false,原因:'本地 Hy-Memory 记忆服务当前不在线，无法安全清空长期记忆库。请让用户先敲 /memory start，不要强行删数据库文件。'})
  let removed=0,rounds=0
  while(rounds++<40){
   const {items}=await hyBridge.list({limit:50,offset:0})
   if(!items.length)break
   let progressed=false
   for(const it of items){
    const id=it.memory_id||it.id
    if(!id)continue
    try{await hyBridge.remove(id);removed++;progressed=true}catch{}
   }
   if(!progressed)break
  }
  hyRecallCache.clear()
  const after=await longtermStatus()
  return JSON.stringify({reason,删除前总条数:before.total,本次删除条数:removed,删除后总条数:after.total,复核已清空:after.total===0})
 }

 return {
  async memoryManage(room,q){
   switch(q.action){
    case 'overview':return memoryOverview(room)
    case 'search':return memorySearch(room,q.query)
    case 'forget_ids':return memoryForgetIds(q.ids||[],q.reason)
    case 'clear_context':return memoryClearContext(room,false,q.reason)
    case 'purge_history':return memoryClearContext(room,true,q.reason)
    case 'wipe_all_longterm':{
     if(q.confirm!==true)return JSON.stringify({ok:false,原因:'清空整个长期记忆库需要 confirm=true 明确确认，且必须由用户明确要求全删。'})
     return await memoryWipeAllLongterm(q.reason)
    }
    default:throw Error('未知 memory_manage action')
   }
  },
  async runtimeInspect(room,q={}){
   const sec=q.section||'all',out={当前房间:room,时间:new Date().toISOString()}
   if(sec==='all'||sec==='memory'){
    out.memory={context:contextSnapshot(room)}
    const lt=await longtermStatus();out.memory.longterm=lt
   }
   if(sec==='all'||sec==='rules'){
    out.rules={
     上岗行为补丁:deps.behavior?.prompt?.(bScope())?.trim()||'无',
     激活技能:deps.activeSkillNames?deps.activeSkillNames():[],
     权限档:deps.getApprovalMode?deps.getApprovalMode():'',
     人格档案字数:String(deps.personaLength?deps.personaLength():0)||'由宿主注入',
    }
   }
   if(sec==='all'||sec==='jobs'){
    const job=deps.getJob?deps.getJob():null
    out.jobs={前台正在跑:job&&!job.done?{id:job.id,room:job.room,已运行秒数:Math.round((Date.now()-(job.startedAt||Date.now()))/1000),排队插话数:(job.updates||[]).length,正在执行:job.toolAction||''}:null}
   }
   if(sec==='all'||sec==='tools'){
    const list=deps.stepLedger||[],lastTurn=list.length?list[list.length-1].turn:null
    out.recentTools=list.filter(x=>x.turn===lastTurn).flatMap(x=>(x.tools||[]).map(t=>({name:t.name,ok:t.ok,state:t.state}))).slice(-10)
   }
   return JSON.stringify(out)
  },
 }
}
