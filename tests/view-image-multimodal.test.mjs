import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,rmSync,readFileSync} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {agent,imageBlocksFromToolResult} from '../src/core/agent-loop.mjs'
import {buildContext,estimateMessages,renderLayer} from '../src/core/context.mjs'

// 极简合法 PNG（72x72 由 IHDR 声明），view_image 只嗅探 mime/尺寸，测试只需验证像素数据原样入模
const PNG=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAEgAAABIAAABwNwCAAABHGhEQVR4nO3BMQEAAADCoPVPbQ0PoAAAAAAAAAAAAAAAAAAAfg0MAAETECABAAAAAElFTkSuQmCC','base64')
const tmp=mkdtempSync(path.join(os.tmpdir(),'wk-mm-img-'))
const img1=path.join(tmp,'a.png'),img2=path.join(tmp,'b.png')
writeFileSync(img1,PNG);writeFileSync(img2,PNG)
test.after(()=>rmSync(tmp,{recursive:true,force:true}))

test('view_image 提取多模态图片块：带真 base64 data_url，失败结果不产出图片',()=>{
 const blocks=imageBlocksFromToolResult('view_image',JSON.stringify({path:img1,mime:'image/png',width:72,height:72}))
 assert.equal(blocks.length,1)
 assert.equal(blocks[0].role,'user')
 const urls=blocks[0].content.filter(b=>b.type==='image_url').map(b=>b.image_url.url)
 assert.equal(urls.length,1)
 assert.equal(urls[0],'data:image/png;base64,'+PNG.toString('base64'))
 assert.deepEqual(imageBlocksFromToolResult('View_image','工具失败：越界或链接'),[])
 assert.deepEqual(imageBlocksFromToolResult('read',JSON.stringify({path:img1})),[])
})

test('上下文构建保留图片数组 content，token 估算不把图片当 4 字符，摘要不含 base64',()=>{
 const msg={role:'user',content:[{type:'text',text:'看图'},{type:'image_url',image_url:{url:'data:image/png;base64,'+PNG.toString('base64')}}]}
 const built=buildContext({messages:[msg],system:'s',context:{enabled:true,softCapTokens:64000},window:128000})
 const found=built.messages.find(m=>Array.isArray(m.content))
 assert.ok(found,'buildContext 后必须仍是多模态数组')
 assert.equal(found.content[1].image_url.url.startsWith('data:image/png;base64,'),true)
 const tok=estimateMessages([msg])
 assert.ok(tok>=1200,`图片 token 估算应 >=1200，实际 ${tok}`)
 const sum=renderLayer(msg,'SUMMARY',{summaryChars:100},0)
 assert.match(sum.content,/图片/)
 assert.doesNotMatch(sum.content,/base64|iVBOR/)
})

test('原生 agent 循环：并行两个 view_image，tool 回包全部在前、图片像素块在后且不截断',async()=>{
 const accessCfg={scope:'all',extraRoots:[tmp]}
 let round=0
 let round2Msgs=null
 const res=await agent({
  root:tmp,prompt:'看图',minDeepChars:0,scope:()=>accessCfg.scope,extraRoots:()=>accessCfg.extraRoots,
  permissions:{read:'allow'},
  generate:async msgs=>{
   round++
   if(round===1)return {content:'',toolCalls:[
    {id:'c1',name:'View_image',arguments:JSON.stringify({path:img1})},
    {id:'c2',name:'view_image',arguments:JSON.stringify({path:img2})},
   ]}
   round2Msgs=msgs
   return {content:'两张都看到了喵'}
  },
 })
 assert.equal(res,'两张都看到了喵')
 assert.equal(round,2)
 const isImgMsg=m=>Array.isArray(m?.content)&&m.content.some(b=>b?.type==='image_url')
 const roles=round2Msgs.map(m=>m.role)
 const firstImg=round2Msgs.findIndex(isImgMsg)
 assert.ok(firstImg>0,'第 2 轮请求必须带图片像素消息')
 // 图片消息之前不能出现夹在 tool 回包中间的其他 user 消息
 const lastTool=roles.lastIndexOf('tool')
 assert.ok(lastTool<firstImg,`tool 回包必须全部在图片 user 消息之前：roles=${roles.join(',')}`)
 const imgs=round2Msgs.filter(isImgMsg)
 assert.equal(imgs.length,2)
 for(const m of imgs){
  const u=m.content.find(b=>b.type==='image_url')?.image_url?.url
  assert.equal(u,'data:image/png;base64,'+PNG.toString('base64'))
 }
})

test('旧 JSON 工具协议同样附带图片像素块',async()=>{
 let round=0,round2Msgs=null
 const res=await agent({
  root:tmp,prompt:'看图',minDeepChars:0,
  generate:async msgs=>{
   round++
   if(round===1)return {content:JSON.stringify({tool:'view_image',path:img1})}
   round2Msgs=msgs
   return {content:'看到了'}
  },
 })
 assert.equal(res,'看到了')
 const imgMsg=(round2Msgs||[]).find(m=>Array.isArray(m?.content)&&m.content.some(b=>b?.type==='image_url'))
 assert.ok(imgMsg,'旧协议第 2 轮也必须带图片像素')
 assert.equal(imgMsg.content.find(b=>b.type==='image_url').image_url.url.startsWith('data:image/png;base64,'),true)
})
