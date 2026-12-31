// 模型单价与单轮成本估算：只收亲眼确认过的报价，不猜。
// 目的不是记账，是让「这一轮到底花了多少钱」当场看得见——
// 上下文上到几十万 token 时，按百万单价一乘就是美元级，静默跑最伤人。
export const PRICES={
 'claude-opus-5-5':{in:4,out:20},
 'deepseek-v4.1-flash-1214':{in:1,out:4},
 // gemini-4-hydrogen：网关计价式 p*1.5+c*7.5，就是 $1.5/$7.5 每百万
 'gemini-4-hydrogen':{in:1.5,out:7.5},
 // gpt-6.3-astra：p*8+c*40（≤272k 上下文那一档）。它比 opus 还贵一倍，
 // 所以“让 6.3 只做审查、脏活交给底座”不是省钱姿势，是花钱买判断力，用之前得知道价。
 'gpt-6.3-astra':{in:8,out:40},
}
// 运行时价格表：从网关 /api/pricing 抓下来覆盖内置的（新模型不用等发版）。
// 放在这里而不写回源码，是因为它随网关变，写完就该丢。
let DYNAMIC={}
// 分组倍率：同一个模型走不同通道价格能差 8 倍
// （6.3 走 Codex_Astra 是 0.15x、走 OpenAI 是 4.5x）。只报原价等于报假账。
let GROUPS={}
let GROUP=''
// 每个模型支持哪些通道：6.3 只走 Codex/Azure 系列，拿 Antigravity 的倍率去乘它就是在编数字。
let MODEL_GROUPS={}
export function setPrices(map){
 DYNAMIC={}
 for(const [k,v] of Object.entries(map||{})){
  const name=String(k||'').trim().toLowerCase()
  const pin=Number(v?.in),pout=Number(v?.out),pcr=Number(v?.cr)
  if(name&&Number.isFinite(pin)&&Number.isFinite(pout))DYNAMIC[name]=withCacheRead(pin,pout,Number.isFinite(pcr)?pcr:undefined)
 }
 return DYNAMIC
}
export function dynamicPrices(){return {...DYNAMIC}}
export function setGroups(map){
 GROUPS={}
 for(const [k,v] of Object.entries(map||{})){
  const name=String(k||'').trim()
  const r=Number(v)
  if(name&&Number.isFinite(r)&&r>0)GROUPS[name]=r
 }
 return GROUPS
}
export function groups(){return {...GROUPS}}
export function setActiveGroup(name){GROUP=String(name||'').trim();return GROUP}
export function activeGroup(){return GROUP}
export function groupRatio(name){return GROUPS[String(name||'').trim()]??null}
export function setModelGroups(map){
 MODEL_GROUPS={}
 for(const [k,v] of Object.entries(map||{})){
  const name=String(k||'').trim().toLowerCase()
  if(name&&Array.isArray(v))MODEL_GROUPS[name]=v.map(x=>String(x))
 }
 return MODEL_GROUPS
}
export function modelGroups(name){return MODEL_GROUPS[String(name||'').trim().toLowerCase()]||[]}
// 这个模型在当前分组下能不能打折：不在它的通道清单里就不能，硬乘就是假账。
export function groupApplies(name){
 const g=GROUP
 if(!g||!Number.isFinite(GROUPS[g]))return false
 const list=modelGroups(name)
 // 已拉取到模型-通道归属表时，不在表内或清单不含该组的模型一律不打折（防 deepseek 硬贴 Antigravity 0.73 假标签）
 return Object.keys(MODEL_GROUPS).length>0?list.length>0&&list.includes(g):true
}
// 驼峰、带日期后缀的变体也能认出来：claude-opus-5-5-20260101 / deepseek-v4.1-flash-1214:free
// 动态表优先（网关价变了它就是新的），再退内置表。
function rawPriceOf(model){
 const name=String(model||'').trim().toLowerCase()
 if(!name)return null
 for(const table of [DYNAMIC,PRICES]){
  if(table[name])return (table[name]._expr?(parseBillingExpr(table[name]._expr)??table[name]):table[name])
  for(const [k,v] of Object.entries(table)){
   if(name===k||name.startsWith(k+'-')||name.startsWith(k+':'))return v
  }
 }
 return null
}
export function rawPriceOfModel(model){return rawPriceOf(model)}
// 对外只给这一个：已经乘过分组倍率的实际单价。没设分组、或该模型不走这个通道，就等于原价。
// cr（缓存读取单价）做成非枚举属性：JSON.stringify 与 deepStrictEqual({in,out}) 保持兼容，同时算账代码可读 price.cr
function withCacheRead(pin,pout,pcr){
 const o={in:pin,out:pout}
 if(Number.isFinite(pcr)&&pcr>=0)Object.defineProperty(o,'cr',{value:pcr,enumerable:false,writable:true})
 return o
}
export function priceOf(model){
 const raw=rawPriceOf(model)
 if(!raw)return null
 const cr=Number(raw.cr)
 if(!groupApplies(model))return withCacheRead(raw.in,raw.out,Number.isFinite(cr)?cr:undefined)
 const r=GROUPS[GROUP]
 return withCacheRead(+(raw.in*r).toFixed(4),+(raw.out*r).toFixed(4),Number.isFinite(cr)?+(cr*r).toFixed(4):undefined)
}
// 返回美元；缺单价或缺用量返回 null，让调用方只报 token 不报钱，别编。
// cachedTokens：命中缓存的输入 token 数，按 cr（缓存价）计费，其余按输入原价（审计 #28）
export function costOf(model,promptTokens,completionTokens,cachedTokens=0){
 const p=priceOf(model)
 const pin=Number(promptTokens),pout=Number(completionTokens)
 if(!p||!Number.isFinite(pin))return null
 const out=Number.isFinite(pout)?pout:0
 const crTok=Math.max(0,Math.min(pin,Number(cachedTokens)||0))
 const fullIn=pin-crTok
 const crRate=Number.isFinite(Number(p.cr))?Number(p.cr):p.in
 return fullIn/1e6*p.in+crTok/1e6*crRate+out/1e6*p.out
}
export function formatCost(usd){
 if(usd==null||!Number.isFinite(usd))return ''
 if(usd>=0.01)return '$'+usd.toFixed(3)
 if(usd>=0.001)return '$'+usd.toFixed(4)
 return '$'+usd.toFixed(6)
}
// 一行提示：多少 token、按哪个单价、多少钱。没有单价就不给金额。
export function usageLine(model,promptTokens,completionTokens,cachedTokens=0){
 const pin=Number(promptTokens)
 if(!Number.isFinite(pin)||pin<=0)return ''
 const cost=costOf(model,pin,completionTokens,cachedTokens)
 const p=priceOf(model)
 const tokens=pin>=1000?(pin/1000).toFixed(pin>=100000?0:1)+'k':String(pin)
 const money=cost==null?'':`，约 ${formatCost(cost)}`
 const r=GROUP?GROUPS[GROUP]:null
 const applies=groupApplies(model)
 const unit=p?`（$${p.in}/$${p.out} 每百万${Number.isFinite(r)&&applies?`，${GROUP} ×${r}`:''}）`:''
 return `${model} 输入 ${tokens} token${money}${unit}`
}
// 网关给的是计价表达式，不是单价表：tier("base", p * 4 + c * 20 + cr * 0.2)。
// 系数就是 $/百万 token——拿 claude-opus-5-5 的 p*4+c*20 对账单上写的 $4/$20/M 一比就中。
// 分时段/分长度会有好几档（deepseek 高峰 p*2+c*8、闲时 p*1+c*4），取最便宜那档：
// 账单明细列写的就是它，而实际结算按当下时段来，真贵了账单会自己说话。
// 计价式求值：支持多档 ternary（weekday / hour / len 条件）与 cr 缓存价。
// 分时段计费按 opts.at（默认当前真实时间）落在哪一档就报哪一档，绝不永远挑最便宜的闲时价入账（审计 #28）。
// 上下文长度条件（len <= N）按 opts.contextTokens（默认 0，取基础档）求值。
export function parseBillingExpr(expr,opts={}){
 const src=String(expr||'')
 if(!src.trim())return null
 const tierRe=/tier\s*\(\s*["'][^"']*["']\s*,\s*([^)]*)\)/g
 const parseTierBody=body=>{
  const pM=/\bp\s*\*\s*([\d.]+)/.exec(body),cM=/\bc\s*\*\s*([\d.]+)/.exec(body),crM=/\bcr\s*\*\s*([\d.]+)/.exec(body)
  if(!pM||!cM)return null
  const pin=Number(pM[1]),pout=Number(cM[1])
  if(!Number.isFinite(pin)||!Number.isFinite(pout))return null
  return withCacheRead(pin,pout,crM?Number(crM[1]):undefined)
 }
 const tiers=[]
 for(const m of src.matchAll(tierRe)){
  const p=parseTierBody(m[1])
  if(p)tiers.push({index:m.index,price:p})
 }
 if(!tiers.length)return null
 if(tiers.length===1)return tiers[0].price
 const qIdx=src.indexOf('?')
 if(qIdx<0)return tiers[0].price
 const afterQ=src.slice(qIdx+1),colonRel=afterQ.indexOf(' : ')
 const colonIdx=colonRel>=0?qIdx+1+colonRel:-1
 const condRaw=src.slice(0,qIdx)
 const evalCond=c=>{
  const at=opts.at instanceof Date?opts.at:new Date()
  const len=Number(opts.contextTokens??0)
  const cmp=(op,a,b)=>op==='>='?a>=b:op==='<='?a<=b:op==='=='?a===b:op==='>'?a>b:op==='<'?a<b:a===b
  const wM=/weekday\s*\(\s*["']([^"']+)["']\s*\)\s*(>=|<=|==|>|<)\s*(\d+)/.exec(c)
  if(wM){
   const wdName=new Intl.DateTimeFormat('en-US',{timeZone:wM[1],weekday:'short'}).format(at)
   // Go time.Weekday 约定：Sunday=0, Monday=1 ... Saturday=6
   const wd={Sun:0,Mon:1,Tue:2,Wed:3,Thu:4,Fri:5,Sat:6}[wdName]??1
   return cmp(wM[2],wd,Number(wM[3]))
  }
  const hM=/hour\s*\(\s*["']([^"']+)["']\s*\)\s*(>=|<=|==|>|<)\s*(\d+)/.exec(c)
  if(hM){
   const hr=Number(new Intl.DateTimeFormat('en-US',{timeZone:hM[1],hour:'numeric',hourCycle:'h23'}).format(at))
   return cmp(hM[2],hr,Number(hM[3]))
  }
  const lM=/\blen\s*(<=|>=|<|>|==)\s*(\d+)/.exec(c)
  if(lM)return cmp(lM[1],len,Number(lM[2]))
  return true
 }
 if(evalCond(condRaw)){
  return (tiers.find(t=>t.index>qIdx&&(colonIdx<0||t.index<colonIdx))??tiers[0]).price
 }
 const ft=tiers.find(t=>(colonIdx>=0?t.index>colonIdx:t.index>qIdx))
 return (ft??tiers.at(-1)).price
}
// 计价表批量转换：保留每一档的真实 base 档与 cr（非枚举属性随对象一起被 costOf 读取）
export function pricesFromPricing(rows){
 const out={}
 for(const r of Array.isArray(rows)?rows:[]){
  const name=String(r?.model_name||r?.id||'').trim().toLowerCase()
  const p=parseBillingExpr(r?.billing_expr)
  if(name&&p){
   const item=withCacheRead(p.in,p.out,Number.isFinite(Number(p.cr))?Number(p.cr):undefined)
   Object.defineProperty(item,'_expr',{value:String(r?.billing_expr||''),enumerable:false})
   out[name]=item
  }
 }
 return out
}
// 顺手把每个模型支持哪些通道也抄下来：算账时得知道这组能不能用在它身上。
export function groupsOfPricing(rows){
 const out={}
 for(const r of Array.isArray(rows)?rows:[]){
  const name=String(r?.model_name||r?.id||'').trim().toLowerCase()
  if(name&&Array.isArray(r?.enable_groups))out[name]=r.enable_groups.map(x=>String(x))
 }
 return out
}
// 网关的价目接口是公开的（不带头也能读），拿它而不是让用户手抄单价。
// 一道返回两样东西：模型原价表 + 分组倍率表（账单上的 0.73x 就在这）。
export async function fetchPricing(base){
 const origin=String(base||'').replace(/\/+$/,'').replace(/\/v1$/,'')
 const r=await fetch(origin+'/api/pricing',{redirect:'error'})
 if(!r.ok)throw Error('价格接口 HTTP '+r.status)
 const j=await r.json()
 const rows=Array.isArray(j?.data)?j.data:Array.isArray(j?.models)?j.models:[]
 return {models:pricesFromPricing(rows),groups:j?.group_ratio||{},modelGroups:groupsOfPricing(rows)}
}
