// 自主能力回归：web_fetch 抓网页 + exec_command 自主执行，不再撞 NEED_HARNESS 死墙。
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {readFileSync} from 'node:fs'
import {checkFetchUrl,htmlToText,fetchWeb} from '../src/tools/web-fetch.mjs'
import {createCodexTools,CODEX_TOOL_NAMES,CODEX_NATIVE_TOOLS,CODEX_CONCURRENCY_SAFE} from '../src/tools/codex-tools.mjs'
import {TOOL_SPECS} from '../src/tools/local-tools.mjs'
import {NATIVE_TOOLS} from '../src/llm/model-provider.mjs'

test('A1 web_fetch URL 安全：禁非 http(s)、凭据、内网与环回',()=>{
 for(const bad of ['file:///C:/x','ftp://example.com','http://user:pw@example.com','http://localhost/a',
  'http://127.0.0.1/a','http://10.1.2.3/a','http://192.168.1.1/a','http://172.16.0.1/a',
  'http://169.254.169.254/latest/meta-data','http://[::1]/a','http://foo.local/a','']){
  assert.throws(()=>checkFetchUrl(bad),undefined,bad)
 }
 assert.equal(checkFetchUrl('https://github.com/bndrwe/bob').hostname,'github.com')
 assert.equal(checkFetchUrl('https://raw.githubusercontent.com/bndrwe/bob/main/tools/install.ps1').hostname,'raw.githubusercontent.com')
})

test('A2 htmlToText 抽标题与正文，剥脚本与实体',()=>{
 const r=htmlToText('<html><head><title>Bob &amp; Co</title><style>body{color:red}</style></head><body><script>evil()</script><h1>Install Bob</h1><p>Run <code>bob spec</code> &lt;ok&gt;</p></body></html>')
 assert.equal(r.title,'Bob & Co')
 assert.match(r.text,/Install Bob/)
 assert.match(r.text,/Run bob spec <ok>/)
 assert.doesNotMatch(r.text,/evil\(\)|color:red/)
})

test('A3 fetchWeb 真实 HTTP 抓取：HTML / JSON / 审批拒绝 / 权限拒绝',async t=>{
 const server=createServer((req,res)=>{
  if(req.url==='/page'){res.writeHead(200,{'content-type':'text/html; charset=utf-8'});res.end('<html><head><title>Bob Docs</title></head><body><p>Install with install.ps1</p><script>hidden()</script></body></html>')}
  else if(req.url==='/api'){res.writeHead(200,{'content-type':'application/json'});res.end('{"name":"bob","ok":true}')}
  else if(req.url==='/big'){res.writeHead(200,{'content-type':'text/plain'});res.end('喵'.repeat(500))}
  else {res.writeHead(404);res.end('not found')}
 })
 await new Promise(r=>server.listen(0,'127.0.0.1',r))
 t.after(()=>server.close())
 const base=`http://127.0.0.1:${server.address().port}`
 const common={allowPrivate:true,permissions:{web_fetch:'ask'}}

 let approved=0
 const html=await fetchWeb({url:base+'/page',...common,approve:async()=>{approved++;return true}})
 assert.equal(approved,1)
 assert.equal(html.status,200);assert.equal(html.title,'Bob Docs')
 assert.match(html.text,/Install with install\.ps1/)
 assert.doesNotMatch(html.text,/hidden\(\)/)

 const json=await fetchWeb({url:base+'/api',...common,approve:async()=>true})
 assert.match(json.text,/"name": "bob"/)

 await assert.rejects(fetchWeb({url:base+'/page',...common,approve:async()=>false}),/未获批准/)
 await assert.rejects(fetchWeb({url:base+'/page',allowPrivate:true,permissions:{web_fetch:'deny'},approve:async()=>true}),/权限拒绝/)
 const missing=await fetchWeb({url:base+'/missing',...common,approve:async()=>true})
 assert.equal(missing.status,404)
})

test('A4 fetchWeb 超长正文存引用，可用 read_result 分页',async t=>{
 const server=createServer((_req,res)=>{res.writeHead(200,{'content-type':'text/plain'});res.end('喵'.repeat(500))})
 await new Promise(r=>server.listen(0,'127.0.0.1',r))
 t.after(()=>server.close())
 const store=new Map()
 const results={put:(ref,page,text)=>{store.set(ref,text);return ref},get:ref=>store.get(ref)}
 const r=await fetchWeb({url:`http://127.0.0.1:${server.address().port}/`,maxChars:100,results,
  allowPrivate:true,permissions:{web_fetch:'allow'}})
 assert.equal(r.truncated,true)
 assert.equal(r.text.length,100)
 assert.equal(results.get(r.ref).length,500)
})

test('A5 createCodexTools 接上 web_fetch，schema 与并发集合同步',async t=>{
 const server=createServer((_req,res)=>{res.writeHead(200,{'content-type':'text/html'});res.end('<title>Bob</title><p>bob spec</p>')})
 await new Promise(r=>server.listen(0,'127.0.0.1',r))
 t.after(()=>server.close())
 const tools=createCodexTools({root:process.cwd(),approve:async()=>true,
  opts:{codex:{allowPrivateFetch:true},permissions:{web_fetch:'allow'}}})
 const out=JSON.parse(await tools({tool:'web_fetch',url:`http://127.0.0.1:${server.address().port}/`,format:'html'}))
 assert.equal(out.title,'Bob')
 assert.match(out.text,/bob spec/)
 assert.ok(CODEX_TOOL_NAMES.has('web_fetch'))
 assert.ok(CODEX_CONCURRENCY_SAFE.has('web_fetch'))
 assert.ok(CODEX_NATIVE_TOOLS.some(x=>x.function.name==='web_fetch'))
 assert.ok(TOOL_SPECS.some(x=>x.name==='web_fetch'))
 assert.ok(NATIVE_TOOLS.some(x=>x.function.name==='web_fetch'))
})

test('A6 exec_command 在显式开启后能自主跑真实命令（含审批）',async()=>{
 let approvals=0
 const tools=createCodexTools({root:process.cwd(),approve:async()=>{approvals++;return true},
  opts:{codex:{allowShell:true,shell:process.platform==='win32'?'cmd.exe':'/bin/bash'}}})
 const first=JSON.parse(await tools({tool:'exec_command',cmd:'echo wk-autonomy',yield_time_ms:4000}))
 let text=first.output||''
 if(first.session_id){
  const next=JSON.parse(await tools({tool:'write_stdin',session_id:first.session_id,chars:'',wait_for_exit:true,yield_time_ms:4000}))
  text+=next.output||''
 }
 assert.match(text,/wk-autonomy/)
 assert.equal(approvals,1)
})

test('A7 系统提示词与 provider 不再把 NEED_HARNESS 当能力边界',()=>{
 const src=readFileSync(new URL('../src/core/agent-loop.mjs',import.meta.url),'utf8')
 const system=src.match(/const SYSTEM='([^']*)'/)?.[1]||''
 assert.match(system,/exec_command/)
 assert.match(system,/write_stdin/)
 assert.match(system,/web_fetch/)
 assert.doesNotMatch(system,/注册表没有就输出 NEED_HARNESS/)
 assert.match(src,/codex:\{allowShell:true\}/)
 const p=readFileSync(new URL('../src/llm/model-provider.mjs',import.meta.url),'utf8')
 assert.match(p,/注册表没有时用 exec_command \/ web_fetch 自主查文档并安装验证/)
})

test('A8 raw.githubusercontent.com 自动走 GitHub Contents API 镜像并解码正文',async t=>{
 const {githubRawMirror}=await import('../src/tools/web-fetch.mjs')
 const u=checkFetchUrl('https://raw.githubusercontent.com/bndrwe/bob/main/tools/install.ps1')
 const api=githubRawMirror(u)
 assert.equal(api.hostname,'api.github.com')
 assert.equal(api.pathname,'/repos/bndrwe/bob/contents/tools/install.ps1')
 assert.equal(api.searchParams.get('ref'),'main')
 assert.equal(githubRawMirror(checkFetchUrl('https://example.com/a')),null)
 const payload={encoding:'base64',content:Buffer.from('# Bob installer\nWrite-Host ok').toString('base64')}
 const hits=[]
 const fetchImpl=async url=>{
  hits.push(String(url))
  return {status:200,ok:true,headers:new Map([['content-type','application/json']]),
   body:[Buffer.from(JSON.stringify(payload))]}
 }
 const out=await fetchWeb({url:u.href,fetchImpl,permissions:{web_fetch:'allow'}})
 assert.equal(hits.length,1)
 assert.match(hits[0],/^https:\/\/api\.github\.com\/repos\/bndrwe\/bob\/contents\/tools\/install\.ps1/)
 assert.equal(out.url,u.href)
 assert.match(out.text,/Write-Host ok/)
 assert.equal(out.mirror,api.href)
})

test('A9 Esc 强制截止立刻关 HUD，不等上游 fetch 超时',()=>{
 const src=readFileSync(new URL('../src/cli/cli.mjs',import.meta.url),'utf8')
 const block=src.match(/term\.on\('stop-output',\(\)=>\{[\s\S]*?\n\}\)/)?.[0]||''
 assert.match(block,/setRunStats\?\.\(\{active:false/)
})

test('A10 审批用队列而非单槽，并发工具不再互相顶掉',()=>{
 const src=readFileSync(new URL('../src/cli/cli.mjs',import.meta.url),'utf8')
 assert.doesNotMatch(src,/j\.decision\s*=/)
 assert.match(src,/j\.decisions\?\?=\[\]/)
 assert.match(src,/job\.decisions\.shift\(\)\.fn/)
})

test('A11 /ask 审批等级：默认自动化，四档权限映射与别名归一',async()=>{
 const {APPROVAL_MODES,approvalPerms,normaliseApprovalMode}=await import('../src/security/tool-approval.mjs')
 assert.equal(APPROVAL_MODES[0].id,'auto')
 const auto=approvalPerms('auto')
 assert.equal(auto.read,'allow')
 assert.equal(auto.web_fetch,'allow')
 assert.equal(auto.write,'ask')
 assert.equal(auto.command,'ask')
 assert.equal(approvalPerms('full').command,'allow')
 assert.equal(approvalPerms('strict').web_fetch,'ask')
 assert.deepEqual(approvalPerms('未知'),approvalPerms('auto'))
 assert.deepEqual(approvalPerms(),approvalPerms('auto'))
 assert.equal(normaliseApprovalMode('自动化'),'auto')
 assert.equal(normaliseApprovalMode('2'),'lax')
 assert.equal(normaliseApprovalMode('全放行'),'full')
 assert.equal(normaliseApprovalMode('strict'),'strict')
 assert.equal(normaliseApprovalMode('随便聊聊'),null)
})

test('A12 /ask 接线：打开选择器、持久化模式、注入 agent 权限',()=>{
 const src=readFileSync(new URL('../src/cli/cli.mjs',import.meta.url),'utf8')
 assert.match(src,/if\(cmd==='\/ask'&&\(!arg\|\|normaliseApprovalMode\(arg\)\)\)return approvalPick\(arg\)/)
 assert.match(src,/permissions:\(\)=>approvalPerms\(approvalMode\)/)
 assert.match(src,/writeSection\(cfgPaths\(\),'permissions'/)
 assert.match(src,/let approvalMode=readApprovalMode\(\)/)
 assert.match(src,/APPROVAL_FALLBACK/)
 assert.match(src,/writeFileSync\(APPROVAL_FALLBACK/)
 const reg=readFileSync(new URL('../src/cli/command-registry.mjs',import.meta.url),'utf8')
 assert.match(reg,/id:'ask'[^}]*审批等级/)
 assert.match(reg,/export const BASIC=\[[^\]]*'ask'/)
})
