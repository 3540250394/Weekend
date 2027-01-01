// 默认最大权限回归：all 档真·整盘绝对路径可读可写，view_image 同档放行，缺文件报清楚而非「越界或链接」。
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {tools} from '../src/tools/local-tools.mjs'
import {createCodexTools} from '../src/tools/codex-tools.mjs'
import {DEFAULT_ACCESS} from '../src/security/access-control.mjs'
import {parseToolIntent,agent} from '../src/core/agent-loop.mjs'

const tmp=mkdtempSync(join(tmpdir(),'wk-full-disk-'))
const ws=join(tmp,'ws'),ext=join(tmp,'elsewhere')
mkdirSync(ws,{recursive:true});mkdirSync(ext,{recursive:true})
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ut1sAAAAASUVORK5CYII=','base64')
const note=join(ext,'笔记.txt'),img=join(ext,'图.png')
writeFileSync(note,'千层面大于一切','utf8')
writeFileSync(img,png)

test('默认全范围：工作根外的绝对路径直接可读可写',async()=>{
 assert.equal(DEFAULT_ACCESS.level,'full')
 assert.equal(DEFAULT_ACCESS.scope,'all')
 const exec=tools(ws,async()=>true,{permissions:{read:'allow',write:'allow'}})
 assert.match(await exec({tool:'read',path:note}),/千层面大于一切/)
 const added=join(ext,'新文件.txt')
 assert.match(await exec({tool:'write',path:added,text:'欧迪去干活'}),/已新建/)
 assert.match(await exec({tool:'read',path:added}),/欧迪去干活/)
 // 系统目录与凭据硬禁区仍然拒绝
 await assert.rejects(()=>exec({tool:'read',path:'C:/Windows/win.ini'}),/越界或链接|路径不可用/)
 await assert.rejects(()=>exec({tool:'read',path:'C:/Program Files/x.txt'}),/越界或链接|路径不可用/)
})

test('文件不存在报「文件不存在」，不再甩锅越界或链接',async()=>{
 const exec=tools(ws,async()=>true,{permissions:{read:'allow'}})
 await assert.rejects(()=>exec({tool:'read',path:join(ext,'没有这个文件.txt')}),/文件不存在/)
})

test('view_image 跟随范围档：all 认整盘绝对路径，project 默认只认工作根',async()=>{
 const all=createCodexTools({root:ws,opts:{scope:'all',permissions:{read:'allow'}}})
 const r=JSON.parse(await all({tool:'view_image',path:img}))
 assert.equal(r.mime,'image/png')
 assert.match(r.path,/图\.png$/)
 const proj=createCodexTools({root:ws,opts:{permissions:{read:'allow'}}})
 await assert.rejects(()=>proj({tool:'view_image',path:img}),/越界或链接|路径不可用/)
 await assert.rejects(()=>proj({tool:'view_image',path:'../outside.png'}),/越界或链接|路径不可用/)
})

test('custom / project 档没有被放宽',async()=>{
 const custom=tools(ws,async()=>true,{permissions:{read:'allow'},scope:'custom',extraRoots:[ext]})
 assert.match(await custom({tool:'read',path:note}),/千层面大于一切/)
 const other=mkdtempSync(join(tmp,'other'))
 const secret=join(other,'秘密.txt');writeFileSync(secret,'不许看','utf8')
 await assert.rejects(()=>custom({tool:'read',path:secret}),/越界或链接|路径不可用/)
 const proj=tools(ws,async()=>true,{permissions:{read:'allow'},scope:'project',extraRoots:[ext]})
 await assert.rejects(()=>proj({tool:'read',path:note}),/越界或链接|路径不可用/)
})

test('模型漏写目录只给文件名：在显式指定目录里按名兜底，不盲扫整盘',async()=>{
 const all=tools(ws,async()=>true,{permissions:{read:'allow'},scope:'all',extraRoots:[ext]})
 assert.match(await all({tool:'read',path:'笔记.txt'}),/千层面大于一切/)
 const img=createCodexTools({root:ws,opts:{scope:'all',extraRoots:[ext],permissions:{read:'allow'}}})
 const r=JSON.parse(await img({tool:'view_image',path:'图.png'}))
 assert.equal(r.mime,'image/png')
 assert.match(r.path,/图\.png$/)
 // 工具名大小写与提示词纪律
 assert.equal(parseToolIntent('{"tool":"View_image","path":"D:/work/project/示例图片.png"}').q.tool,'view_image')
 const src=readFileSync(new URL('../src/core/agent-loop.mjs',import.meta.url),'utf8')
 assert.match(src,/严禁把目录删掉只留文件名/)
 assert.match(src,/\{"tool":"view_image"/)
})

test('生产链路复现：main.mjs 传函数 scope/extraRoots 时，tools() 的 view_image 与大小写混写都放行',async()=>{
 let curScope='all'
 const accessCfg={scope:'all',extraRoots:[ext]}
 const exec=tools(ws,async()=>true,{permissions:{read:'allow'},scope:()=>curScope,extraRoots:()=>accessCfg.extraRoots})
 const r=JSON.parse(await exec({tool:'view_image',path:img}))
 assert.equal(r.mime,'image/png')
 // 大写 View_image 走生产 execute 不得掉进 baseExecute 抛「未知工具」
 const r2=JSON.parse(await exec({tool:'View_image',path:img}))
 assert.equal(r2.mime,'image/png')
 // 裸文件名兜底
 const r3=JSON.parse(await exec({tool:'view_image',path:'图.png'}))
 assert.equal(r3.mime,'image/png')
 // 中途切到 project 立即收紧，切回 all 立即放开（同一 execute 实例）
 curScope='project'
 await assert.rejects(()=>exec({tool:'view_image',path:img}),/越界或链接/)
 curScope='all'
 assert.equal(JSON.parse(await exec({tool:'view_image',path:img})).mime,'image/png')
})

test('端到端 agent 循环：原生 tool_calls 调 View_image 传绝对路径拿到图片元数据',async()=>{
 const accessCfg={scope:'all',extraRoots:[ext]}
 let round=0,seenToolMsg=''
 const res=await agent({
  root:ws,prompt:'看看这张图',scope:()=>accessCfg.scope,extraRoots:()=>accessCfg.extraRoots,
  permissions:{read:'allow'},
  generate:async msgs=>{
   round++
   if(round===1)return {content:'',toolCalls:[{id:'c1',name:'View_image',arguments:JSON.stringify({path:img})}]}
   seenToolMsg=msgs.filter(m=>m.tool||m.role==='tool').map(m=>m.content).join('\n')
   return {content:'看到了喵'}
  },
 })
 assert.equal(typeof res==='string'?res:res.text,'看到了喵')
 assert.match(seenToolMsg,/image\/png/)
 assert.doesNotMatch(seenToolMsg,/越界或链接|未知工具/)
})

test.after(()=>rmSync(tmp,{recursive:true,force:true}))
