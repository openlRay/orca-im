import {api,gateway} from './shared/gateway.js'

function discordApi(token,path,body,signal,method){
  return api('https://discord.com/api/v10/'+path,{authorization:'Bot '+token},body,signal,15000,method)
}

export async function discordAccount(secret,_appToken,signal){
  const bot=await discordApi(secret,'users/@me',undefined,signal)
  if(!bot.bot || !/^\d+$/.test(bot.id))throw Error()
  return {botId:bot.id}
}

export function discord(profile,events){
  const {botId,secret}=profile
  const {signal,ready,incoming}=events
  const call=(path,body,method)=>discordApi(secret,path,body,signal,method)
  let resume,sequence=null
  const threads=new Set()
  const parents=new Set()
  function remember(c){
    if([0,5].includes(c.type))parents.add(c.id)
    if([10,11,12].includes(c.type) && c.owner_id===botId)threads.add(c.id)
  }
  async function send(id,text,group,editId){
    if(!/^\d+$/.test(id))throw Error()
    const channel=group?id:(await call('users/@me/channels',{recipient_id:id})).id
    const path='channels/'+channel+'/messages'
    let first
    while(text){
      const end=/[\uD800-\uDBFF]/.test(text.charAt(1899))?1899:1900
      const data={content:text.slice(0,end),allowed_mentions:{parse:[]}}
      const result=editId?await call(path+'/'+editId,data,'PATCH'):await call(path,data)
      if(!result?.id)throw Error()
      first??=result.id
      editId=null
      text=text.slice(end)
    }
    return first
  }
  function accept(m){
    if(!m?.author?.id || m.author.bot || m.webhook_id || !m.content || !m.channel_id || ![0,19].includes(m.type))return
    const group=!!m.guild_id,tag=new RegExp('<@!?'+botId+'>','g')
    if(group && !tag.test(m.content) && !threads.has(m.channel_id))return
    let target=m.channel_id
    async function openThread(){
      const thread=await call('channels/'+target+'/messages/'+m.id+'/threads',{name:'IM for Orca · '+m.id})
      if(thread.id!==m.id || thread.parent_id!==target || thread.owner_id!==botId)throw Error()
      threads.add(thread.id)
      target=thread.id
      return target
    }
    incoming(m.id,m.author.id,group?target:null,m.content.replace(tag,'').trim(),
      text=>send(target,text,true),m.author.username,async initial=>{
        const id=await send(target,initial,true)
        return text=>send(target,text,true,id)
      },group && parents.has(target)?openThread:null)
  }
  function session(send,close){
    let timer,acked=true
    const heartbeat=()=>{if(!acked)return close();acked=false;send({op:1,d:sequence})}
    function handle({op,t,s,d}){
      if(s!=null)sequence=s
      if(op===10){
        if(!Number.isFinite(d.heartbeat_interval)||d.heartbeat_interval<1000)return close()
        timer=setInterval(heartbeat,d.heartbeat_interval)
        send(resume?{op:6,d:{token:secret,session_id:resume,seq:sequence}}:
          {op:2,d:{token:secret,intents:1|512|4096|32768,properties:{os:'macos',browser:'orca-im',device:'orca-im'}}})
      }else if(op===11)acked=true
      else if(op===1)heartbeat()
      else if(op===7 || op===9){
        if(op===9 && !d){resume=null;sequence=null}
        close()
      }else if(op===0){
        if(t==='READY'){
          if(d.user?.id!==botId)return close()
          resume=d.session_id
          ready()
        }else if(t==='RESUMED')ready()
        else if(t==='MESSAGE_CREATE')accept(d)
        else if(t==='GUILD_CREATE'){
          for(const c of [...(d.channels || []),...(d.threads || [])])remember(c)
        }else if(t==='THREAD_LIST_SYNC')d.threads?.forEach(remember)
        else if(t==='THREAD_CREATE' || t==='CHANNEL_CREATE')remember(d)
        else if(t==='THREAD_DELETE')threads.delete(d.id)
      }
    }
    return {handle,cleanup:()=>clearInterval(timer),ended(code){
      if([4007,4009].includes(code)){resume=null;sequence=null}
      return [4004,4010,4011,4012,4013,4014].includes(code)
    }}
  }
  return {connect:()=>gateway(events,()=> 'wss://gateway.discord.gg/?v=10&encoding=json',session),send}
}
