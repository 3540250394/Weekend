// 自动记忆捕获（P1-09 写入侧）：从用户显式话语抽取长期事实、偏好与纠偏，写入已确认记忆。
// 融合 Hy-Memory 论文写入侧思想（不照搬框架）：
//   Specificity 精确保留、Semantic precision 否定/范围、Trap probes 反过载、
//   Transition 旧值显式表达、Bank-growth 预算与按需检索。
// 只处理 source=user 的明确陈述；猜测不进 confirmed；敏感信息、纯问句与一次性动作不落盘。
import {readFileSync,existsSync,readdirSync} from 'node:fs'
import {join} from 'node:path'
const MAX_TEXT=220
export const BUDGET_LINES=200,BUDGET_BYTES=25*1024
// Trap probes：不该进 bank 的寒暄、元摘要与助手口吻
const TRAP=/^(?:好的|收到|谢谢|多谢|明白|了解|嗯+|哈哈+|喵+|不用谢|没关系|辛苦了|早上好|晚上好|你好|嗨|再见|拜拜|晚安|早安|加油|太棒了|不错|厉害|赞)/u
const META=/^(?:记住上面|总结上面|把上面|以上|这段对话|上面的内容|帮我记一下上面|请记住以上)/
const ADVICE=/^(?:建议你|我建议|你应该|助手建议|按照最佳实践|推荐你|本助手)/
// Specificity：精确名称/数字/版本/路径/日期
const SPECIFIC=/(?:\d|[A-Za-z]:[\\/]|https?:\/\/|\b(?:19|20)\d{2}[-/.年]\d{1,2}|\bv?\d+\.\d+|[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z]{1,5}\b)/
const SENSITIVE=/(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|Bearer\s+\S+|(?:密码|口令|密钥|token|api[_-]?key|secret)\s*[:=为]\s*\S+|1[3-9]\d{9}|\d{17}[\dXx])/i
const ACTION_ONLY=/提醒我|闹钟|帮我(?:打开|运行|执行|发|查|读|写)|给我发|立即执行|现在就/
const NEG=/(?:别再|不要再|不要|别|禁止|不用|不再|不写|不加|取消|不能|不许)/
const TRIGGER=/^(?:伟大的加菲猫大人[，,\s]*)?(?:请|麻烦)?(记住|记下|记下来|长期记住|别忘了|留个记录|以后|从今以后|今后|默认|一律|每次都|每次|别再|不要再|不要|禁止|我偏好|我喜欢|我讨厌|我习惯|我要求|叫我|称呼我(?:为)?|我是|我叫|不对|错了|不是这样|纠正|改成|改为)[:：，,\s]*(.+)$/
const SCOPED=/^(?:本群|这个群|该群|群里|群内|在我们群里)[，,\s]*/
const PRIVATE_SCOPE=/^(?:仅|只(?:在|限)?|限)?私聊/
// 状态迁移：明确覆盖动词，且新旧表述共享属性时建立 supersedes 链（而非并存矛盾事实）
const OVERRIDE=/(?:改成|改为|调整为|更新为|换成|改回|现在用|现在改为|不再使用)/
const trigrams=s=>{const t=String(s||'').toLowerCase().replace(/[^\p{L}\p{N}]/gu,''),out=new Set();for(let i=0;i+3<=t.length;i++)out.add(t.slice(i,i+3));return out}
const STYLE_HINT=/偏好|喜欢|讨厌|习惯|风格|默认|一律|每次|句末|语气|喵|礼貌|排版|卡片|简洁|紧凑|详细|格式|称呼|输出|回复|语言/
const CALL=/^(?:叫我|称呼我(?:为)?)\s*(.+)$/
const IDENT=/^(?:我是|我叫|我姓)\s*(.+)$/
const norm=s=>String(s||'').replace(/[\s，。！!?？、；;：:「」"''（）()【】]/g,'').toLowerCase()
const tidy=s=>String(s||'').trim().replace(/^(?:说|写|要|请)+/,'').replace(/[。！!]+$/,'')
function topic(text){
 const t=norm(text)
 const neg=NEG.test(t)?'!':''
 const core=t.replace(/^(用户称呼|用户身份|以后|从今以后|今后|默认|一律|每次都|每次|请|麻烦|我偏好|我喜欢|我讨厌|我习惯|我要求|记住|记下|记下来|长期记住|别忘了|留个记录|纠正)/g,'')
  .replace(/(别再|不要再|不要|禁止|别|不用|不再|不写|不加|取消|不能|不许)/g,'')
  .replace(/(带|加|用|写|有|个|了|的|都|要|请|再|上|中|里|和|跟|给)/g,'')
 return {neg,core,full:neg+core}
}
// 严格判重：仅在归一化全文或主题核心完全一致时判同主题/冲突。
// 禁止前缀启发式：编号、参数、对象不同即视为不同记忆，绝不静默丢弃事实。
function sameOrConflict(a,b){
 const x=topic(a),y=topic(b)
 if(x.full===y.full)return 'same'
 if(!x.core||!y.core)return null
 if(x.core===y.core)return x.neg===y.neg?'same':'conflict'
 return null
}
function splitLines(text){
 return String(text||'').split(/[\n；;]+/).flatMap(part=>part.split(/(?<=[。！!?？])/)).map(x=>x.trim()).filter(Boolean)
}
// 纯函数：从用户原话抽取候选记忆条目（不碰数据库，便于测试）。
export function extract(text,{room='私聊',project=null,now=Date.now}={}){
 const out=[]
 for(const raw of splitLines(text)){
  if(raw.length>MAX_TEXT||SENSITIVE.test(raw))continue
  if(TRAP.test(raw)||META.test(raw)||ADVICE.test(raw))continue
  const isScoped=SCOPED.test(raw),lead=raw.replace(SCOPED,'')
  const m=TRIGGER.exec(lead)
  if(!m&&!isScoped)continue
  const trigger=m?m[1]:'',body=tidy(m?m[2]:raw)
  if(!body||body.length<2||body.length>MAX_TEXT)continue
  if(SENSITIVE.test(body))continue
  // 纯问句、一次性动作、命令文本不进长期记忆
  if(/[?？]$/.test(raw))continue
  if(!NEG.test(body)&&ACTION_ONLY.test(body))continue
  if(/^\/|^\{"tool"/.test(raw))continue
  let domain='project-fact',value=body
  const call=CALL.exec(trigger+body),ident=!call&&IDENT.exec(trigger+body)
  if(call){domain='identity';value='用户称呼：'+tidy(call[1])}
  else if(ident){domain='identity';value='用户身份：'+tidy(ident[1])}
  else if(NEG.test(trigger+body)||/不对|错了|不是这样|纠正|改成|改为/.test(trigger))domain='correction'
  else if(STYLE_HINT.test(body)||/偏好|喜欢|讨厌|习惯/.test(trigger))domain='preference'
 const scoped=(isScoped||/(本群|这个群|该群|群里|群内)/.test(body))&&room!=='私聊'
 if(scoped)domain='group-shared'
 const condition={}
 const privOnly=!scoped&&PRIVATE_SCOPE.test(body)
 if(project&&(domain==='project-fact'||domain==='group-shared'||scoped))condition.project=project
 if(domain==='group-shared')condition.room=room
 if(privOnly)condition.room='私聊'
 if(SPECIFIC.test(value))condition.specificity='high'
  out.push({domain,text:value,source:'user',condition,time:now,topic:topic(value)})
 }
 // 同一句内去重
 return out.filter((x,i)=>!out.slice(0,i).some(y=>y.domain===x.domain&&sameOrConflict(y.text,x.text)==='same'))
}
// 增量去重索引：吸收 memory.updatesSince(cursor)，每次 capture 不再全表扫描。
const indexCache=new WeakMap()
function getIndex(mem){
 let idx=indexCache.get(mem)
 if(!idx||!mem.updatesSince){idx={cursor:0,active:new Map(),byFull:new Map(),byCore:new Map(),confirmed:new Map()};indexCache.set(mem,idx)}
 if(mem.updatesSince){
  const {updates,cursor}=mem.updatesSince(idx.cursor)
  for(const r of updates){
   const prev=idx.active.get(r.id)
   if(prev){idx.byFull.delete(prev.full);if(prev.core)idx.byCore.delete(prev.core);idx.confirmed.delete(r.id)}
   if(r.state==='confirmed'||r.state==='candidate'){
    const t=topic(r.text)
    idx.active.set(r.id,{full:t.full,core:t.core})
    idx.byFull.set(t.full,r)
    if(t.core)idx.byCore.set(t.core,r)
    if(r.state==='confirmed'&&r.source!=='guess')idx.confirmed.set(r.id,r)
   }else idx.active.delete(r.id)
  }
  idx.cursor=cursor
 }
 return idx
}
// 写入器：增量去重、冲突替代、只确认 user 来源；返回逐条处置结果。
export function store(mem,items){
 const added=[],replaced=[],skipped=[]
 const idx=getIndex(mem)
 for(const it of items||[]){
  if(!it||typeof it.text!=='string'||!it.text.trim()||it.source!=='user'){skipped.push({text:it?.text,reason:'invalid'});continue}
  if(SENSITIVE.test(it.text)||it.text.length>MAX_TEXT||META.test(it.text)||ADVICE.test(it.text)){skipped.push({text:it.text,reason:'sensitive_or_long'});continue}
  const cond=Object.assign({},it.condition||{})
  if(SPECIFIC.test(it.text))cond.specificity='high'
  const t=topic(it.text)
  let prev=idx.byFull.get(t.full)||(t.core?idx.byCore.get(t.core):null)
  let viaOverride=false
  // Transition：含明确覆盖动词时，按属性 3-gram 找同域旧值建立替代链
  if(!prev&&OVERRIDE.test(it.text)){
   const ng=trigrams(it.text)
   for(const cand of idx.confirmed.values()){
    if(cand.text===it.text)continue
    const cg=trigrams(cand.text)
    let shared=0
    for(const g of ng)if(cg.has(g)){shared++;break}
    if(shared){prev=cand;viaOverride=true;break}
   }
  }
  if(prev){
   const rel=viaOverride?'conflict':sameOrConflict(prev.text,it.text)
   if(rel==='same'){skipped.push({text:it.text,reason:'duplicate',id:prev.id});continue}
   if(rel!=='conflict'||prev.source==='guess'||prev.state!=='confirmed'){skipped.push({text:it.text,reason:'unconfirmed_prev',id:prev.id});continue}
   const r=mem.add(it.domain,it.text,{source:'user',condition:cond,supersedes:prev.id})
   mem.confirm(r.id)
   replaced.push({from:prev.id,to:r.id,text:it.text})
   continue
  }
  const r=mem.add(it.domain,it.text,{source:'user',condition:cond})
  mem.confirm(r.id)
  added.push({id:r.id,domain:r.domain,text:r.text})
 }
 return {added,replaced,skipped}
}
export function capture(mem,text,ctx={}){
 return store(mem,extract(text,ctx))
}
export function stats(mem){
 const all=mem.all()
 const confirmed=all.filter(r=>r.state==='confirmed')
 const active=mem.query({})
 const byDomain={}
 for(const r of active)byDomain[r.domain]=(byDomain[r.domain]||0)+1
 return {confirmed:confirmed.length,candidate:all.filter(r=>r.state==='candidate').length,active:active.length,byDomain}
}
// 可见集合：全局身份/偏好/纠偏/项目事实在所有频道生效；群共享记忆只在对应群生效。
function visibleRows(mem,{root,room,member='加菲猫',project=root,task}={}){
 const baseRows=mem.query({project:project??root,room,member,task,domains:['identity','preference','correction','project-fact','member-experience','method']})
 const groupRows=room==='私聊'?[]:mem.query({project:root,room,member,task,domains:['group-shared']}).filter(x=>x.condition?.room===room&&(x.condition?.project===undefined||x.condition?.project===root))
 return baseRows.concat(groupRows)
}
const DOMAIN_ORDER=['identity','preference','correction','project-fact','member-experience','group-shared','task-episode','method']
// Transition（Hy-Memory 思想）：带 supersedes 的记录显式表达被替代旧值，防止把已否决配置改回去。
function oldValueMap(mem,rows){
 if(!rows.some(r=>r.supersedes))return null
 const map=new Map()
 for(const r of mem.all())map.set(r.id,r.text)
 return map
}
function formatRow(r,oldById){
 const tag=`- [${r.id.slice(0,8)} v${r.version} ${r.source}] ${r.text}`
 if(!r.supersedes||!oldById)return tag
 const old=oldById.get(r.supersedes)
 return old&&old!==r.text?`${tag}（已替代旧值：${old}）`:tag
}
// 上下文预算渲染：≤200 行且 ≤25KB，Specificity 高优先；超出明确提示省略条数与按需检索入口。
function renderBudget(entries,totalRows){
 // 先为省略提示预留 1 行，再按预算选条目；提示中的省略数按真实未显示条数计算
 const reserveHint=totalRows>BUDGET_LINES-1
 const maxLines=BUDGET_LINES-(reserveHint?1:0)
 const maxBytes=BUDGET_BYTES-(reserveHint?220:0)
 let used=0,kept=0
 const chosen=[],picked=new Set()
 for(let i=0;i<entries.length;i++){
  if(entries[i].priority!==1)continue
  const b=Buffer.byteLength(entries[i].text+'\n','utf8')
  if(kept<maxLines&&used+b<=maxBytes){chosen.push([i,entries[i]]);picked.add(i);kept++;used+=b}
 }
 for(let i=0;i<entries.length;i++){
  if(picked.has(i))continue
  const b=Buffer.byteLength(entries[i].text+'\n','utf8')
  if(kept<maxLines&&used+b<=maxBytes){chosen.push([i,entries[i]]);picked.add(i);kept++;used+=b}
 }
 chosen.sort((a,b)=>a[0]-b[0])
 const out=chosen.map(x=>x[1].text)
 const shownRows=chosen.filter(x=>x[1].isRow).length
 const omitted=totalRows-shownRows
 if(omitted>0)out.push(`… 其余 ${omitted} 条记忆未显示，使用 /memory search 关键词 或 /memory status 按需检索`)
 return out.join('\n')
}
export function memoryContext(mem,ctx={}){
 const rows=visibleRows(mem,ctx)
 const byDomain={}
 for(const r of rows)(byDomain[r.domain]??=[]).push(r)
 const oldById=oldValueMap(mem,rows)
 const entries=[]
 for(const d of DOMAIN_ORDER){
  const list=byDomain[d];if(!list?.length)continue
  entries.push({text:`【${d}】`,priority:list.some(r=>r.condition?.specificity==='high')?1:0,isRow:false})
  for(const r of list)entries.push({text:formatRow(r,oldById),priority:r.condition?.specificity==='high'?1:0,isRow:true})
 }
 return renderBudget(entries,rows.length)
}
// 按需检索：中文 2-gram + 英文/数字词元打分，作用域严格过滤，预算内返回。
function tokenize(q){
 const s=String(q||'').toLowerCase()
 const parts=s.split(/[^\p{L}\p{N}]+/u).filter(Boolean)
 const out=[]
 for(const p of parts){
  if(/^[\u4e00-\u9fff]+$/.test(p)){
   if(p.length===1)out.push(p)
   else for(let i=0;i<p.length-1;i++)out.push(p.slice(i,i+2))
  }else out.push(p)
 }
 return [...new Set(out)]
}
export function recall(mem,queryText,{root,room='私聊',member='加菲猫',project=root,task,limit=20,maxBytes=16*1024}={}){
 const rows=visibleRows(mem,{root,room,member,project,task})
 const tokens=tokenize(queryText)
 const scored=rows.map(r=>{
  const text=String(r.text||'').toLowerCase()
  let hits=0
  for(const t of tokens)if(text.includes(t))hits++
  const specificity=r.condition?.specificity==='high'?0.05:0
  const score=tokens.length?hits/tokens.length+specificity:specificity
  return {id:r.id,domain:r.domain,text:r.text,source:r.source,version:r.version,condition:r.condition,score:+score.toFixed(3)}
 }).filter(x=>x.score>0).sort((a,b)=>b.score-a.score||(b.version||0)-(a.version||0))
 const out=[]
 let bytes=0
 for(const r of scored){
  const b=Buffer.byteLength(r.text+'\n','utf8')
  if(out.length>=limit||bytes+b>maxBytes)break
  out.push(r);bytes+=b
 }
 return {query:String(queryText||''),total:scored.length,returned:out.length,omitted:Math.max(0,scored.length-out.length),items:out}
}
// Bank 增长惩罚（对标 Hy-Memory over-storage 控制；线性夹紧而非照搬其指数形式）
export function bankGrowth(inputChars,bankChars){
 return +Math.min(1,Math.max(0,bankChars/Math.max(1,inputChars))).toFixed(4)
}
// 静默失败审计：磁盘有文件≠持久化；复开逐条核对预期 id 与状态。
export function verifyPersistence(dir,expected){
 const files=existsSync(dir)?readdirSync(dir).filter(f=>f.endsWith('.md')):[]
 const byId=new Map()
 for(const f of files){
  const md=readFileSync(join(dir,f),'utf8')
  for(const block of md.split(/^## /m)){
   if(!block.trim())continue
   const lines=block.split('\n'),id=lines[0].trim()
   const sm=lines.find(l=>/^- state: /.test(l))
   if(sm)byId.set(id,{state:sm.slice(9).trim(),file:f})
  }
 }
 const missing=expected.filter(x=>{
  const id=typeof x==='string'?x:x.id
  const hit=byId.get(id)
  if(!hit)return true
  return typeof x==='object'&&x.state?hit.state!==x.state:false
 })
 return {ok:missing.length===0,files:files.length,checked:expected.length,missing}
}
