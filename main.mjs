// 兼容启动入口：真实 CLI 实现位于 src/cli/cli.mjs，启动引导位于 src/bootstrap/。
import './src/bootstrap/env.mjs'
await import('./src/cli/cli.mjs')
