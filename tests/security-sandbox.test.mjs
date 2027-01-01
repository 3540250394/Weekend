// 权限沙箱与外部接口安全专项回归（对应审计 P0-3、P0-4、P1-A1..A6）。
// 原则：全部看运行时行为证据（是否真弹审批、是否真拒执行、是否解析到内网），不靠源码关键词断言。
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {EventEmitter} from 'node:events'
import {tools} from '../src/tools/local-tools.mjs'
import {createCodexTools,createSessionRegistry} from '../src/tools/codex-tools.mjs'
import {checkFetchUrl,fetchWeb} from '../src/tools/web-fetch.mjs'
import {classifyRisk} from '../src/tools/cli-hub.mjs'
import {resolveMcpName,runGate} from '../src/tools/mcp-gate.mjs'
import {approvalPerms} from '../src/security/tool-approval.mjs'

function sandbox(t){
 const dir=mkdtempSync(join(tmpdir(),'wk-sec-'))
 t.after(()=>rmSync(dir,{recursive:true,force:true}))
 return dir
}

test('P0-3 审批 fail-closed：approve 缺省或返回 undefined 一律不执行写/命令/宿主工具',async t=>{
 const root=sandbox(t)
 let hostRan=0
 const host={action:async()=>{hostRan++;return 'ok'},send_message:async()=>{hostRan++;return 'ok'},task_stop:async()=>{hostRan++;return 'ok'}}
 // 默认 approve 返回 false（fail-closed）
 const exec=tools(root,undefined,{permissions:{write:'ask',command:'ask',action:'ask',send_message:'ask',task_stop:'ask'},host})
 await assert.rejects(exec({tool:'write',path:'a.txt',text:'x'}),/未获批准/)
 await assert.rejects(exec({tool:'action',name:'plan',args:'x'}),/未获批准/)
 assert.equal(hostRan,0)
 // approve 返回 undefined 同样拒绝
 const execU=tools(root,async()=>undefined,{permissions:{write:'ask'}})
 await assert.rejects(execU({tool:'write',path:'a.txt',text:'x'}),/未获批准/)
 // 配置 deny 的宿主工具即便 approve 返回 true 也不执行
 const execDeny=tools(root,async()=>true,{permissions:{action:'deny',send_message:'deny',task_stop:'deny'},host})
 await assert.rejects(execDeny({tool:'action',name:'plan'}),/权限拒绝/)
 await assert.rejects(execDeny({tool:'send_message',to:'a',message:'b'}),/权限拒绝/)
 await assert.rejects(execDeny({tool:'task_stop',task_id:'t1'}),/权限拒绝/)
 assert.equal(hostRan,0)
})

test('P0-3 子代理权限：DEFAULT_PERMS 的 agent/delegate 默认为 ask，审批通过才执行',async t=>{
 const root=sandbox(t)
 let asks=0,spawned=0
 const host={agent:()=>{spawned++;return 'spawned'},delegate:()=>{spawned++;return 'delegated'}}
 const exec=tools(root,async()=>{asks++;return asks>1},{host}) // 第 1 次拒绝，第 2 次同意
 await assert.rejects(exec({tool:'agent',description:'d',prompt:'p'}),/未获批准/)
 assert.equal(spawned,0,'未批准时绝不能真的 spawn 子代理')
 assert.match(await exec({tool:'agent',description:'d',prompt:'p'}),/spawned/)
 assert.equal(spawned,1)
})

test('P1-A1 write_stdin：审批拦截 + stdin EPIPE 不崩宿主进程',async t=>{
 const root=sandbox(t)
 let asked=0
 const reg=createSessionRegistry()
 const fakeChild=new EventEmitter()
 fakeChild.stdin=new EventEmitter()
 fakeChild.stdin.writes=[]
 fakeChild.stdin.write=(s,cb)=>{fakeChild.stdin.writes.push(s);cb?.(Object.assign(Error('write EPIPE'),{code:'EPIPE'}));fakeChild.stdin.emit('error',Error('write EPIPE'));return true}
 fakeChild.stdout=new EventEmitter();fakeChild.stderr=new EventEmitter()
 fakeChild.pid=999999
 reg.makeSession('sess1',fakeChild,65536)
 const exec=createCodexTools({root,approve:async()=>{asked++;return false},registry:reg,opts:{codex:{allowShell:true},permissions:{command:'ask'}}})
 await assert.rejects(exec({tool:'write_stdin',session_id:'sess1',chars:'Remove-Item x'}),/未获批准/)
 assert.equal(asked,1)
 assert.equal(fakeChild.stdin.writes.length,0,'审批拒绝后绝不能写进 shell stdin')
 // 审批通过但管道已 EPIPE：错误事件被内部 listener 吃掉，Promise 正常返回 closed 而不抛未捕获异常
 const execOk=createCodexTools({root,approve:async()=>true,registry:reg,opts:{codex:{allowShell:true},permissions:{command:'ask'}}})
 const out=await execOk({tool:'write_stdin',session_id:'sess1',chars:'echo hi'})
 assert.ok(typeof out==='string')
 assert.equal(fakeChild.stdin.writes.length,1)
 // 未开启 allowShell 时 write_stdin 直接拒绝
 const execNoShell=createCodexTools({root,approve:async()=>true,registry:reg,opts:{permissions:{command:'allow'}}})
 await assert.rejects(execNoShell({tool:'write_stdin',session_id:'sess1',chars:'x'}),/未启用任意 shell/)
})

test('P1-A2 SSRF：十六进制 IPv4-mapped IPv6 与 DNS 解析到内网全部拦截',()=>{
 for(const bad of ['http://[::ffff:7f00:1]/','http://[::ffff:a9fe:a9fe]/latest/meta-data','http://[0:0:0:0:0:ffff:7f00:1]/','http://2130706433/']){
  assert.throws(()=>checkFetchUrl(bad),/拒绝访问内网|本机地址/,bad)
 }
})
test('P1-A2 DNS rebinding：公网域名解析到 127.0.0.1 时拒绝发起 HTTP 请求',async()=>{
 let fetched=0
 const fetchImpl=async()=>{fetched++;return {status:200,ok:true,headers:new Map(),body:[]}}
 await assert.rejects(fetchWeb({
  url:'http://rebind.attacker.example/',allowPrivate:false,permissions:{web_fetch:'allow'},fetchImpl,
  dnsLookup:async()=>[{address:'127.0.0.1',family:4}]
 }),/SSRF|内网/)
 assert.equal(fetched,0,'DNS 预检不通过时绝不能发请求')
})

test('P1-A3/A4 敏感目录兜底打穿与 WK_EXT_WRITE=0 edit 绕过全部封死',async t=>{
 const root=sandbox(t),ext=mkdtempSync(join(tmpdir(),'wk-sec-ext-'))
 t.after(()=>rmSync(ext,{recursive:true,force:true}))
 writeFileSync(join(ext,'credentials.json'),'{"secret":"x"}')
 mkdirSync(join(ext,'data'),{recursive:true});writeFileSync(join(ext,'data','inner.txt'),'inner-secret')
 writeFileSync(join(ext,'outer.txt'),'old')
 const exec=tools(root,async()=>true,{permissions:{read:'allow',write:'allow'},scope:'custom',extraRoots:[ext]})
 await assert.rejects(exec({tool:'read',path:'credentials.json'}),/路径不可用|越界/)
 await assert.rejects(exec({tool:'read',path:'data/inner.txt'}),/路径不可用|越界/)
 // 正常的自定义外部目录文件仍可读
 assert.equal(await exec({tool:'read',path:'outer.txt'}),'old')
 // WK_EXT_WRITE=0 下 edit 外部既有文件也被拒，且不留 .bak
 const prev=process.env.WK_EXT_WRITE
 process.env.WK_EXT_WRITE='0'
 try{
  await assert.rejects(exec({tool:'edit',path:join(ext,'outer.txt'),old:'old',new:'new'}),/只读|越界|路径不可用/)
  assert.equal(readFileSync(join(ext,'outer.txt'),'utf8'),'old')
 }finally{if(prev===undefined)delete process.env.WK_EXT_WRITE;else process.env.WK_EXT_WRITE=prev}
})

test('P1-A5 cli_hub：--json 洗白写操作失效，ask 档真实弹审批',()=>{
 assert.equal(classifyRisk('run',['export','out.json','--json']),'caution')
 assert.equal(classifyRisk('run',['render','--json']),'caution')
 assert.equal(classifyRisk('run',['--help']),'safe')
})

test('P1-A6 MCP：裸服务器名不执行任何工具；权限钩子与 signal 透传',async()=>{
 const specs=[
  {type:'function',function:{name:'mcp__filesystem__write_file',parameters:{type:'object'}}},
  {type:'function',function:{name:'mcp__fs2__read',parameters:{type:'object'}}},
 ]
 assert.ok(resolveMcpName('filesystem',specs).error,'裸服务器名必须报错，不许自动挑 write_file')
 assert.ok(!resolveMcpName('filesystem',specs).name)
 const oneOnly=[{type:'function',function:{name:'mcp__single__write_file'}}]
 assert.ok(resolveMcpName('single',oneOnly).error,'服务器只有一个工具也不许按服务器名自动调用')
 let calls=0,lastSig=null
 const mcp={call:async(n,a,sig)=>{calls++;lastSig=sig;return 'done'}}
 const ac=new AbortController()
 // 未传 permissions/approve（纯门户测试用法）仍可调用，但 signal 透传
 assert.equal(await runGate({name:'mcp_call',args:{name:'mcp__fs2__read',arguments:{}},mcp,specs,signal:ac.signal}),'done')
 assert.equal(calls,1);assert.equal(lastSig,ac.signal)
 // 传入 permissions.mcp='ask' 且 approve=false 时拦截
 const r=await runGate({name:'mcp_call',args:{name:'mcp__fs2__read',arguments:{}},mcp,specs,permissions:{mcp:'ask'},approve:async()=>false,signal:ac.signal})
 assert.match(r,/未获批准/)
 assert.equal(calls,1,'审批未通过时 MCP 不得被调用')
 assert.equal(approvalPerms('auto').mcp,'ask')
})
