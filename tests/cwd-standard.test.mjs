// 工作目录标准与防乱翻测试（参考 Claude Code 的 cwd / additionalDirectories / glob / 可选 path 模型）
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {tools,validateToolCall,TOOL_SPECS} from '../src/tools/local-tools.mjs'
import {NATIVE_TOOLS} from '../src/llm/model-provider.mjs'
import {agent,buildWorkdirBlock} from '../src/core/agent-loop.mjs'
import {isConcurrencySafe} from '../src/tools/tool-executor.mjs'
import {DEFAULT_ACCESS} from '../src/security/access-control.mjs'
import {lookup,BASIC,AI_BLOCKED} from '../src/cli/command-registry.mjs'

const tmp=mkdtempSync(join(tmpdir(),'wk-cwd-std-'))
const ws=join(tmp,'main-ws'),sibling=join(tmp,'sibling-project')
mkdirSync(join(ws,'src'),{recursive:true})
mkdirSync(join(ws,'node_modules','junk'),{recursive:true})
mkdirSync(join(ws,'dist'),{recursive:true})
mkdirSync(sibling,{recursive:true})
writeFileSync(join(ws,'src','config.mjs'),'export const TOKEN_XYZ = "橘猫专属配置词"\n','utf8')
writeFileSync(join(ws,'node_modules','junk','fake.mjs'),'橘猫专属配置词 不该搜到这','utf8')
writeFileSync(join(ws,'dist','bundle.mjs'),'橘猫专属配置词 不该搜到这','utf8')
writeFileSync(join(sibling,'other.txt'),'橘猫专属配置词 在隔壁项目里','utf8')
writeFileSync(join(sibling,'extra-conf.mjs'),'额外目录里的内容 XYZ_EXTRA','utf8')

test('search 的 path 变为可选：省略时默认只搜主工作目录，不往隔壁项目钻',async()=>{
 assert.equal(validateToolCall({tool:'search',query:'橘猫'}),true)
 assert.ok(TOOL_SPECS.find(t=>t.name==='search').args.includes('path?'))
 const searchNative=NATIVE_TOOLS.find(t=>t.function.name==='search')
 assert.deepEqual(searchNative.function.parameters.required,['query'])
 const exec=tools(ws,async()=>true,{permissions:{read:'allow'},scope:'all'})
 const r=await exec({tool:'search',query:'橘猫专属配置词'})
 assert.match(r,/src\/config\.mjs:1:/)
 assert.ok(!r.includes('隔壁项目里'),'默认 search 绝不能搜到隔壁 sibling-project')
 assert.ok(!r.includes('node_modules')&&!r.includes('dist/bundle'),'默认 search 跳过 node_modules 与 dist 噪音目录')
 // 用户真给了外部绝对路径，全范围档照样允许（不破坏 /access all 契约）
 const extR=await exec({tool:'search',path:join(sibling,'other.txt'),query:'隔壁项目'})
 assert.match(extR,/隔壁项目/)
})

test('新增 glob 按文件名找文件：支持裸文件名跨子目录匹配，忽略噪音目录，走只读权限与并发安全',async()=>{
 assert.equal(validateToolCall({tool:'glob',pattern:'*.mjs'}),true)
 assert.throws(()=>validateToolCall({tool:'glob'}))
 assert.equal(isConcurrencySafe('glob'),true)
 assert.ok(NATIVE_TOOLS.some(t=>t.function.name==='glob'))
 const exec=tools(ws,async()=>true,{permissions:{read:'allow'}})
 const r=await exec({tool:'glob',pattern:'config.mjs'})
 assert.match(r,/src\/config\.mjs/)
 assert.ok(!r.includes('node_modules')&&!r.includes('dist/'),'glob 不把 node_modules/dist 里的文件塞给模型')
 const none=await exec({tool:'glob',pattern:'根本不存在-xyz.txt'})
 assert.match(none,/未找到/)&&assert.match(none,/不要换到其他盘/)
 const deny=tools(ws,async()=>false,{permissions:{read:'deny'}})
 await assert.rejects(()=>deny({tool:'glob',pattern:'*.mjs'}),/权限拒绝/)
})

test('search 未命中和触顶都给出诚实范围说明与防乱跑引导，不再只回干巴巴的「无匹配」',async()=>{
 const exec=tools(ws,async()=>true,{permissions:{read:'allow'}})
 const none=await exec({tool:'search',query:'绝对不存在的词ABC123'})
 assert.match(none,/无匹配（在/)
 assert.match(none,/已搜 \d+ 个文件/)
 assert.match(none,/不要直接去别的目录乱翻/)
 // 读不存在文件报错保留「文件不存在」并告知主工作目录
 await assert.rejects(()=>exec({tool:'read',path:'nope-nope-404.txt'}),new RegExp('文件不存在：.*'+ws.replace(/\\/g,'\\\\')))
})

test('Claude Code 风格 <env> 工作目录块：写明主目录、额外目录与跨目录纪律，去掉「全盘乱读」怂恿',()=>{
 const block=buildWorkdirBlock(ws,[sibling])
 assert.match(block,/<env>/)
 assert.ok(block.includes('主工作目录（Working directory）：'+ws))
 assert.ok(block.includes(sibling))
 assert.match(block,/工作目录纪律/)
 assert.match(block,/只有用户明确给了外部绝对路径/)
 assert.equal(DEFAULT_ACCESS.scope,'all','/access 默认全范围铁律保持不动')
})

test('agent 循环：system 注入工作目录块，additionalDirs 合并进工具允许根，模型在 custom 档也能读 /add-dir 目录',async()=>{
 let seenSys='',round=0,toolOut=''
 const res=await agent({
  root:ws,prompt:'看下我加进来的目录里的文件',scope:'custom',extraRoots:[],additionalDirs:[sibling],
  permissions:{read:'allow'},
  generate:async msgs=>{
   round++
   if(round===1){seenSys=msgs[0].content;return {content:'',toolCalls:[{id:'c1',name:'read',arguments:JSON.stringify({path:join(sibling,'extra-conf.mjs')})}]}}
   toolOut=msgs.filter(m=>m.role==='tool'||m.tool).map(m=>m.content).join('\n')
   return {content:'读到了喵'}
  },
 })
 assert.ok(seenSys.includes('主工作目录（Working directory）：'+ws),'system 含主工作目录')
 assert.ok(seenSys.includes(sibling),'system 额外工作目录列出 /add-dir 目录')
 assert.ok(seenSys.includes('工作目录纪律'))
 assert.ok(!seenSys.includes('你能读取本机任意磁盘文件'),'旧的怂恿全盘读提示已删除')
 assert.match(toolOut,/XYZ_EXTRA/,'additionalDirs 合并后 custom 档可直接读')
 assert.equal(typeof res==='string'?res:res.text,'读到了喵')
})

test('agent 工具路径报错回传时附带主工作目录引导，防止模型换盘瞎试',async()=>{
 let round=0,toolOut=''
 await agent({
  root:ws,prompt:'读个不存在的文件',permissions:{read:'allow'},
  generate:async msgs=>{
   round++
   if(round===1)return {content:'',toolCalls:[{id:'c1',name:'read',arguments:JSON.stringify({path:'missing-file-999.mjs'})}]}
   toolOut=msgs.filter(m=>m.role==='tool'||m.tool).map(m=>m.content).join('\n')
   return {content:'没找到，换个思路'}
  },
 })
 assert.match(toolOut,/工具失败：/)
 assert.ok(toolOut.includes('当前主工作目录')&&toolOut.includes('main-ws'),'错误提示里带当前主工作目录，模型不用再猜路径')
})

test('/add-dir 已注册进命令表、BASIC 菜单和 AI_BLOCKED（只给用户敲）',()=>{
 assert.ok(lookup('/add-dir'))
 assert.ok(BASIC.includes('add-dir'))
 assert.ok(AI_BLOCKED.has('add-dir'))
})

test.after(()=>rmSync(tmp,{recursive:true,force:true}))
