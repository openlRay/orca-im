import {containsSecret} from './preferences.js'
import {validRecipient} from '../orca/bridge.js'
import {createHash} from 'node:crypto'
import {guardAssistantText} from '../dsh/assistant-text-guard.mjs'
import {evaluateAccessPolicy} from '../dsh/access-policy.mjs'

export function destinations(profile){
  const targets=Object.values(profile.rooms || {}).filter(r=>r.recipient && r.orcaId===profile.orcaId)
    .map(r=>({id:r.recipient,type:r.type,session:r.session}))
  if(profile.owner)targets.unshift({id:profile.owner,type:'direct',session:profile.session,owner:true})
  return targets
}

export function delivery(profile,ws,call,verify,ready,problem){
  let cursor,reading=false
  const send=async(id,text)=>{
    if(!ready() || !validRecipient(id,profile.channel) ||
      typeof text!=='string' || !text.trim() || Buffer.byteLength(text)>4000 || containsSecret(profile,text))throw Error()
    await ws.sendMessage(id,{msgtype:'markdown',markdown:{content:guardAssistantText(text)}})
  }
  async function sync(){
    const linked=()=>destinations(profile).find(d=>d.id===profile.preferences?.destination && d.type==='direct' && d.session)
    const route=linked()
    if(!ready() || !profile.preferences?.sync || !route ||
      (!route.owner && !evaluateAccessPolicy(profile.preferences.access,{conversationType:'direct',senderIds:route.id}).allowed)){
      cursor=null
      return
    }
    if(reading)return
    reading=true
    try{
      const session=route.session
      await verify(profile.orcaId,session)
      const page=await call('read','orca_session_id:'+session,'--limit','100')
      if(page.orcaSessionId!==session || page.kind!=='chat' || page.source!=='chat' ||
        linked()?.session!==session || !profile.preferences?.sync || !ready())return
      if(page.state!=='done')return
      const last=page.entries.at(-1)
      const user=page.entries.findLast(e=>e.role==='user')
      if(!last || last.role!=='assistant' || last.kind!=='message' || !user || user.kind!=='message')return
      const hash=createHash('sha256').update(JSON.stringify([user.text,last.text])).digest('hex')
      const previous=cursor
      cursor={session,hash}
      // 首次只记录基线，不补发历史；发送前推进游标，避免结果不明时重发。
      if(!previous || previous.session!==session || previous.hash===hash || user.shortened || last.shortened ||
        !user.text || !last.text || user.text.includes('[bridge-') || user.text.startsWith('本轮补充') ||
        last.text.includes('[bridge-') || last.text.startsWith('待授权'))return
      await send(route.id,'**Orca 私聊同步**\n'+user.text+'\n\n'+last.text)
    }catch{problem('DELIVERY')}finally{reading=false}
  }
  return {send,sync,reset:()=>{cursor=null}}
}

export const digest=text=>createHash('sha256').update(text).digest('hex')

// 恢复只查原回执，不重发任务。补发前先删除记录，结果不明时不自动重试。
export async function recover(profile,{call,verify,remove,send,ready,problem}){
  for(const [key,item] of Object.entries(profile.pending || {})){
    if(!ready())return
    const route=key==='owner'?profile:profile.rooms?.[key]
    const permitted=()=>profile.preferences?.late && item.bot===profile.orcaId && route?.session===item.session &&
      (key==='owner' || evaluateAccessPolicy(profile.preferences.access,{conversationType:route.type,senderIds:item.sender}).allowed)
    try{
      if(!permitted() || Date.now()-item.created>86400000){await remove(key,item.id);continue}
      await verify(item.bot,item.session)
      const receipt=await call('wait',item.id,'--timeout','600')
      if(!ready())return
      if(receipt.status!=='done'||receipt.requestId!==item.id || receipt.turn!=='own' ||
        receipt.orcaSessionId!==item.session || receipt.outcome!=='success')throw Error()
      const page=await call('read','orca_session_id:'+item.session,'--limit','100')
      const question=page.entries.findLast(e=>e.role==='user')
      const last=page.entries.at(-1)
      if(page.state!=='done'||page.kind!=='chat'||page.source!=='chat'||page.orcaSessionId!==item.session ||
        question?.kind!=='message'||question.shortened||digest(question.text)!==item.hash ||
        last?.role!=='assistant'||last.kind!=='message'||last.shortened||!last.text.startsWith(item.tag))throw Error()
      const answer=last.text.slice(item.tag.length).trim()
      if(!ready() || !permitted() || !await remove(key,item.id))return
      if(!answer.startsWith('待授权：') && !answer.includes('[bridge-'))await send(key==='owner'?profile.owner:route.recipient,answer)
    }catch{problem('DELIVERY')}
  }
}
