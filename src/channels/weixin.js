// 改编自 dsh-im 5.16.2 的 weixin-api、weixin-controller 和 weixin-runtime。
import {randomBytes,randomUUID} from 'node:crypto'
import {setTimeout as sleep} from 'node:timers/promises'

const origin='https://ilinkai.weixin.qq.com/'
const base_info={channel_version:'2.4.6',bot_agent:'OrcaIM'}
function trusted(value){
  const url=new URL(value.includes('://')?value:'https://'+value)
  if(url.protocol!=='https:' || url.port || url.username || url.password ||
     !/(^|\.)(weixin\.qq\.com|wechat\.com)$/.test(url.hostname))throw Error()
  return url.href
}
async function request(base,method,body,token,signal,timeout=15000){
  const headers={'iLink-App-Id':'bot','iLink-App-ClientVersion':String((2<<16)|(4<<8)|6)}
  if(body){
    headers['Content-Type']='application/json'
    headers.AuthorizationType='ilink_bot_token'
    headers['X-WECHAT-UIN']=Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64')
    if(token)headers.Authorization='Bearer '+token
  }
  const deadline=AbortSignal.timeout(timeout)
  const response=await fetch(new URL('/ilink/bot/'+method,trusted(base)),{
    method:body?'POST':'GET',headers,body:JSON.stringify(body),redirect:'error',
    signal:signal?AbortSignal.any([signal,deadline]):deadline
  })
  if(!response.ok)throw Error()
  // iLink 消息 ID 可能超过 Number 的安全整数范围。
  const data=JSON.parse(await response.text(),(k,v,ctx)=>k==='message_id' && typeof v==='number'?ctx.source:v)
  if(Number(data.ret || 0)!==0 || Number(data.errcode || 0)!==0)throw Object.assign(Error(),{auth:[data.ret,data.errcode].some(v=>Number(v)===-14)})
  return data
}

export const weixinQr={
  async start(){
    const data=await request(origin,'get_bot_qrcode?bot_type=3',{local_token_list:[]})
    if(!data.qrcode)throw Error()
    return {qrcode:data.qrcode,baseUrl:origin,verificationUrl:trusted(data.qrcode_img_content),
      expiresAt:Date.now()+300000,pollIntervalMs:1200}
  },
  async poll(scan,code){
    const query=new URLSearchParams({qrcode:scan.qrcode})
    if(code)query.set('verify_code',code)
    const result=await request(scan.baseUrl,'get_qrcode_status?'+query,undefined,undefined,undefined,5000)
      .catch(e=>{if(e.name==='TimeoutError')return {status:'wait'};throw e})
    if(result.status==='scaned_but_redirect')scan.baseUrl=trusted(result.redirect_host)
    if(result.status==='need_verifycode')return {status:'verify'}
    if(['wait','scaned','scaned_but_redirect'].includes(result.status))return {status:'waiting'}
    if(result.status==='expired')return {status:'expired'}
    if(result.status!=='confirmed' || !result.ilink_user_id || !result.bot_token || !result.ilink_bot_id)throw Error()
    return {status:'success',remoteBotId:result.ilink_bot_id,secret:result.bot_token,
      baseUrl:trusted(result.baseurl || scan.baseUrl),user:result.ilink_user_id}
  }
}

export function weixin(profile,{signal,ready,offline,incoming,emit}){
  const {baseUrl,secret}=profile
  async function send(to_user_id,text,context_token,run_id){
    const chars=[...text]
    while(chars.length){
      const msg={from_user_id:'',to_user_id,client_id:'orca-'+randomUUID(),message_type:2,message_state:2,
        context_token,run_id,item_list:[{type:1,text_item:{text:chars.splice(0,1800).join('')}}]}
      await request(baseUrl,'sendmessage',{msg,base_info},secret,signal)
    }
  }
  async function connect(){
    let cursor=profile.cursor || '',delay=1000
    while(!signal.aborted){
      let data
      try{
        data=await request(baseUrl,'getupdates',{get_updates_buf:cursor,base_info},secret,signal,35000)
      }catch(e){
        if(signal.aborted)return
        if(e.auth)throw e
        if(e.name==='TimeoutError')continue
        offline()
        await sleep(delay,undefined,{signal})
        delay=Math.min(delay*2,30000)
        continue
      }
      ready()
      delay=1000
      for(const m of data.msgs || []){
        if(m?.message_type!==1 || m.group_id || m.room_id || m.item_list?.length!==1)continue
        const item=m.item_list[0]
        if(item?.type!==1 || item.ref_msg)continue
        incoming(m.message_id ?? m.client_id,m.from_user_id,null,item.text_item?.text,
          text=>send(m.from_user_id,text,m.context_token,m.run_id))
      }
      if(data.get_updates_buf && typeof data.get_updates_buf==='string' && cursor!==data.get_updates_buf){
        cursor=data.get_updates_buf
        emit('cursor',cursor)
      }
    }
  }
  return {connect,send:(id,text)=>send(id,text)}
}
