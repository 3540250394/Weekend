import {readFileSync} from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {loadModelConfig,mainModel} from '../llm/model-tags.mjs'
const lines=readFileSync(new URL('../../模型.txt',import.meta.url),'utf8').replace(/^\uFEFF/,'').split(/\r?\n/).map(x=>x.trim()).filter(Boolean)
if(lines.length!==3&&lines.length!==4) throw Error('模型.txt 需要三行（base URL、API key、模型名），可选第四行写模型上下文窗口 tokens')
process.env.WK_BASE_URL=lines[0].replace(/\/$/,'')
// 同步暴露 API Key 给 compact.mjs 等需要独立发非流式请求的模块（不打印、不入库）
process.env.WK_API_KEY=process.env.WK_API_KEY||lines[1]
// 可选第四行：模型真实窗口；显式 WK_WINDOW_TOKENS / WK_CONTEXT_WINDOW 优先
if(lines[3]&&!/^\d+$/.test(lines[3]))throw Error('模型.txt 第四行必须是上下文窗口 tokens（正整数）')
if(lines[3]&&!process.env.WK_WINDOW_TOKENS&&!process.env.WK_CONTEXT_WINDOW)process.env.WK_WINDOW_TOKENS=lines[3]
const {remoteChat}=await import('../core/remote-chat.mjs')
const {setRemote}=await import('../llm/model-provider.mjs')
// 先落 env，再绑定：remoteChat 收到的模型名是函数，/model 改 env 后同一个实例立刻用新模型
// 主力模型（models.json 的 main）优先：标记过主力就不用改 模型.txt，开机自动是它。
const home=process.env.WK_HOME?path.resolve(process.env.WK_HOME):fileURLToPath(new URL('../../data/',import.meta.url))
const main=mainModel(loadModelConfig(path.join(home,'models.json')))
// 外部环境显式传入的 WK_MODEL 优先；未传时才回退 models.json 的 main 或 模型.txt（避免硬盖外部启动参数）
process.env.WK_MODEL=process.env.WK_MODEL||main||lines[2]
setRemote(remoteChat(()=>process.env.WK_MODEL||lines[2],process.env.WK_BASE_URL,lines[1]))
process.env.WK_REMOTE='1'
