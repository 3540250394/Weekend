// 自主网页读取：让 Weekend 自己看文档、README、安装脚本，不再靠用户手把手贴命令。
// 只读 GET，不执行网页 JS；SSRF 白名单（禁内网/环回/链路本地）、体积与超时上限、每次请求审批。
import {createHash} from 'node:crypto'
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
function isPrivateHost(host){
 const h=String(host||'').toLowerCase().replace(/^\[|\]$/g,'').replace(/\.$/,'')
 if(!h)return true
 if(h==='localhost'||h.endsWith('.localhost')||h.endsWith('.local')||h.endsWith('.internal'))return true
 if(/^\d+\.\d+\.\d+\.\d+$/.test(h))return isPrivateV4(h)
 if(h.includes(':')){
  const v=h.replace(/^::ffff:/,'').toLowerCase()
  if(/^\d+\.\d+\.\d+\.\d+$/.test(v))return isPrivateV4(v)
  return v==='::'||v==='::1'||/^f[cd]/.test(v)||/^fe[89ab]/.test(v)||/^ff/.test(v)
 }
 return false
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
async function checkPerm(kind,detail,signal,{permissions={},approve=async()=>{}}={}){
 const p=permissions[kind]??'ask'
 if(p==='allow')return
 if(p==='deny')throw Error('权限拒绝：'+kind)
 const ok=await approve(detail,signal)
 if(ok===false)throw Error('操作未获批准，未执行')
}
export async function fetchWeb({
 url,format='auto',maxChars=MAX_CHARS,signal,approve,permissions={},
 results=null,timeoutMs=TIMEOUT_MS,allowPrivate=false,fetchImpl=globalThis.fetch
}={}){
 signal?.throwIfAborted?.()
 const u=checkFetchUrl(url,allowPrivate)
 const mirror=githubRawMirror(u)
 await checkPerm('web_fetch',`访问网页（只读 GET，限 2 MiB）：${u.href}${mirror?'（经 GitHub API 镜像）':''}`,signal,{permissions,approve})
 signal?.throwIfAborted?.()
 const timer=AbortSignal.timeout(timeoutMs)
 const sig=signal?AbortSignal.any([signal,timer]):timer
 let cur=mirror||u,redirects=0,res
 while(true){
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
