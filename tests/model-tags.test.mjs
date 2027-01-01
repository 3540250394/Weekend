// 模型标记与执行底座：存 WK_HOME/models.json，标记是自由文本，底座位是一个模型名。
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {emptyModelConfig,loadModelConfig,saveModelConfig,setTag,tagOf,setExec,execModel,resolveByTag} from '../src/llm/model-tags.mjs'

test('标记：设、覆盖、清除，空名字不写',()=>{
 let c=emptyModelConfig()
 c=setTag(c,'gpt-6.3-astra','持续模式与小说')
 assert.equal(tagOf(c,'gpt-6.3-astra'),'持续模式与小说')
 c=setTag(c,'gpt-6.3-astra','写小说')
 assert.equal(tagOf(c,'gpt-6.3-astra'),'写小说','同名再设就是覆盖')
 c=setTag(c,'gpt-6.3-astra','off')
 assert.equal(tagOf(c,'gpt-6.3-astra'),'','off 等于清除')
 c=setTag(c,'claude-opus-5-5','')
 assert.equal(tagOf(c,'claude-opus-5-5'),'')
 assert.deepEqual(setTag(c,'','x').tags,c.tags)
})

test('执行底座：设置、清除、空白当没设',()=>{
 let c=setExec(emptyModelConfig(),'deepseek-v4.1-flash-1214')
 assert.equal(execModel(c),'deepseek-v4.1-flash-1214')
 c=setExec(c,'   ')
 assert.equal(execModel(c),'')
})

test('按标记找模型：唯一命中才换，多个命中不猜',()=>{
 let c=emptyModelConfig()
 c=setTag(c,'gpt-6.3-astra','持续模式与小说')
 c=setTag(c,'claude-opus-5-5','学习研究与讨论')
 c=setTag(c,'gpt-5.6-terra','学习专用')
 const rows=['gpt-6.3-astra','claude-opus-5-5','gpt-5.6-terra']
 assert.equal(resolveByTag('小说',rows,c),'gpt-6.3-astra')
 assert.equal(resolveByTag('持续模式',rows,c),'gpt-6.3-astra')
 assert.equal(resolveByTag('讨论',rows,c),'claude-opus-5-5')
 assert.equal(resolveByTag('学习',rows,c),'','两个都带「学习」就不猜')
 assert.equal(resolveByTag('不存在',rows,c),'')
 assert.equal(resolveByTag('',rows,c),'')
})

test('落盘：目录不存在也能建，读回来结构和默认值都对',()=>{
 const dir=mkdtempSync(path.join(tmpdir(),'wk-model-cfg-'))
 const file=path.join(dir,'nested','models.json')
 let c=emptyModelConfig()
 c=setTag(c,'gpt-6.3-astra','持续模式与小说')
 c=setExec(c,'deepseek-v4.1-flash-1214')
 assert.equal(saveModelConfig(file,c),true)
 const back=loadModelConfig(file)
 assert.deepEqual(back,{tags:{'gpt-6.3-astra':'持续模式与小说'},exec:'deepseek-v4.1-flash-1214',main:'',group:''})
 assert.match(readFileSync(file,'utf8'),/"exec": "deepseek-v4.1-flash-1214"/)
})

test('坏文件不炸：不是 JSON / 缺字段 / 空标记都退回默认',()=>{
 const dir=mkdtempSync(path.join(tmpdir(),'wk-model-cfg-'))
 const bad=path.join(dir,'bad.json')
 writeFileSync(bad,'{oops','utf8')
 assert.deepEqual(loadModelConfig(bad),{tags:{},exec:'',main:'',group:''})
 const partial=path.join(dir,'partial.json')
 writeFileSync(partial,JSON.stringify({tags:{'a':'  ','b':'标签','c':null},exec:null}),'utf8')
 assert.deepEqual(loadModelConfig(partial),{tags:{b:'标签'},exec:'',main:'',group:''})
 assert.deepEqual(loadModelConfig(path.join(dir,'missing.json')),{tags:{},exec:'',main:'',group:''})
})
