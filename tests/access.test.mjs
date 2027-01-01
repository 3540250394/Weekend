// 访问权限：纯逻辑离线测试，不连网、不动真实终端。
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {DEFAULT_ACCESS,normaliseLevel,loadAccess,saveAccess,checkAccess,applyAccessArg,renderAccess} from '../src/security/access-control.mjs'
import {tools} from '../src/tools/local-tools.mjs'

const tmp=mkdtempSync(join(tmpdir(),'wk-access-'))
const file=p=>join(tmp,p)

test('默认：完全控制，外部入口与命令全放行',()=>{
 const c=loadAccess(file('missing.json'))
 assert.deepEqual(c,DEFAULT_ACCESS)
 assert.equal(c.level,'full')
 assert.equal(checkAccess(c,{source:'feishu',text:'帮我干活',command:''}).ok,true)
 assert.equal(checkAccess(c,{source:'feishu',text:'/feishu status',command:'/feishu'}).ok,true)
 assert.equal(checkAccess(c,{source:'web',text:'插一句话'}).ok,true)
 assert.equal(checkAccess(c,{source:'terminal',text:'/access full',command:'/access'}).ok,true)
})

test('等级：chat 禁斜杠命令、readonly 只准查看、off 关外部，本地终端永不锁死',()=>{
 const chat=applyAccessArg(DEFAULT_ACCESS,'chat').cfg
 assert.equal(checkAccess(chat,{source:'feishu',text:'你好'}).ok,true)
 assert.equal(checkAccess(chat,{source:'feishu',text:'/quit',command:'/quit'}).ok,false)
 assert.equal(checkAccess(chat,{source:'terminal',text:'/quit',command:'/quit'}).ok,true)
 const ro=applyAccessArg(DEFAULT_ACCESS,'只读').cfg
 assert.equal(checkAccess(ro,{source:'feishu',text:'状态'}).ok,true)
 assert.equal(checkAccess(ro,{source:'feishu',text:'复盘'}).ok,true)
 assert.equal(checkAccess(ro,{source:'feishu',text:'帮我写代码'}).ok,false)
 assert.equal(checkAccess(ro,{source:'feishu',text:'/access status',command:'/access'}).ok,false)
 const off=applyAccessArg(DEFAULT_ACCESS,'off').cfg
 assert.equal(checkAccess(off,{source:'feishu',text:'状态'}).ok,false)
 assert.equal(checkAccess(off,{source:'web',text:'插话'}).ok,false)
 assert.equal(checkAccess(off,{source:'terminal',text:'继续'}).ok,true)
})

test('名单：白名单限人、黑名单优先，open_id 与 chat_id 都认',()=>{
 let c=applyAccessArg(DEFAULT_ACCESS,'allow ou_vip').cfg
 assert.equal(checkAccess(c,{source:'feishu',id:'ou_vip',text:'你好'}).ok,true)
 assert.equal(checkAccess(c,{source:'feishu',id:'ou_other',chatId:'oc_1',text:'你好'}).ok,false)
 c=applyAccessArg(c,'allow oc_1').cfg
 assert.equal(checkAccess(c,{source:'feishu',id:'ou_other',chatId:'oc_1',text:'你好'}).ok,true)
 c=applyAccessArg(c,'deny ou_vip').cfg
 assert.equal(checkAccess(c,{source:'feishu',id:'ou_vip',chatId:'oc_1',text:'你好'}).ok,false)
 c=applyAccessArg(c,'remove ou_vip').cfg
 assert.equal(checkAccess(c,{source:'feishu',id:'ou_vip',chatId:'oc_1',text:'你好'}).ok,true)
})

test('禁用命令：对所有入口生效，unblock 恢复',()=>{
 let c=applyAccessArg(DEFAULT_ACCESS,'block quit').cfg
 assert.deepEqual(c.blockedCommands,['/quit'])
 assert.equal(checkAccess(c,{source:'terminal',text:'/quit',command:'/quit'}).ok,false)
 assert.equal(checkAccess(c,{source:'feishu',text:'/quit',command:'/quit'}).ok,false)
 assert.equal(checkAccess(c,{source:'terminal',text:'/quit all',command:'/quit'}).ok,false)
 c=applyAccessArg(c,'unblock /quit').cfg
 assert.equal(checkAccess(c,{source:'terminal',text:'/quit',command:'/quit'}).ok,true)
})

test('设置与落盘：等级别名、list、reset、重启读取',()=>{
 assert.equal(normaliseLevel('完全控制'),'full')
 assert.equal(normaliseLevel('2'),'chat')
 assert.equal(normaliseLevel('3'),'readonly')
 assert.equal(normaliseLevel('4'),'off')
 assert.equal(normaliseLevel('瞎写'),null)
 let c=applyAccessArg(DEFAULT_ACCESS,'off').cfg
 c=applyAccessArg(c,'allow ou_a').cfg
 assert.equal(saveAccess(file('a.json'),c),true)
 assert.deepEqual(loadAccess(file('a.json')),c)
 assert.equal(applyAccessArg(c,'list').changed,false)
 assert.ok(renderAccess(c).includes('关闭外部'))
 const r=applyAccessArg(c,'reset')
 assert.equal(r.changed,true)
 assert.deepEqual(r.cfg,DEFAULT_ACCESS)
 writeFileSync(file('bad.json'),'{坏json')
 assert.deepEqual(loadAccess(file('bad.json')),DEFAULT_ACCESS)
})

test('可访问范围三档：全范围可读写、指定目录可读写、仅 Weekend 档外面全拒',async()=>{
 const ws=file('ws'),extra=file('design')
 mkdirSync(ws,{recursive:true});mkdirSync(extra,{recursive:true})
 writeFileSync(join(extra,'前端.txt'),'千层面优先','utf8')
 writeFileSync(join(extra,'web-motion-showcase-prompts.md'),'动效提示词','utf8')
 // 默认档 = 全范围：工作根外的绝对路径直接可读
 const all=tools(ws,async()=>false,{permissions:{read:'allow',write:'allow'}})
 assert.match(await all({tool:'read',path:join(extra,'前端.txt')}),/千层面优先/)
 assert.match(await all({tool:'read',path:join(extra,'web-motion-showcase-prompts.md')}),/动效提示词/)
 // 全范围也挡系统目录：档位放宽不等于哪里都能进
 await assert.rejects(()=>all({tool:'read',path:'C:/Windows/win.ini'}),/越界或链接|路径不可用/)
 await assert.rejects(()=>all({tool:'read',path:'C:/Program Files/x.txt'}),/越界或链接|路径不可用/)
 // 指定目录档：相对名从外根解析，绝对路径也认，写也放行
 const custom=tools(ws,async()=>false,{permissions:{read:'allow',write:'allow'},scope:'custom',extraRoots:[extra]})
 assert.match(await custom({tool:'read',path:'前端.txt'}),/千层面优先/)
 assert.match(await custom({tool:'read',path:join(extra,'前端.txt')}),/千层面优先/)
 assert.match(await custom({tool:'write',path:join(extra,'新文件.txt'),text:'x'}),/已新建/)
 // 没列进指定目录的外根一律拒绝
 await assert.rejects(()=>custom({tool:'read',path:file('ws/../../windows-不是我的.txt')}),/越界或链接|路径不可用/)
 // 仅 Weekend 档：外面全拒，列的指定目录也不认
 const proj=tools(ws,async()=>false,{permissions:{read:'allow',write:'allow'},scope:'project',extraRoots:[extra]})
 await assert.rejects(()=>proj({tool:'read',path:'前端.txt'}),/越界或链接|路径不可用/)
 await assert.rejects(()=>proj({tool:'read',path:join(extra,'前端.txt')}),/越界或链接|路径不可用/)
})

test('WK_EXT_WRITE=0 时外部根退成只读，写仍锁在工作根内',async()=>{
 const ws=file('ws2'),extra=file('design2')
 mkdirSync(ws,{recursive:true});mkdirSync(extra,{recursive:true})
 writeFileSync(join(extra,'只读.txt'),'看可以，改不行','utf8')
 const prev=process.env.WK_EXT_WRITE
 process.env.WK_EXT_WRITE='0'
 try{
  const t=tools(ws,async()=>false,{permissions:{read:'allow',write:'allow'},scope:'custom',extraRoots:[extra]})
  assert.match(await t({tool:'read',path:join(extra,'只读.txt')}),/看可以/)
  await assert.rejects(()=>t({tool:'write',path:join(extra,'不许写.txt'),text:'x'}),/越界或链接|路径不可用/)
 }finally{
  if(prev===undefined)delete process.env.WK_EXT_WRITE;else process.env.WK_EXT_WRITE=prev
 }
})

test('可访问范围：命令直选、轮换、别名、渲染与恢复默认',()=>{
 assert.equal(applyAccessArg(DEFAULT_ACCESS,'scope').cfg.scope,'custom')
 assert.equal(applyAccessArg(DEFAULT_ACCESS,'scope project').cfg.scope,'project')
 assert.match(applyAccessArg(DEFAULT_ACCESS,'scope project').message,/仅 Weekend 目录/)
 assert.equal(applyAccessArg(DEFAULT_ACCESS,'scope 全范围').cfg.scope,'all')
 assert.equal(applyAccessArg(DEFAULT_ACCESS,'scope 指定目录').cfg.scope,'custom')
 assert.equal(applyAccessArg(DEFAULT_ACCESS,'scope 瞎写一个').changed,false)
 const txt=renderAccess({...DEFAULT_ACCESS,scope:'project'})
 assert.match(txt,/可访问范围：仅 Weekend 目录/)
 assert.match(txt,/仅 Weekend 工作目录/)
 assert.match(renderAccess({...DEFAULT_ACCESS,scope:'all'}),/可访问范围：全范围.*→ 整个磁盘/)
 assert.equal(applyAccessArg({...DEFAULT_ACCESS,scope:'project'},'reset').cfg.scope,'all')
 // 列了指定目录就把工程档放宽到指定目录档，别让人以为白加了
 assert.equal(applyAccessArg({...DEFAULT_ACCESS,scope:'project'},'root C:/a').cfg.scope,'custom')
})

test.after(()=>rmSync(tmp,{recursive:true,force:true}))
