// 契约适配器：只把真实调度器接到 record 上，不在适配器内替调度器决策或补写事件。
import {exerciseWithEvolution} from './src/swarm-cognition.mjs'
export async function exercise(fixture,{home,signal,record}){
 return exerciseWithEvolution(fixture,{home,signal,record})
}
