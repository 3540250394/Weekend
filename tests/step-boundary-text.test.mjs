// 回归：模型调用工具前说的过渡话必须作为“步边界”正文提交，不能被工具状态和最终消息吞掉开头。
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {agent} from '../src/core/agent-loop.mjs'

test('原生工具调用前的过渡正文会进步边界，不会只剩半截回答', async t => {
 const root=mkdtempSync(join(tmpdir(),'wk-step-'))
 t.after(()=>rmSync(root,{recursive:true,force:true}))
 writeFileSync(join(root,'a.txt'),'千层面在冰箱第二层','utf8')
 const boundaries=[]
 const deltas=[]
 let round=0
 const res=await agent({
  root,prompt:'看看 a.txt 写了什么',permissions:{read:'allow'},maxRounds:5,
  generate:async(messages,signal,onDelta)=>{
   round++
   if(round===1){
    const lead='这一步我去核对文件，拿到事实再回答。'
    if(onDelta)await onDelta(lead)
    return {content:lead,toolCalls:[{id:'r1',name:'read',arguments:{path:'a.txt'}}]}
   }
   const final='文件里写的是千层面在冰箱第二层。'
   if(onDelta)await onDelta(final)
   return {content:final}
  },
  emit:(actor,body)=>{
   if(actor==='步边界')boundaries.push(String(body?.text||''))
   if(actor==='加菲猫')deltas.push(String(body||''))
  },
 })
 assert.equal(typeof res==='string'?res:res.text,'文件里写的是千层面在冰箱第二层。')
 assert.equal(boundaries.length,1,'应产出一条工具步边界')
 assert.equal(boundaries[0],'这一步我去核对文件，拿到事实再回答。','工具前过渡正文必须完整带回步边界，不能是空串')
 assert.ok(deltas.some(x=>x.includes('这一步我去核对文件')),'过渡正文应上屏')
})
