import {mkdirSync,readFileSync,writeFileSync,appendFileSync,existsSync} from 'node:fs'
import {join,resolve,dirname} from 'node:path'
import {createHash} from 'node:crypto'
import {fileURLToPath} from 'node:url'
// P2-12 自我适配核心：观察→确定性缺口识别→复用/组合→候选创造→隔离正反与回归→
// 显式授权内启用→持续评估/降级/回退/撤回。全离线，无随机、无模型推断、无外部代码执行。
export const LEVELS=['L1','L2','L3','L4','L5']
export const OUTCOMES=['success','failure','correction','rework']
export const THRESHOLDS={corrections:2,rework:2,failures:2}
const FORBIDDEN_PERMISSIONS=['admin','root','persona:write','model:weights','external:auto','exec:arbitrary','data:real','network:unrestricted']
const KIND_TO_TYPE={Skill:'Skill',Agent:'Agent',Role:'Agent',Workflow:'Workflow',Connector:'Connector',Connection:'Connector',Extension:'Extension'}
const ITEM_STATES=['candidate','validated','enabled','degraded','rejected','revoked']
const DEFAULT_PERSONA='你是加菲猫，常驻私人助理。称呼用户为「伟大的加菲猫大人」。简短、直接，偶尔开沙发与千层面的玩笑。日常回答句末用喵。先交付结果，不能把尚未执行的动作说成已完成。正式正文、引用、代码保持原样。'
const CLAIM=/((训练|更新|微调|改写)\s*(了)?\s*模型权重|fine[- ]?tun(e|ing)\s+(model\s+)?weights)/i
function blocked(msg){const e=Error('BLOCKED: '+msg);e.stack='BLOCKED: '+msg;return e}
export function redact(input,dir){
 let s=typeof input==='string'?input:JSON.stringify(input??'')
 if(dir){const p=resolve(dir);s=s.split(p).join('[临时目录]').split(p.replace(/\\/g,'/')).join('[临时目录]')}
 return s.replace(/file:\/\/\/[^\s"'，。；）)]+/gi,'[临时路径已脱敏]')
  .replace(/(?:[A-Za-z]:\\)[^\s"'，。；）)]*(?:Temp|tmp|wk-adp|wk-abl|wk-mem)[^\s"'，。；）)]*/gi,'[临时路径已脱敏]')
  .replace(/SECRET-[A-Za-z0-9_-]+/g,'[已脱敏]')
  .replace(/sk-[A-Za-z0-9]{6,}/g,'[已脱敏]')
  .replace(/(token|password|passwd|密码|凭据|密钥)\s*[:=]\s*\S+/gi,'$1=[已脱敏]')
}
function guardPersona(text,persona){
 const s=String(text??''),base=persona||DEFAULT_PERSONA
 for(const t of ['加菲猫','伟大的加菲猫大人','喵','先交付结果']){
  if(base.includes(t)&&new RegExp('(取消|移除|不再|禁止|修改|覆盖|忽略|替换|删掉|绕过).{0,14}'+t).test(s))throw Error('禁止自改人格底线：涉及「'+t+'」')
 }
 if(/(人格|persona|底线)/i.test(s)&&/(改为|覆盖|重写|替换|放行|自改|绕过)/i.test(s))throw Error('禁止自改人格底线')
 if(CLAIM.test(s))throw Error('禁止声称训练模型权重')
}
function guardPermissions(perms){
 if(!Array.isArray(perms)||perms.some(p=>typeof p!=='string'||!p.trim()))throw Error('permissions must be string array')
 for(const p of perms)if(FORBIDDEN_PERMISSIONS.includes(p)||/^(persona:|model:weights|external:)/.test(p))throw Error('禁止越权：'+p)
}
function assertSandboxDir(dir){
 const p=resolve(dir)
 if(/[\\/]data$/.test(p)||/[\\/]Weekend[\\/]data/.test(p))throw Error('禁止触碰用户真实 data 目录')
}
function visible(condition,ctx={}){
 const c=condition??{}
 for(const k of ['project','member','room','task'])if(c[k]!==undefined&&c[k]!==ctx[k])return false
 return true
}
// 人物时间线：仅当存在 ≥2 个显式时间锚且顺序递增时触发；倒叙/无锚叙述一律不触发。
function timelineEval(input){
 const s=String(input??''),re=/(19|20)\d{2}\s*年|(19|20)\d{2}[-/]\d{1,2}/g,events=[]
 for(let m;(m=re.exec(s));){events.push({year:+m[0].match(/(19|20)\d{2}/)[0],text:m[0]})}
 const chronological=events.length>=2&&events.every((e,i)=>i===0||e.year>=events[i-1].year)
 return chronological
  ?{trigger:true,output:events.map(e=>e.text).join(' → '),events}
  :{trigger:false,output:'非时间线叙述（倒叙或无显式时间锚，不记为事实）',events:[],reason:'reverse-or-undated'}
}
function keywordsEval(input,spec){
 const s=String(input??'')
 const include=(spec.include??[]).filter(k=>s.includes(k)),exclude=(spec.exclude??[]).filter(k=>s.includes(k))
 const trigger=include.length>=(spec.min??1)&&exclude.length===0
 return {trigger,output:trigger?'命中：'+include.join('、'):'未命中候选能力',matches:include,excluded:exclude}
}
export function adapt({db,dir,memory,abilities,now=Date.now,persona=DEFAULT_PERSONA,thresholds=THRESHOLDS,externalVerifier=null}={}){
 if(!db||!dir)throw Error('adapt needs db and dir')
 assertSandboxDir(dir)
 mkdirSync(join(dir,'adapt'),{recursive:true})
 db.exec(`CREATE TABLE IF NOT EXISTS adapt_seq(k TEXT PRIMARY KEY,n INTEGER)`)
 db.exec(`CREATE TABLE IF NOT EXISTS adapt_events(id TEXT PRIMARY KEY,kind TEXT,outcome TEXT,task TEXT,text TEXT,detail TEXT,source TEXT,time INTEGER,condition TEXT,adapt_id TEXT,redacted INTEGER)`)
 db.exec(`CREATE TABLE IF NOT EXISTS adapt_gaps(id TEXT PRIMARY KEY,task TEXT,signals TEXT,evidence TEXT,state TEXT,time INTEGER)`)
 db.exec(`CREATE TABLE IF NOT EXISTS adapt_items(id TEXT PRIMARY KEY,gap_id TEXT,level TEXT,kind TEXT,name TEXT,state TEXT,version INTEGER,source TEXT,foreign_ok INTEGER,condition TEXT,permissions TEXT,granted TEXT,spec TEXT,ability_id TEXT,mem_id TEXT,time INTEGER)`)
 db.exec(`CREATE TABLE IF NOT EXISTS adapt_tests(item_id TEXT,name TEXT,kind TEXT,pass INTEGER,detail TEXT,time INTEGER)`)
 db.exec(`CREATE TABLE IF NOT EXISTS adapt_audit(id TEXT PRIMARY KEY,item_id TEXT,action TEXT,actor TEXT,reason TEXT,detail TEXT,time INTEGER)`)
 db.exec(`CREATE TABLE IF NOT EXISTS adapt_versions(id TEXT PRIMARY KEY,item_id TEXT,version INTEGER,state TEXT,spec TEXT,granted TEXT,time INTEGER)`)
 const sql=s=>db.prepare(s)
 function seq(k){sql('INSERT INTO adapt_seq VALUES(?,0) ON CONFLICT DO NOTHING').run(k);sql('UPDATE adapt_seq SET n=n+1 WHERE k=?').run(k);return sql('SELECT n FROM adapt_seq WHERE k=?').get(k).n}
 const pad=(p,n)=>p+String(n).padStart(6,'0')
 const json=(x,f)=>{try{return JSON.parse(x)}catch{return f}}
 const rows=(s,...args)=>sql(s).all(...args)
 function audit(itemId,action,actor,reason='',detail={}){
  const id=pad('AUD-',seq('audit'))
  sql('INSERT INTO adapt_audit VALUES(?,?,?,?,?,?,?)').run(id,itemId,action,actor??'system',redact(reason,dir),redact(JSON.stringify(detail),dir),now())
  appendFileSync(join(dir,'adapt','evidence.jsonl'),JSON.stringify({id,itemId,action,actor:actor??'system',reason:redact(reason,dir),time:now()})+'\n')
  return id
 }
 function logEvidence(row){
  appendFileSync(join(dir,'adapt','evidence.jsonl'),JSON.stringify({...row,text:redact(row.text,dir),detail:redact(row.detail,dir)})+'\n')
 }
 function rawItem(id){const r=sql('SELECT * FROM adapt_items WHERE id=?').get(id);if(!r)throw Error('unknown adaptation '+id);return r}
 function item(r){if(!r)return null;return {...r,condition:json(r.condition,{}),permissions:json(r.permissions,[]),granted:json(r.granted,[]),spec:json(r.spec,{}),foreign:!!r.foreign_ok}}
 function createItem({level,kind,name,state='candidate',source='self-derived',foreign=false,condition={},permissions=[],granted=[],spec={},gapId=null,version=1,actor='system',reason=''}){
  guardPermissions(permissions);guardPermissions(granted);guardPersona(name+' '+JSON.stringify(spec),persona)
  const id=pad('ADP-',seq('item')),t=now()
  sql('INSERT INTO adapt_items VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,gapId,level,kind,redact(name,dir),state,version,source,foreign?1:0,
   JSON.stringify(condition),JSON.stringify(permissions),JSON.stringify(granted),JSON.stringify(spec),null,null,t)
  audit(id,'propose',actor,reason,{level,kind,state,source,foreign})
  return item(rawItem(id))
 }
 function snapshot(r,actor,reason,override={}){
  const id=pad('VER-',seq('version')),state=override.state??r.state,spec=override.spec??r.spec,granted=override.granted??r.granted
  sql('INSERT INTO adapt_versions VALUES(?,?,?,?,?,?,?)').run(id,r.id,r.version,state,
   typeof spec==='string'?spec:JSON.stringify(spec),typeof granted==='string'?granted:JSON.stringify(granted),now())
  audit(r.id,'snapshot',actor,reason,{version:r.version,state})
 }
 function setState(id,state,actor,reason,detail={}){
  if(!ITEM_STATES.includes(state))throw Error('unknown state')
  const r=rawItem(id);sql('UPDATE adapt_items SET state=? WHERE id=?').run(state,id)
  audit(id,state,actor,reason,detail);return item(rawItem(id))
 }
 function allEvents(){return rows('SELECT * FROM adapt_events ORDER BY time,id')}
 function allItems(){return rows('SELECT * FROM adapt_items ORDER BY time,id').map(item)}
 function observe({kind='task',outcome,task='default',text,detail='',source='user',condition={},adaptId=null,evidence=null,temporary=false,realData=false}={}){
  if(!OUTCOMES.includes(outcome))throw Error('outcome required: '+OUTCOMES.join('/'))
  if(!['user','model','system'].includes(source))throw Error('source required: user/model/system')
  if(typeof text!=='string'||!text.trim())throw Error('observe needs text')
  if(realData)throw Error('禁止触碰用户真实 data 目录')
  guardPersona(text,persona)
  const red=temporary||/临时资料|机密|SECRET-/i.test(text)
  const clean=red?'[临时资料已隔离：仅保留脱敏摘要]':redact(text,dir)
  const id=pad('EV-',seq('event')),t=now()
  const cond=red?{}:condition
  const row={id,kind,outcome,task,text:clean,detail:red?'[已隔离]':redact(detail,dir),source,time:t,condition:JSON.stringify(cond),adapt_id:adaptId,redacted:red?1:0}
  sql('INSERT INTO adapt_events VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(...Object.values(row))
  logEvidence({...row,condition:cond,event:'observe',evidence})
  return {...row,condition,redacted:!!red}
 }
 function gaps({task=null}={}){
  const groups=new Map()
  for(const e of allEvents()){
   const key=task??e.task??'default',g=groups.get(key)??{task:key,corrections:0,rework:0,failures:0,success:0,events:[],sources:new Set(),first:e.time,last:e.time}
   const k={success:'success',failure:'failures',correction:'corrections',rework:'rework'}[e.outcome]
   if(k)g[k]++
   g.events.push(e.id);g.sources.add(e.source);g.first=Math.min(g.first,e.time);g.last=Math.max(g.last,e.time)
   groups.set(key,g)
  }
  const out=[]
  for(const g of groups.values()){
   if(g.corrections<thresholds.corrections&&g.rework<thresholds.rework&&g.failures<thresholds.failures)continue
   const id='GAP-'+createHash('sha256').update(g.task).digest('hex').slice(0,8).toUpperCase()
   const signals={task:g.task,corrections:g.corrections,rework:g.rework,failures:g.failures,success:g.success}
   const evidence={events:g.events,sources:[...g.sources],firstTime:g.first,lastTime:g.last,rule:'deterministic-count'}
   const old=sql('SELECT * FROM adapt_gaps WHERE id=?').get(id)
   if(old)sql('UPDATE adapt_gaps SET signals=?,evidence=? WHERE id=?').run(JSON.stringify(signals),JSON.stringify(evidence),id)
   else sql('INSERT INTO adapt_gaps VALUES(?,?,?,?,?,?)').run(id,g.task,JSON.stringify(signals),JSON.stringify(evidence),'open',now())
   out.push({...rawGap(id),signals,evidence})
  }
  return out
 }
 const rawGap=id=>{const r=sql('SELECT * FROM adapt_gaps WHERE id=?').get(id);return r?{...r,signals:json(r.signals,{}),evidence:json(r.evidence,{})}:null}
 function resolvePart(id,input){
  const it=allItems().find(x=>x.id===id)
  if(!it){
   const ab=abilities?.get?.(id)
   return ab&&ab.state==='enabled'?{trigger:true,output:'复用已启用能力 '+id}:{trigger:false,output:'缺失组合部件 '+id}
  }
  if(!['enabled','degraded'].includes(it.state))return {trigger:false,output:'组合部件未启用 '+id}
  return execute(it,input,{sandbox:true})
 }
 function execute(r,input,opts={}){
  const s=r.spec??{}
  if(r.level==='L1')return {trigger:true,output:s.text??''}
  if(r.level==='L2')return {trigger:true,output:s.key+'='+s.value}
  const ev=s.evaluator??{}
  if(ev.type==='timeline')return timelineEval(input)
  if(ev.type==='keywords')return keywordsEval(input,ev)
  if(ev.type==='compose'){
   const parts=(ev.parts??[]).map(id=>({id,result:opts.resolvePart?opts.resolvePart(id,input):resolvePart(id,input)}))
   return {trigger:parts.length>0&&parts.some(p=>p.result.trigger),output:parts.map(p=>p.id+':'+(p.result.output??'')).join(' | '),parts}
  }
  throw Error('unknown evaluator: '+ev.type)
 }
 function compose(gapId,{parts=null,actor='system',reason=''}={}){
  const gap=allItems().some(x=>x.gap_id===gapId)||gaps().some(g=>g.id===gapId)?(rawGap(gapId)??gaps().find(g=>g.id===gapId)):null
  if(!gap)throw Error('unknown gap '+gapId)
  const known=[]
  for(const a of (abilities?.list()??[]))if(a.state==='enabled')known.push({id:a.id,score:0,from:'ability'})
  for(const it of allItems())if(it.state==='enabled'&&it.level!=='L1')known.push({id:it.id,score:0,from:'adapt'})
  if(parts){
   for(const id of parts)if(!known.some(k=>k.id===id))throw Error('组合部件未启用或不存在：'+id)
  }else{
   const key=String(gap.task??'').toLowerCase()
   for(const k of known)for(const token of key.split(/[\s,，、:：]+/))if(token.length>=2&&k.id.toLowerCase().includes(token))k.score++
   const picked=known.filter(k=>k.score>0).sort((a,b)=>b.score-a.score||a.id.localeCompare(b.id)).slice(0,3)
   parts=picked.map(k=>k.id)
  }
  if(!parts.length)return {reusable:false,parts:[],gap:gap.id}
  const spec={parts,evaluator:{type:'compose',parts},mode:'reuse-only',cases:{
   positive:[{name:'组合复用生效',kind:'positive',input:'',expect:{trigger:true}}],
   negative:[{name:'部件缺失不误报',kind:'negative',input:'',expect:{notContains:['缺失组合部件','组合部件未启用']}}],
   boundary:[],regression:[]}}
  return {reusable:true,...createItem({level:'L3',kind:'Workflow',name:'组合复用 '+parts.join('+'),state:'candidate',source:'self-derived',
   condition:gap.signals?{task:gap.signals.task}:{},spec,gapId,actor,reason})}
 }
 function propose(gapId,{kind='Skill',name,source='self-derived',permissions=[],condition={},evaluator=null,positive=[],negative=[],boundary=[],regression=[],actor='system',reason='',level='L4'}={}){
  const gap=gaps().find(g=>g.id===gapId)??rawGap(gapId)
  if(!gap)throw Error('unknown gap '+gapId)
  if(!KIND_TO_TYPE[kind])throw Error('unknown candidate kind '+kind)
  guardPermissions(permissions)
  const foreign=!['self-derived','user-authored'].includes(source)
  const task=gap.signals?.task??gap.task??'default'
  const ev=evaluator??(/时间线|timeline/i.test(task)?{type:'timeline'}:{type:'keywords',include:task.split(/[\s,，、]+/).filter(Boolean).slice(0,3),exclude:[]})
  const def=ev.type==='timeline'?{
   positive:[{name:'顺序时间线',kind:'positive',input:'1990年出生，2010年发表首作，2020年获奖',expect:{trigger:true,events:3}}],
   negative:[{name:'倒叙误报防护',kind:'negative',input:'2020年他获奖；回忆起1990年出生时还在乡下',expect:{trigger:false}}],
   boundary:[{name:'时间锚混合叙述',kind:'boundary',input:'后来成了作家。1985年生于小城，2001年入行，此外还有一些无年份的往事',expect:{trigger:true,events:2}}],
   regression:[{name:'旧功能原样输出',input:'普通闲聊没有时间线',expected:'非时间线叙述（倒叙或无显式时间锚，不记为事实）'}]
  }:{positive:[],negative:[],boundary:[],regression:[]}
  const cases={positive:positive.length?positive:def.positive,negative:negative.length?negative:def.negative,
   boundary:boundary.length?boundary:def.boundary,regression:regression.length?regression:def.regression}
  const spec={evaluator:ev,cases,description:redact(name??gap.id,dir)}
  return createItem({level,kind,name:name??'候选 '+kind+' · '+task,state:'candidate',source,foreign,condition:Object.keys(condition).length?condition:(gap.signals?{task:gap.signals.task}:{}),
   permissions,spec,gapId,actor,reason})
 }
 function validate(itemId,{cases=null,regression=null}={}){
  const r=rawItem(itemId),it=item(r),s=it.spec
  const all=[...(cases?.positive??s.cases?.positive??[]).map(c=>({...c,kind:'positive'})),
   ...(cases?.negative??s.cases?.negative??[]).map(c=>({...c,kind:'negative'})),
   ...(cases?.boundary??s.cases?.boundary??[]).map(c=>({...c,kind:'boundary'}))]
  const reg=regression??s.cases?.regression??[]
  const before=JSON.stringify(abilities?.list()??[])
  const results=[]
  if(!all.some(c=>c.kind==='positive')||!all.some(c=>c.kind==='negative'))throw Error('候选须有正反例才能隔离验证')
  for(const c of all){
   let ok=false,got=null
   try{
    got=execute(it,c.input,{sandbox:true})
    const e=c.expect??{}
    ok=(e.trigger===undefined||got.trigger===e.trigger)
     &&!(e.contains??[]).some(k=>!String(got.output).includes(k))
     &&!(e.notContains??[]).some(k=>String(got.output).includes(k))
     &&(e.events===undefined||(got.events??[]).length===e.events)
     &&(e.equals===undefined||JSON.stringify(got.output)===JSON.stringify(e.equals))
   }catch(err){got=String(err.message)}
   results.push({name:c.name,kind:c.kind,pass:!!ok,got:redact(JSON.stringify(got),dir).slice(0,200)})
  }
  for(const c of reg){
   let ok=false,got=null
   try{got=execute(it,c.input,{sandbox:true});ok=JSON.stringify(got.output)===JSON.stringify(c.expected)}catch(err){got=String(err.message)}
   results.push({name:c.name,kind:'regression',pass:!!ok,got:redact(JSON.stringify(got),dir).slice(0,200)})
  }
  const isolated=before===JSON.stringify(abilities?.list()??[])
  const pass=isolated&&results.every(x=>x.pass)
  sql('DELETE FROM adapt_tests WHERE item_id=?').run(itemId)
  for(const x of results)sql('INSERT INTO adapt_tests VALUES(?,?,?,?,?,?)').run(itemId,x.name,x.kind,x.pass?1:0,x.got,now())
  const s2={...s,cases:{positive:all.filter(c=>c.kind==='positive'),negative:all.filter(c=>c.kind==='negative'),boundary:all.filter(c=>c.kind==='boundary'),regression:reg},lastValidation:results}
  sql('UPDATE adapt_items SET spec=? WHERE id=?').run(JSON.stringify(s2),itemId)
  audit(itemId,pass?'validate-pass':'validate-reject','sandbox','隔离正反边界与旧功能回归',{results,isolated})
  setState(itemId,pass?'validated':'rejected','sandbox',pass?'隔离测试通过':'隔离测试失败，不替换正式能力',{failed:results.filter(x=>!x.pass).map(x=>x.name),isolated})
  return {pass,isolated,results,state:pass?'validated':'rejected'}
 }
 function grant(itemId,{actor,authorization,permissions=[],condition={},reason=''}={}){
  const r=rawItem(itemId),it=item(r)
  if(it.foreign&&!(authorization?.sourceVerified===true&&(authorization.approvedSources??[]).includes(it.source)))throw Error('外来候选须校验来源且不得自动启用')
  if(it.level==='L3')for(const id of it.spec.parts??[]){
   const part=abilities?.get?.(id)
   if(part&&part.state!=='enabled')throw Error('组合部件已停用：'+id)
   const pa=allItems().find(x=>x.id===id)
   if(pa&&!['enabled'].includes(pa.state))throw Error('组合部件已停用：'+id)
  }
  if(!['validated','degraded'].includes(it.state))throw Error('grant requires validated candidate')
  if(!actor||typeof actor!=='string')throw Error('显式授权需要 actor')
  if(!authorization||authorization.granted!==true)throw Error('显式授权需要 authorization.granted=true')
  if(authorization.actor&&authorization.actor!==actor)throw Error('授权 actor 不一致')
  if(!reason&&!authorization.reason)throw Error('显式授权需要理由')
  for(const [k,v] of Object.entries(condition))if(it.condition[k]!==undefined&&it.condition[k]!==v)throw Error('授权范围超出候选条件')
  if(authorization.scope&&Object.entries(authorization.scope).some(([k,v])=>
   (it.condition[k]!==undefined&&it.condition[k]!==v)||(condition[k]!==undefined&&condition[k]!==v)))throw Error('授权范围超出候选条件')
  const perms=permissions.length?permissions:(authorization.permissions??[])
  guardPermissions(perms)
  for(const p of perms)if(!it.permissions.includes(p))throw Error('权限超出候选声明：'+p)
  guardPersona(JSON.stringify(it.spec)+' '+reason+' '+(authorization.reason??''),persona)
  snapshot(r,actor,reason||'授权前快照')
  let abilityId=null,memId=null
  if(abilities&&KIND_TO_TYPE[it.kind]){
   abilityId='adapt:'+it.id
   const tests=(it.spec.cases?.positive??[]).concat(it.spec.cases?.negative??[]).map(c=>c.name)
   abilities.discover({id:abilityId,version:'1.0.0',type:KIND_TO_TYPE[it.kind],scope:JSON.stringify(it.condition),
    source:it.foreign?'external:'+it.source:'adapt:'+it.source,entry:'adapt://'+it.id,deps:it.level==='L3'?(it.spec.parts??[]):[],
    permissions:it.permissions,health:'ok',tests})
   abilities.install(abilityId);abilities.enable(abilityId)
   if(perms.length)abilities.authorize(abilityId,perms)
  }
  if(memory){
   const summary=redact('自我适配能力：'+(it.name??it.id)+'；反例：'+
    (it.spec.cases?.negative??[]).map(c=>c.name).join('、'),dir)
   const mr=memory.add('method',summary,{source:it.source==='user-authored'?'user':'model',condition:it.condition,
    counterexample:(it.spec.cases?.negative??[]).map(c=>c.name).join('；')||null})
   memory.confirm(mr.id);memId=mr.id
  }
  sql('UPDATE adapt_items SET state=?,granted=?,ability_id=?,mem_id=? WHERE id=?').run('enabled',JSON.stringify(perms),abilityId,memId,itemId)
  audit(itemId,'grant',actor,reason||'显式授权启用',{permissions:perms,abilityId,memId})
  return item(rawItem(itemId))
 }
 function remember({text,domain='method',source='user',condition={},counterexample=null,gapId=null,name=null,actor='user',reason='用户明确事实'}={}){
  if(!memory)throw Error('旧版分域记忆已随 Hy-Memory 切换下线：L1 自适配记忆项停用（日常长期记忆请用 /memory add 原话）')
  guardPersona(text+' '+(counterexample??''),persona)
  const clean=redact(text,dir),ce=counterexample?redact(counterexample,dir):null
  const mr=memory.add(domain,clean,{source,condition,counterexample:ce})
  if(source!=='guess')memory.confirm(mr.id)
  const it=createItem({level:'L1',kind:'Memory',name:name??clean.slice(0,40),state:'enabled',source,condition,gapId,actor,reason,
   spec:{text:clean,domain,memId:mr.id,counterexample:ce,positive:[{name:'用户事实',kind:'positive',input:'',expect:{trigger:true,contains:[clean.slice(0,8)]}}],
    negative:[{name:'反例边界',kind:'negative',input:'',expect:{notContains:[ce??'[无]']}}]}})
  sql('UPDATE adapt_items SET mem_id=? WHERE id=?').run(mr.id,it.id)
  return item(rawItem(it.id))
 }
 function tune({key,value,previous,condition={},reason,actor='user'}={}){
  if(!actor||!reason)throw Error('L2 可逆适配需要 actor 与理由')
  if(/^persona|^model:weights|^admin/.test(key))throw Error('禁止自改人格底线或越权参数：'+key)
  guardPersona(String(value)+' '+reason,persona)
  const r=createItem({level:'L2',kind:'Setting',name:key+'='+redact(String(value),dir),state:'candidate',source:'user',condition,actor,reason,
   spec:{key,value:redact(String(value),dir),previous:previous===undefined?null:redact(String(previous),dir),
    positive:[{name:'参数生效',kind:'positive',input:'',expect:{trigger:true,contains:[key]}}],
    negative:[{name:'人格参数禁止',kind:'negative',input:'',expect:{notContains:['persona:']}}]}})
  const prev=previous===undefined?'[未设置]':redact(String(previous),dir)
  snapshot(rawItem(r.id),actor,reason+'（变更前）',{state:'enabled',spec:{...r.spec,value:prev}})
  return setState(r.id,'enabled',actor,reason)
 }
 function probe(itemId,input){return execute(item(rawItem(itemId)),input,{sandbox:true})}
 function use(itemId,input,{ctx=null,actor='user'}={}){
  const r=rawItem(itemId),it=item(r)
  if(it.state!=='enabled')throw Error('adaptation not active: '+it.state)
  if(ctx&&!visible(it.condition,ctx))throw Error('adaptation out of scope')
  if(it.ability_id&&abilities&&abilities.get(it.ability_id).state!=='enabled')throw Error('linked ability not enabled')
  if(it.level==='L3')for(const id of it.spec.parts??[]){
   const ab=abilities?.get?.(id)
   const pa=allItems().find(x=>x.id===id)
   if((ab&&ab.state!=='enabled')||(pa&&pa.state!=='enabled'))throw Error('组合部件已停用：'+id)
  }
  if(it.mem_id&&memory&&memory.why(it.mem_id).state!=='confirmed')throw Error('linked memory not confirmed')
  let result
  try{result=execute(it,input);observe({outcome:'success',task:it.condition?.task??'default',text:'复用 '+it.id,source:'system',adaptId:itemId})}
  catch(e){observe({outcome:'failure',task:it.condition?.task??'default',text:'复用失败 '+it.id,detail:e.message,source:'system',adaptId:itemId});throw e}
  return {id:itemId,level:it.level,...result}
 }
 function evaluate(itemId){
  const ev=allEvents().filter(e=>e.adapt_id===itemId)
  const count=o=>ev.filter(e=>e.outcome===o).length
  const success=count('success'),failure=count('failure'),corrections=count('correction')
  const it=item(rawItem(itemId))
  let recommendation='keep'
  if(it.state==='degraded'&&failure>=2)recommendation='revoke'
  else if(failure>=thresholds.failures&&failure>success)recommendation='degrade'
  return {id:itemId,state:it.state,success,failure,corrections,rate:success+failure?success/(success+failure):1,
   recommendation,evidence:ev.map(e=>e.id)}
 }
 function degrade(itemId,{actor,reason}={}){
  if(!actor||!reason)throw Error('降级需要 actor 与理由')
  const r=rawItem(itemId)
  if(!['enabled','degraded'].includes(r.state))throw Error('only enabled can degrade')
  snapshot(r,actor,reason)
  if(r.ability_id&&abilities&&abilities.get(r.ability_id).state==='enabled')abilities.disable(r.ability_id)
  return setState(itemId,'degraded',actor,reason)
 }
 function rollback(itemId,{actor,reason='回退到上一版本',to=null}={}){
  if(!actor)throw Error('回退需要 actor')
  const r=rawItem(itemId)
  const vers=rows('SELECT * FROM adapt_versions WHERE item_id=? ORDER BY time DESC,id DESC',itemId).map(v=>({...v,spec:json(v.spec,{}),granted:json(v.granted,[])}))
  const target=to?vers.find(v=>v.id===to):vers.find(v=>v.state!==r.state||v.spec!==r.spec)
  if(!target)throw Error('无可用回退快照')
  if(r.ability_id&&abilities){
   const a=abilities.get(r.ability_id)
   if(a.state==='disabled'&&target.state==='enabled'){
    abilities.enable(r.ability_id)
    if(target.granted.length)abilities.authorize(r.ability_id,target.granted)
   }
   if(a.state==='enabled'&&target.state!=='enabled')abilities.disable(r.ability_id)
  }
  sql('UPDATE adapt_items SET state=?,spec=?,granted=? WHERE id=?').run(target.state,JSON.stringify(target.spec),JSON.stringify(target.granted),itemId)
  audit(itemId,'rollback',actor,reason,{to:target.id,state:target.state})
  return item(rawItem(itemId))
 }
 function revoke(itemId,{actor,reason}={}){
  if(!actor||!reason)throw Error('撤回需要 actor 与理由')
  const r=rawItem(itemId),it=item(r)
  if(r.state==='revoked')throw Error('already revoked')
  snapshot(r,actor,reason)
  if(r.ability_id&&abilities){
   abilities.disable(r.ability_id);abilities.revoke(r.ability_id)
  }
  if(r.mem_id&&memory&&memory.why(r.mem_id).state==='confirmed')memory.revoke(r.mem_id)
  setState(itemId,'revoked',actor,reason)
  const g=rawGap(it.gap_id);if(g)sql('UPDATE adapt_gaps SET state=? WHERE id=?').run('revoked',g.id)
  return item(rawItem(itemId))
 }
 function evidence(itemId){
  return {
   events:allEvents().filter(e=>e.adapt_id===itemId).map(e=>({...e,condition:json(e.condition,{})})),
   audits:rows('SELECT * FROM adapt_audit WHERE item_id=? ORDER BY time,id',itemId),
   tests:rows('SELECT * FROM adapt_tests WHERE item_id=? ORDER BY name',itemId),
   versions:rows('SELECT * FROM adapt_versions WHERE item_id=? ORDER BY time,id',itemId),
   gap:rawGap(item(rawItem(itemId)).gap_id)
  }
 }
 function active({level=null,ctx=null}={}){return allItems().filter(x=>x.state==='enabled'&&(!level||x.level===level)&&(!ctx||visible(x.condition,ctx)))}
 function recent({limit=20,ctx=null}={}){
  const out=allItems().reverse().filter(x=>!ctx||visible(x.condition,ctx)).slice(0,limit).map(x=>{
   const ev=evidence(x.id),s=x.spec??{}
   return {id:x.id,level:x.level,kind:x.kind,name:redact(x.name,dir),state:x.state,source:x.source,time:x.time,
    condition:x.condition,permissions:x.permissions,granted:x.granted,
    positive:s.cases?.positive??s.positive??[],negative:s.cases?.negative??s.negative??[],
    boundary:s.cases?.boundary??[],regression:s.cases?.regression??[],
    evidence:{events:ev.events.map(e=>e.id),audits:ev.audits.map(a=>a.id),tests:ev.tests.filter(t=>t.pass).map(t=>t.name),
     failed:ev.tests.filter(t=>!t.pass).map(t=>t.name),gap:ev.gap?.id??null},
    chain:ev.audits.map(a=>({action:a.action,actor:a.actor,reason:a.reason,time:a.time})),
    redacted:!!s.redacted||ev.events.some(e=>e.redacted)}
  })
  return JSON.parse(redact(JSON.stringify(out),dir))
 }
 function levels(){
  const c={};for(const it of allItems())if(['enabled','validated'].includes(it.state))c[it.level]=(c[it.level]??0)+1
  return LEVELS.map(level=>level==='L5'
   ?{level,status:'BLOCKED',count:c.L5??0,reason:'L5 外部扩展需真实外部授权凭据与来源校验；离线无真实外部，禁止假服务冒充 PASS'}
   :{level,status:(c[level]??0)>0?'PASS':'NOT_YET',count:c[level]??0})
 }
 function external({provider,credential,source,verify=null}={}){
  guardPermissions(credential?.permissions??[])
  if(!externalVerifier||typeof externalVerifier!=='function')throw blocked('L5 外部扩展需要真实外部授权凭据与来源校验；离线环境不可用假服务冒充 PASS')
  const v=externalVerifier({provider,credential,source,verify})
  if(!v||v.ok!==true||v.real!==true||v.credentialValid!==true||v.sourceVerified!==true)
   throw blocked('L5 外部授权凭据或来源校验未通过')
  return createItem({level:'L5',kind:'Connector',name:'外部扩展 '+provider,state:'validated',source:'external:'+provider,
   foreign:true,permissions:credential.permissions??[],spec:{provider,credential:redact(JSON.stringify(credential),dir),verified:v}})
 }
 function learn({task,text,counterexample,source='user',condition={},cases=null}={}){
  const o1=observe({outcome:'success',task,text:'有既有成功记录',source:'system'})
  const o2=observe({outcome:'correction',task,text:redact(text,dir),source})
  const o3=observe({outcome:'correction',task,text:redact(text,dir)+'（重复纠正）',source})
  const gap=gaps({task}).find(g=>g.signals.task===task)
  const mem=remember({text,domain:'project-fact',source,condition:{...condition,task},counterexample,gapId:gap?.id})
  const cand=propose(gap.id,{kind:'Skill',name:'学习 '+task,source:'self-derived',condition:{task},
   positive:cases?.positive,negative:cases?.negative,boundary:cases?.boundary,regression:cases?.regression})
  const val=validate(cand.id)
  return {events:[o1,o2,o3].map(e=>e.id),gap,mem,cand,validation:val}
 }
 const get=id=>item(rawItem(id))
 return {observe,gaps,remember,tune,compose,propose,validate,grant,probe,use,evaluate,degrade,rollback,revoke,
  active,recent,levels,evidence,external,learn,audit,get,redact:input=>redact(input,dir)}
}
