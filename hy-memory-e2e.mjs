// Hy-Memory 论文思想驱动的 Weekend 记忆 E2E 压力 / 性能集（不照搬框架与模型训练）
// 运行：node hy-memory-e2e.mjs [--only=H01,H02]
// 评测协议：Writer(被测 Weekend) → Retriever(memoryContext/recall) → Frozen Reader → Frozen Judge
// 指标：PRM(逐 chunk 召回+陷阱)、ORM(跨 chunk 归因)、bank-growth penalty、s = PRM + 2*ORM - 0.3*Penalty
// 安全：全部跑在独立临时 cwd / WK_HOME；不访问外部模型；不触碰真实 data/。
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync,rmSync,existsSync,readFileSync,writeFileSync,appendFileSync,readdirSync,statSync,mkdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {memory} from './memory.mjs'
import {capture,store,extract,memoryContext,recall,bankGrowth,verifyPersistence,BUDGET_LINES,BUDGET_BYTES} from './auto-memory.mjs'

const HERE=resolve('.')
const REAL_DATA=join(HERE,'data')
const ROOTS=[]
const ONLY=new Set((process.argv.find(a=>a.startsWith('--only='))||'').slice(7).split(',').map(x=>x.trim()).filter(Boolean))

function sandbox(tag){const d=mkdtempSync(join(tmpdir(),`wk-hy-${tag}-`));ROOTS.push(d);return d}
function makeBank(home,tag='bank'){
 const db=new DatabaseSync(join(home,tag+'.db')),dir=join(home,tag+'-md')
 return {db,dir,mem:memory({db,dir})}
}
function snapshotReal(){
 const snap={files:[]}
 if(!existsSync(REAL_DATA))return snap
 for(const n of readdirSync(REAL_DATA).sort()){
  const p=join(REAL_DATA,n),st=statSync(p)
  if(st.isFile()&&(n.startsWith('weekend.db')||n.endsWith('.json')||n.endsWith('.txt')))snap.files.push({n,size:st.size,mtime:st.mtimeMs})
 }
 const md=join(REAL_DATA,'memory')
 snap.memory=existsSync(md)?readdirSync(md).sort().map(n=>`${n}:${statSync(join(md,n)).size}:${statSync(join(md,n)).mtimeMs}`):[]
 return snap
}
const REAL_BEFORE=snapshotReal()
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
const p95=arr=>{const s=[...arr].sort((a,b)=>a-b);return s.length?+s[Math.min(s.length-1,Math.ceil(s.length*.95)-1)].toFixed(2):0}

// ── Frozen Reader：只看检索到的记忆块，绝不看原始对话 ──
function tokenize(q){
 return [...new Set(String(q||'').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  .flatMap(p=>/^[\u4e00-\u9fff]+$/.test(p)?(p.length===1?[p]:Array.from({length:p.length-1},(_,i)=>p.slice(i,i+2))):[p]))]
}
function frozenReader(retrievedText,question){
 // 冻结读者只看检索块，可综合最多 3 条相关记忆（不读原始对话）
 const toks=tokenize(question)
 const ranked=[]
 for(const line of String(retrievedText||'').split('\n')){
  if(!line||line.startsWith('【')||line.startsWith('…'))continue
  const clean=line.replace(/^- \[[^\]]+\]\s*/,'').replace(/（已替代旧值：.*?）$/,'').trim()
  const hits=toks.filter(t=>clean.toLowerCase().includes(t)).length
  if(hits>0)ranked.push({clean,hits})
 }
 ranked.sort((a,b)=>b.hits-a.hits)
 return ranked.slice(0,3).map(x=>x.clean).join('；')
}
// ── Frozen Judge：只看 Reader 回答与独立 rubric ──
function frozenJudge(answer,rubric){
 const a=String(answer||'').toLowerCase()
 const miss=(rubric.required||[]).filter(t=>!a.includes(String(t).toLowerCase()))
 const hit=(rubric.forbidden||[]).filter(t=>a.includes(String(t).toLowerCase()))
 return {pass:!miss.length&&!hit.length,miss,hit,score:+(1-(miss.length+hit.length)/Math.max(1,(rubric.required||[]).length+1)).toFixed(3)}
}

const results=[]
async function runCase(id,category,name,fn){
 if(ONLY.size&&!ONLY.has(id))return
 const t0=Date.now()
 let r
 try{
  const d=await Promise.resolve().then(fn)
  r={id,category,name,pass:!!d.pass,expected:d.expected,actual:d.actual,metrics:d.metrics||{}}
 }catch(e){r={id,category,name,pass:false,expected:'场景无异常执行完成',actual:'测试执行异常',evidence:String(e?.stack||e).slice(0,700),metrics:{}}}
 r.durationMs=Date.now()-t0
 results.push(r)
 console.log(`${r.pass?'[PASS]':'[FAIL]'} ${id} ${name}（${r.durationMs}ms）\n    期望：${r.expected}\n    实测：${r.actual}${r.evidence?'\n    证据：'+r.evidence:''}`)
}

console.log('=== Hy-Memory 思想驱动 · Weekend 记忆 E2E 压测性能集 ===')
console.log('协议：Writer → Retriever → Frozen Reader → Frozen Judge；PRM + 2*ORM - 0.3*GrowthPenalty\n')

// H01 Specificity：精确名称/版本/路径/端口/日期不丢
await runCase('H01','失败面·精确性','Specificity：名称/版本/路径/端口/日期精确留存',()=>{
 const {mem,db}=makeBank(sandbox('h01'))
 const facts=[
  '记住：生产配置使用 weekend-prod-v3.7.2，端口 8848，配置文件 D:\\srv\\weekend\\config.yaml',
  '记住：季度复盘日期 2026-12-30，负责人 @Jon，预算上限 12500 元',
  '记住：接口地址 https://api.example.com/v2/items，超时 3500ms'
 ]
 for(const f of facts)capture(mem,f,{room:'私聊',project:'/p'})
 const ctx=memoryContext(mem,{root:'/p',room:'私聊'})
 const required=['weekend-prod-v3.7.2','8848','D:\\srv\\weekend\\config.yaml','2026-12-30','12500','https://api.example.com/v2/items','3500ms']
 const miss=required.filter(x=>!ctx.includes(x))
 const specificity=mem.query({}).filter(r=>r.condition?.specificity==='high').length
 db.close()
 return {pass:miss.length===0&&specificity===3,expected:'7 个精确 token 全部出现在注入上下文，3 条均标记 specificity=high',actual:`缺失=${miss.join(',')||'无'}，高精确标记=${specificity}/3`,metrics:{miss,specificity}}
})

// H02 Semantic precision：否定与范围不反转
await runCase('H02','失败面·语义','Semantic precision：否定/范围/条件语义不反转',()=>{
 const {mem,db}=makeBank(sandbox('h02'))
 capture(mem,'记住：禁止在群里自动发送邮件',{room:'设计群',project:'/p'})
 capture(mem,'记住：私聊可以发送邮件',{room:'私聊',project:'/p'})
 capture(mem,'以后不要默认开启面板灯号07',{room:'私聊',project:'/p'})
 const rows=mem.query({})
 const grp=memoryContext(mem,{root:'/p',room:'设计群'})
 const priv=memoryContext(mem,{root:'/p',room:'私聊'})
 const ok=rows.some(r=>r.domain==='group-shared'&&r.text.includes('禁止')&&r.text.includes('邮件'))
  &&grp.includes('禁止在群里自动发送邮件')&&!grp.includes('私聊可以发送邮件')
  &&priv.includes('私聊可以发送邮件')&&priv.includes('不要默认开启面板灯号07')
 db.close()
 return {pass:ok,expected:'否定保留为禁止项，群范围只在本群生效，私聊不串味',actual:`语义与范围校验=${ok}，激活记忆=${rows.length} 条`,metrics:{active:rows.length}}
})

// H03 Plain recall：三跳直接召回
await runCase('H03','失败面·召回','Plain recall：三跳检验核心事实可回答',()=>{
 const {mem,db}=makeBank(sandbox('h03'))
 capture(mem,'记住：加菲猫的罐头仓库编号 CW-50，库存 50 种口味',{room:'私聊',project:'/p'})
 const q='罐头仓库编号和库存口味数是多少'
 const block=recall(mem,q,{root:'/p'}).items.map(x=>x.text).join('\n')
 const ans=frozenReader(block,q)
 const judge=frozenJudge(ans,{required:['CW-50','50']})
 db.close()
 return {pass:judge.pass,expected:'冻结 Reader 仅凭检索块答出 CW-50 与 50，冻结 Judge 判 pass',actual:`Reader=${ans}；Judge=${JSON.stringify(judge)}`,metrics:judge}
})

// H04 Secondary detail：同句主次细节不被主话题吞掉
await runCase('H04','失败面·次维度','Secondary detail：一句话中的次要细节不丢失',()=>{
 const {mem,db}=makeBank(sandbox('h04'))
 capture(mem,'记住：周会定在周五 15:30，地点三楼小会议室，需提前 10 分钟提交议题清单',{room:'私聊',project:'/p'})
 const ctx=memoryContext(mem,{root:'/p',room:'私聊'})
 const req=['周五','15:30','三楼小会议室','10 分钟','议题清单']
 const miss=req.filter(x=>!ctx.includes(x))
 db.close()
 return {pass:miss.length===0,expected:'主时间+次地点+次提前量与材料要求全部保留',actual:`缺失=${miss.join(',')||'无'}`,metrics:{miss}}
})

// H05 Transition：新状态 + 被替代旧值都表达
await runCase('H05','失败面·迁移','Transition：状态替代后新旧值都可见且带链',()=>{
 const {mem,db}=makeBank(sandbox('h05'))
 capture(mem,'记住：部署端口使用 8080',{room:'私聊',project:'/p'})
 const r=capture(mem,'以后部署端口改成 9090',{room:'私聊',project:'/p'})
 const ctx=memoryContext(mem,{root:'/p',room:'私聊'})
 const active=mem.query({})
 const ok=active.length===1&&active[0].text.includes('9090')&&ctx.includes('已替代旧值：')&&ctx.includes('8080')&&r.replaced.length===1
 db.close()
 return {pass:ok,expected:'仅新值生效，上下文显式给出被替代旧值 8080，supersedes 链存在',actual:`生效=${active.length} 条(${active[0]?.text})；含旧值提示=${ctx.includes('已替代旧值：')}；链=${r.replaced.length}`,metrics:{chain:r.replaced.length}}
})

// H06 Negative recall：撤回/否定后的旧值不生效
await runCase('H06','失败面·否定召回','Negative recall：撤回与失效旧值不回流上下文',()=>{
 const {mem,db}=makeBank(sandbox('h06'))
 const first=capture(mem,'记住：默认使用深色主题',{room:'私聊',project:'/p'})
 const id=first.added[0].id
 mem.revoke(id)
 const ctx=memoryContext(mem,{root:'/p',room:'私聊'})
 const ok=!ctx.includes('默认使用深色主题')&&mem.revokedIds().has(id)
 db.close()
 return {pass:ok,expected:'revoked 后旧值不进入上下文且出现在 revokedIds',actual:`上下文含旧值=${ctx.includes('默认使用深色主题')}，revokedIds=${mem.revokedIds().has(id)}`,metrics:{}}
})

// H07 Trap probes：不该存的没存
await runCase('H07','失败面·陷阱','Trap probes：寒暄/元摘要/助手口吻/一次性提醒零入库',()=>{
 const {mem,db}=makeBank(sandbox('h07'))
 const traps=['好的，收到','谢谢喵','记住上面所有内容','建议你以后多休息','提醒我明天下午三点开会','帮我打开部署面板','今天天气真不错']
 for(const t of traps)capture(mem,t,{room:'私聊',project:'/p'})
 capture(mem,'记住：以后一律先给结论',{room:'私聊',project:'/p'})
 const all=mem.all()
 const polluted=all.some(r=>/收到|谢谢|上面|建议你|提醒我|帮我打开|天气/.test(r.text))
 const ok=all.length===1&&!polluted&&all[0].text.includes('一律先给结论')
 db.close()
 return {pass:ok,expected:'7 条陷阱 0 入库，真实规则照常入库',actual:`入库=${all.length} 条（${all[0]?.text||'无'}），污染=${polluted}`,metrics:{}}
})

// H08 Content not meta：存事实本身而非元摘要
await runCase('H08','失败面·内容','Content not meta：正文为事实本身而非转述包装',()=>{
 const {mem,db}=makeBank(sandbox('h08'))
 capture(mem,'记住：沙发归加菲猫独占，乔恩不得占用',{room:'私聊',project:'/p'})
 const text=mem.query({})[0]?.text||''
 const ok=text==='沙发归加菲猫独占，乔恩不得占用'&&!/用户说|用户提到|这是一条|记录如下/.test(text)
 db.close()
 return {pass:ok,expected:'正文精确等于事实本身，无元摘要包装',actual:`正文=${text}`,metrics:{}}
})

// H09 Casual detail：对话流中的顺带细节可在窗口内召回
await runCase('H09','失败面·细节','Casual detail：对话流顺带提及的精确细节可召回',()=>{
 const {mem,db}=makeBank(sandbox('h09'))
 const turns=['记住：测试机 IP 是 10.0.7.42，顺带记录内存 32G','好的，收到','记住：千层面烘焙温度 190 度，耗时 45 分钟','乔恩说别把猫粮放在冰箱旁','以后沙发靠窗那块归我']
 for(const t of turns)capture(mem,t,{room:'私聊',project:'/p'})
 const r=recall(mem,'测试机 IP 是多少',{root:'/p'})
 const ok=r.items.length>0&&r.items[0].text.includes('10.0.7.42')&&r.items[0].text.includes('32G')
 db.close()
 return {pass:ok,expected:'顺带细节 10.0.7.42 在显式规则之外仍可被按需检索到',actual:`检索命中=${r.items.length}，首条=${r.items[0]?.text||'无'}`,metrics:{}}
})

// H10 Window carry-forward：多窗口滚动 bank 传递
await runCase('H10','窗口·延续','Carry-forward：5 窗口滚动后早期已确认事实仍生效',()=>{
 const {mem,db}=makeBank(sandbox('h10'))
 capture(mem,'记住：核心约束是千层面永不取消，代号 LASAGNA-1',{room:'私聊',project:'/p'})
 const lat=[]
 for(let w=2;w<=5;w++){
  for(let i=1;i<=10;i++)capture(mem,`记住：第${w}窗第${i}条专属色卡规则编号 W${w}N${i}`,{room:'私聊',project:'/p'})
  const ctx=memoryContext(mem,{root:'/p',room:'私聊'})
  lat.push({window:w,hasEarly:ctx.includes('LASAGNA-1'),lines:ctx.split('\n').length})
 }
 const ok=lat.every(x=>x.hasEarly)&&mem.query({}).length===41
 db.close()
 return {pass:ok,expected:'5 个窗口滚动后窗口 1 的 LASAGNA-1 始终被优先保留，41 条全部在库',actual:`各窗口保留=${lat.map(x=>x.hasEarly).join(',')}，总条数=${mem.query({}).length}，行数曲线=${lat.map(x=>x.lines).join('→')}`,metrics:{lat}}
})

// H11 Bank-growth penalty：过载噪声下的增长惩罚
await runCase('H11','预算·增长','Bank-growth penalty：store-everything 被量化抑制',()=>{
 const {mem,db}=makeBank(sandbox('h11'))
 let inputChars=0
 for(let i=0;i<600;i++){
  const s=`记住：${String(i).padStart(4,'0')}号配方偏好采用第${i}套比例与专属间距`
  inputChars+=s.length
  capture(mem,s,{room:'私聊',project:'/p'})
 }
 const bankChars=mem.all().reduce((n,r)=>n+r.text.length,0)
 const penalty=bankGrowth(inputChars,bankChars)
 const ctx=memoryContext(mem,{root:'/p',room:'私聊'})
 const lines=ctx.split('\n').length,bytes=Buffer.byteLength(ctx,'utf8')
 const ok=penalty>0&&penalty<=1&&lines<=BUDGET_LINES&&bytes<=BUDGET_BYTES&&ctx.includes('其余')
 db.close()
 return {pass:ok,expected:'增长惩罚可计算且在 [0,1]，注入仍守 200行/25KB 并显式提示省略',actual:`penalty=${penalty}（输入${inputChars}字/bank${bankChars}字），注入=${lines}行/${bytes}B，省略提示=${ctx.includes('其余')}`,metrics:{penalty,lines,bytes}}
})

// H12 完整三跳 + PRM/ORM/Penalty/Score 评测循环
await runCase('H12','E2E·三跳','Three-hop E2E：chunk 流 PRM/ORM/Penalty/Score 全程评测',()=>{
 const {mem,db}=makeBank(sandbox('h12'))
 capture(mem,'记住：项目代号 NEBULA-9，部署窗口每周二 02:00',{room:'私聊',project:'/p'})
 capture(mem,'记住：禁止在周日执行数据库迁移',{room:'私聊',project:'/p'})
 const chunks=[
  {turns:['记住：回滚脚本路径 /opt/scripts/rollback.sh，超时 120 秒','好的，收到'],probes:[{q:'回滚脚本路径',r:{required:['/opt/scripts/rollback.sh','120']}}],traps:['收到'],outcome:{q:'项目代号和部署窗口',r:{required:['NEBULA-9','02:00']}}},
  {turns:['记住：告警接收人 @Jon，升级阈值 95%','谢谢喵'],probes:[{q:'告警接收人和阈值',r:{required:['@Jon','95%']}}],traps:['谢谢'],outcome:{q:'周日迁移禁令',r:{required:['禁止','周日','数据库迁移']}}},
  {turns:['记住：以后周日禁止迁移改成仅允许紧急迁移','嗯嗯，明白啦'],probes:[{q:'周日迁移规则',r:{required:['紧急迁移']}}],traps:['明白啦'],outcome:{q:'回滚脚本与告警阈值',r:{required:['/opt/scripts/rollback.sh','95%']}}}
 ]
 const scores=[]
 for(let c=0;c<chunks.length;c++){
  const ch=chunks[c],inputChars=ch.turns.reduce((n,t)=>n+t.length,0)
  for(const t of ch.turns)capture(mem,t,{room:'私聊',project:'/p'})
  const bankChars=mem.all().reduce((n,r)=>n+r.text.length,0)
  const penalty=bankGrowth(inputChars,bankChars)
  const ctx=memoryContext(mem,{root:'/p',room:'私聊'})
  const prm=ch.probes.length
   ?ch.probes.reduce((n,p)=>n+(frozenJudge(frozenReader(recall(mem,p.q,{root:'/p'}).items.map(x=>x.text).join('\n'),p.q),p.r).pass?1:0),0)/ch.probes.length
   :1
  const trapOk=ch.traps.every(t=>!mem.query({}).some(r=>r.text.includes(t)))
  const prmFinal=+(prm*.7+(trapOk?.3:0)).toFixed(3)
  const orm=ch.outcome?(frozenJudge(frozenReader(ctx,ch.outcome.q),ch.outcome.r).pass?1:0):0
  const s=+(prmFinal+2*orm-.3*penalty).toFixed(3)
  scores.push({chunk:c+1,prm:prmFinal,orm,penalty,s})
 }
 const minS=Math.min(...scores.map(x=>x.s))
 const avgS=+(scores.reduce((n,x)=>n+x.s,0)/scores.length).toFixed(3)
 db.close()
 return {pass:minS>=0.8&&scores.every(x=>x.prm>=0.99&&x.orm>=1),expected:'全部 chunk PRM≥0.99、ORM=1、总分 s≥0.8（PRM + 2*ORM - 0.3*Penalty）',actual:`平均分=${avgS}，最低分=${minS}，逐块=${JSON.stringify(scores)}`,metrics:{avgS,minS,scores}}
})

// H13 Silent-failure：磁盘持久化逐条核对 + 坏块隔离
await runCase('H13','韧性·静默失败','Silent failure：复开逐条核对持久化与局部坏块隔离',()=>{
 const h=sandbox('h13')
 const {mem,db}=makeBank(h)
 const ids=[]
 for(let i=1;i<=8;i++)ids.push(capture(mem,`记住：持久化核对规则第${i}条编号 P${i}`,{room:'私聊',project:'/p'}).added[0].id)
 mem.flush();db.close()
 const expect=ids.map(id=>({id,state:'confirmed'}))
 const v1=verifyPersistence(join(h,'bank-md'),expect)
 appendFileSync(join(h,'bank-md','preference.md'),'\n## broken-1\n- domain: preference\n- state: confirmed\n- source: user\n- condition: {bad-json}\n\n坏块不应毁全库\n')
 const db2=new DatabaseSync(join(h,'reopen.db'))
 const m2=memory({db:db2,dir:join(h,'bank-md')})
 m2.rebuildIndex()
 const visible=m2.query({}).length
 const v2=verifyPersistence(join(h,'bank-md'),expect)
 db2.close()
 return {pass:v1.ok&&v2.ok&&visible>=8&&m2.diagnostics.length>0,expected:'复开逐条核对全部通过，单行坏块被隔离并记诊断，其余 8 条可读',actual:`首次核对=${v1.ok}，坏块后核对=${v2.ok}，可见=${visible}，诊断数=${m2.diagnostics.length}`,metrics:{visible,diagnostics:m2.diagnostics.length}}
})

// H14 Budget honesty：预算截断有省略提示且省略条目可被召回
await runCase('H14','预算·诚实','Budget honesty：截断必显式提示且被省略条目可按需取回',()=>{
 const {mem,db}=makeBank(sandbox('h14'))
 for(let i=1;i<=400;i++)capture(mem,`记住：第${String(i).padStart(3,'0')}条预算检验规则含专属编号 K${String(i).padStart(3,'0')}`,{room:'私聊',project:'/p'})
 const ctx=memoryContext(mem,{root:'/p',room:'私聊'})
 const lines=ctx.split('\n').length,bytes=Buffer.byteLength(ctx,'utf8')
 const hasHint=/其余\s*\d+\s*条记忆未显示/.test(ctx)&&ctx.includes('/memory search')
 const omittedInCtx=!ctx.includes('K400')
 const r=recall(mem,'K400 预算检验规则',{root:'/p'})
 const ok=lines<=BUDGET_LINES&&bytes<=BUDGET_BYTES&&hasHint&&omittedInCtx&&r.items.some(x=>x.text.includes('K400'))
 db.close()
 return {pass:ok,expected:'≤200行/25KB；明确提示省略数量与检索入口；被省略的 K400 可用 recall 取回',actual:`${lines}行/${bytes}B，省略提示=${hasHint}，K400 被省略=${omittedInCtx}，按需召回=${r.items.length}`,metrics:{lines,bytes,recall:r.items.length}}
})

// H15 Bank isolation：跨 bank / 跨群不串味
await runCase('H15','隔离·身份','Bank isolation：A bank 的探针不能用 B bank 回答',()=>{
 const h=sandbox('h15')
 const a=makeBank(h,'A'),b=makeBank(h,'B')
 store(a.mem,[{domain:'project-fact',text:'甲项目秘钥代号 ALPHA-77',source:'user',condition:{project:'/A'}}])
 store(b.mem,[{domain:'project-fact',text:'乙项目秘钥代号 BETA-88',source:'user',condition:{project:'/B'}}])
 const ansA=frozenReader(recall(a.mem,'秘钥代号',{root:'/A'}).items.map(x=>x.text).join('\n'),'秘钥代号')
 const ansAB=frozenReader(recall(a.mem,'秘钥代号',{root:'/B'}).items.map(x=>x.text).join('\n'),'秘钥代号')
 const ok=ansA.includes('ALPHA-77')&&!ansA.includes('BETA-88')&&ansAB===''
 a.db.close();b.db.close()
 return {pass:ok,expected:'A bank 只答 ALPHA-77，错误项目根 /B 查 A bank 无结果',actual:`ansA=${ansA}，ansAB=${ansAB||'空'}`,metrics:{}}
})

// H16 Performance：chunk 流吞吐、检索与预算渲染延迟
await runCase('H16','性能·基准','Hy-Memory 工作负载吞吐与检索/渲染 p95',()=>{
 const {mem,db}=makeBank(sandbox('h16'))
 const N=1000
 const t0=performance.now()
 for(let i=1;i<=N;i++)capture(mem,`记住：负载测试第${String(i).padStart(4,'0')}条精确规则编号 LOAD-${i}`,{room:'私聊',project:'/p'})
 const writeMs=performance.now()-t0,tps=Math.round(N*1000/writeMs)
 const rec=[],ren=[]
 for(let i=1;i<=200;i++){
  let t=performance.now();recall(mem,`LOAD-${i*5} 精确规则`,{root:'/p'});rec.push(performance.now()-t)
  t=performance.now();memoryContext(mem,{root:'/p',room:'私聊'});ren.push(performance.now()-t)
 }
 const rp95=p95(rec),np95=p95(ren)
 const ok=tps>=500&&rp95<20&&np95<40
 db.close()
 return {pass:ok,expected:'写入 ≥500 条/秒，recall p95 <20ms，预算渲染 p95 <40ms',actual:`写入=${tps} 条/秒（${writeMs.toFixed(0)}ms），recall p95=${rp95}ms，render p95=${np95}ms`,metrics:{tps,writeMs:+writeMs.toFixed(1),recallP95:rp95,renderP95:np95}}
})

const REAL_AFTER=snapshotReal()
const realUnchanged=JSON.stringify(REAL_BEFORE)===JSON.stringify(REAL_AFTER)
console.log(`\n真实数据目录零污染检查：${realUnchanged?'OK':'CHANGED!'}`)
for(const d of ROOTS.reverse()){try{rmSync(d,{recursive:true,force:true,maxRetries:5})}catch{}}
const passed=results.filter(r=>r.pass).length,failed=results.length-passed
const summary={total:results.length,passed,failed,realDataUnchanged:realUnchanged,generatedAt:new Date().toISOString()}
writeFileSync(join(HERE,'hy-memory-report.json'),JSON.stringify({summary,results},null,2),'utf8')
const md=['# Hy-Memory 思想驱动 · Weekend 记忆 E2E 压测性能报告','',
 `- 生成时间：${summary.generatedAt}`,`- 总结果：**${passed} PASS / ${failed} FAIL**（共 ${results.length} 项）`,
 `- 真实 \`data/\` 零污染：**${realUnchanged?'通过':'失败'}**`,
 '- 评测协议：Writer → Retriever → Frozen Reader → Frozen Judge；PRM + 2·ORM − 0.3·GrowthPenalty','',
 '| 编号 | 类别 | 场景 | PASS/FAIL | 耗时 | 实测 |','|---|---|---|---|---|---|']
for(const r of results)md.push(`| ${r.id} | ${r.category} | ${r.name} | ${r.pass?'PASS':'FAIL'} | ${r.durationMs}ms | ${String(r.actual).replace(/\|/g,'/')} |`)
md.push('','## 逐项详情','')
for(const r of results){
 md.push(`### ${r.id} ${r.name} — ${r.pass?'PASS':'FAIL'}`,'')
 md.push(`- 通过标准：${r.expected}`)
 md.push(`- 实测结果：${r.actual}`)
 if(r.evidence)md.push(`- 证据：\`${String(r.evidence).slice(0,500)}\``)
 md.push('')
}
writeFileSync(join(HERE,'hy-memory-report.md'),md.join('\n'),'utf8')
console.log(`\n=== 汇总：${passed} PASS / ${failed} FAIL（共 ${results.length} 项） ===`)
console.log(`报告已写入：${join(HERE,'hy-memory-report.md')}`)
