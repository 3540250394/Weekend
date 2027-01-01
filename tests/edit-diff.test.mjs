// 编辑差异卡片：纯函数与终端定稿输出的离线测试，不连网、不改真实文件。
import test from 'node:test'
import assert from 'node:assert/strict'
import {PassThrough} from 'node:stream'
import {splitLines,diffLines,editCard,tokenizeCode} from '../src/tools/edit-diff.mjs'
import {Terminal} from '../src/tui/terminal.mjs'

const stripSgr=s=>String(s).replace(/\x1b\[[0-9;]*m/g,'')

test('行差异：纯新增是 +N -0，替换只出改动行，保留上下文标记',()=>{
 assert.deepEqual(splitLines(''),[])
 const add=diffLines('','function locateCurrentTurn(list){\n  let a=-1\n}')
 assert.equal(add.filter(r=>r.sign==='+').length,3)
 assert.equal(add.filter(r=>r.sign==='-').length,0)
 const swap=diffLines('const a=1\nkeep\nconst b=2','const a=9\nkeep\nconst b=2')
 assert.equal(swap.filter(r=>r.sign===' ').length,2)
 assert.equal(swap.filter(r=>r.sign==='+').length,1)
 assert.equal(swap.filter(r=>r.sign==='-').length,1)
})

test('卡片：路径、统计、着色 token 与截断',()=>{
 const code=Array.from({length:8},(_,i)=>`  const x${i}=${i} // 注释${i}`).join('\n')
 const c=editCard({path:'agent-loop.mjs',oldText:'',newText:code,max:3})
 assert.equal(c.path,'agent-loop.mjs')
 assert.equal(c.add,8)
 assert.equal(c.del,0)
 assert.equal(c.rows.length,3)
 assert.equal(c.more,5)
 const t=[...tokenizeCode('const s="hi" // 说明'),...tokenizeCode('let n=42')]
 assert.ok(t.some(x=>x.t==='keyword'&&x.v==='const'))
 assert.ok(t.some(x=>x.t==='string'&&x.v==='"hi"'))
 assert.ok(t.some(x=>x.t==='comment'&&x.v==='// 说明'))
 assert.ok(t.some(x=>x.t==='number'&&x.v==='42'))
})

test('终端：edit 定稿显示编辑卡片，非编辑工具仍走原两行',()=>{
 const chunks=[]
 const out={isTTY:true,columns:100,rows:30,on(){},write(s){chunks.push(String(s));return true}}
 const input=new PassThrough();input.isTTY=true;input.setRawMode=()=>input
 const term=new Terminal({input,output:out,prompt:'私聊 > '})
 try{
  term.start()
  term.toolStart({id:'e1',name:'edit',args:{path:'agent-loop.mjs',old:'',new:'function locateCurrentTurn(list){\n  let a=-1\n}'}})
  term.toolEnd({id:'e1',ok:true,resultSummary:'已修改'})
  const text=stripSgr(chunks.join(''))
  assert.match(text,/✎ 编辑 agent-loop\.mjs \+3 -0/)
  assert.match(text,/function locateCurrentTurn/)
  assert.match(text,/\+   let a=-1/)
  assert.ok(chunks.join('').includes('\x1b[38;5;75m'),'关键字应有蓝色着色')
  chunks.length=0
  term.toolStart({id:'r1',name:'read',args:{path:'a.mjs'}})
  term.toolEnd({id:'r1',ok:true,resultSummary:'读取完成'})
  assert.match(stripSgr(chunks.join('')),/● Read/)
 }finally{term.close();input.destroy()}
})
