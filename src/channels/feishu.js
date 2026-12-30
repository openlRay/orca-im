import {Domain,LarkChannel,registerApp,defaultHttpInstance} from '@larksuiteoapi/node-sdk'
import {required,qrInfo} from './shared/qr.js'

// 飞书 SDK 自行轮询，面板只读取本次注册结果，不接触应用凭据。
export const feishuQr={
  async start({signal}){
    const issued=Promise.withResolvers()
    const attempt={result:{status:'waiting'}}
    const abort=()=>issued.reject(Error())
    signal.addEventListener('abort',abort,{once:true})
    registerApp({
      source:'orca-im',createOnly:true,signal,
      appPreset:{name:'{user} 的 Orca 助手',desc:'在飞书中与本机 Orca Bot 对话。'},
      addons:{preset:false,
        scopes:{tenant:['im:message.p2p_msg:readonly','im:message.group_at_msg:readonly','im:message:send_as_bot']},
        events:{items:{tenant:['im.message.receive_v1']}}},
      onQRCodeReady({url,expireIn}){
        issued.resolve(qrInfo(url,['feishu.cn','larksuite.com'],Number(expireIn),2))
      }
    }).then(data=>{
      if(signal.aborted)return
      attempt.result={status:'success',remoteBotId:required(data.client_id),secret:required(data.client_secret),
        user:required(data.user_info?.open_id),lark:data.user_info.tenant_brand==='lark'}
    }).catch(e=>{
      issued.reject(Error())
      attempt.result={status:e?.code==='expired_token'?'expired':'failed'}
    })
    try{return {...await issued.promise,attempt}}
    finally{signal.removeEventListener('abort',abort)}
  },
  poll({attempt}){return attempt.result}
}

export function feishu({botId,secret,lark},{signal,ready,offline,incoming,logger},Client=LarkChannel){
  const bot=new Client({appId:botId,appSecret:secret,logger,includeRawEvent:true,domain:lark?Domain.Lark:Domain.Feishu,
    httpInstance:{...defaultHttpInstance,
      request:opts=>defaultHttpInstance.request({timeout:15000,...opts,signal}),
      post:(url,data,opts)=>defaultHttpInstance.post(url,data,{timeout:15000,...opts,signal})},
    policy:{dmMode:'open',requireMention:true,respondToMentionAll:false},
    safety:{chatQueue:{enabled:false}}})
  bot.on('reconnecting',offline)
  bot.on('reconnected',ready)
  bot.on('message',m=>{
    if(m.rawContentType!=='text' || m.replyToMessageId || m.raw?.sender?.sender_type!=='user' ||
      !m.chatId || !['p2p','group'].includes(m.chatType) || (m.chatType==='group' && !m.mentionedBot))return
    incoming(m.messageId,m.senderId,m.chatType==='group'?m.chatId:null,m.content,
      text=>bot.send(m.chatId,{text},{replyTo:m.messageId}),m.senderName,
      text=>startFeishuCard(bot,m.messageId,text))
  })
  let connected=false
  function disconnect(){
    // SDK 的 disconnect 在握手完成前会直接返回。
    if(!connected)bot.rawWsClient?.close({})
    return bot.disconnect()
  }
  async function connect(){
    await bot.connect()
    connected=true
    if(signal.aborted)return disconnect()
    ready()
  }
  return {connect,disconnect,send:(id,text)=>bot.send(id,{text})}
}

function feishuCard(content,finish){
  return {schema:'2.0',config:{update_multi:true},
    header:{title:{tag:'plain_text',content:finish?'IM for Orca':'IM for Orca · 处理中'},template:finish?'green':'blue'},
    body:{elements:[{tag:'markdown',content}]}}
}

async function startFeishuCard(bot,messageId,text){
  const api=bot.rawClient.im.v1.message
  const result=await api.reply({path:{message_id:messageId},
    data:{msg_type:'interactive',content:JSON.stringify(feishuCard(text,false))}})
  const id=result.data?.message_id
  if(result.code!==0 || !id)throw Error()
  return async(content,finish)=>{
    const response=await api.patch({path:{message_id:id},data:{content:JSON.stringify(feishuCard(content,finish))}})
    if(response.code!==0)throw Error()
  }
}
