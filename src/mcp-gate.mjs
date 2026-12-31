// MCP 按需调取：上百个 MCP 工具的完整 schema 一轮就是十几万 token，
// 而这些工具一轮里大概率一个都用不上。默认只发三个门户工具，
// 模型想看清单用 mcp_list、想看参数用 mcp_help、真要调用用 mcp_call，
// 每个工具的 schema 只在被查的那一刻花一次钱。
// WK_MCP_LAZY=0 可退回「全量直发」的老行为。

export const GATE_TOOL_NAMES=new Set(['mcp_list','mcp_help','mcp_call'])

// 三个门户工具本身必须极短：它们的描述每轮都要发，写长了就是新包袱。
export const GATE_SPECS=[
 {type:'function',function:{name:'mcp_list',description:'列出按需加载的 MCP 工具（名字 + 一句说明）。无参=按服务器分组总览，带 query=按关键词找，带 server=只看某个服务器',parameters:{type:'object',properties:{query:{type:'string',description:'关键词，可留空'},server:{type:'string',description:'服务器名，可留空'}}}}},
 {type:'function',function:{name:'mcp_help',description:'查某个 MCP 工具的完整参数说明（不知道参数怎么填时先查它）',parameters:{type:'object',required:['name'],properties:{name:{type:'string',description:'工具名，短名或全名都行'}}}}},
 {type:'function',function:{name:'mcp_call',description:'调用一个 MCP 工具：name 给短名或全名 mcp__服务器__工具，arguments 按 mcp_help 查到的参数填',parameters:{type:'object',required:['name'],properties:{name:{type:'string'},arguments:{type:'object',description:'工具参数对象'}}}}},
]

const fullNameOf=spec=>spec?.function?.name||spec?.name||''
export const mcpShort=name=>String(name||'').replace(/^mcp__/,'')
export function mcpServerOf(name){
 const short=mcpShort(name)
 const i=short.indexOf('__')
 return i<0?'其他':short.slice(0,i)
}

// 少于这个数就不值得加一层门户：直发更省心，多一层只是多一次调用。
export const GATE_MIN_TOOLS=7

export function shouldGateMcp(specs=[],env=process.env){
 if(!Array.isArray(specs)||specs.length<GATE_MIN_TOOLS)return false
 return String(env?.WK_MCP_LAZY??'1')!=='0'
}

// 一行索引进 system：告诉模型「有这些东西，但没全塞给你，去哪儿拿」。
export function summaryLine(specs=[]){
 const byServer=new Map()
 for(const s of specs){const k=mcpServerOf(fullNameOf(s));byServer.set(k,(byServer.get(k)||0)+1)}
 return [...byServer.entries()].map(([k,n])=>`${k} ${n}`).join(' · ')
}

export function indexLine(specs=[],{gated=false}={}){
 if(!gated)return ''
 return '\n【MCP 工具（按需调取）】'+summaryLine(specs)+'，共 '+specs.length+' 个。没全塞进上下文：先 mcp_list 查名字（可带关键词），要参数细节 mcp_help <名字>，真调用 mcp_call {name,arguments}。'
}

const oneLine=(spec,max=64)=>{
 const raw=String(spec?.function?.description||spec?.description||'').replace(/\s+/g,' ').trim()
 if(!raw)return ''
 return raw.length>max?raw.slice(0,max)+'…':raw
}

export function listText(specs=[],{query='',server=''}={}){
 const q=String(query||'').trim().toLowerCase()
 const srv=String(server||'').trim().toLowerCase()
 const hit=t=>{
  const full=fullNameOf(t),short=mcpShort(full)
  if(srv&&mcpServerOf(full).toLowerCase()!==srv)return false
  if(!q)return true
  return short.toLowerCase().includes(q)||full.toLowerCase().includes(q)||String(t?.function?.description||'').toLowerCase().includes(q)
 }
 const list=specs.filter(hit)
 if(!list.length)return srv||q?`没有匹配的 MCP 工具（query=${query||'-'} server=${server||'-'}）。试试不带条件跑一次 mcp_list 看总览。`:'当前没有连上任何 MCP 工具。'
 // 带条件：逐条给名字 + 一句说明，方便直接挑
 if(q||srv){
  const rows=list.map(t=>`${fullNameOf(t)}  ${oneLine(t)}`)
  return `匹配 ${list.length} 个（先 mcp_help 看参数，再 mcp_call 调用）：\n`+rows.join('\n')
 }
 // 不带条件：按服务器分组，只给名字，省字数
 const byServer=new Map()
 for(const t of list){const k=mcpServerOf(fullNameOf(t));if(!byServer.has(k))byServer.set(k,[]);byServer.get(k).push(mcpShort(fullNameOf(t)).replace(k+'__',''))}
 const lines=[`共 ${list.length} 个 MCP 工具（mcp_list 加关键词可缩小范围）：`]
 for(const [k,names] of byServer) lines.push(`\n[${k}] ${names.length} 个：`+names.join(' · '))
 return lines.join('')
}

// 全名、server__tool、只写最后一段，三种写法都能对上；同一个短名撞车时不瞎猜，列候选让它写全名。
export function resolveMcpName(name,specs=[]){
 const raw=String(name||'').trim()
 if(!raw)return {error:'没给工具名，先用 mcp_list 看有哪些'}
 const all=specs.map(fullNameOf).filter(Boolean)
 const exact=all.find(n=>n===raw)
 if(exact)return {name:exact}
 const short=raw.replace(/^mcp__/,'')
 const byShort=all.filter(n=>mcpShort(n)===short)
 if(byShort.length===1)return {name:byShort[0]}
 if(byShort.length>1)return {error:`${raw} 在多个服务器上都有，请写全名：`+byShort.join(' / ')}
 // 只写末段（tool_3）也算数：真货的工具名前面都挂着 mcp__服务器__，没人愿意每回敲全名
 const byTail=all.filter(n=>mcpShort(n).split('__').pop()===short)
 if(byTail.length===1)return {name:byTail[0]}
 if(byTail.length>1)return {error:`短名 ${raw} 在多个服务器上都有，请写全名：`+byTail.join(' / ')}
 // 裸服务器名（如只写 filesystem）绝不自动挑该服务器唯一工具执行：那等于把「服务器名」升级成写文件调用。
 // 即使该服务器下只有一个工具，也明确报错并列出候选工具名让模型写全。
 const byPrefix=all.filter(n=>mcpShort(n).startsWith(short+'__'))
 if(byPrefix.length===1)return {error:`「${raw}」看起来是服务器名而非工具名；该服务器下的工具是 ${mcpShort(byPrefix[0])}，请明确写工具全名再调用`}
 if(byPrefix.length>1)return {error:`${raw} 是服务器名（或前缀），匹配到 ${byPrefix.length} 个工具，请写全名：`+byPrefix.slice(0,12).join(' / ')}
 return {error:`没有叫 ${raw} 的 MCP 工具，先 mcp_list 查一下名字`}
}

export function helpText(name,specs=[],{max=4000}={}){
 const r=resolveMcpName(name,specs)
 if(r.error)return r.error
 const spec=specs.find(t=>fullNameOf(t)===r.name)
 if(!spec)return `没有叫 ${name} 的 MCP 工具`
 const body=JSON.stringify(spec.function||spec)
 // 单个 schema 也可能几千字符，截断只是兜底；正常长度全给，别让模型靠猜参数。
 return (body.length>max?body.slice(0,max)+'…（schema 过长已截断）':body)
}

// 执行门户：返回字符串直接回给模型；不是门户名返回 null，交给后面的常规分发。
// 权限钩子：当调用方传入 permissions 或 approve 时，mcp_call 按 permissions.mcp（默认 ask）做审批，fail-closed；
// signal 一路透传到 mcp.call，保证 /stop 能中断挂死的 MCP 调用。
export async function runGate({name,args={},mcp=null,specs=[],permissions=null,approve=null,signal=null}={}){
 if(!GATE_TOOL_NAMES.has(name))return null
 if(!mcp||typeof mcp.call!=='function')return 'MCP 未连接，这次调不了；改用本地工具或告诉用户 MCP 没起来'
 if(name==='mcp_list')return listText(specs,{query:args.query,server:args.server})
 if(name==='mcp_help')return helpText(args.name,specs)
 const r=resolveMcpName(args.name,specs)
 if(r.error)return r.error
 const payload=args.arguments&&typeof args.arguments==='object'?args.arguments:{}
 try{
  if(permissions!==null||typeof approve==='function'){
   const permObj=typeof permissions==='function'?permissions():permissions||{}
   const p=permObj.mcp??'ask'
   if(p==='deny')throw Error('权限拒绝：mcp（MCP 工具调用已被禁用）')
   if(p==='ask'){
    if(typeof approve!=='function')throw Error('操作未获批准，未执行（缺少审批回调）')
    const ok=await approve(`调用 MCP 工具 ${r.name}，参数：${JSON.stringify(payload).slice(0,300)}`,signal)
    if(ok!==true)return '工具失败：操作未获批准，未执行'
   }
  }
  signal?.throwIfAborted?.()
  const out=await mcp.call(r.name,payload,signal)
  return typeof out==='string'?out:JSON.stringify(out)
 }catch(e){
  if(signal?.aborted)throw e
  return `工具失败：${e?.message||e}`
 }
}
