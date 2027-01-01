// 回退分叉：会话级 fork（接上上文、丢掉之后）+ 终端 Ctrl+B / ↑↓ 选择器的离线测试。
import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {readFileSync} from 'node:fs'
import {createSessions} from '../src/core/session-archive.mjs'
import {Terminal} from '../src/tui/terminal.mjs'
import {ACTIONS,helpText,lookup} from '../src/cli/command-registry.mjs'

const sleep=ms=>new Promise(r=>setTimeout(r,ms))
const stripAnsi=s=>String(s).replace(/\x1b\[[0-9;?]*[A-Za-z]/g,'')

function mkdb(){
 const db=new DatabaseSync(':memory:')
 const s=createSessions(db,{branch:'main'})
 for(let i=0;i<6;i++)s.append('私聊',{role:i%2?'assistant':'user',content:'第'+i+'句',mid:'m'+i})
 return {db,s,id:s.activeId('私聊')}
}

test('回退分叉：fork 复制前 N 条上文，原会话不动，parent/fork_from 可追溯',t=>{
 const {db,s,id}=mkdb();t.after(()=>db.close())
 const fid=s.fork(id,3,{title:'分支 · 第2句'})
 const meta=s.get(fid)
 assert.equal(meta.parent,id)
 assert.equal(meta.fork_from,3)
 assert.equal(meta.room,'私聊')
 assert.equal(meta.messages,3)
 assert.equal(meta.bytes,Buffer.byteLength('第0句第1句第2句','utf8'))
 assert.deepEqual(s.all(fid).map(m=>[m.n,m.content,m.mid]),[[0,'第0句','m0'],[1,'第1句','m1'],[2,'第2句','m2']])
 assert.equal(s.all(id).length,6,'原会话一字不动')
 assert.deepEqual(s.history(fid,10),[{role:'user',content:'第0句'},{role:'assistant',content:'第1句'},{role:'user',content:'第2句'}])
 s.setActive('私聊',fid)
 const next=s.append('私聊',{role:'user',content:'换个问法',mid:'m9'})
 assert.equal(next,fid,'分叉后新消息进新会话')
 assert.deepEqual(s.all(fid).map(m=>m.n),[0,1,2,3])
 assert.equal(s.all(id).length,6,'原会话仍不受影响')
 assert.throws(()=>s.fork('不存在的会话',3),/会话不存在/)
})

test('回退分叉：cut=0 建空分支、cut 超界取全部、旧库缺列自动补齐',t=>{
 const {db,s,id}=mkdb();t.after(()=>db.close())
 const empty=s.fork(id,0)
 assert.equal(s.get(empty).messages,0)
 assert.deepEqual(s.all(empty),[])
 const all=s.fork(id,999)
 assert.equal(s.get(all).messages,6)
 assert.equal(s.get(all).fork_from,999)
 const old=new DatabaseSync(':memory:')
 t.after(()=>old.close())
 old.exec(`CREATE TABLE wk_sessions(id TEXT PRIMARY KEY,room TEXT,title TEXT,branch TEXT DEFAULT 'HEAD',created INTEGER,updated INTEGER,messages INTEGER DEFAULT 0,bytes INTEGER DEFAULT 0);
  INSERT INTO wk_sessions VALUES('old1','私聊','老会话','main',1,1,0,0);`)
 const s2=createSessions(old,{branch:'main'})
 assert.ok(s2.get('old1'),'旧会话保留')
 const f=s2.fork('old1',0)
 assert.equal(s2.get(f).parent,'old1')
})

test('E2E 终端 / Ctrl+B 打开回退选择器，↑↓ 选轮次、Enter 分叉、Esc 取消',async t=>{
 const {PassThrough}=await import('node:stream')
 const input=new PassThrough(),output=new PassThrough()
 input.isTTY=true;input.setRawMode=()=>input
 output.isTTY=true;output.columns=90;output.rows=30
 let raw='';output.on('data',c=>raw+=c.toString('utf8'))
 const term=new Terminal({input,output,prompt:'私聊 > '})
 t.after(()=>{try{term.close()}catch{};input.destroy();output.destroy()})
 term.start()
 let picks=0,stops=0
 term.on('branch-pick',()=>picks++)
 term.on('stop-output',()=>stops++)
 input.write('\x02');await sleep(20)
 assert.equal(picks,1,'Ctrl+B 必须 emit branch-pick')
 const items=[{id:'n2',n:2,title:'第二轮提问',meta:'#2 · 刚刚'},{id:'n0',n:0,title:'第一轮提问',meta:'#0 · 刚刚'}]
 let chosen=null,cancelled=0
 term.openModal({title:'回退 · 从这一轮重新聊',items,hint:'↑↓ 选一轮提问 · Enter 从此处分叉 · Esc 取消',
  onSelect:it=>{chosen=it},onCancel:()=>{cancelled++}})
 assert.ok(stripAnsi(raw).includes('↑↓ 选一轮提问'),'模态须显示自定义提示')
 input.write('\x1b[A');await sleep(20) // 从 index 0 向上环绕到 index 1
 assert.equal(term.modal.index,1)
 input.write('\r');await sleep(20)
 assert.equal(chosen?.id,'n0','Enter 须按当前 ↑↓ 位置回调')
 assert.equal(term.modal,null,'选中后关闭模态')
 term.openModal({title:'回退',items,onSelect:it=>{chosen=it},onCancel:()=>{cancelled++}})
 input.write('\x1b');await sleep(40)
 assert.equal(cancelled,1,'Esc 须取消模态')
 assert.equal(stops,0,'模态里的 Esc 不得触发强制截止')
 term.setDraft('改一句再问喵')
 assert.equal(term.draft,'改一句再问喵')
 assert.equal(term.histIdx,-1)
})

test('Resume 选择器：Del 按两次才删、控制序列拆成两块送达不得把面板当 Esc 关掉',async t=>{
 const {PassThrough}=await import('node:stream')
 const input=new PassThrough(),output=new PassThrough()
 input.isTTY=true;input.setRawMode=()=>input
 output.isTTY=true;output.columns=90;output.rows=30
 let raw='';output.on('data',c=>raw+=c.toString('utf8'))
 const term=new Terminal({input,output,prompt:'私聊 > '})
 t.after(()=>{try{term.close()}catch{};input.destroy();output.destroy()})
 term.start()
 const gone=[]
 const items=()=>[{id:'a',title:'甲会话',meta:'私聊 · 1 分钟前'},{id:'b',title:'乙会话',meta:'私聊 · 2 分钟前'}]
 term.openModal({title:'Resume session',items:items(),onDelete:it=>{gone.push(it.id);return '已删除：'+it.title}})
 // 键盘送来的 \x1b[3~ 可能被拆成两段：先到 \x1b[3，后到 ~
 input.write('\x1b[3');await sleep(8)
 assert.ok(term.modal,'半个控制序列不得被当成裸 Esc 关掉面板')
 input.write('~');await sleep(40)
 assert.equal(gone.length,0,'第 1 次 Del 只上膛，不直接删')
 assert.match(term.modal.notice,/再按一次 Del/,'上膛要有明确提示')
 input.write('\x1b[3~');await sleep(40)
 assert.deepEqual(gone,['a'],'第 2 次 Del 才真删')
 assert.equal(term.modal.items.length,1,'删掉的项要从列表里消失')
 // 裸 Esc 仍然只关面板不删
 term.openModal({title:'Resume session',items:items(),onDelete:it=>{gone.push(it.id);return 'ok'}})
 input.write('\x1b');await sleep(120)
 assert.equal(term.modal,null,'单按 Esc 仍要取消')
 assert.equal(gone.length,1,'Esc 不能顺手删东西')
})

test('回退分叉：main.mjs 与动作表接线完整',()=>{
 const main=readFileSync(new URL('../src/cli/cli.mjs',import.meta.url),'utf8')
 assert.match(main,/term\.on\('branch-pick',\(\)=>branchPick\(\)\)/,'main 必须订阅 Ctrl+B 事件')
 assert.match(main,/sessions\.fork\(ctx\.sid,cut/,'分叉必须调用 sessions.fork')
 assert.match(main,/term\.setDraft\(it\.text\)/,'分叉后须把原话填回输入行')
 assert.match(main,/history\.set\(scopeKey\(src\.room\)/,'分叉后须用新会话上文重建 history')
 assert.match(main,/if\(cmd==='\/branch'\)return branchPick\(arg\)/,'须支持 /branch 命令')
 assert.ok(ACTIONS.some(a=>a.id==='branch'),'动作表须注册 branch')
 assert.equal(lookup('/branch')?.id,'branch')
 assert.match(helpText({model:true}),/\/branch/)
})
