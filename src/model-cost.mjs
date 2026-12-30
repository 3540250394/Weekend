// 模型单价与单轮成本估算：只收亲眼确认过的报价，不猜。
// 目的不是记账，是让「这一轮到底花了多少钱」当场看得见——
// 上下文上到几十万 token 时，按百万单价一乘就是美元级，静默跑最伤人。
export const PRICES={
 'claude-opus-5-5':{in:4,out:20},
 'deepseek-v4.1-flash-1214':{in:1,out:4},
}
// 驼峰、带日期后缀的变体也能认出来：claude-opus-5-5-20260101 / deepseek-v4.1-flash-1214:free
export function priceOf(model){
 const name=String(model||'').trim().toLowerCase()
 if(!name)return null
 if(PRICES[name])return PRICES[name]
 for(const [k,v] of Object.entries(PRICES)){
  if(name===k||name.startsWith(k+'-')||name.startsWith(k+':'))return v
 }
 return null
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
 const unit=p?`（$${p.in}/$${p.out} 每百万）`:''
 return `${model} 输入 ${tokens} token${money}${unit}`
}
