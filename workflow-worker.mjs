#!/usr/bin/env node
// 工作流真实执行进程：同一 home、无共享内存；崩溃点直接 SIGKILL，不做优雅 flush。
// 由 workflow-contract-adapter.mjs 以两个独立 OS 进程驱动。
import {createWorkflowEngine,evidenceOf,openJournal,createEvolution,verifyPolicy} from './src/workflow.mjs'

const o=Object.fromEntries(process.argv.slice(2).map(a=>{
 const m=/^--([a-z-]+)=(.*)$/.exec(a)
 if(!m)throw Error('bad arg '+a)
 return [m[1],m[2]]
}))
const spec=JSON.parse(o.spec)
const crashAt=o.crash||null
const policy=createEvolution({home:o.home,verifier:async p=>verifyPolicy(p)}).policy()
const wf=createWorkflowEngine({home:o.home,policy})
const out=await wf.execute(spec,crashAt)
if(out.crashed){
 // 停在崩溃屏障，等父进程 SIGKILL；绝不让本进程写终态或刷盘退出
 for(;;)await new Promise(r=>setTimeout(r,50))
}
const evidence=evidenceOf(openJournal(o.home).entries)
process.stdout.write(JSON.stringify({pid:process.pid,evidence}))
