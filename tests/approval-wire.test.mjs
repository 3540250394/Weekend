// 审批等级 → agent 权限的真实接线验证：不是源码文本猜测，直接跑工具看会不会弹审批。
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {approvalPerms} from '../src/security/tool-approval.mjs'
import {tools} from '../src/tools/local-tools.mjs'

const root=mkdtempSync(join(tmpdir(),'wk-approve-'))

test('全放行：命令工具不触发审批，自动化档仍会触发',async()=>{
 let full=0
 const fullExec=tools(root,async()=>{full++;return true},{permissions:approvalPerms('full')})
 const out=await fullExec({tool:'command',name:'node-version'},new AbortController().signal)
 assert.match(String(out),/\d/,'白名单命令确实跑了')
 assert.equal(full,0,'full 档 command=allow，不该调 approve')
 let auto=0
 const autoExec=tools(root,async()=>{auto++;return true},{permissions:approvalPerms('auto')})
 await autoExec({tool:'command',name:'node-version'},new AbortController().signal)
 assert.equal(auto,1,'auto 档 command=ask，必须走审批')
})

test('接线：runAgent 拿到的权限是实时取档函数，不是启动时的快照',()=>{
 const src=readFileSync(new URL('../src/cli/cli.mjs',import.meta.url),'utf8')
 assert.match(src,/permissions:\(\)=>approvalPerms\(approvalMode\)/)
 assert.doesNotMatch(src,/permissions:approvalPerms\(\)/)
 assert.match(src,/try\{writeSection\(cfgPaths\(\),'permissions'/)
 assert.match(src,/job\?\.decisions\?\.length&&p\.command==='allow'/,'切到免审档要放行本轮已挂起的审批')
})

test('运行中切档：同一个 execute 立刻生效，不再等到下个任务',async()=>{
 let mode='auto',asks=0
 const exec=tools(root,async()=>{asks++;return true},{permissions:()=>approvalPerms(mode)})
 const sig=new AbortController().signal
 await exec({tool:'command',name:'node-version'},sig)
 assert.equal(asks,1,'auto 档命令要审批')
 mode='full'
 await exec({tool:'command',name:'node-version'},sig)
 assert.equal(asks,1,'中途切 full 后同一 execute 不该再弹审批')
 mode='strict'
 await exec({tool:'command',name:'node-version'},sig)
 assert.equal(asks,2,'切回 strict 应恢复审批')
})

test('运行中切档：Codex exec_command 也实时取档',async()=>{
 let mode='auto',asks=0
 const exec=tools(root,async()=>{asks++;return true},{permissions:()=>approvalPerms(mode),codex:{allowShell:true}})
 const sig=new AbortController().signal
 const q={tool:'exec_command',cmd:'node -v'}
 await exec(q,sig)
 assert.equal(asks,1)
 mode='full'
 await exec(q,sig)
 assert.equal(asks,1,'full 档 exec_command 不该再弹审批')
})
