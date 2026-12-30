import {randomBytes,webcrypto} from 'node:crypto'
import {QQBot} from '@tencent-connect/qqbot-nodejs'
import {required,qrInfo,post} from './shared/qr.js'

async function qqRequest(action,body,signal){
  const data=await post('https://q.qq.com/lite/'+action,body,signal)
  if(data.retcode!==0 || !data.data)throw Error()
  return data.data
}
export const qqQr={
  async start({signal}){
    const key=randomBytes(32)
    const data=await qqRequest('create_bind_task',{key:key.toString('base64')},signal)
    const taskId=required(data.task_id)
    const url=new URL('https://q.qq.com/qqbot/openclaw/connect.html')
    url.search=new URLSearchParams({task_id:taskId,source:'orca-im',_wv:'2'})
    return {...qrInfo(url,['q.qq.com'],300,2),taskId,key}
  },
  async poll({taskId,key,signal}){
    const data=await qqRequest('poll_bind_result',{task_id:taskId},signal)
    if(data.status===0 || data.status===1)return {status:'waiting'}
    if(data.status===3)return {status:'expired'}
    if(data.status!==2 || !data.bot_appid)throw Error()
    // QQ 返回的前 12 字节为 IV，WebCrypto 在返回明文前核验末尾的认证标签。
    const payload=Buffer.from(required(data.bot_encrypt_secret),'base64')
    const aes=await webcrypto.subtle.importKey('raw',key,'AES-GCM',false,['decrypt'])
    const bytes=await webcrypto.subtle.decrypt({name:'AES-GCM',iv:payload.subarray(0,12)},aes,payload.subarray(12))
    return {status:'success',remoteBotId:required(String(data.bot_appid)),user:required(data.user_openid),
      secret:required(new TextDecoder('utf-8',{fatal:true}).decode(bytes))}
  }
}

export function qq({botId,secret},{signal,ready,offline,fail,incoming,logger},Client=QQBot){
  const bot=new Client({appId:botId,appSecret:secret,accountId:botId,logger,tokenPrefetch:'sync'})
  bot.on('ready',ready)
  bot.on('resumed',ready)
  bot.on('disconnected',({willReconnect,code})=>willReconnect && code!==4903?offline():fail())
  bot.on('message',(_,m)=>{
    if(!['c2c','group'].includes(m.kind) || m.senderIsBot || m.refMsgIdx || m.attachments?.length)return
    const group=m.kind==='group'
    const ids=new Set([botId])
    for(const item of m.mentions || []){
      if(item.is_you)for(const id of [item.id,item.user_openid,item.member_openid])if(id)ids.add(id)
    }
    if(group && !m.groupOpenid)return
    if(group && m.rawEventType!=='GROUP_AT_MESSAGE_CREATE' && !m.mentions?.some(v=>v.is_you))return
    const content=group?m.content?.replace(/<@!?([^<>\s]+)>/gu,(s,id)=>ids.has(id)?'':s):m.content
    incoming(m.messageId,m.senderId,group?m.groupOpenid:null,content,text=>bot.sendText(m.replyTarget,text),m.senderName)
  })
  return {connect:()=>bot.start(signal),disconnect:()=>bot.stop(),
    send:(id,text,group)=>bot.sendText({scope:group?'group':'c2c',targetId:id},text)}
}
