import {EventEmitter} from 'node:events'
import {Domain,LarkChannel,defaultHttpInstance} from '@larksuiteoapi/node-sdk'
import {DWClient,TOPIC_ROBOT} from 'dingtalk-stream'
import {QQBot} from '@tencent-connect/qqbot-nodejs'
import {weixin} from './weixin.js'
import {progressReply,startFeishuCard,startDingCard} from './progress.js'

export const names={wecom:'企业微信',weixin:'微信',feishu:'飞书',dingtalk:'钉钉',qq:'QQ'}

function feishu({botId,secret,lark},{signal,ready,offline,incoming,logger},Client){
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

function qq({botId,secret},{signal,ready,offline,fail,incoming,logger},Client){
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

function dingtalk({botId,secret},{signal,ready,offline,fail,incoming},Client){
  const bot=new Client({clientId:botId,clientSecret:secret,autoReconnect:false,keepAlive:true,subscriptions:[]})
  const base='https://api.dingtalk.com/v1.0/'
  async function jsonRequest(url,body,headers={},method='POST'){
    const response=await fetch(url,{method,redirect:'error',body:JSON.stringify(body),
      headers:{'content-type':'application/json',...headers},signal:AbortSignal.any([signal,AbortSignal.timeout(15000)])})
    if(!response.ok)throw Object.assign(Error(),{status:response.status})
    return response.json()
  }
  let token,expires=0,retry
  async function request(url,body,method){
    if(Date.now()>=expires){
      const data=await jsonRequest(base+'oauth2/accessToken',{appKey:botId,appSecret:secret})
      if(!data.accessToken)throw Error()
      token=data.accessToken
      expires=Date.now()+(data.expireIn-60)*1000
    }
    return jsonRequest(url,body,{'x-acs-dingtalk-access-token':token},method)
  }
  const cardRequest=(path,body,method)=>request(base+path,body,method)
  async function sendText(url,body){
    const data=await request(url,body)
    if(data.success===false || Number(data.errcode || data.code || 0)!==0 ||
      !(data.errcode!=null || data.code!=null || data.processQueryKey || data.success===true) ||
      data.invalidStaffIdList?.length || data.filteredStaffIdList?.length || data.flowControlledStaffIdList?.length)throw Error()
  }
  bot.registerCallbackListener(TOPIC_ROBOT,frame=>{
    if(signal.aborted || !frame.headers?.messageId)return
    bot.socketCallBackResponse(frame.headers.messageId,{success:true})
    let m,url
    try{
      m=typeof frame.data==='string'?JSON.parse(frame.data):frame.data
      url=new URL(m.sessionWebhook)
    }catch{return}
    if(url.protocol!=='https:' || !url.hostname.endsWith('.dingtalk.com') || url.port || url.username || url.password)return
    const group=String(m.conversationType)==='2'
    if(group && !m.conversationId)return
    if((group?m.isInAtList!==true:String(m.conversationType)!=='1') || m.msgtype!=='text' ||
       m.text?.isReplyMsg || (m.robotCode && m.robotCode!==botId))return
    incoming(m.msgId,m.senderStaffId || m.senderId,group?m.conversationId:null,m.text?.content,
      content=>sendText(url,{msgtype:'text',text:{content}}),m.senderNick,
      group || m.senderStaffId?text=>startDingCard(cardRequest,botId,group,group?m.conversationId:m.senderStaffId,text):null)
  })
  async function connect(){
    await bot.connect()
    if(signal.aborted)return bot.disconnect()
    if(bot.connected)ready()
    else bot.socket.once('open',ready)
    bot.socket.once('close',()=>{
      if(signal.aborted)return
      bot.disconnect()
      offline()
      retry=setTimeout(()=>connect().catch(fail),5000)
    })
  }
  function send(id,content,group){
    return sendText(base+'robot/'+(group?'groupMessages/send':'oToMessages/batchSend'),{
      robotCode:botId,msgKey:'sampleText',msgParam:JSON.stringify({content}),
      ...group?{openConversationId:id}:{userIds:[id]}
    })
  }
  return {connect,send,disconnect(){clearTimeout(retry);bot.disconnect()}}
}

// 将各平台的文字消息交给同一套权限检查、去重和任务队列。回复地址只随本条消息流转。
export function textClient(profile,logger,clients={feishu:LarkChannel,qq:QQBot,dingtalk:DWClient}){
  const ws=new EventEmitter()
  const abort=new AbortController()
  const {signal}=abort
  const emit=ws.emit.bind(ws)
  let timer
  function ready(){
    if(signal.aborted || ws.isConnected)return
    clearTimeout(timer)
    ws.isConnected=true
    emit('authenticated')
  }
  function offline(){
    if(signal.aborted)return
    ws.isConnected=false
    emit('disconnected')
  }
  function fail(error){
    if(!signal.aborted)emit('connectionFailed',error?.auth?'AUTH':'CONNECT')
  }
  function incoming(msgid,userid,group,content,reply,name,startCard){
    if(!ws.isConnected || typeof msgid!=='string' || !msgid || typeof userid!=='string' || !userid ||
       typeof content!=='string' || (group!==null && !group))return
    const progress=startCard && profile.preferences?.progress!==false?progressReply(startCard,reply,signal):null
    emit('message.text',{headers:{req_id:msgid},reply,progress,body:{
      aibotid:profile.botId,msgid,from:{userid,name},chattype:group===null?'single':'group',
      chatid:group,msgtype:'text',text:{content}
    }})
  }
  const adapter={weixin,feishu,dingtalk,qq}[profile.channel](profile,
    {signal,ready,offline,fail,incoming,logger,emit},clients[profile.channel])
  ws.connect=()=>{
    timer=setTimeout(fail,45000)
    adapter.connect().catch(fail)
  }
  ws.disconnect=()=>{
    clearTimeout(timer)
    ws.isConnected=false
    abort.abort()
    Promise.resolve(adapter.disconnect?.()).catch(()=>{})
  }
  ws.replyStream=async(frame,id,text,finish)=>{
    if(!ws.isConnected)throw Error()
    if(frame.progress)return frame.progress(text,finish)
    if(finish)await frame.reply(text)
  }
  ws.sendMessage=async(id,{markdown})=>{
    if(!ws.isConnected)throw Error()
    const group=Object.values(profile.rooms || {}).some(r=>r.orcaId===profile.orcaId && r.type==='group' && r.recipient===id)
    await adapter.send(id,markdown.content,group)
  }
  return ws
}
