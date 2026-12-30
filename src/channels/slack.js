import {api,gateway} from './shared/gateway.js'

async function slackApi(token,path,body={},signal){
  const result=await api('https://slack.com/api/'+path,{authorization:'Bearer '+token},body,signal)
  if(!result.ok)throw Object.assign(Error(),{auth:['invalid_auth','token_revoked','not_authed'].includes(result.error)})
  return result
}

export async function slackAccount(secret,appToken,signal){
  if(!secret.startsWith('xoxb-') || !appToken?.startsWith('xapp-'))throw Error()
  const {user_id,team_id}=await slackApi(secret,'auth.test',{},signal)
  if(!user_id || !team_id)throw Error()
  return {botId:team_id+'.'+user_id,team:team_id,user:user_id,appToken}
}

export function slack({secret,appToken,team,user},events){
  const {signal,ready,incoming}=events
  const send=(channel,text,thread_ts)=>slackApi(secret,'chat.postMessage',
    {channel,text,thread_ts,mrkdwn:false,unfurl_links:false,unfurl_media:false},signal)
  async function url(){
    const {url}=await slackApi(appToken,'apps.connections.open',{},signal)
    const endpoint=new URL(url)
    if(endpoint.protocol!=='wss:' || !endpoint.hostname.endsWith('.slack.com'))throw Object.assign(Error(),{auth:true})
    return endpoint.href
  }
  function session(write,close){
    let appId
    return {handle(packet){
      if(packet.type==='hello'){appId=packet.connection_info?.app_id;return ready()}
      if(packet.type==='disconnect')return close()
      if(packet.envelope_id)write({envelope_id:packet.envelope_id})
      const p=packet.payload,m=p?.event
      if(packet.type!=='events_api' || p?.team_id!==team || (appId && p.api_app_id!==appId) || !m?.user || !m.text || !m.channel ||
        m.bot_id || m.app_id || m.subtype || m.user===user ||
        (p.authorizations?.length && !p.authorizations.some(a=>a.user_id===user)))return
      const direct=m.type==='message' && m.channel_type==='im'
      if(!direct && (m.type!=='app_mention' || !m.text.includes('<@'+user+'>')))return
      const text=m.text.replaceAll('<@'+user+'>','').trim()
      const thread=m.thread_ts || (direct?undefined:m.ts)
      const target=thread?m.channel+'.'+thread:m.channel
      const reply=answer=>send(m.channel,answer,thread)
      incoming(p.event_id,m.user,direct?null:target,text,reply,undefined,async initial=>{
        const sent=await reply(initial)
        if(!sent.ts)throw Error()
        return text=>slackApi(secret,'chat.update',{channel:m.channel,ts:sent.ts,text,mrkdwn:false},signal)
      })
    }}
  }
  return {connect:()=>gateway(events,url,session),send(id,text){
    const [channel,...thread]=id.split('.')
    return send(channel,text,thread.join('.') || undefined)
  }}
}
