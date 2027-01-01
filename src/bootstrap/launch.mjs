import './env.mjs'
console.error('远程模型：'+process.env.WK_MODEL+' · '+new URL(process.env.WK_BASE_URL).host+'（请求将发送至此服务）')
await import('../cli/cli.mjs')
