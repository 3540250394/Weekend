// 持续模式路由与会话核心（P1-08）。规则原稿按需加载、不覆盖、不写死台词；
// 引擎只管路由、状态、停点、分支与结构校验。创作文本由注入的 generate 产生，
// 无模型时如实报缺，不伪造角色发言，绝不冒充真实模型。
import {readFileSync,statSync,existsSync,writeFileSync,mkdirSync,readdirSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {randomUUID} from 'node:crypto'

const COMMANDS=['.','。','换','收','退出','回']
const DISCUSS=/(?:讨论|聊聊|说说|谈谈|什么是|介绍|解释|评价|分析)(?:一下|一下这个|这个)?/
const EXEC=/(?:开|启动|进入|开始|来|给我|帮我|陪我|我要|现在)/
// 触发词来自 AGENTS.md 表格；短词要求独立边界，避免“电钻”“差异”误触发。
const BOUND='(?:^|[\\s，。！？、：:；;])'
const TAIL='(?:$|[\\s，。！？、：:；;])'
function trig(words){return new RegExp(BOUND+'(?:'+words.join('|')+')'+TAIL)}
const FALLBACK=[
 {mode:'goal-delivery',re:trig(['目标交付','GOAL SPEC','独立制作']),sources:['goal子代理.txt']},
 {mode:'conception',re:trig(['构思检查','陪我构思','帮我梳理素材让我自己讲']),sources:['构思检查.txt']},
 {mode:'guess-expression',re:trig(['猜表达','接一句','找顶牛处']),sources:['猜表达子代理.txt']},
 {mode:'trace-source',re:trig(['罕见词','找谁知道','溯源','/trace','索引碰撞']),sources:['搜索子代理.txt']},
 {mode:'material-drill',re:trig(['开钻','材料钻头','元宝搜索','钻']),sources:['材料钻头结合元宝搜索.txt']},
 {mode:'group-drill',re:trig(['群钻','开群钻']),sources:['群钻讨论.txt']},
 {mode:'learning',re:trig(['学习模式','口述探索','陪我边做边学']),sources:['学习驱动.txt','学习模式.txt']},
 {mode:'teach-demo',re:trig(['讲解','讲稿','让我学会']),sources:['讲解.txt']},
 {mode:'svg-map',re:trig(['SVG构造','SVG 构造','认知破局图','SVG索引','SVG 索引']),sources:['svg构造.txt']},
 {mode:'inquiry-turn',re:trig(['子Turn','子 Turn','意群推演','机制研究','换层','三十六机']),sources:['子代理.txt']},
 {mode:'check-spec',re:trig(['独立验收']),sources:[]},
]
export const GROUP_ROLES=['老油条','技术宅','赌徒','消息贩子']
const clone=x=>structuredClone(x)
const oneSentence=s=>{const t=s.trim();return /^[^。！？\n]+[。！？]$/.test(t)}
const countQ=s=>(s.match(/[？?]/g)||[]).length
// 一次性模式：触发即办完即关，不留守 active 会话接管后续输入（否则之后的每句话都会被当成接续证据记成“已记录”）。
const ONESHOT=new Set(['trace-source'])
const TRACE_HEAD=/^(?:罕见词|找谁知道|溯源|\/trace|索引碰撞)[\s:：]*/u

export class Modes{
 constructor({rulesDir,db=null,generate=null,root='.'}={}){
  this.rulesDir=resolve(rulesDir);this.db=db;this.generate=generate;this.root=resolve(root)
  this.sessions=new Map();this.cache=new Map();this.triggers=this.parseTriggers()
  if(db){db.exec(`CREATE TABLE IF NOT EXISTS wk_modes(id TEXT PRIMARY KEY,room TEXT,mode TEXT,state TEXT,doc TEXT,updated INTEGER)`);
   for(const r of db.prepare(`SELECT doc FROM wk_modes WHERE state IN ('active','shelved','paused')`).all()){const s=JSON.parse(r.doc);if(s.state==='active'&&ONESHOT.has(s.mode)){s.state='closed';this.save(s);continue}this.sessions.set(s.id,s)}}
 }
 // 从 AGENTS.md 表格解析触发→原稿→角色；解析失败回退内置表（仍不写死台词）。
 parseTriggers(){
  try{
   const md=readFileSync(join(this.rulesDir,'AGENTS.md'),'utf8'),rows=[]
   for(const line of md.split(/\r?\n/)){
    const m=/^\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|$/.exec(line)
    if(!m||/触发|---/.test(m[1]))continue
    const words=[...new Set(m[1].split(/[、,，]/).flatMap(x=>{const w=x.trim().replace(/（[^）]*）/g,'');return [w,w.replace(/\s+/g,'')]}).filter(Boolean))]
    const src=m[2],role=/→\s*([a-z-]+)/.exec(src)?.[1]||(/^[a-z-]+$/.test(src.trim())?src.trim():'main')
    const files=[...src.matchAll(/([^\s|]+?\.txt)/g)].map(x=>x[1])
    rows.push({mode:role==='main'?(files.some(f=>f.includes('构思'))?'conception':'learning'):role,re:trig(words.map(w=>w.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'))),sources:files})
   }
   if(rows.length>=8)return rows
  }catch{}
  return FALLBACK
 }
 // 按需加载原稿；已读且未变复用；绝不写回原件。
 source(name){
  const f=join(this.rulesDir,name)
  if(!existsSync(f))return null
  const mt=statSync(f).mtimeMs,hit=this.cache.get(name)
  if(hit&&hit.mt===mt)return hit.text
  const text=readFileSync(f,'utf8');this.cache.set(name,{mt,text});return text
 }
 loadSources(mode){const t=this.triggers.find(x=>x.mode===mode);return (t?.sources||[]).map(n=>({name:n,text:this.source(n)})).filter(x=>x.text)}
 save(s){s.updated=Date.now();this.sessions.set(s.id,s);if(this.db)this.db.prepare(`INSERT OR REPLACE INTO wk_modes(id,room,mode,state,doc,updated) VALUES(?,?,?,?,?,?)`).run(s.id,s.room,s.mode,s.state,JSON.stringify(s),s.updated)}
 active(room){return [...this.sessions.values()].filter(s=>s.room===room&&s.state==='active').sort((a,b)=>b.updated-a.updated||b.created-a.created)}
 list(room){return [...this.sessions.values()].filter(s=>!room||s.room===room).map(s=>({id:s.id,mode:s.mode,room:s.room,state:s.state,branchOf:s.branchOf,rounds:s.rounds,input:s.input.slice(0,40)}))}
 get(id){const s=this.sessions.get(id);if(!s)throw Error('没有这个模式会话');return s}
 // 路由：材料/引用不触发；讨论不启动；已启动会话内口令优先。
 route(room,text,{material=false,quoted=false}={}){
  const t=String(text).trim()
  if(material||quoted)return {action:'normal'}
  let act=this.active(room)[0]
  // 一次性模式不截留输入：残留的 active 会话就地关闭，继续按普通消息路由。
  if(act&&ONESHOT.has(act.mode)){this.close(act.id);act=null}
  if(act){
   if(t==='.'||t==='。')return {action:'command',command:'period',session:act}
   if(t==='换')return {action:'command',command:'switch',session:act}
   if(t==='收')return {action:'command',command:'collect',session:act}
   if(t==='退出')return {action:'command',command:'exit',session:act}
   if(t==='回')return act.branchOf?{action:'command',command:'back',session:act}:{action:'normal',note:'已经在主干'}
   const cha=/^岔[+＋]?\s*(.+)$/.exec(t);if(cha)return {action:'command',command:'branch',payload:cha[1],session:act}
   const wen=/^问[+＋]?\s*(.+)$/.exec(t);if(wen&&act.mode==='group-drill')return {action:'command',command:'ask',payload:wen[1],session:act}
   if(/^(?:换任务|改任务|不做了|结束任务)/.test(t))return {action:'command',command:'exit',session:act}
   const hit=this.match(t)
   if(hit&&hit.mode!==act.mode)return {action:'switch-mode',mode:hit.mode,payload:t}
   return {action:'continue',session:act,payload:t}
  }
  if(DISCUSS.test(t)&&!EXEC.test(t))return {action:'normal'}
  const hit=this.match(t)
  return hit?{action:'activate',mode:hit.mode,payload:t}:{action:'normal'}
 }
 match(t){for(const x of this.triggers)if(x.re.test(t))return x;return null}
 open(room,mode,input){
  const s={id:randomUUID(),room,mode,state:'active',branchOf:null,base:null,input,constraints:[],findings:[],excluded:[],pending:[],hints:[],offset:'',bottom:false,rounds:0,noImprove:0,history:[],goal:null,askedBase:false,feedback:[],created:Date.now(),updated:Date.now()}
  this.save(s);return s
 }
 // 推进必须带新增信息；只换措辞不算推进。两轮无改善停止微调。
 advance(id,{kind='evidence',text='',depends=[]}={}){
  const s=this.get(id)
  if(!text||kind==='reword'){
   s.noImprove++
   if(s.noImprove>=2){s.state='paused';this.save(s);return {stop:true,text:'同问题两轮无改善，停止微调。缺：'+(s.pending[0]||'能区分解释的新证据')+'。补材料后再开。'}}
   this.save(s);return {stop:true,text:'无新信息，停止重复。缺：'+(s.pending[0]||'新证据/反例/边界/可区分观察')+'。'}
  }
  s.noImprove=0;s.rounds++
  const f={id:'f'+s.rounds+'-'+randomUUID().slice(0,4),text,kind:kind==='guess'?'guess':'fact',depends,round:s.rounds,valid:true}
  s.findings.push(f);s.history.push({round:s.rounds,input:s.input,finding:f.id,kind});this.save(s);return {stop:false,finding:f}
 }
 switchAssumption(id,text){const s=this.get(id);s.constraints.push({type:'assumption',text,round:s.rounds});for(const f of s.findings)if(f.depends.includes('assumption'))f.recheck=true;s.hints.push('换假设：'+text);this.save(s);return s}
 branch(id,content){
  const p=this.get(id),c=this.open(p.room,p.mode,content)
  c.branchOf=p.id;c.base=clone({input:p.input,constraints:p.constraints,findings:p.findings,rounds:p.rounds});c.constraints=clone(p.constraints);c.findings=clone(p.findings)
  p.pending.push('支线 '+c.id+'：'+content);this.save(p);this.save(c);return c
 }
 back(id){const c=this.get(id);if(!c.branchOf)throw Error('已经在主干');c.state='shelved';this.save(c);const p=this.get(c.branchOf);p.state='active';this.save(p);return p}
 merge(id,findingIds){
  const c=this.get(id);if(!c.branchOf)throw Error('支线才能合并');const p=this.get(c.branchOf)
  const picked=c.findings.filter(f=>findingIds.includes(f.id))
  if(!picked.length)throw Error('没有选中的发现')
  for(const f of picked)p.findings.push({...clone(f),from:c.id});p.pending.push('合并自支线 '+c.id);this.save(p);return {parent:p,merged:picked.map(f=>f.id)}
 }
 shelve(id){const s=this.get(id);s.state='shelved';this.save(s);return s}
 reopen(id){const s=this.get(id);if(!['shelved','paused'].includes(s.state))throw Error('只能恢复搁置/暂停的会话');s.state='active';this.save(s);return s}
 // 前提撤销：仅标记依赖项失效，无关结论保留。
 retract(id,premiseId){
  const s=this.get(id),bad=new Set([premiseId]),invalidated=[],kept=[]
  let grew=true
  while(grew){grew=false;for(const f of s.findings)if(f.valid&&!bad.has(f.id)&&f.depends.some(d=>bad.has(d))){bad.add(f.id);grew=true}}
  for(const f of s.findings){if(bad.has(f.id)&&f.id!==premiseId){f.valid=false;f.invalidatedBy=premiseId;invalidated.push(f.id)}else if(f.valid)kept.push(f.id)}
  s.excluded.push({route:premiseId,reason:'前提撤销'});this.save(s);return {invalidated,kept}
 }
 collect(id){
  const s=this.get(id)
  const layers=s.history.map(h=>{const f=s.findings.find(x=>x.id===h.finding);return {round:h.round,input:h.input,core:f?.text||'',kind:f?.kind||'',offset:s.offset,userBranch:h.user===true}})
  const core={layers,evidence:s.findings.filter(f=>f.kind==='fact'&&f.valid).map(f=>f.text),guess:s.findings.filter(f=>f.kind==='guess'&&f.valid).map(f=>f.text),invalidated:s.findings.filter(f=>!f.valid).map(f=>f.text),pending:s.pending,offset:s.offset}
  s.state='collected';this.save(s);return core
 }
 close(id){const s=this.get(id);s.state='closed';this.save(s);return s}
 // Goal 动态目标卡：冻结目标/硬约束/可动手段；VERDICT 与六项回执。
 goal(room,spec){
  const s=this.open(room,'goal-delivery',spec.goal||'')
  s.goal={goal:spec.goal||'',immutable:spec.immutable||[],means:spec.means||[],acceptance:spec.acceptance||[],tasks:(spec.tasks||[]).map((t,i)=>({id:'G'+String(i+1).padStart(2,'0'),desc:t.desc||t,state:'pending',evidence:t.evidence||null})),state:'active'}
  this.save(s);return s
 }
 goalModify(id,patch){const s=this.get(id);if(!s.goal)throw Error('不是目标会话');if(s.goal.state==='terminated')throw Error('目标已终止');Object.assign(s.goal,patch);if(patch.pause)s.goal.state='paused';if(patch.resume)s.goal.state='active';if(patch.terminate)s.goal.state='terminated';this.save(s);return s.goal}
 goalTask(id,taskId,{state,evidence}){const s=this.get(id),t=s.goal?.tasks.find(x=>x.id===taskId);if(!t)throw Error('没有这个任务');if(state==='pass'&&!evidence)throw Error('通过必须给证据位置');t.state=state;t.evidence=evidence||null;this.save(s);return t}
 goalVerdict(id){
  const s=this.get(id);if(!s.goal)throw Error('不是目标会话')
  const verdict=s.goal.tasks.map(t=>`${t.id}｜${t.state==='pass'?'过':t.state==='fail'?'不过':'没测到'}｜${t.evidence||'缺证据'}`)
  const receipt={达标编号:s.goal.tasks.filter(t=>t.state==='pass').map(t=>t.id),变动文件:s.goal.files||[],使用与复测方式:s.goal.retest||'未提供',证明:s.goal.tasks.map(t=>t.evidence).filter(Boolean),决策与影响:s.goal.decisions||[],未测项和限制:s.goal.tasks.filter(t=>t.state!=='pass').map(t=>t.id)}
  return {verdict,receipt}
 }
 // 结构校验：群钻四声+冒话+单问；猜表达一句就停；构思一次一问。
 validateGroup(text,prevQuestion){
  const lines=text.split(/\r?\n/).filter(x=>x.trim())
  const wall=lines.filter(x=>/>>/.test(x)),roles=new Set(wall.map(x=>x.split('>>')[0].trim()))
  if(!GROUP_ROLES.every(r=>roles.has(r)))return '四声不齐'
  if(/第一[、,]|第二[、,]|第三[、,]|综上所述|本质上|总结一下/.test(text))return '禁止列举/总结腔'
  const mao=/冒话[：:]([\s\S]*?)(?=▶|$)/.exec(text)?.[1]||''
  if(!mao.trim())return '缺冒话'
  const qs=lines.filter(x=>/▶/.test(x))
  if(qs.length!==1)return '推进问题必须恰好一个'
  const q=qs[0].replace(/^.*▶\s*/,'')
  if(prevQuestion&&q.length<=prevQuestion.length)return '推进问题必须更具体'
  return null
 }
 validateGuess(text,words){
  if(!oneSentence(text))return '一句就停'
  if(!/顶牛|压过|占上风|翻/.test(text))return '缺顶牛/上风/翻转'
  for(const w of words)if(!text.includes(w))return '丢了用户原词：'+w
  return null
 }
 validateConception(text,{stage}){
  if(stage==='question'&&countQ(text)!==1)return '一次只问一件事'
  if(stage==='card'&&/[。！？]/.test(text.replace(/[→\s]/g,'')))return '提示卡只留关键词'
  return null
 }
 // 群钻一轮：假/真 generate 产出后引擎校验，不合格整轮作废重来一次。
 async groupRound(id,input,{signal}={}){
  const s=this.get(id);if(s.mode!=='group-drill')throw Error('不是群钻')
  if(!this.generate)throw Error('未连接模型，群钻需要真实生成')
  const prev=s.history.at(-1)?.question||''
  const sys=this.loadSources('group-drill').map(x=>x.text).join('\n')
  const messages=[{role:'system',content:sys+'\n按原稿结构输出：草稿墙（角色 >> 内容，四声齐全）→冒话：段落→▶ 一个更具体的问题。'},{role:'user',content:`底座：${s.constraints.map(c=>c.text).join('；')||'未给'}\n上一问：${prev||'无'}\n本轮输入：${input}`}]
  for(let tries=0;tries<2;tries++){
   signal?.throwIfAborted()
   const text=await this.generate(messages,signal,async()=>{})
   const err=this.validateGroup(text,prev)
   if(!err){const q=text.split(/\r?\n/).find(x=>/▶/.test(x)).replace(/^.*▶\s*/,'');s.rounds++;s.history.push({round:s.rounds,input,question:q,user:input!==prev});s.offset=input.slice(0,12);this.save(s);return {text,question:q}}
   if(tries)throw Error('整轮作废：'+err)
   messages.push({role:'user',content:'上一版违反：'+err+'。重写整轮。'})
  }
 }
 // SVG 构造：交实际可打开 SVG 与索引，不依赖模型。
 svg(id,{nodes,edges=[],title='认知破局图'}){
  const s=this.get(id);if(s.mode!=='svg-map')throw Error('不是SVG构造')
  const req=['局','枢','括','死循环','反常','思想实验','转化','结果']
  const missing=req.filter(k=>!nodes.some(n=>n.kind===k))
  if(missing.length)throw Error('缺少要素：'+missing.join('、'))
  const W=960,H=140+nodes.length*90
  const esc=x=>String(x).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
  const pos=new Map(nodes.map((n,i)=>[n.id,{x:80,y:110+i*90}]))
  let body=`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><rect width="${W}" height="${H}" fill="#ffffff"/><text x="80" y="50" font-size="22" fill="#111">${esc(title)}</text>`
  for(const n of nodes){const p=pos.get(n.id);body+=`<g id="${esc(n.id)}"><rect x="${p.x}" y="${p.y}" width="760" height="64" rx="8" fill="#f2f7f7" stroke="#2b7a78"/><text x="${p.x+14}" y="${p.y+26}" font-size="15" fill="#17252a">${esc(n.kind)}｜${esc(n.label)}</text><text x="${p.x+14}" y="${p.y+50}" font-size="12" fill="#445">${esc(n.note||'')}</text></g>`}
  for(const e of edges){const a=pos.get(e.from),b=pos.get(e.to);if(a&&b)body+=`<line x1="${a.x+380}" y1="${a.y+64}" x2="${b.x+380}" y2="${b.y}" stroke="#2b7a78" marker-end="url(#ar)"/>`}
  body+=`<defs><marker id="ar" markerWidth="8" markerHeight="8" refX="6" refY="3" orient="auto"><path d="M0,0 L6,3 L0,6 z" fill="#2b7a78"/></marker></defs><rect x="80" y="${H-56}" width="760" height="40" fill="#e8f0f0" stroke="#2b7a78"/><text x="94" y="${H-30}" font-size="13" fill="#17252a">压缩框｜${esc(nodes.filter(n=>n.key).map(n=>n.label).join(' → ')||title)}</text></svg>`
  if(!/^<svg[\s\S]*<\/svg>$/.test(body)||/<(rect|text|g|line)\b[^>]*$/.test(body))throw Error('SVG 结构不完整')
  mkdirSync(this.root,{recursive:true})
  const file='Weekend-svg-'+s.id.slice(0,8)+'.svg',index=nodes.map(n=>({node:n.id,kind:n.kind,source:n.source||'用户输入',version:1,locate:file+'#'+n.id}))
  writeFileSync(join(this.root,file),body,{flag:'wx'});writeFileSync(join(this.root,file+'.index.json'),JSON.stringify(index,null,1))
  s.findings.push({id:'svg',text:file,kind:'fact',depends:[],round:s.rounds,valid:true});this.save(s)
  return {file,index,rendered:false,note:'未渲染，需系统预览核对'}
 }
 // 独立验收：只认冻结规格+交付物+原始证据；缺证据=没测到；找误放行反例。
 checkSpec({spec,deliverable,evidence=[],counterexamples=[]}){
  if(!spec||!deliverable)throw Error('只发冻结规格、交付物及原始证据')
  const verdict=spec.items.map(it=>{const ev=evidence.find(e=>e.item===it.id&&e.path&&existsSync(resolve(this.root,e.path)))
   return {id:it.id,verdict:ev?(ev.ok?'过':'不过'):'没测到',evidence:ev?.path||null}})
  const falsePass=counterexamples.filter(c=>c.claim&&c.counter)
  return {verdict,falsePass,note:'不能自评冒充通过；没测到项需实测'}
 }
 // 猜表达反馈：对/不对/重做；连续三次不对落同一词→收窄，落不同词→换层。
 guessFeedback(id,verdict,word){
  const s=this.get(id);if(s.mode!=='guess-expression')throw Error('不是猜表达')
  if(!['对','不对','重做'].includes(verdict))throw Error('只回 对/不对/重做')
  s.feedback.push({verdict,word})
  if(verdict!=='不对'){s.streak=0;this.save(s);return {action:null,count:s.feedback.length}}
  s.streak=(s.streak||0)+1;const bad=s.feedback.filter(f=>f.verdict==='不对').slice(-3)
  let action=null
  if(s.streak>=3&&bad.every(f=>f.word===word))action='收窄'
  else if(s.streak>=3&&new Set(bad.map(f=>f.word)).size>1)action='换层'
  this.save(s);return {action,count:s.feedback.length}
 }
 // 材料钻头：三领域接力、问题链、冒话、末尾只留一个钻头；元宝未授权=BLOCKED。
 drillRound(id,{domains=[],chain=[],maohua='',drill='',yuanbao=false,authorized=false}={}){
  const s=this.get(id);if(s.mode!=='material-drill')throw Error('不是材料钻头')
  if(yuanbao&&!authorized)return {status:'BLOCKED',text:'元宝入口未获授权或无法访问，不外发私料。'}
  if(domains.length!==3)return {error:'三领域接力'}
  if(!maohua.trim())return {error:'缺冒话'}
  if(!drill.trim()||countQ(drill)!==1)return {error:'末尾只留一个能改变下一步的问题'}
  if(!chain.length)return {error:'缺问题链'}
  s.rounds++;s.history.push({round:s.rounds,input:s.input,question:drill,domains});s.pending=[drill];this.save(s)
  return {status:'OK',round:s.rounds,drill}
 }
 // 溯源：直达节点五要素；近似单列；最早/因果须确证。
 traceNode(id,node,{hits=[],approx=[],earliest=null}={}){
  const s=this.get(id);if(s.mode!=='trace-source')throw Error('不是溯源')
  for(const h of hits)if(!h.who||!h.source||!h.context||!h.related||!h.why)throw Error('命中缺五要素')
  if(earliest&&!earliest.confirmed)throw Error('最早/首创/因果须确证')
  const out={node,direct:hits,approx,earliest:earliest?.confirmed?earliest:null,note:hits.length?'':'无直达，拆词/近似/拓展'}
  s.findings.push({id:'trace-'+node,text:JSON.stringify(out),kind:'fact',depends:[],round:s.rounds,valid:true});this.save(s);return out
 }
 // 学习模式：一轮一缺口一动作一问；先试原题再迁移；提示后做到只算练习。
 learningStep(id,{gap,action,question='',transfer=null,attempt=null}={}){
  const s=this.get(id);if(s.mode!=='learning')throw Error('不是学习模式')
  if(!gap)return {error:'缺关键缺口'}
  if(!['补知识','理断点','单问','预测观察'].includes(action))return {error:'只选一种动作'}
  if(countQ(question)>1)return {error:'一次只问一件事'}
  if(transfer&&(!attempt||attempt.afterHint))return {status:'练习',note:'提示后做到只算练习，迁移未验证'}
  if(transfer&&attempt?.independent)return {status:'迁移',note:'新情境独立判断'}
  s.rounds++;s.history.push({round:s.rounds,gap,action});this.save(s);return {status:'OK',round:s.rounds}
 }
 // 讲解：投票→最小指令→板演一正一误→追问→复投→挑战；复投不能证明迁移。
 teachPlan(id,{steps=[],stopAt=[]}={}){
  const s=this.get(id);if(s.mode!=='teach-demo')throw Error('不是讲解')
  const need=['投票','最小指令','板演','追问','复投','挑战']
  const missing=need.filter(k=>!steps.includes(k))
  if(missing.length)return {error:'缺环节：'+missing.join('、')}
  if(!stopAt.length)return {error:'互动教学必须在学员应答处停'}
  s.rounds++;this.save(s);return {status:'OK',transfer:'未验证',note:'复投不能证明迁移，需陌生情境独立判断'}
 }
 // 机制研究：单问、证据状态、替代解释；只重复论据→停分支回主干。
 inquiryBranch(id,{question,facts=[],assumptions=[],conclusion='',alternative=null,repeat=false}={}){
  const s=this.get(id);if(s.mode!=='inquiry-turn')throw Error('不是机制研究')
  if(countQ(question)!==1)return {error:'一个分支只补一个可判定缺口'}
  if(!alternative)return {error:'辨因须对照至少一种竞争解释'}
  if(repeat){s.state='paused';this.save(s);return {status:'停',text:'只能重复论据，停分支回主干。未决：'+(s.pending[0]||question)}}
  s.rounds++;s.findings.push({id:'inq'+s.rounds,text:conclusion,kind:'fact',depends:assumptions,round:s.rounds,valid:true});s.history.push({round:s.rounds,question,facts,assumptions,alternative});this.save(s)
  return {status:'OK',round:s.rounds,separated:{facts,assumptions,conclusion}}
 }
 // 统一入口：路由→动作→回复。材料/引用不触发；无模型如实报缺。
 async handle(room,text,opts={}){
  const r=this.route(room,text,opts)
  if(r.action==='normal')return {action:'normal',text:null}
  if(r.action==='activate'||r.action==='switch-mode'){
   if(r.action==='switch-mode'){const old=this.active(room)[0];if(old)this.close(old.id)}
   const s=this.open(room,r.mode,r.payload||text)
   const src=this.loadSources(r.mode)
   if(r.mode==='group-drill'&&!s.askedBase){s.askedBase=true;this.save(s);return {action:'activate',session:s,text:'你脑子里装的最多的是哪个领域？一两个词。',sources:src.map(x=>x.name)}}
   if(r.mode==='trace-source'){
    const node=String(r.payload||text).replace(TRACE_HEAD,'').trim()
    if(!node){this.close(s.id);return {action:'activate',session:s,text:'溯源用法：溯源 词。',sources:src.map(x=>x.name)}}
    const out=this.traceNode(s.id,node,{hits:[],approx:[]});this.close(s.id)
    return {action:'activate',session:s,text:`溯源 ${out.node}：${out.note}。真实检索需授权连接器，当前离线不外发。`,sources:src.map(x=>x.name)}
   }
   if(r.mode==='svg-map')return {action:'activate',session:s,text:'SVG构造已开。给节点（局/枢/括/死循环/反常/思想实验/转化/结果）与连线，我交实际 SVG 与索引。',sources:src.map(x=>x.name)}
   if(r.mode==='check-spec')return {action:'activate',session:s,text:'独立验收已开。只发冻结规格、交付物与原始证据路径。',sources:[]}
   if(!this.generate)return {action:'activate',session:s,text:`${r.mode} 已开，规则原稿已加载（${src.map(x=>x.name).join('、')||'无'}）。未连接模型，创作文本无法生成；路由、状态与停点可用。发「退出」随时恢复普通对话。`,sources:src.map(x=>x.name)}
   return {action:'activate',session:s,text:`${r.mode} 已开。发「退出」结束本模式，恢复普通对话。`,sources:src.map(x=>x.name)}
  }
  const s=r.session
  if(r.action==='command'){
   if(r.command==='period'){const a=this.advance(s.id,opts.advance||{});return {action:'period',session:s,...a}}
   if(r.command==='switch'){this.switchAssumption(s.id,opts.assumption||'换一条取材路线');return {action:'switch',session:s,text:'保留输入与已确认事实，换掉关键假设。'}}
   if(r.command==='branch'){const c=this.branch(s.id,r.payload);return {action:'branch',session:c,parent:s,text:'支线已开：'+r.payload}}
   if(r.command==='ask'){if(s.mode!=='group-drill')throw Error('问+问题 仅群钻');const out=await this.groupRound(s.id,r.payload,opts);return {action:'ask',session:s,...out}}
   if(r.command==='back'){const p=this.back(s.id);return {action:'back',session:p,text:'回主干，支线搁置可恢复。'}}
   if(r.command==='collect'){const core=this.collect(s.id);return {action:'collect',session:s,core,text:this.renderCore(core)}}
   if(r.command==='exit'){this.close(s.id);return {action:'exit',text:'已退出，恢复普通对话。'}}
  }
  if(r.action==='continue'){
   if(s.mode==='group-drill'){const out=await this.groupRound(s.id,r.payload,opts);return {action:'continue',session:s,...out}}
   const a=this.advance(s.id,{kind:opts.kind||'evidence',text:r.payload,depends:opts.depends||[]})
   return {action:'continue',session:s,...a}
  }
  return {action:'normal',text:null}
 }
 renderCore(core){
  const lines=core.layers.map(l=>`第${l.round}层：${l.input} → ${l.core}（${l.kind==='fact'?'证据':'猜测'}）${l.userBranch?' ★用户主动':''} 偏移：${l.offset||'无'}`)
  return ['岩芯剖面',...lines,'证据：'+(core.evidence.join('；')||'无'),'猜测：'+(core.guess.join('；')||'无'),'失效：'+(core.invalidated.join('；')||'无'),'未决：'+(core.pending.join('；')||'无')].join('\n')
 }
}