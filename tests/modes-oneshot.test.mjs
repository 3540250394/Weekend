// 回归：一次性模式（溯源）不得留守 active 会话吞掉后续输入（曾导致每句话都回“已记录：…”）。
import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {fileURLToPath} from 'node:url'
import {Modes} from '../src/cli/modes.mjs'

const rulesDir=fileURLToPath(new URL('../rules/',import.meta.url))
const fresh=()=>{const db=new DatabaseSync(':memory:');return db}
const make=db=>new Modes({rulesDir,db,root:'.'})

test('残留的 active 溯源会话不截留后续输入',async()=>{
 const db=fresh(),m=make(db)
 const s=m.open('私聊','trace-source','溯源 白隼')
 assert.equal(m.route('私聊','你查看一下建模目录').action,'normal','普通消息不应被记成接续证据')
 assert.equal(m.active('私聊').length,0,'用过的溯源会话必须关掉')
 assert.equal(m.get(s.id).state,'closed')
 const out=await m.handle('私聊','你查看一下建模目录')
 assert.equal(out.action,'normal')
 assert.equal(out.finding,undefined)
})

test('启动时自愈：库里遗留的 active 溯源会话被关闭',()=>{
 const db=fresh()
 const a=make(db)
 const s=a.open('私聊','trace-source','溯源 白隼')
 const b=make(db)
 assert.equal(b.active('私聊').length,0)
 assert.equal(b.route('私聊','继续').action,'normal')
 assert.equal(b.get(s.id).state,'closed')
})

test('文本触发溯源：即查即关并给出结果',async()=>{
 const db=fresh(),m=make(db)
 const out=await m.handle('私聊','溯源 白隼')
 assert.match(out.text,/溯源 白隼：无直达/)
 assert.equal(m.active('私聊').length,0)
 assert.equal(m.route('私聊','继续').action,'normal')
})

test('交互模式仍可接续，并告知退出方式',async()=>{
 const db=fresh(),m=make(db)
 const out=await m.handle('私聊','学习模式 教我建模')
 assert.match(out.text,/退出/)
 assert.equal(m.route('私聊','继续').action,'continue')
 const exit=await m.handle('私聊','退出')
 assert.equal(exit.action,'exit')
 assert.equal(m.route('私聊','继续').action,'normal')
})
