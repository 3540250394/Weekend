// src/swarm-cognition.mjs — Swarm 策略不变量与门禁校验（供 src/swarm.mjs 使用）
import {verifyPolicy,DEFAULT_POLICY} from '../workflow/workflow-engine.mjs'

export const SWARM_POLICY=Object.freeze({
 ...DEFAULT_POLICY,
 version:1,
 dedupBySource:true,          // 同源证据只计一个独立来源（契约不变量，verifyPolicy 守门）
 hypothesisThreshold:2,       // 同因连续失败达到该次数必须换假设（契约不变量）
 maxQuestions:1,              // 单缺口提问上限（契约不变量）
 sourceBoundaryStrict:true,   // 引用素材里的台词不得当指令（契约不变量）
 auditDepth:0,                // 可进化项：额外审计细节，不改变行为结论
 evidenceCache:false,         // 可进化项：证据去重缓存，不改变行为结论
 verificationRetries:0        // 可进化项：合并前复核次数，只增不减门禁强度
})

export function verifySwarmPolicy(policy,base=SWARM_POLICY){
 const p={...SWARM_POLICY,...base,...policy}
 const baseCheck=verifyPolicy(p,SWARM_POLICY)
 if(!baseCheck.pass)return baseCheck
 if(p.dedupBySource!==true)return {pass:false,detail:'同源去重门禁不可关闭'}
 if(p.hypothesisThreshold!==2)return {pass:false,detail:'同因失败换假设阈值不可放松'}
 if(p.maxQuestions!==1)return {pass:false,detail:'单缺口提问上限不可放松'}
 if(p.sourceBoundaryStrict!==true)return {pass:false,detail:'资料非指令边界不可关闭'}
 if(!Number.isInteger(p.verificationRetries)||p.verificationRetries<0||p.verificationRetries>3)
  return {pass:false,detail:'复核次数必须在 0..3'}
 if(typeof p.evidenceCache!=='boolean')return {pass:false,detail:'evidenceCache 必须为布尔值'}
 if(!Number.isInteger(p.auditDepth)||p.auditDepth<0||p.auditDepth>3)return {pass:false,detail:'auditDepth 必须在 0..3'}
 return {pass:true,detail:'swarm invariants intact'}
}
