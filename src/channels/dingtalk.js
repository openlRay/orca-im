import {randomUUID} from 'node:crypto'
import {DWClient,TOPIC_ROBOT} from 'dingtalk-stream'
import {required,qrInfo,post} from './shared/qr.js'
import {uncertain} from './shared/progress.js'

// 按 dsh-im 的钉钉设备注册流程依次换取 nonce、设备码和机器人凭据。
async function ding(action,body,signal){
  const data=await post('https://oapi.dingtalk.com/app/registration/'+action,body,signal)
  if(data.errcode!==0 && data.errcode!=='0')throw Error()
  return data
}
export const dingtalkQr={
  async start({signal}){
    const init=await ding('init',{source:'DING_DWS_CLAW'},signal)
    const data=await ding('begin',{nonce:required(init.nonce)},signal)
    return {...qrInfo(data.verification_uri_complete,['dingtalk.com'],Number(data.expires_in || 7200),Number(data.interval || 5)),
      deviceCode:required(data.device_code)}
  },
  async poll({deviceCode,signal}){
    const data=await ding('poll',{device_code:deviceCode},signal)
    switch(required(data.status).toUpperCase()){
      case 'WAITING':return {status:'waiting'}
      case 'EXPIRED':return {status:'expired'}
      case 'SUCCESS':return {status:'success',remoteBotId:required(data.client_id),secret:required(data.client_secret)}
      default:return {status:'failed'}
    }
  }
}

export function dingtalk({botId,secret},{signal,ready,offline,fail,incoming},Client=DWClient){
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

// 沿用 dsh-im 5.16.2 的钉钉共享 AI Card 模板及消息字段。
export async function startDingCard(request,robotCode,group,id,text){
  const outTrackId='orca_'+randomUUID()
  const cardData=(msgContent,flowStatus)=>({cardParamMap:{
    flowStatus,msgContent,staticMsgContent:'',sys_full_json_obj:JSON.stringify({order:['msgContent']}),
    config:JSON.stringify({autoLayout:true})
  }})
  async function card(path,body,method='PUT'){
    const data=await request('card/'+path,{outTrackId,...body},method)
    const rows=data.result?.deliverResults
    if(data.success===false || data.result===false || Number(data.code ?? 0)!==0 || Number(data.errcode ?? 0)!==0 ||
      (rows!==undefined && (!Array.isArray(rows) || !rows.length || rows.some(r=>r.success!==true))) ||
      !(data.success===true || data.result===true || rows?.length))throw Error()
  }
  const target=group?{
    openSpaceId:'dtv1.card//IM_GROUP.'+id,imGroupOpenDeliverModel:{robotCode}
  }:{
    openSpaceId:'dtv1.card//IM_ROBOT.'+id,
    imRobotOpenDeliverModel:{spaceType:'IM_ROBOT',robotCode,extension:{dynamicSummary:'true'}}
  }
  await card('instances/createAndDeliver',{...target,userIdType:1,callbackType:'STREAM',
    cardTemplateId:'02fcf2f4-5e02-4a85-b672-46d1f715543e.schema',cardData:cardData(text,'2')},'POST')
  const stream=(content,isFinalize)=>card('streaming',{
    guid:randomUUID(),key:'msgContent',content,isFull:true,isFinalize,isError:false
  })
  await stream(text,false).catch(()=>{})
  return async(content,finish)=>{
    if(!finish)return stream(content,false)
    // 流关闭和完成状态都携带全文，任一写入成功都无需重复发文字。
    let streamError
    try{await stream(content,true)}catch(error){streamError=error}
    try{
      await card('instances',{cardData:cardData(content,'3'),cardUpdateOptions:{updateCardDataByKey:true}})
    }catch(error){
      if(streamError)throw uncertain(streamError)?streamError:error
    }
  }
}
