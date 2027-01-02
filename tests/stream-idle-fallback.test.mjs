// 回归：上游发了 SSE 响应头却一包都不回时，空闲看门狗必须及时切非流式，不能干等三分钟。
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import {remoteChat} from '../src/core/remote-chat.mjs'

test('流式只回响应头不回包：短空闲超时切非流式兜底并返回正文', async t => {
 let streamHits = 0, nonStreamHits = 0
 const server = http.createServer((req, res) => {
  let raw = ''
  req.on('data', c => { raw += c })
  req.on('end', () => {
   const body = JSON.parse(raw || '{}')
   if (body.stream === false) {
    nonStreamHits++
    res.writeHead(200, {'content-type': 'application/json'})
    res.end(JSON.stringify({choices: [{finish_reason: 'stop', message: {content: '非流式兜底回来啦'}}], usage: {total_tokens: 3}}))
    return
   }
   streamHits++
   res.writeHead(200, {'content-type': 'text/event-stream'})
   res.flushHeaders()
   // 故意不写任何 data，模拟 whale 网关流式挂死
  })
 })
 await new Promise(r => server.listen(0, '127.0.0.1', r))
 const port = server.address().port
 t.after(() => new Promise(r => { server.closeAllConnections?.(); server.close(r) }))
 const gen = remoteChat('mock', `http://127.0.0.1:${port}/v1`, 'k', {allowLoopbackHttp: true, reasoningEffort: 'off', streamIdleTimeoutMs: 60})
 const out = await gen([{role: 'user', content: 'hi'}], new AbortController().signal, () => {}, {meta: true})
 assert.equal(out.content, '非流式兜底回来啦')
 assert.equal(streamHits, 1)
 assert.equal(nonStreamHits, 1)
 assert.equal(gen.lastStream.didFallBackToNonStreaming, true)
})

test('流式请求连响应头都不回：首包超时切非流式兜底，不原地干等', async t => {
 let streamHits = 0, nonStreamHits = 0
 const server = http.createServer((req, res) => {
  let raw = ''
  req.on('data', c => { raw += c })
  req.on('end', () => {
   const body = JSON.parse(raw || '{}')
   if (body.stream === false) {
    nonStreamHits++
    res.writeHead(200, {'content-type': 'application/json'})
    res.end(JSON.stringify({choices: [{finish_reason: 'stop', message: {content: '首包超时兜底成功'}}], usage: {total_tokens: 3}}))
    return
   }
   streamHits++
   // 故意连响应头都不发，模拟上游请求卡死在网关队列
  })
 })
 await new Promise(r => server.listen(0, '127.0.0.1', r))
 const port = server.address().port
 t.after(() => new Promise(r => { server.closeAllConnections?.(); server.close(r) }))
 const gen = remoteChat('mock', `http://127.0.0.1:${port}/v1`, 'k', {allowLoopbackHttp: true, reasoningEffort: 'off', firstByteTimeoutMs: 60, nonStreamTimeoutMs: 2000})
 const out = await gen([{role: 'user', content: 'hi'}], new AbortController().signal, () => {}, {meta: true})
 assert.equal(out.content, '首包超时兜底成功')
 assert.equal(streamHits, 1)
 assert.equal(nonStreamHits, 1)
 assert.equal(gen.lastStream.didFallBackToNonStreaming, true)
})
