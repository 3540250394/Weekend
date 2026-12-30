import test from 'node:test'
import assert from 'node:assert/strict'
import {PassThrough} from 'node:stream'
import {Terminal} from './terminal.mjs'
import {menuFor,ACCESS_FIELDS,CONTEXT_FIELDS} from './src/settings-menu.mjs'

const ctx={
 access:{level:'full',allowIds:['ou_a'],denyIds:[],blockedCommands:['/quit'],extraRoots:['D:/work/project']},
 approval:'auto',
 context:{enabled:true,autoCompact:true,triggerPct:80,targetPct:60,autoCompactPct:80,compactInstruction:''},
 feishu:{status:{online:true,alert:false},assistant:{watch:true,echo:true,mirror:false},feedbackUrl:'http://127.0.0.1:9999'},
}
const tick=()=>new Promise(r=>setTimeout(r,15))
function modalTerm(){
 const input=new PassThrough();input.isTTY=true;input.setRawMode=()=>{}
 const output=new PassThrough();output.isTTY=true;output.columns=80;output.rows=24
 const term=new Terminal({input,output});term.start()
 return {term,input,close(){term.close();input.destroy();output.destroy()}}
}

test('菜单项按 1..9 编号，数字键与序号一致',()=>{
 for(const key of ['root','access','access.level','approval','context','feishu','panel',
  'access.list:allowIds','access.input:allowIds','context.input:triggerPct']){
  const m=menuFor(key,ctx)
  assert.ok(m,`菜单 ${key} 存在`)
  assert.equal(m.numberKeys,true)
  m.items.forEach((it,i)=>assert.match(it.title,new RegExp(`^${i+1}\\. `)))
 }
 assert.equal(menuFor('不存在',ctx),null)
})

test('访问权限菜单覆盖四档等级、名单增删、禁用命令与额外只读目录',()=>{
 const a=menuFor('access',ctx)
 const ids=a.items.map(x=>x.id)
 assert.ok(ids.includes('open:access.level'))
 for(const f of Object.keys(ACCESS_FIELDS))assert.ok(ids.includes(`open:access.list:${f}`))
 assert.ok(ids.includes('reset:access'))
 const lv=menuFor('access.level',ctx)
 assert.equal(lv.items.length,4)
 assert.match(lv.items[0].title,/完全控制.*← 当前/)
 const list=menuFor('access.list:allowIds',ctx)
 assert.equal(list.items[0].id,'add:access:allowIds')
 assert.equal(list.items[1].id,'remove:access:allowIds:ou_a')
 const inp=menuFor('access.input:extraRoots',ctx)
 assert.equal(inp.freeInput,true)
 assert.equal(inp.placeholder,'D:/work/project')
})

test('上下文与飞书菜单反映当前开关状态，输入框可自由填值',()=>{
 const c=menuFor('context',ctx)
 assert.match(c.items[0].title,/开/)
 assert.equal(c.items[2].id,'open:context.input:triggerPct')
 assert.equal(menuFor('context.input:compactInstruction',ctx).freeInput,true)
 assert.ok(Object.keys(CONTEXT_FIELDS).includes('compactInstruction'))
 const f=menuFor('feishu',ctx)
 assert.match(f.items.find(x=>x.id==='toggle:feishu:alert').title,/关/)
 assert.match(f.items.find(x=>x.id==='toggle:feishu:watch').title,/开/)
})

test('模态数字键 1–9 直接选择，打字筛选仍可用',async()=>{
 const {term,input,close}=modalTerm()
 let chosen=null
 term.openModal({title:'测试',numberKeys:true,items:[{id:'a',title:'1. 甲',meta:''},{id:'b',title:'2. 乙',meta:''}],onSelect:it=>{chosen=it.id}})
 input.write('2');await tick()
 assert.equal(chosen,'b')
 assert.equal(term.modal,null)
 chosen=null
 term.openModal({title:'测试',numberKeys:true,items:[{id:'a',title:'1. 甲',meta:''},{id:'b',title:'2. 乙',meta:''}],onSelect:it=>{chosen=it.id}})
 input.write('乙\r');await tick()
 assert.equal(chosen,'b')
 close()
})

test('模态自由输入：回车把输入文字交给 onInput，Esc 返回上级',async()=>{
 const {term,input,close}=modalTerm()
 let typed=null,cancelled=0
 term.openModal({title:'添加白名单',freeInput:true,placeholder:'ou_...',items:[],onInput:v=>{typed=v},onCancel:()=>{cancelled++}})
 input.write('ou_vip');input.write('\r');await tick()
 assert.equal(typed,'ou_vip')
 assert.equal(term.modal,null)
 term.openModal({title:'添加白名单',freeInput:true,items:[],onCancel:()=>{cancelled++}})
 input.write('\x1b');await tick()
 assert.equal(cancelled,1)
 close()
})
