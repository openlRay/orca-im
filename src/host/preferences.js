import {validRecipient} from '../orca/bridge.js'
import {createAccessPolicy,validateAccessPolicy} from '../dsh/access-policy.mjs'
import {DEFAULT_CONTEXT_ENHANCEMENT_CONFIG,validateContextEnhancementConfig} from '../dsh/context-enhancement.mjs'

export const defaults={
  access:createAccessPolicy(),context:DEFAULT_CONTEXT_ENHANCEMENT_CONFIG,
  busy:'queue',destination:'',sync:false,model:'',effort:'',progress:true,late:false,days:7,maxImages:20,maxMB:30
}
export async function models(run){
  const result=await run('agent','models','--agent','codex')
  return result.models.map(m=>({id:m.id,label:m.label,efforts:(m.efforts || []).map(e=>e.value)}))
}
export async function preferences(input,run,channel){
  const {busy,model,effort,progress,late,days,maxImages,maxMB,destination='',sync=false}=input
  if(typeof destination!=='string' || (destination && !validRecipient(destination,channel)) || typeof sync!=='boolean')throw Error()
  if(!['queue','steer'].includes(busy) || typeof model!=='string' || typeof effort!=='string' ||
    typeof progress!=='boolean' || typeof late!=='boolean' ||
    ![days,maxImages,maxMB].every(n=>Number.isInteger(n)&&n>0) || days>365 || maxImages>50 || maxMB>100)throw Error()
  if(model || effort){
    const item=(await models(run)).find(m=>m.id===model)
    if(!item || (effort && !item.efforts.includes(effort)))throw Error()
  }
  return {busy,destination,sync,model,effort,progress,late,days,maxImages,maxMB,
    access:validateAccessPolicy(input.access),context:validateContextEnhancementConfig(input.context)}
}

export function containsSecret(profile,text){
  return [profile.secret,profile.appToken,profile.callbackToken,profile.aesKey]
    .some(value=>value && text?.includes(value))
}
