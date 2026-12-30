import {setTimeout as sleep} from 'node:timers/promises'
import {evaluateAccessPolicy} from '../dsh/access-policy.mjs'
import {api} from './shared/gateway.js'

export async function telegramAccount(secret,_appToken,signal){
  if(!/^\d+:[\w-]+$/.test(secret))throw Error()
  const {ok,result}=await api('https://api.telegram.org/bot'+secret+'/getMe',{},undefined,signal)
  if(!ok || !result?.is_bot || !/^\w+$/.test(result.username) || String(result.id)!==secret.split(':')[0])throw Error()
  return {botId:String(result.id),username:result.username}
}

export function telegram(profile,{signal,ready,offline,incoming,emit}){
  const {secret,botId,username}=profile
  const call=async(method,body)=>{
    const data=await api('https://api.telegram.org/bot'+secret+'/'+method,{},body,signal,40000)
    if(!data.ok)throw Error()
    return data.result
  }
  const send=(id,text)=>{
    if(!/^-?\d+(?:\.\d+)?$/.test(id))throw Error()
    const [chat_id,topic]=id.split('.')
    return call('sendMessage',{chat_id,text,...topic?{message_thread_id:Number(topic)}:{}})
  }
  const mention=new RegExp('@'+username+'(?![a-zA-Z0-9_])','ig')
  function accept(m){
    if(typeof m?.text!=='string' || !m.from?.id || m.from.is_bot || m.sender_chat || m.forward_origin ||
      !m.message_id || !['private','group','supergroup'].includes(m.chat?.type))return
    const sender=String(m.from.id),group=m.chat.type!=='private'
    if(!group && m.chat.id!==m.from.id)return
    const text=m.text.replace(mention,'').trim()
    if(group && text===m.text.trim() && String(m.reply_to_message?.from?.id)!==botId)return
    if(/^\/\w+@\w+/.test(text))return
    const target=String(m.chat.id)+(group && m.is_topic_message && m.message_thread_id?'.'+m.message_thread_id:'')
    const msgid=m.chat.id+':'+m.message_id
    if(!group && !evaluateAccessPolicy(profile.preferences.access,{conversationType:'direct',senderIds:sender}).allowed){
      if(!m.reply_to_message && /^(\/start|你好|hi|hello)$/i.test(text))send(sender,'你的 Telegram User ID 为 '+sender+'，请让管理员在访问设置中添加。').catch(()=>{})
      return
    }
    incoming(msgid,sender,group?target:null,text,reply=>send(target,reply),m.from.first_name,async initial=>{
      const sent=await send(target,initial)
      if(!sent?.message_id)throw Error()
      return content=>call('editMessageText',{chat_id:m.chat.id,message_id:sent.message_id,text:content})
    })
  }
  async function connect(){
    const hook=await call('getWebhookInfo',{})
    if(hook.url)throw Error()
    let offset=profile.cursor,delay=1000
    if(offset==null){
      // 新绑定仅接收之后到达的消息，避免把积压的历史任务发送给新 Bot。
      const latest=await call('getUpdates',{offset:-1,timeout:0,allowed_updates:['message']})
      offset=latest.length?latest.at(-1).update_id+1:0
      profile.cursor=offset
    }
    ready()
    while(!signal.aborted){
      try{
        const updates=await call('getUpdates',{offset,timeout:25,allowed_updates:['message']})
        if(signal.aborted)return
        ready()
        delay=1000
        for(const event of updates){
          offset=event.update_id+1
          accept(event.message)
        }
        if(updates.length)emit('cursor',offset)
      }catch(error){
        if(signal.aborted)return
        if(error.auth || [404,409].includes(error.status))throw error
        offline()
        await sleep(delay,undefined,{signal})
        delay=Math.min(delay*2,30000)
      }
    }
  }
  return {connect,send}
}
