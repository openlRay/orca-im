import {EventEmitter} from 'node:events'
import {feishu,feishuQr} from './feishu.js'
import {dingtalk,dingtalkQr} from './dingtalk.js'
import {qq,qqQr} from './qq.js'
import {telegram,telegramAccount} from './telegram.js'
import {slack,slackAccount} from './slack.js'
import {discord,discordAccount} from './discord.js'
import {imessage} from './imessage.js'
import {wecomApp} from './wecom-app.js'
import {whatsapp,whatsappQr} from './whatsapp.js'
import {weixin,weixinQr} from './weixin.js'
import {progressReply} from './shared/progress.js'

export const names={wecom:'企业微信',weixin:'微信',feishu:'飞书',dingtalk:'钉钉',qq:'QQ',
  wecomApp:'企业微信应用',slack:'Slack',telegram:'Telegram',discord:'Discord',whatsapp:'WhatsApp',imessage:'iMessage'}

export const qrProviders={whatsapp:whatsappQr,weixin:weixinQr,feishu:feishuQr,dingtalk:dingtalkQr,qq:qqQr}

// 使用平台返回的稳定身份去重，面板不需要用户填写或猜测机器人 ID。
export const accounts={slack:slackAccount,discord:discordAccount,telegram:telegramAccount}

// 将各平台的文字消息交给同一套权限检查、去重和任务队列。回复地址只随本条消息流转。
export function textClient(profile,logger,clients={}){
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
    if(!signal.aborted)emit('connectionFailed',error?.auth?'AUTH':profile.channel==='imessage'?'MESSAGES':'CONNECT')
  }
  function incoming(msgid,userid,group,content,reply,name,startCard,openThread){
    if(!ws.isConnected || typeof msgid!=='string' || !msgid || typeof userid!=='string' || !userid ||
       typeof content!=='string' || (group!==null && !group))return
    const progress=startCard && profile.preferences?.progress!==false?progressReply(startCard,reply,signal):null
    emit('message.text',{headers:{req_id:msgid},reply,progress,openThread,body:{
      aibotid:profile.botId,msgid,from:{userid,name},chattype:group===null?'single':'group',
      chatid:group,msgtype:'text',text:{content}
    }})
  }
  const adapter={weixin,feishu,dingtalk,qq,wecomApp,telegram,slack,discord,whatsapp,imessage}[profile.channel](profile,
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
