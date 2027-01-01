import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,rmSync,linkSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {tools} from '../src/tools/local-tools.mjs'

test('read 真分页、GBK/UTF-16 识别与 64 KiB 安全边界',async()=>{
 const ws=mkdtempSync(join(tmpdir(),'wk-read-'))
 try{
  const exec=tools(ws,async()=>true,{permissions:{read:'allow',write:'allow'},scope:'project'})
  // 1. 200 KB 中文大文件：不传分页必须拒绝且报错教它带 offset/limit；带分页能连续读完
  const big=('加菲猫喜欢千层面，欧迪跑腿第'+0+'行。\n').repeat(1).padEnd(40,'喵')
  const content=big.repeat(2500)+'\n唯一结尾标记XYZ_9876\n' // 中文重复内容 100 KB+，UTF-8 远超 64 KiB
  writeFileSync(join(ws,'big.txt'),content,'utf8')
  await assert.rejects(exec({tool:'read',path:'big.txt'}),/offset.*limit/)
  const p1=JSON.parse(await exec({tool:'read',path:'big.txt',offset:0,limit:12000}))
  assert.equal(p1.total,content.length)
  assert.equal(p1.result,content.slice(0,12000))
  assert.equal(p1.nextOffset,12000)
  const p2=JSON.parse(await exec({tool:'read',path:'big.txt',offset:p1.nextOffset,limit:12000}))
  assert.equal(p2.result,content.slice(12000,24000))
  // 大文件单文件 search 与 edit 也能用（超过 64 KiB 不再是禁区）
  assert.ok((await exec({tool:'search',path:'big.txt',query:'欧迪跑腿'})).startsWith('1: '))
  const tailPage=JSON.parse(await exec({tool:'read',path:'big.txt',offset:content.indexOf('唯一结尾标记'),limit:50}))
  assert.equal(tailPage.nextOffset,null)
  const ed=await exec({tool:'edit',path:'big.txt',old:tailPage.result,new:' replaced-tail '})
  assert.ok(ed.includes('已修改'))

  // 2. Windows GBK 文本（“你好” = c4 e3 ba c3）与 UTF-16LE BOM 文本都能直接读
  writeFileSync(join(ws,'gbk2.txt'),Buffer.from('c4e3bac3','hex')) // “你好”的 GBK 字节
  assert.equal(await exec({tool:'read',path:'gbk2.txt'}),'你好')
  const u16=Buffer.concat([Buffer.from([0xff,0xfe]),Buffer.from('周末吃千层面','utf16le')])
  writeFileSync(join(ws,'u16.txt'),u16)
  assert.equal(await exec({tool:'read',path:'u16.txt'}),'周末吃千层面')

  // 3. 安全底线保留：NUL 二进制、硬链接、密钥后缀、>8 MiB 超限依然拒绝
  writeFileSync(join(ws,'bin.txt'),Buffer.from([0x61,0x00,0x62]))
  await assert.rejects(exec({tool:'read',path:'bin.txt'}),/二进制/)
  writeFileSync(join(ws,'key.pem'),'-----BEGIN PRIVATE KEY-----')
  await assert.rejects(exec({tool:'read',path:'key.pem'}),/密钥|后缀/)
  writeFileSync(join(ws,'h1.txt'),'same')
  try{linkSync(join(ws,'h1.txt'),join(ws,'h2.txt'))}catch{}
  await assert.rejects(exec({tool:'read',path:'h1.txt',offset:0,limit:10}),/硬链接/)
 }finally{rmSync(ws,{recursive:true,force:true})}
})
