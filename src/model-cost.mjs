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
  const pin=Number(v?.in),pout=Number(v?.out)
  if(name&&Number.isFinite(pin)&&Number.isFinite(pout))DYNAMIC[name]={in:pin,out:pout}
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
 return !list.length||list.includes(g)
}
// 驼峰、带日期后缀的变体也能认出来：claude-opus-5-5-20260101 / deepseek-v4.1-flash-1214:free
// 动态表优先（网关价变了它就是新的），再退内置表。
function rawPriceOf(model){
 const name=String(model||'').trim().toLowerCase()
 if(!name)return null
 for(const table of [DYNAMIC,PRICES]){
  if(table[name])return table[name]
  for(const [k,v] of Object.entries(table)){
   if(name===k||name.startsWith(k+'-')||name.startsWith(k+':'))return v
  }
 }
 return null
}
export function rawPriceOfModel(model){return rawPriceOf(model)}
// 对外只给这一个：已经乘过分组倍率的实际单价。没设分组、或该模型不走这个通道，就等于原价。
export function priceOf(model){
 const raw=rawPriceOf(model)
 if(!raw)return null
 if(!groupApplies(model))return raw
 const r=GROUPS[GROUP]
 return {in:+(raw.in*r).toFixed(4),out:+(raw.out*r).toFixed(4)}
}
// 返回美元；缺单价或缺用量返回 null，让调用方只报 token 不报钱，别编。
export function costOf(model,promptTokens,completionTokens){
 const p=priceOf(model)
 const pin=Number(promptTokens),pout=Number(completionTokens)
 if(!p||!Number.isFinite(pin))return null
 const out=Number.isFinite(pout)?pout:0
 return pin/1e6*p.in+out/1e6*p.out
}
export function formatCost(usd){
 if(usd==null||!Number.isFinite(usd))return ''
 if(usd>=0.01)return '$'+usd.toFixed(3)
 if(usd>=0.001)return '$'+usd.toFixed(4)
 return '$'+usd.toFixed(6)
}
// 一行提示：多少 token、按哪个单价、多少钱。没有单价就不给金额。
export function usageLine(model,promptTokens,completionTokens){
 const pin=Number(promptTokens)
 if(!Number.isFinite(pin)||pin<=0)return ''
 const cost=costOf(model,pin,completionTokens)
 const p=priceOf(model)
 const tokens=pin>=1000?(pin/1000).toFixed(pin>=100000?0:1)+'k':String(pin)
 const money=cost==null?'':`，约 ${formatCost(cost)}`
 const r=GROUP?GROUPS[GROUP]:null
 const unit=p?`（$${p.in}/$${p.out} 每百万${Number.isFinite(r)?`，${GROUP} ×${r}`:''}）`:''
 return `${model} 输入 ${tokens} token${money}${unit}`
}
// 网关给的是计价表达式，不是单价表：tier("base", p * 4 + c * 20 + cr * 0.2)。
// 系数就是 $/百万 token——拿 claude-opus-5-5 的 p*4+c*20 对账单上写的 $4/$20/M 一比就中。
// 分时段/分长度会有好几档（deepseek 高峰 p*2+c*8、闲时 p*1+c*4），取最便宜那档：
// 账单明细列写的就是它，而实际结算按当下时段来，真贵了账单会自己说话。
export function parseBillingExpr(expr){
 const re=/p\s*\*\s*([\d.]+)\s*\+\s*c\s*\*\s*([\d.]+)/g
 let best=null,m
 while((m=re.exec(String(expr||'')))){
  const pin=Number(m[1]),pout=Number(m[2])
  if(!Number.isFinite(pin)||!Number.isFinite(pout))continue
  if(!best||pin<best.in||(pin===best.in&&pout<best.out))best={in:pin,out:pout}
 }
 return best
}
// 分时段/分档的式子（deepseek 闲时便宜、超长上下文更贵）取第一个档，
// 记的是偏保守的那一档：宁可见到略高，也不假装便宜。
export function pricesFromPricing(rows){
 const out={}
 for(const r of Array.isArray(rows)?rows:[]){
  const name=String(r?.model_name||r?.id||'').trim().toLowerCase()
  const p=parseBillingExpr(r?.billing_expr)
  if(name&&p)out[name]=p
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
