// 飞书专属「长文 + /talk 纯聊」组合模式的纯逻辑（离线可测，不碰运行中的 main 状态）。
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs'
import {dirname} from 'node:path'
import {parseModeArg} from '../cli/deep-mode.mjs'

export function readFeishuLongTalk(file){
 try{const j=JSON.parse(readFileSync(file,'utf8'));return j.on!==false}catch{return true}
}

export function writeFeishuLongTalk(file,on){
 mkdirSync(dirname(file),{recursive:true})
 writeFileSync(file,JSON.stringify({on:!!on}),'utf8')
}

// 仅处理 `mode` 子命令：/feishu mode（空参翻面）、/feishu mode on、/feishu mode off；其他子命令返回 null。
// mode 后跟乱参数时不偷偷翻面，返回 {invalid:true} 让上层提示用法。
export function parseFeishuModeArg(arg,current){
 const parts=String(arg||'').trim().split(/\s+/).filter(Boolean)
 if(!parts.length||parts[0].toLowerCase()!=='mode')return null
 const tail=parts.slice(1).join(' ')
 if(tail && !/^(off|no|退出|关|关掉|关闭|on|yes|开|开启|打开)$/i.test(tail))return {invalid:true}
 return parseModeArg(tail,current)
}

export const FEISHU_LONG_TALK_IDENTITY='本轮是飞书「长文 + 纯聊」组合：主模型直接写透，没有任何工具可用。严禁输出工具调用 JSON 或声称已经查阅文件/执行命令；把事实、逻辑、反例和细节都写进连贯正文里。飞书只显示纯文本，直接输出正文，不要加「已完成/总结汇报」这类工作腔前缀。'

export function renderFeishuMode(on){
 return on
  ?'飞书模式：长文 + 纯聊（已开）——主模型直接写长文，0 工具调用，写太短会自动续写补透，不乱调工具。/feishu mode off 切回普通模式。'
  :'飞书模式：普通模式（长文纯聊已关）——回到默认底座循环和工具权限。/feishu mode on 切回长文纯聊。'
}
