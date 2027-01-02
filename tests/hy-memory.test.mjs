import test from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {hyConfig, buildServerEnv, extractMemoryItems, extractList, formatRecallBlock, HyMemoryBridge} from '../src/memory/hy-memory.mjs'
import {lookup, helpText, completerFor, aiActionCatalog, BASIC, pickerCommands} from '../src/cli/command-registry.mjs'

const jsonRes = (obj, status = 200) => ({ok: status >= 200 && status < 300, status, async json(){ return obj }})

function fakeChild(){
 const c = new EventEmitter()
 c.exitCode = null
 c.stderr = new EventEmitter()
 c.stdout = new EventEmitter()
 c.killedWith = []
 c.kill = sig => { c.killedWith.push(sig); c.exitCode = 0; queueMicrotask(() => c.emit('exit', 0)); return true }
 return c
}

function baseCfg(over = {}){
 return hyConfig({WK_HY_MEMORY:'1'}, {dataDir:'D:\\hy-memory-test-tmp', ...over})
}

test('Hy-Memory 配置：默认落在 D 盘、本地 llama-server、pro 模式且不开图库', () => {
 const c = hyConfig({})
 assert.equal(c.dataDir, 'D:\\hy-memory\\data')
 assert.equal(c.mode, 'pro')
 assert.equal(c.writerModel, 'hy-memory-30b')
 assert.equal(c.embedModel, 'qwen3-embedding:0.6b')
 assert.equal(c.embedDims, 1024)
 assert.equal(c.port, 19527)
 const env = buildServerEnv(c)
 assert.equal(env.MEMORY_LOG_STREAM, 'stderr')
 assert.equal(env.MEMORY_ENABLE_GRAPH, 'false')
 assert.equal(env.MEMORY_LLM_BASE_URL, 'http://127.0.0.1:11435/v1')
 assert.equal(env.MEMORY_EMBEDDER_BASE_URL, 'http://127.0.0.1:11436/v1')
 assert.ok(Number(env.MEMORY_AGENT_MAX_TOKENS) >= 1024)
 assert.equal(env.RECONCILE_ENABLED, 'false')
 assert.equal(env.MEMORY_ENABLE_INTENTION, 'false')
 assert.ok(env.MEMORY_DATA_DIR.startsWith('D:'))
 assert.ok(env.HF_HOME.startsWith('D:'))
})

test('结果规整：兼容数组与分组两种 memories，并合并 facts/experiences 去重', () => {
 const a = extractMemoryItems({memories:[{id:'1',content:'猫爱吃千层面',score:0.8},{content:''}]})
 assert.equal(a.length, 1)
 const b = extractMemoryItems({memories:{normal:[{memory_id:'2',content:'用户叫小明'}],profile:[{memory_id:'2',content:'用户叫小明'}]}})
 assert.equal(b.length, 1)
 assert.equal(b[0].id, '2')
 const lst = extractList({vdb:{memories:[{id:'x',content:'一条'}],total:42}})
 assert.equal(lst.items.length, 1)
 assert.equal(lst.total, 42)
})

test('召回块格式：带冲突让位提示、受字符预算约束，空结果不注入空标签', () => {
 assert.equal(formatRecallBlock({memories:[]}), '')
 const block = formatRecallBlock({memories:Array.from({length:10},(_,i)=>({id:String(i),layer:'FACT',content:'偏好记录'+i+'：'.padEnd(80,'长')}))},{maxChars:300})
 assert.ok(block.startsWith('<长期记忆>'))
 assert.ok(block.includes('以本轮为准'))
 assert.ok(block.length <= 360, '实际长度 '+block.length)
 assert.ok(block.endsWith('</长期记忆>'))
})

test('生命周期：健康且是官方 server 时直接复用，不重复 spawn', async () => {
 const calls = []
 const fetchImpl = async (url) => {
  calls.push(url)
  if(url.endsWith('/healthz')) return jsonRes({status:'ok'})
  if(url.endsWith('/info')) return jsonRes({name:'hy-memory-server',version:'2.0.17'})
  throw new Error('unexpected '+url)
 }
 let spawned = 0
 const b = new HyMemoryBridge({config:baseCfg(), fetchImpl, spawnImpl(){ spawned++; return fakeChild() }})
 const r = await b.ensureServer()
 assert.equal(r.started, false)
 assert.equal(spawned, 0)
})

test('生命周期：健康检查通但端口被非 hy-memory 服务占用时直接报错', async () => {
 const fetchImpl = async url => url.endsWith('/healthz') ? jsonRes({status:'ok'}) : jsonRes({name:'other-app'})
 const b = new HyMemoryBridge({config:baseCfg(), fetchImpl, spawnImpl(){ throw new Error('不应 spawn') }})
 await assert.rejects(() => b.ensureServer(), /端口 .* 被其他服务占用/)
})

test('生命周期：冷启动同时拉起 30B 写入模型、嵌入模型与官方 server，stop 杀自己起的全部子进程', async () => {
 let healthy = false, writerHealthy = false, embedHealthy = false
 const spawnedBins = [], spawnedArgs = [], spawnedEnvs = []
 const fakeSpawn = (bin, args, opts) => {
  const c = fakeChild()
  spawnedBins.push(String(bin))
  spawnedArgs.push(args)
  spawnedEnvs.push(opts.env)
  setTimeout(() => {
   if(args.includes('hy_memory.server')) healthy = true
   else if(args.includes('--embedding')) embedHealthy = true
   else writerHealthy = true
  }, 120)
  return c
 }
 let hCalls = 0
 const wrapped = async (url) => {
  const s = String(url)
  if(s.endsWith(':11435/health')) return writerHealthy ? jsonRes({status:'ok'}) : jsonRes({},503)
  if(s.endsWith(':11436/health')) return embedHealthy ? jsonRes({status:'ok'}) : jsonRes({},503)
  if(s.endsWith('/healthz')){ hCalls++; return (hCalls >= 2 && healthy) ? jsonRes({status:'ok'}) : jsonRes({},503) }
  if(s.endsWith('/info')) return jsonRes({name:'hy-memory-server'})
  throw new Error('unexpected '+s)
 }
 const cfg = baseCfg()
 const b = new HyMemoryBridge({config:cfg, fetchImpl:wrapped, spawnImpl:fakeSpawn, fsImpl:{mkdirSync(){}, appendFileSync(){}}})
 const r = await b.ensureServer({startTimeoutMs:10000})
 assert.equal(r.started, true)
 assert.ok(spawnedArgs.some(a => a.includes('--embedding')), '冷启动必须自动拉起嵌入 llama-server')
 const pyIdx = spawnedArgs.findIndex(a => a.includes('-m') && a.includes('hy_memory.server'))
 assert.ok(pyIdx >= 0, '必须拉起 hy_memory.server')
 assert.equal(spawnedEnvs[pyIdx].MEMORY_LOG_STREAM, 'stderr')
 const childRef = b.child, writerRef = b.writerChild, embedRef = b.embedChild
 await b.stop()
 assert.ok(childRef.killedWith.includes('SIGTERM'))
 assert.ok(writerRef.killedWith.includes('SIGTERM'))
 assert.ok(embedRef.killedWith.includes('SIGTERM'))
})

test('写入队列：并发三次 add 严格串行执行，自动写入失败绝不抛出', async () => {
 let active = 0, maxActive = 0, seq = []
 let storedCounter = 0
 const store = new Map()
 const fetchImpl = async (url, opt = {}) => {
  if(url.endsWith('/healthz')) return jsonRes({status:'ok'})
  if(url.endsWith('/info')) return jsonRes({name:'hy-memory-server'})
  if(url.endsWith('/api/v1/add')){
   active++; maxActive = Math.max(maxActive, active)
   const body = JSON.parse(opt.body)
   seq.push(body.data)
   await new Promise(r => setTimeout(r, 40))
   const id = 'mem-' + (++storedCounter)
   store.set(id, {memory_id:id, content:'记住：'+body.data})
   active--
   return jsonRes({memory_id:id})
  }
  if(url.includes('/api/v1/memories/')){
   const id = decodeURIComponent(url.split('/api/v1/memories/')[1].split('?')[0])
   return jsonRes(store.get(id))
  }
  if(url.endsWith('/api/v1/search')) return jsonRes({memories:[{id:'a',content:'命中记忆',score:0.77}]})
  throw new Error('unexpected '+url)
 }
 const b = new HyMemoryBridge({config:baseCfg(), fetchImpl})
 const [r1, r2] = await Promise.all([b.add('第一句'), b.add('第二句')])
 assert.equal(maxActive, 1)
 assert.deepEqual(seq, ['第一句', '第二句'])
 assert.equal(r1.items[0].content, '记住：第一句')
 assert.equal(b.counters.written, 2)

 // 注入一次 500 失败：addAsync 必须 resolve 而不是 reject
 const badFetch = async (url, opt) => {
  if(String(url).endsWith('/api/v1/add')) return jsonRes({error:'模型超时了'}, 500)
  return fetchImpl(url, opt)
 }
 const b2 = new HyMemoryBridge({config:baseCfg(), fetchImpl:badFetch})
 const res = await b2.addAsync('会失败的一句')
 assert.equal(res.ok, false)
 assert.equal(b2.counters.failed, 1)
 assert.match(b2.counters.lastError, /模型超时/)
})

test('检索与增删改查：search 单 query 零改写负载，recallText 失败返回空串不阻塞聊天', async () => {
 const seen = []
 const fetchImpl = async (url, opt = {}) => {
  seen.push({url:String(url), method:opt.method||'GET', body:opt.body?JSON.parse(opt.body):null})
  if(url.endsWith('/healthz')) return jsonRes({status:'ok'})
  if(url.endsWith('/info')) return jsonRes({name:'hy-memory-server'})
  if(url.endsWith('/api/v1/search')) return jsonRes({memories:[{id:'abcdef123456',content:'用户主力模型是本地 hy',score:0.81,layer:'FACT'}]})
  if(opt.method === 'DELETE') return jsonRes({deleted:true})
  if(opt.method === 'PUT') return jsonRes({ok:true})
  throw new Error('unexpected '+url)
 }
 const b = new HyMemoryBridge({config:baseCfg(), fetchImpl})
 const block = await b.recallText('主力模型')
 assert.ok(block.includes('用户主力模型是本地 hy'))
 const sReq = seen.find(x => x.url.endsWith('/api/v1/search'))
 assert.deepEqual(sReq.body.user_ids, ['weekend-user'])
 assert.equal(sReq.body.query, '主力模型')
 assert.equal(sReq.body.queries, undefined)
 await b.remove('abcdef123456')
 assert.equal(seen.at(-1).method, 'DELETE')

 const bDead = new HyMemoryBridge({config:baseCfg({port:19999}), fetchImpl:async()=>{ throw new Error('connect ECONNREFUSED') }, spawnImpl:()=>{ throw new Error('no spawn') }})
 bDead.ensureServer = async()=>{ throw new Error('服务未起') }
 assert.equal(await bDead.recallText('任何词'), '')
})

test('只读操作只查热服务：服务没起时快速报错，不冷启动 30B 写入模型', async () => {
 let spawned = 0
 const b = new HyMemoryBridge({
  config: baseCfg(),
  fetchImpl: async () => { throw new Error('connect ECONNREFUSED') },
  spawnImpl: () => { spawned++; throw new Error('只读操作不应 spawn') },
 })
 await assert.rejects(() => b.search('偏好'), /\/memory start/)
 await assert.rejects(() => b.list({ limit: 8 }), /\/memory start/)
 await assert.rejects(() => b.profile(), /\/memory start/)
 assert.equal(spawned, 0)
})

test('后台写入立即计入队列，addAsync 不阻塞调用方', async () => {
 let release
 const gate = new Promise(r => { release = r })
 const b = new HyMemoryBridge({
  config: baseCfg(),
  fetchImpl: async url => {
   if(String(url).endsWith('/healthz')) return jsonRes({status:'ok'})
   if(String(url).endsWith('/info')) return jsonRes({name:'hy-memory-server'})
   if(String(url).endsWith('/api/v1/add')) { await gate; return jsonRes({memory_id:'m1'}) }
   throw new Error('unexpected ' + url)
  },
 })
 const pending = b.addAsync('记住爹味偏好', { withItems: false })
 assert.equal(b.queueDepth, 1)
 assert.equal(typeof pending.then, 'function')
 release()
 const res = await pending
 assert.equal(res.ok, true)
 assert.equal(b.queueDepth, 0)
})

test('终端界面三处可见：/memory 在 lookup、helpText、Tab 补全、模型动作目录里都指向新 SDK 用法', () => {
 const meta = lookup('/memory')
 assert.ok(meta, '/memory 必须注册')
 assert.match(meta.help, /add/)
 assert.match(meta.help, /search/)
 assert.doesNotMatch(meta.args, /分域记忆/)
 assert.ok(completerFor()('/mem')[0].includes('/memory'))
 assert.ok(helpText({all:true}).includes('/memory'))
 assert.ok(BASIC.includes('memory'), '/memory 必须在 BASIC 白名单里，进默认 /help、/ 菜单与选择器')
 assert.ok(pickerCommands().memory)
 assert.ok(helpText().includes('/memory'))
 assert.ok(JSON.stringify(aiActionCatalog()).includes('memory'))
})
