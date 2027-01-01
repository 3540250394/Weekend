// 压测：MCP 按需调取。真凶是「109 个 MCP 工具 schema 一轮 11.7 万 token」，
// 所以这里钉死三件事：门户工具必须极短、默认不再全量直发、查/调/看参数三条路都通。
import test from 'node:test'
import assert from 'node:assert/strict'
import {GATE_SPECS,GATE_TOOL_NAMES,shouldGateMcp,summaryLine,indexLine,listText,resolveMcpName,helpText,runGate,GATE_MIN_TOOLS,mcpServerOf,mcpShort} from '../src/tools/mcp-gate.mjs'

// 造一批「跟真货一样肥」的 MCP 工具：每个 schema 三千字符上下，参数一堆枚举。
function fatTools(servers={chatcut_desktop:43,jianying:38,yipai:28}){
 const out=[]
 for(const [server,count] of Object.entries(servers)){
  for(let i=0;i<count;i++){
   const name=`mcp__${server}__tool_${i}`
   out.push({type:'function',function:{name,description:`${server} 的第 ${i} 个工具：把素材推上去、按时间线排版、导出成片，参数很多，别猜。`,parameters:{type:'object',required:['asset'],properties:{asset:{type:'string',description:'素材路径或 id，支持本地路径与云端 id 两种写法'},timeline:{type:'string',enum:['main','overlay','audio']},quality:{type:'string',enum:['draft','standard','high','ultra']},note:{type:'string',description:'备注，会写进项目元信息，导出时不影响画面只看日志'}}}}})
  }
 }
 return out
}

const fakeMcp=(tools,seen=[])=>({
 tools:()=>tools,
 instructions:()=>'',
 call:async(name,args)=>{seen.push({name,args});return `已调用 ${name}`},
})

test('门户开启的门槛：工具太少就别加一层',()=>{
 assert.equal(shouldGateMcp([]),false,'没有 MCP 工具时不该开')
 assert.equal(shouldGateMcp(fatTools({jianying:3})),false,'3 个工具直发更省心')
 assert.equal(shouldGateMcp(fatTools({jianying:GATE_MIN_TOOLS-1})),false,'不到门槛不开')
 assert.equal(shouldGateMcp(fatTools({jianying:GATE_MIN_TOOLS})),true,'过了门槛就开')
 assert.equal(shouldGateMcp(fatTools(),{}),true,'默认开')
 assert.equal(shouldGateMcp(fatTools(),{WK_MCP_LAZY:'0'}),false,'WK_MCP_LAZY=0 退回全量直发')
})

test('三个门户工具本身必须极短（它们每轮都要发）',()=>{
 const chars=JSON.stringify(GATE_SPECS).length
 assert.ok(chars<1600,`门户 schema 应远小于 1600 字符，实际 ${chars}`)
 assert.deepEqual([...GATE_TOOL_NAMES].sort(),['mcp_call','mcp_help','mcp_list'])
 for(const s of GATE_SPECS) assert.ok(s.function.description.length<120,`${s.function.name} 的描述太啰嗦`)
})

test('索引行：只报服务器和数量，不报每个工具',()=>{
 const tools=fatTools()
 const line=indexLine(tools,{gated:true})
 assert.ok(line.includes('chatcut_desktop 43'),'要报服务器和工具数')
 assert.ok(line.includes('按需调取'),'要说明这是按需')
 assert.ok(line.includes('mcp_list')&&line.includes('mcp_help')&&line.includes('mcp_call'),'要告诉模型怎么拿')
 assert.ok(line.length<400,`索引行要短，实际 ${line.length}`)
 assert.equal(indexLine(tools,{gated:false}),'','没开门户就不插这行')
})

test('mcp_list：无参给分组名字，带 query 给逐条说明，带 server 只切一块',()=>{
 const tools=fatTools()
 const all=listText(tools)
 assert.ok(all.includes('[jianying] 38 个'),'要按服务器分组')
 assert.ok(all.includes('共 109 个'),'要报总数')
 assert.ok(all.length<6000,`总览不能比 schema 还肥，实际 ${all.length}`)
 assert.ok(!all.includes('mcp__jianying__tool_0'),'总览只给短名，省字')
 const one=listText(tools,{query:'tool_7'})
 assert.ok(one.includes('mcp__jianying__tool_7'),'过滤后给全名，方便直接调用')
 assert.ok(one.includes('mcp_help'),'要提示下一步')
 const only=listText(tools,{server:'yipai'})
 assert.ok(only.includes('匹配 28 个'),'server 过滤要准')
 assert.ok(!only.includes('jianying'),'别串台')
 assert.ok(listText(tools,{query:'根本没有这个'}).includes('没有匹配'))
 assert.ok(listText([]).includes('没有连上'))
})

test('名字解析：全名、短名、服务器前缀都对得上，撞名不许瞎猜',()=>{
 const tools=fatTools()
 assert.equal(resolveMcpName('mcp__jianying__tool_3',tools).name,'mcp__jianying__tool_3','全名直通')
 assert.equal(resolveMcpName('tool_3',tools).error.includes('多个服务器'),true,'三个服务器都有 tool_3，必须报撞名')
 const one=fatTools({jianying:38})
 assert.equal(resolveMcpName('tool_3',one).name,'mcp__jianying__tool_3','唯一短名要能解析')
 assert.equal(resolveMcpName('jianying__tool_5',one).name,'mcp__jianying__tool_5','server__tool 也要认')
 assert.equal(resolveMcpName('tool_999',one).error.includes('没有叫'),true,'不存在要说清楚')
 assert.equal(resolveMcpName('',one).error.includes('没给工具名'),true,'空名要拦')
})

test('mcp_help：把完整参数说明给出来，别让模型靠猜',()=>{
 const tools=fatTools({jianying:38})
 const txt=helpText('tool_12',tools)
 assert.ok(txt.includes('required'),'要带必填')
 assert.ok(txt.includes('timeline'),'要带参数名')
 assert.ok(txt.includes('enum'),'要带枚举')
 assert.ok(helpText('没有这个',tools).includes('没有叫'),'查不到要说人话')
})

test('mcp_call：短名解析后转发，参数原样给',async()=>{
 const tools=fatTools({jianying:38})
 const seen=[]
 const res=await runGate({name:'mcp_call',args:{name:'tool_6',arguments:{asset:'a.mp4',quality:'high'}},mcp:fakeMcp(tools,seen),specs:tools})
 assert.equal(res,'已调用 mcp__jianying__tool_6')
 assert.deepEqual(seen[0].args,{asset:'a.mp4',quality:'high'},'参数不许被吞')
 const noArgs=await runGate({name:'mcp_call',args:{name:'tool_6'},mcp:fakeMcp(tools,seen),specs:tools})
 assert.equal(noArgs,'已调用 mcp__jianying__tool_6','不给 arguments 也要能调')
})

test('门户工具不该抢常规工具的分发',async()=>{
 assert.equal(await runGate({name:'read',args:{},mcp:fakeMcp([]),specs:[]}),null,'非门户名返回 null')
 assert.ok((await runGate({name:'mcp_call',args:{name:'x'},mcp:null,specs:[]})).includes('MCP 未连接'))
})

test('端到端：真跑一次 agent，发出去的 tools 里不许出现全量 mcp__ 工具',async()=>{
 const {agent}=await import('../src/core/agent-loop.mjs')
 const tools=fatTools()
 const sent=[]
 delete process.env.WK_MCP_LAZY
 await agent({root:process.cwd(),prompt:'看看有没有剪映工具',generate:async(msgs,sig,onDelta,opts)=>{
  sent.push(opts?.tools||[])
  return {content:'收到喵',text:'收到喵',usage:{input_tokens:1,output_tokens:1}}
 },approve:async()=>true,maxRounds:1,identity:'',history:[],emit:()=>{},context:{},autoCompact:false,mcp:fakeMcp(tools)})
 const names=(sent[0]||[]).map(t=>t.function?.name)
 assert.equal(names.filter(n=>String(n).startsWith('mcp__')).length,0,'109 个 MCP 工具不该再全量塞进请求')
 for(const g of GATE_TOOL_NAMES) assert.ok(names.includes(g),`门户 ${g} 必须在`)
 const size=JSON.stringify(sent[0]).length
 assert.ok(size<12000,`tools 体积要压住，实际 ${size} 字符`)
})

test('老开关：WK_MCP_LAZY=0 时回到全量直发（给排查留后路）',async()=>{
 const {agent}=await import('../src/core/agent-loop.mjs')
 const tools=fatTools({jianying:38})
 const sent=[]
 process.env.WK_MCP_LAZY='0'
 await agent({root:process.cwd(),prompt:'x',generate:async(msgs,sig,onDelta,opts)=>{
  sent.push(opts?.tools||[])
  return {content:'ok',usage:{input_tokens:1,output_tokens:1}}
 },approve:async()=>true,maxRounds:1,identity:'',history:[],emit:()=>{},context:{},autoCompact:false,mcp:fakeMcp(tools),window:200000})
 const names=(sent[0]||[]).map(t=>t.function?.name)
 assert.equal(names.filter(n=>String(n).startsWith('mcp__')).length,38,'关掉按需后应恢复全量 38 个')
 delete process.env.WK_MCP_LAZY
})

test('省下的钱是真的：109 个工具的 schema 对比门户',()=>{
 const tools=fatTools()
 const before=JSON.stringify(tools).length
 const after=JSON.stringify(GATE_SPECS).length+indexLine(tools,{gated:true}).length
 const ratio=after/before
 assert.ok(ratio<0.02,`门户开销应不到原来的 2%，实际 ${(ratio*100).toFixed(2)}%`)
})
