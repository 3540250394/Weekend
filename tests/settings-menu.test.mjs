import test from 'node:test'
import assert from 'node:assert/strict'
import {PassThrough} from 'node:stream'
import {Terminal} from '../src/tui/terminal.mjs'
import {menuFor,ACCESS_FIELDS,CONTEXT_FIELDS} from '../src/cli/settings-menu.mjs'

const ctx={
 access:{level:'full',allowIds:['ou_a'],denyIds:[],blockedCommands:['/quit'],extraRoots:['D:/work/project']},
 approval:'auto',
 context:{enabled:true,autoCompact:true,triggerPct:80,targetPct:60,autoCompactPct:80,compactInstruction:''},
 feishu:{status:{online:true,alert:false},assistant:{watch:true,echo:true,mirror:false},feedbackUrl:'http://127.0.0.1:9999'},
}
const tick=()=>new Promise(r=>setTimeout(r,40))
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

test('访问权限菜单覆盖四档等级、可访问范围、名单增删、禁用命令与指定目录',()=>{
 const a=menuFor('access',ctx)
 const ids=a.items.map(x=>x.id)
 assert.ok(ids.includes('open:access.level'))
 assert.ok(ids.includes('open:access.scope'),'菜单里必须有「可访问范围」这一项')
 assert.match(a.items[1].title,/可访问范围：/)
 for(const f of Object.keys(ACCESS_FIELDS))assert.ok(ids.includes(`open:access.list:${f}`))
 assert.ok(ids.includes('reset:access'))
 const lv=menuFor('access.level',ctx)
 assert.equal(lv.items.length,4)
 assert.match(lv.items[0].title,/完全控制.*← 当前/)
 // 范围三档必须都在界面上，默认全范围要标出来
 const sc=menuFor('access.scope',ctx)
 assert.equal(sc.items.length,3)
 assert.deepEqual(sc.items.map(x=>x.id),['set:scope:all','set:scope:custom','set:scope:project'])
 assert.match(sc.items[0].title,/全范围.*← 当前/)
 assert.match(sc.items[2].title,/仅 Weekend 目录/)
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
 // 飞书只做纯对话：菜单里不再有任何推送/盯梢/镜像/复盘开关
 assert.ok(!f.items.some(x=>x.id.startsWith('toggle:feishu:')||x.id==='feishu.reflect'))
 assert.ok(f.items.some(x=>x.id==='feishu.status'))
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
