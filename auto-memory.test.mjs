// 自动记忆捕获的确定性单元测试：纯函数抽取 + 真实 SQLite/Markdown 落盘 + 重启复查。
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,existsSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {memory} from './memory.mjs'
import {extract,store,capture,stats,memoryContext} from './auto-memory.mjs'

function fixture(){
 const dir=mkdtempSync(join(tmpdir(),'wk-auto-mem-'))
 const db=new DatabaseSync(join(dir,'test.db'))
 return {dir,db,mem:memory({db,dir:join(dir,'memory')}),cleanup(){try{db.close()}catch{};rmSync(dir,{recursive:true,force:true})}}
}

test('抽取：显式记住、称呼、偏好、纠偏，且跳过问句与一次性动作',()=>{
 const items=extract('记住：千层面大于一切\n叫我伟大的加菲猫大人\n以后句末带喵\n不要卡片嵌套\n明天提醒我开会\n现在几点？',{room:'私聊',project:'/p'})
 assert.deepEqual(items.map(x=>x.domain),['project-fact','identity','preference','correction'])
 assert.equal(items[0].text,'千层面大于一切')
 assert.equal(items[1].text,'用户称呼：伟大的加菲猫大人')
 assert.equal(items[2].text,'句末带喵')
 assert.equal(items[3].text,'卡片嵌套')
 assert.equal(items[0].condition.project,'/p')
 assert.equal(items[0].condition.room,undefined)
 assert.ok(items.every(x=>x.source==='user'))
})

test('抽取：群内专属记忆带房间条件，敏感信息与长文本不落盘',()=>{
 const items=extract('本群不要每个面板都加边框；记住：密码: abcd12345678',{room:'设计群',project:'/p'})
 assert.equal(items.length,1)
 assert.equal(items[0].domain,'group-shared')
 assert.equal(items[0].condition.room,'设计群')
 assert.equal(items[0].condition.project,'/p')
 assert.equal(extract('记住：'+'很长的说明'.repeat(60)).length,0)
})

test('写入：确认入库、Markdown 落盘、去重与冲突替代保留历史',async()=>{
 const f=fixture()
 try{
  const a=capture(f.mem,'记住：句末带喵\n以后句末带喵',{room:'私聊',project:'/p'})
  assert.equal(a.added.length,1)
  assert.equal(a.skipped.length,0)
  const dup=capture(f.mem,'以后句末带喵',{room:'私聊',project:'/p'})
  assert.equal(dup.skipped[0].reason,'duplicate')
  assert.equal(stats(f.mem).active,1)
  await Promise.resolve()
  assert.ok(existsSync(join(f.dir,'memory','preference.md')))
  assert.ok(readFileSync(join(f.dir,'memory','preference.md'),'utf8').includes('句末带喵'))
  const b=capture(f.mem,'以后句末不要喵',{room:'私聊',project:'/p'})
  assert.equal(b.replaced.length,1)
  assert.equal(f.mem.why(b.replaced[0].from).state,'revoked')
  assert.equal(f.mem.why(b.replaced[0].to).state,'confirmed')
  assert.equal(f.mem.query({}).length,1)
  assert.equal(f.mem.query({})[0].text,'句末不要喵')
  assert.ok(f.mem.history(b.replaced[0].to).length>=2)
 }finally{f.cleanup()}
})

test('上下文注入：按房间/项目过滤，私聊全局偏好在重启后可见',async()=>{
 const f=fixture()
 try{
  capture(f.mem,'以后不要卡片嵌套\n叫我伟大的加菲猫大人',{room:'私聊',project:'/p'})
  capture(f.mem,'本群用紧凑排版',{room:'设计群',project:'/p'})
  await Promise.resolve()
  const f2=memory({db:f.db,dir:join(f.dir,'memory')})
  const priv=f2.relevant({project:'/p',room:'私聊',member:'加菲猫'},{domains:['identity','preference','correction','project-fact','method']})
  assert.ok(priv.render().includes('用户称呼：伟大的加菲猫大人'))
  assert.ok(priv.render().includes('不要卡片嵌套'))
  assert.ok(!priv.render().includes('本群用紧凑排版'))
  const grp=f2.query({project:'/p',room:'设计群',domains:['group-shared']})
  assert.equal(grp.length,1)
  assert.equal(grp[0].text,'本群用紧凑排版')
  // 统一上下文注入：全局偏好在私聊与群聊都生效，群共享只在对应群出现
  const privCtx=memoryContext(f2,{root:'/p',room:'私聊'})
  const grpCtx=memoryContext(f2,{root:'/p',room:'设计群'})
  assert.ok(privCtx.includes('用户称呼：伟大的加菲猫大人'))
  assert.ok(grpCtx.includes('用户称呼：伟大的加菲猫大人'))
  assert.ok(grpCtx.includes('本群用紧凑排版'))
  assert.ok(!privCtx.includes('本群用紧凑排版'))
 }finally{f.cleanup()}
})

test('store：guess 与非用户来源不得被确认为事实',()=>{
 const f=fixture()
 try{
  const r=store(f.mem,[{domain:'preference',text:'猜测的偏好',source:'guess'}])
  assert.equal(r.skipped[0].reason,'invalid')
  assert.equal(f.mem.query({}).length,0)
 }finally{f.cleanup()}
})
