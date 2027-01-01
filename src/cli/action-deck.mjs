// 派活台：把「我想干嘛」翻成一条命令，先让你看清会发生什么，再决定由终端执行还是直接干。
// 页面只做三件事：说人话 → 猫复述 → 填进终端或就地执行。样式不碰内容结构，只分层级。
// 真实动作、参数与风险等级都写死在这里，前端不自行编造能力。

// 四种姿势替代字母序斜杠表：躺平（不干活）、干饭（记忆）、使唤人（目标与任务）、看热闹（查状态）。
export const DECK_GROUPS=[
 {id:'lie',name:'躺平',hint:'不想干活的时候'},
 {id:'eat',name:'干饭',hint:'记忆就是罐头'},
 {id:'order',name:'使唤人',hint:'把活儿派出去'},
 {id:'watch',name:'看热闹',hint:'先看看再说'},
 {id:'rules',name:'改规矩',hint:'这些只能终端点'},
]

// words 用来把一句人话对上号；effect 写清「会发生什么」，risk 决定要不要二次确认。
export const DECK_ACTIONS=[
 {id:'compact',group:'lie',name:'压一压上下文',cmd:'/compact',risk:'write',run:false,
  effect:'把当前频道的上下文压成摘要，旧废话不再逐句喂模型。模型要跑一趟，终端里会看到进度。',
  why:'要模型真跑一趟，进度在终端；这里只负责把命令填好，免得你以为已经压完了。',
  words:['压','压缩','精简','太长','废话','啰嗦','上下文太多','缩一下']},
 {id:'new',group:'lie',name:'开新对话',cmd:'/new',risk:'destructive',run:true,
  effect:'当前频道开一份新上下文，模型不再看见前面聊的东西；历史仍留在库里，可用 /resume 回去。',
  words:['新对话','重开','重新开始','清空上下文','换个话题','从头来']},
 {id:'resume',group:'lie',name:'回到旧会话',cmd:'/resume',risk:'read',run:false,
  effect:'弹会话选择器：↑↓ 选、打字筛、Del 删。选择器只在终端里响应按键，所以这一步得在终端做。',
  why:'选择器吃真实按键，页面代按等于假装成功。',
  words:['恢复','旧会话','回到上次','刚才那个会话','找历史会话']},
 {id:'branch',group:'lie',name:'回到某一轮重来',cmd:'/branch',risk:'write',run:false,
  effect:'从你选的那轮提问处分叉：接上之前的上下文、丢掉后面的内容，原话会填回输入行。',
  why:'要先在终端里挑哪一轮，挑错就得重来。',
  words:['分叉','回退','反悔','回到某一轮','重来一遍']},

 {id:'memory-status',group:'eat',name:'看看记着我什么',cmd:'/memory status',risk:'read',run:true,
  effect:'列出 Hy-Memory 最近记忆与自动捕获开关，不动任何内容。',
  words:['记忆','记着','记住什么','长期记忆','记了什么','罐头']},
 {id:'memory-search',group:'eat',name:'翻记忆里的一条',cmd:'/memory search ',args:'关键词',risk:'read',run:true,
  effect:'在 Hy-Memory 长期记忆里按语义检索，只读。',
  words:['搜记忆','找记忆','查记忆','记忆里','翻记忆']},
 {id:'memory-auto-off',group:'eat',name:'别自动记了',cmd:'/memory auto off',risk:'write',run:true,
  effect:'关掉自动捕获：以后你说的话不再自动入库，已有记忆不受影响。',
  words:['别自动记','关掉自动','不要自动记忆','停止自动记']},
 {id:'memory-auto-on',group:'eat',name:'恢复自动记',cmd:'/memory auto on',risk:'write',run:true,
  effect:'重新打开自动捕获，聊天内容交由 Hy-Memory 模型抽取入库。',
  words:['恢复自动记','打开自动记忆','自动记起来']},

 {id:'goal',group:'order',name:'目标跑到哪了',cmd:'/goal',risk:'read',run:true,
  effect:'查看目标卡的目标、步骤与完成度，不会开始新任务。',
  words:['目标','进度','到哪了','干到哪','目标卡']},
 {id:'plan',group:'order',name:'看计划',cmd:'/plan',risk:'read',run:true,
  effect:'列出当前计划步骤；要改步骤得在终端用 /plan 步骤1|步骤2。',
  words:['计划','步骤','拆步']},
 {id:'todo',group:'order',name:'看任务清单',cmd:'/todo',risk:'read',run:true,
  effect:'列出待办与进行中的条目；勾掉/删除要在终端做。',
  words:['待办','清单','todo','任务列表']},
 {id:'tasks',group:'order',name:'谁在干活',cmd:'/tasks',risk:'read',run:true,
  effect:'任务注册表：执行中、暂停、待审批、待答与最近结果。',
  words:['任务','在跑','谁在干活','谁在忙','跑着什么']},
 {id:'chahua',group:'order',name:'插一句嘴',cmd:'/chahua ',args:'你想补充的话',risk:'write',run:false,
  effect:'模型干活中或等你拍板时立刻插队补充；忙的时候直接打字回车同效。',
  why:'插话要落在正在跑的那一轮上，得从终端递进去。',
  words:['插话','打断一下','补充一句','纠正它']},
 {id:'who',group:'order',name:'频道里有谁',cmd:'/who',risk:'read',run:true,
  effect:'看当前频道运行中的成员与状态。',words:['成员','频道里谁','都有谁']},

 {id:'help',group:'watch',name:'全部指令',cmd:'/help',risk:'read',run:true,
  effect:'按动作表生成完整指令清单与键位，只读。',
  words:['帮助','怎么用','指令','命令列表','会什么']},
 {id:'panel',group:'watch',name:'面板在哪',cmd:'/panel url',risk:'read',run:true,
  effect:'打印实时反馈面板地址；手机拍板、插话都在那儿。',
  words:['面板','网页','地址','手机看']},
 {id:'feishu',group:'watch',name:'飞书那头连着没',cmd:'/feishu status',risk:'read',run:true,
  effect:'看飞书助理状态与开关，不改配置。',
  words:['飞书','手机','端侧','远程看']},
 {id:'rooms',group:'watch',name:'有哪些群',cmd:'/rooms',risk:'read',run:true,
  effect:'列出当前项目持久化的群与频道。',words:['群','频道','有哪些群']},
 {id:'contacts',group:'watch',name:'联系人',cmd:'/contacts',risk:'read',run:true,
  effect:'列出已持久化的 Person/Agent 联系人。',words:['联系人','有谁','通讯录']},
 {id:'files',group:'watch',name:'暂存的附件',cmd:'/files',risk:'read',run:true,
  effect:'看已暂存但还没发出去的附件。',words:['附件','暂存','发文件']},
 {id:'settings',group:'rules',name:'设置与水位',cmd:'/settings',risk:'write',run:false,
  effect:'打开上下文设置菜单（触发水位、压缩要求）。菜单要按键，得在终端点。',
  why:'菜单要按数字键/上下键，页面没法代你按。',
  words:['设置','水位','压缩要求','上下文设置']},
 {id:'ask',group:'rules',name:'审批等级',cmd:'/ask',risk:'write',run:false,
  effect:'切审批等级（自动化 / 宽松 / 完整 / 严格）。等级决定它多大动作前先问你，选择器只在终端响应。',
  why:'管得严不严这种事，只在终端改。',
  words:['审批','审批等级','审审批','权限等级','管得严不严']},
 {id:'access',group:'rules',name:'访问权限',cmd:'/access',risk:'write',run:false,
  effect:'外部入口（飞书/网页）能进谁、能做什么。权限只能本地终端改。',
  why:'权限只能本地终端改，网页改权限等于自己给自己开锁。',
  words:['权限','访问','白名单','黑名单']},
]

const byId=new Map(DECK_ACTIONS.map(a=>[a.id,a]))
export const actionById=id=>byId.get(id)||null

// 只要动词命中就算；命中词更长更具体，权重更高。多条同时命中时按分数取前三条。
export function parseIntent(text){
 const raw=String(text??'').trim()
 if(!raw)return []
 if(raw.startsWith('/')){
  const cmd=raw.split(/\s+/)[0].toLowerCase()
  const hit=DECK_ACTIONS.find(a=>a.cmd.trim()===cmd||a.cmd.trim().startsWith(cmd+' ')||('/'+a.id)===cmd)
  return hit?[{...hit,cmd:fill(hit,raw),score:999}]:[{id:'raw',group:'watch',name:'直接执行这条命令',cmd:raw,risk:'write',run:false,effect:'按命令原样执行；参数对不对由终端校验。',score:999}]
 }
 const scored=[]
 for(const a of DECK_ACTIONS){
  let score=0
  for(const w of a.words){
   if(raw.includes(w))score=Math.max(score,w.length*2)
  }
  if(!score)continue
  scored.push({...a,cmd:fill(a,raw),score})
 }
 return scored.sort((x,y)=>y.score-x.score).slice(0,3)
}

// 有参数位的动作，把人话里那截填进参数：搜记忆 → /memory search 关键词。
function fill(a,raw){
 if(a.id==='memory-search'){
  const q=raw.replace(/^(搜|找|查|翻)?(一下)?记忆(里|中)?/,'').replace(/[，。！？\s]+$/,'').trim()
  return a.cmd+(q||'加菲猫')
 }
 if(a.id==='chahua')return a.cmd+raw.replace(/^(插话|打断一下|补充一句|纠正它)[：:，,]?/,'').trim()
 return a.cmd
}

// 哪些命令允许页面直接执行：只放纯查询与少量明确可还原的写操作。
// 其余一律只「填进终端」，因为选择器需要真实按键，页面代按等于假装成功。
export function canRun(line){
 const s=String(line??'').trim()
 if(!s.startsWith('/'))return false
 const [cmd,...rest]=s.split(/\s+/)
 const arg=rest.join(' ')
 if(cmd==='/memory')return /^(status|search\b|auto (on|off)$)/.test(arg)||arg==='auto on'||arg==='auto off'
 if(['/goal','/plan','/todo','/tasks','/who','/help','/rooms','/contacts','/files','/unfinished','/new'].includes(cmd))return arg===''
 if(cmd==='/panel')return arg==='url'
 if(cmd==='/feishu')return arg==='status'
 return false
}

const esc=s=>JSON.stringify(s).replace(/</g,'\\u003c')

export function deckHtml(token,sessionId){
 return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Weekend 派活台</title>
<style>
:root{color-scheme:dark;--bg:#141210;--fg:#f4ece1;--muted:#b7a894;--line:#2f2820;--accent:#f39c12;--red:#f87171;--green:#4ade80}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.65 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
[v-cloak]{display:none}
header.top{display:flex;align-items:baseline;gap:14px;padding:16px 24px;border-bottom:1px solid var(--line);max-width:820px;margin:0 auto}
header.top b{font-size:13px;letter-spacing:.16em;color:var(--accent);font-weight:700}
.meta{color:var(--muted);font-size:12px}
header.top a{color:var(--muted);font-size:12px;margin-left:auto;text-decoration:none;border-bottom:1px solid var(--line)}
header.top a:hover{color:var(--accent);border-color:var(--accent)}
main{max-width:820px;margin:0 auto;padding:26px 24px 80px}
.lead{color:var(--muted);font-size:13.5px;margin:0 0 22px}
.ask input{width:100%;font:inherit;font-size:19px;line-height:1.5;color:var(--fg);background:transparent;border:0;border-bottom:1px solid var(--line);padding:10px 2px 12px;outline:none}
.ask input::placeholder{color:#6d6357}
.ask input:focus{border-color:var(--accent)}
.tiphint{color:#8c8173;font-size:12.5px;margin:8px 0 0}
.line{border-left:2px solid var(--accent);padding:2px 0 2px 16px;margin:20px 0 26px;animation:in .16s ease-out}
@keyframes in{from{opacity:0;transform:translateY(5px)}to{opacity:1;transform:none}}
.line p{margin:0 0 6px}
.you{color:var(--muted);font-size:13px}
.cat{font-size:16px}
.cat code{font-family:ui-monospace,Consolas,monospace;font-size:13px;color:var(--accent);background:#241c12;padding:1px 6px;border-radius:4px;margin-left:6px}
.effect{color:var(--muted);font-size:13.5px;max-width:66ch}
.risk{font-size:12px;color:var(--muted)}.risk[data-risk=destructive]{color:var(--red)}.risk[data-risk=write]{color:var(--accent)}.risk[data-risk=read]{color:var(--green)}
.row{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-top:12px}
button{font:inherit;cursor:pointer}
.go{background:transparent;color:var(--fg);border:1px solid var(--accent);border-radius:6px;padding:7px 14px;font-size:13.5px}
.go:hover{background:rgba(243,156,18,.12)}
.go.alt{border-color:var(--line);color:var(--muted)}
.go.alt:hover{border-color:var(--red);color:var(--red);background:rgba(248,113,113,.08)}
.go:disabled{opacity:.5;cursor:default}
.go.danger{border-color:var(--red);color:var(--red)}
.go.danger:hover{background:rgba(248,113,113,.1)}
.why{color:var(--muted);font-size:12.5px;max-width:44ch}
.miss p{margin:0 0 6px}
.groups{display:grid;grid-template-columns:repeat(2,1fr);gap:24px 22px;margin:6px 0 34px}
@media(min-width:700px){.groups{grid-template-columns:repeat(3,1fr)}}
@media(min-width:1000px){.groups{grid-template-columns:repeat(5,1fr)}}
.group h2{font-size:12px;letter-spacing:.12em;color:var(--fg);margin:0 0 10px;font-weight:600}
.group h2 small{display:block;color:var(--muted);font-size:11.5px;letter-spacing:0;margin-top:3px;font-weight:400}
.item{display:block;width:100%;min-height:38px;text-align:left;background:none;border:0;border-left:1px solid var(--line);padding:5px 0 5px 11px;color:var(--fg);font-size:14px}
.item small{display:block;color:var(--muted);font-size:11.5px;font-family:ui-monospace,Consolas,monospace;margin-top:1px}
.item:hover{border-left-color:var(--accent);background:rgba(243,156,18,.06)}
.item.on{border-left-color:var(--accent);color:var(--accent)}
.item.on small{color:var(--accent)}
.log h2{font-size:12px;letter-spacing:.12em;margin:0 0 12px;color:var(--muted);font-weight:600}
.log article{margin-bottom:16px;border-left:1px solid var(--line);padding-left:12px}
.log article small{color:var(--muted);font-size:11.5px;font-family:ui-monospace,Consolas,monospace}
.log pre{margin:5px 0 0;white-space:pre-wrap;word-break:break-word;font-family:ui-monospace,Consolas,monospace;font-size:12.5px;color:#dcd2c4;line-height:1.6}
.toast{position:fixed;left:50%;bottom:20px;transform:translateX(-50%);background:#241c12;border:1px solid var(--accent);color:var(--fg);padding:8px 16px;border-radius:999px;font-size:13px;max-width:88vw}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
</style></head>
<body>
<div id="deck" v-cloak>
<header class="top"><b>派活台</b><span class="meta">{{state.room}} · {{state.mode}} · 记忆 {{state.memory}} 条{{state.feishu?'':' · 飞书关'}}</span><a :href="state.panelUrl">实时面板 ↗</a></header>
<main>
 <p class="lead">说人话就行。猫把它翻成一条命令，先告诉你会发生什么，你再决定谁来动手。</p>
 <div class="ask"><input ref="box" v-model="q" @input="onInput" @keyup.enter="onEnter" spellcheck="false" autocomplete="off" placeholder="例：昨天那堆废话太多了，压一压"></div>
 <p class="tiphint">回车：能直接干的当场干；需要你按键选的，猫把它填进终端输入行。说不到点上也没事，原话直接丢给猫。</p>

 <div class="line" v-if="pick">
  <p class="you">你说：{{q.trim()}}</p>
  <p class="cat">猫的理解 · <b>{{pick.name}}</b><code>{{pick.cmd}}</code></p>
  <p class="effect">{{pick.effect}}</p>
  <p class="risk" :data-risk="pick.risk">{{riskText(pick.risk)}}</p>
  <div class="row">
   <button class="go" :class="{alt:pick.run}" @click="typeIn">填进终端 ▸</button>
   <button v-if="pick.run" class="go" :class='{danger:pick.risk==="destructive"}' :disabled="busy" @click="run">{{pick.risk==='destructive'?(armed?'真清？再点一次':'现在就干'):'现在就干'}}</button>
   <span v-else class="why">{{pick.why||"这条要在终端里点。"}}</span>
  </div>
 </div>
 <div class="line miss" v-else-if="q.trim()">
  <p class="cat">猫的指令表里没有对得上的动作。</p>
  <p class="effect">别硬套命令，把原话丢给加菲猫更省事：它自己决定查记忆、开任务，还是直接回你。</p>
  <div class="row"><button class="go" @click="say">把这句丢给加菲猫 ▸</button></div>
 </div>

 <section class="groups">
  <div class="group" v-for="g in GROUPS" :key="g.id">
   <h2>{{g.name}}<small>{{g.hint}}</small></h2>
   <button class="item" v-for="a in items(g.id)" :key="a.id" :class="{on:pick&&pick.id===a.id}" @click="choose(a)"><span>{{a.name}}</span><small>{{a.cmd}}</small></button>
  </div>
 </section>

 <section class="log" v-if="log.length">
  <h2>刚发生的</h2>
  <article v-for="l in log" :key="l.id"><small>{{l.at}} · {{l.cmd}}</small><pre>{{l.text}}</pre></article>
 </section>
 <p class="toast" v-if="toast">{{toast}}</p>
</main>
</div>
<script src="/deck/vue.js?token=${encodeURIComponent(token)}"></script>
<script>
const ACTIONS=${esc(DECK_ACTIONS.map(({words,...a})=>a))};
const GROUPS=${esc(DECK_GROUPS)};
const TOKEN=${esc(token)},SESSION=${esc(sessionId)};
const {createApp,ref,onMounted}=Vue;
createApp({
 setup(){
  const q=ref(''),pick=ref(null),busy=ref(false),armed=ref(false),log=ref([]),toast=ref(''),box=ref(null),state=ref({room:'',mode:'',memory:0,feishu:false,panelUrl:'/panel?token='+encodeURIComponent(TOKEN)});
  let timer=null,tid=0;
  const flash=t=>{toast.value=t;clearTimeout(flash.t);flash.t=setTimeout(()=>toast.value='',3000)};
  const post=async(path,body)=>{
   const r=await fetch(path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token:TOKEN,sessionId:SESSION,...body})});
   const j=await r.json().catch(()=>({}));
   if(!r.ok)throw Error(j.error||('请求失败 '+r.status));
   return j;
  };
  async function loadState(){try{const r=await fetch('/deck/state?token='+encodeURIComponent(TOKEN));if(r.ok)state.value=await r.json()}catch{}}
  async function parse(text){
   if(!text.trim()){pick.value=null;armed.value=false;return}
   try{const r=await post('/deck/parse',{text});pick.value=(r.candidates&&r.candidates[0])||null;armed.value=false}
   catch(e){flash('解析失败：'+e.message)}
  }
  function onInput(){clearTimeout(timer);timer=setTimeout(()=>parse(q.value),140)}
  function onEnter(){if(!pick.value)return;if(pick.value.run)run();else typeIn()}
  function choose(a){pick.value={...a};armed.value=false}
  async function typeIn(){
   if(!pick.value)return;
   try{const r=await post('/deck/type',{cmd:pick.value.cmd});flash(r.ok?'已填进终端输入行，回去按回车就干':'终端没接上，去终端里敲吧')}
   catch(e){flash(e.message)}
  }
  async function run(){
   const p=pick.value;if(!p||!p.run||busy.value)return;
   if(p.risk==='destructive'&&!armed.value){armed.value=true;flash('这一下会丢上下文，再点一次确认');return}
   busy.value=true;armed.value=false;
   const started=Date.now();
   try{
    const r=await post('/deck/run',{cmd:p.cmd});
    const out=[r.text||'(没有输出)'].join('\\n');
    log.value.unshift({id:++tid,at:new Date().toLocaleTimeString('zh-CN',{hour12:false}),cmd:p.cmd+'  ·  '+(Date.now()-started)+'ms',text:out});
    if(log.value.length>3)log.value.pop();
   }catch(e){log.value.unshift({id:++tid,at:new Date().toLocaleTimeString('zh-CN',{hour12:false}),cmd:p.cmd,text:'⛔ '+e.message})}
   finally{busy.value=false;loadState()}
  }
  async function say(){
   if(!q.value.trim())return;
   try{await post('/inject',{text:q.value.trim(),kind:'instruction'});flash('猫收到了，去终端看它怎么干');q.value='';pick.value=null}
   catch(e){flash(e.message)}
  }
  const items=id=>ACTIONS.filter(a=>a.group===id);
  const riskText=r=>r==='destructive'?'会丢东西 · 不可撤销':r==='write'?'会改状态 · 可在终端里改回来':'只读 · 不改任何东西';
  onMounted(()=>{
   loadState();setInterval(loadState,5000)
   // 支持把一句话直接带进页面：/deck?q=昨天那堆废话太多了
   const pre=new URLSearchParams(location.search).get('q')
   if(pre){q.value=pre;parse(pre)}
   box.value&&box.value.focus()
  });
  return {q,pick,busy,armed,log,toast,state,box,GROUPS,items,riskText,onInput,onEnter,choose,typeIn,run,say};
 }
}).mount('#deck');
</script>
</body></html>`
}
