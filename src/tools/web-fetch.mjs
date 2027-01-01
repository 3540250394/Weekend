// 自主网页读取：让 Weekend 自己看文档、README、安装脚本，不再靠用户手把手贴命令。
// 只读 GET，不执行网页 JS；SSRF 白名单（禁内网/环回/链路本地）、体积与超时上限、每次请求审批。
import {createHash} from 'node:crypto'
import {lookup as dnsLookupDefault} from 'node:dns/promises'
const MAX_BYTES=2*1024*1024
const MAX_CHARS=12000
const TIMEOUT_MS=20000
const MAX_REDIRECTS=4
const UA='Weekend/1.0 (+autonomous assistant)'

function isPrivateV4(ip){
 const a=ip.split('.').map(Number)
 if(a.length!==4||a.some(x=>!Number.isInteger(x)||x<0||x>255))return true
 const [x,y]=a
 return x===0||x===10||x===127||x>=224
  ||(x===169&&y===254)||(x===172&&y>=16&&y<=31)||(x===192&&y===168)
  ||(x===100&&y>=64&&y<=127)||(x===198&&(y===18||y===19))
}
// 把 IPv6 文本完整展开为 8 个 16 位整数段（支持 :: 压缩与末尾内嵌 IPv4 点分十进制）。
// 旧实现只 replace('::ffff:') 一次，遇到十六进制写法 ::ffff:7f00:1（127.0.0.1）或 ::ffff:a9fe:a9fe（169.254.169.254）直接放行。
function parseIpv6Groups(input){
 const s=String(input).toLowerCase()
 if(!s.includes(':'))return null
 let parts=s.split('::')
 if(parts.length>2)return null
 const parseHalf=t=>{
  if(!t)return []
  const out=[]
  for(const seg of t.split(':')){
   if(!seg)return null
   if(seg.includes('.')){
    const a=seg.split('.').map(Number)
    if(a.length!==4||a.some(x=>!Number.isInteger(x)||x<0||x>255))return null
    out.push((a[0]<<8)|a[1],(a[2]<<8)|a[3])
   }else{
    if(!/^[0-9a-f]{1,4}$/.test(seg))return null
    out.push(parseInt(seg,16))
   }
  }
  return out
 }
 const left=parseHalf(parts[0]),right=parseHalf(parts[1]??'')
 if(!left||!right)return null
 const groups=parts.length===2?[...left,...new Array(8-left.length-right.length).fill(0),...right]:left
 return groups.length===8?groups:null
}
function isPrivateV6Groups(g){
 if(!g)return true
 // :: / ::1 未指定与环回；ff00::/8 组播；fc00::/7 唯一本地；fe80::/10 链路本地；fec0::/10 站点本地
 if(g.slice(0,7).every(x=>x===0)&&(g[7]===0||g[7]===1))return true
 const b0=g[0]>>8
 if(b0>=0xff||(g[0]&0xfe00)===0xfc00||(g[0]&0xffc0)===0xfe80||(g[0]&0xffc0)===0xfec0)return true
 // IPv4-mapped（前 5 段为 0、第 6 段 ffff）与已废弃 IPv4-compatible（前 6 段为 0）：统一折算成 IPv4 查内网段
 if(g.slice(0,5).every(x=>x===0)&&(g[5]===0xffff||g[5]===0)){
  return isPrivateV4(`${g[6]>>8}.${g[6]&255}.${g[7]>>8}.${g[7]&255}`)
 }
 return false
}
function isPrivateHost(host){
 const h=String(host||'').toLowerCase().replace(/^\[|\]$/g,'').replace(/\.$/,'')
 if(!h)return true
 if(h==='localhost'||h.endsWith('.localhost')||h.endsWith('.local')||h.endsWith('.internal'))return true
 if(/^\d+\.\d+\.\d+\.\d+$/.test(h))return isPrivateV4(h)
 if(h.includes(':'))return isPrivateV6Groups(parseIpv6Groups(h))
 // 防十进制/八进制整数形式的 IPv4（如 2130706433），URL 规范化后通常已是点分，这里再兜一层
 if(/^\d+$/.test(h)){const n=Number(h);if(n>=0&&n<=0xffffffff)return isPrivateV4([(n>>>24)&255,(n>>>16)&255,(n>>>8)&255,n&255].join('.'))}
 return false
}
// DNS 预检：公网域名若解析到内网/环回/链路本地地址（DNS rebinding 或攻击者自建 A 记录），拒绝连接。
// 仅在真实 fetch 或显式注入 lookup 时启用，避免离线 mock fetch 测试被本机 DNS 环境干扰。
async function assertResolvedPublic(u,lookupFn){
 const h=u.hostname.replace(/^\[|\]$/g,'')
 if(/^\d+\.\d+\.\d+\.\d+$/.test(h)||h.includes(':'))return // IP 字面量已在 isPrivateHost 中校验
 let addrs
 try{addrs=await lookupFn(h,{all:true,verbatim:true})}catch(e){throw Error(`域名 DNS 解析失败（已拒绝请求）：${h} · ${e.code||e.message}`)}
 if(!Array.isArray(addrs)||!addrs.length)throw Error('域名无 DNS 解析结果：'+h)
 for(const a of addrs)if(isPrivateHost(a.address))throw Error(`域名解析到内网/保留地址，已按 SSRF 策略拒绝：${h} → ${a.address}`)
}
export function checkFetchUrl(raw,allowPrivate=false){
 if(typeof raw!=='string'||!raw.trim())throw Error('参数不完整：url')
 let u;try{u=new URL(raw.trim())}catch{throw Error('URL 不合法：'+String(raw).slice(0,120))}
 if(!['http:','https:'].includes(u.protocol))throw Error('只支持 http/https：'+u.protocol)
 if(u.username||u.password)throw Error('URL 不得包含凭据')
 if(!allowPrivate&&isPrivateHost(u.hostname))throw Error('拒绝访问内网或本机地址：'+u.hostname)
 return u
}
function decodeEntities(s){
 return String(s)
  .replace(/&#x([0-9a-f]+);/gi,(_,h)=>{try{return String.fromCodePoint(parseInt(h,16))}catch{return ''}})
  .replace(/&#(\d+);/g,(_,d)=>{try{return String.fromCodePoint(Number(d))}catch{return ''}})
  .replace(/&nbsp;/gi,' ').replace(/&amp;/gi,'&').replace(/&lt;/gi,'<').replace(/&gt;/gi,'>')
  .replace(/&quot;/gi,'"').replace(/&#39;|&apos;/gi,"'")
}
export function htmlToText(html){
 const s=String(html||'')
 const title=/<title[^>]*>([\s\S]*?)<\/title>/i.exec(s)?.[1]||''
 const body=s.replace(/<!--[\s\S]*?-->/g,'')
  .replace(/<(script|style|noscript|svg|head)[^>]*>[\s\S]*?<\/\1>/gi,' ')
  .replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|tr|pre|blockquote|section|article)>/gi,'\n')
  .replace(/<[^>]+>/g,' ')
 return {
  title:decodeEntities(title).replace(/\s+/g,' ').trim().slice(0,300),
  text:decodeEntities(body).replace(/[ \t]+/g,' ').split('\n').map(l=>l.trim()).filter(Boolean).join('\n').replace(/\n{3,}/g,'\n\n').trim()
 }
}
async function readBody(res){
 const bytes=[]
 let size=0
 for await(const chunk of res.body||[]){
  size+=chunk.length
  if(size>MAX_BYTES)throw Error('网页超过 2 MiB 上限，已中止读取')
  bytes.push(chunk)
 }
 return Buffer.concat(bytes)
}
// raw.githubusercontent.com 常被代理/网络拦截；同一份文件可通过 GitHub Contents API 等价只读获取。
// 工具层自动镜像，不让模型一遍遍换 URL 撞墙烧时间。
export function githubRawMirror(u){
 try{
  if(u.hostname!=='raw.githubusercontent.com')return null
  const m=/^\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/.exec(u.pathname)
  if(!m)return null
  const [,owner,repo,ref,...rest]=m
  const file=rest.join('/')
  if(!/^[A-Za-z0-9_.-]+$/.test(owner)||!/^[A-Za-z0-9_.-]+$/.test(repo)||!/^[A-Za-z0-9_./-]+$/.test(file))return null
  const api=new URL(`https://api.github.com/repos/${owner}/${repo}/contents/${file}`)
  api.searchParams.set('ref',ref)
  return api
 }catch{return null}
}
async function checkPerm(kind,detail,signal,{permissions={},approve=async()=>false}={}){
 const p=permissions[kind]??'ask'
 if(p==='allow')return
 if(p==='deny')throw Error('权限拒绝：'+kind)
 const ok=await approve(detail,signal)
 if(ok!==true){const err=Error('操作未获批准，未执行');err.code='DENIED';throw err}
}
export async function fetchWeb({
 url,format='auto',maxChars=MAX_CHARS,signal,approve,permissions={},
 results=null,timeoutMs=TIMEOUT_MS,allowPrivate=false,fetchImpl=globalThis.fetch,dnsLookup
}={}){
 signal?.throwIfAborted?.()
 const u=checkFetchUrl(url,allowPrivate)
 const mirror=githubRawMirror(u)
 await checkPerm('web_fetch',`访问网页（只读 GET，限 2 MiB）：${u.href}${mirror?'（经 GitHub API 镜像）':''}`,signal,{permissions,approve})
 signal?.throwIfAborted?.()
 // DNS rebinding 防护：真实网络抓取（或测试显式传入 dnsLookup）时逐跳校验域名解析结果
 const lookupFn=dnsLookup||(fetchImpl===globalThis.fetch?dnsLookupDefault:null)
 const timer=AbortSignal.timeout(timeoutMs)
 const sig=signal?AbortSignal.any([signal,timer]):timer
 let cur=mirror||u,redirects=0,res
 while(true){
  if(lookupFn&&!allowPrivate)await assertResolvedPublic(cur,lookupFn)
  res=await fetchImpl(cur,{method:'GET',redirect:'manual',signal:sig,headers:{'user-agent':UA,'accept':'text/html,text/plain,application/json,*/*'}})
  if(![301,302,303,307,308].includes(res.status))break
  if(++redirects>MAX_REDIRECTS)throw Error('重定向次数过多')
  const loc=res.headers.get('location');if(!loc)throw Error('重定向缺少 Location')
  cur=checkFetchUrl(new URL(loc,cur).href,allowPrivate)
 }
 const buf=await readBody(res)
 let ct=String(res.headers.get('content-type')||'').toLowerCase()
 let raw=buf.toString('utf8')
 if(mirror&&res.ok){
  try{
   const j=JSON.parse(raw)
   if(j&&j.encoding==='base64'&&typeof j.content==='string'){
    raw=Buffer.from(j.content.replace(/\s+/g,''),'base64').toString('utf8')
    ct='text/plain; charset=utf-8'
   }
  }catch{}
 }
 const isJson=format==='json'||/\bjson\b/.test(ct)||raw.trimStart().startsWith('{')||raw.trimStart().startsWith('[')
 const isHtml=format==='html'||/\bhtml\b/.test(ct)||/<(html|body|title|div|p|pre)\b/i.test(raw.slice(0,2000))
 let title='',text=raw
 if(isHtml&&format!=='raw'){const parsed=htmlToText(raw);title=parsed.title;text=parsed.text}
 else if(isJson&&format!=='raw'){try{text=JSON.stringify(JSON.parse(raw),null,1)}catch{}}
 const lim=Number.isSafeInteger(maxChars)&&maxChars>0?Math.min(maxChars,MAX_CHARS*4):MAX_CHARS
 const truncated=text.length>lim
 let ref=null
 if(truncated&&results&&typeof results.put==='function'){
  const id='web@'+createHash('sha1').update(u.href).digest('hex').slice(0,8)
  results.put(id,0,text)
  ref=id
 }
 return {
  url:u.href,...(mirror?{mirror:cur.href}:{}),status:res.status,content_type:ct||'unknown',title,
  bytes:buf.length,chars:text.length,truncated,
  ...(ref?{ref,note:`正文过长，已存 ${ref}；用 read_result 分页读取完整内容`}:{}),
  text:truncated?text.slice(0,lim):text
 }
}
