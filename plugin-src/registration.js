import {randomBytes,webcrypto} from 'node:crypto'
import {registerApp} from '@larksuiteoapi/node-sdk'

function required(value){
  if(typeof value!=='string' || !value.trim())throw Error()
  return value.trim()
}

function qrInfo(value,domains,seconds,interval){
  const url=new URL(value)
  if(url.protocol!=='https:' || url.port || url.username || url.password ||
    !domains.some(d=>url.hostname===d || url.hostname.endsWith('.'+d)))throw Error()
  if(!Number.isFinite(seconds) || seconds<=0 || !Number.isFinite(interval) || interval<=0)throw Error()
  return {verificationUrl:url.href,expiresAt:Date.now()+seconds*1000,pollIntervalMs:interval*1000}
}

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

async function post(url,body,signal){
  const response=await fetch(url,{method:'POST',redirect:'error',body:JSON.stringify(body),
    headers:{accept:'application/json','content-type':'application/json'},
    signal:AbortSignal.any([signal,AbortSignal.timeout(10000)])})
  if(!response.ok)throw Error()
  return response.json()
}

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

async function qq(action,body,signal){
  const data=await post('https://q.qq.com/lite/'+action,body,signal)
  if(data.retcode!==0 || !data.data)throw Error()
  return data.data
}
export const qqQr={
  async start({signal}){
    const key=randomBytes(32)
    const data=await qq('create_bind_task',{key:key.toString('base64')},signal)
    const taskId=required(data.task_id)
    const url=new URL('https://q.qq.com/qqbot/openclaw/connect.html')
    url.search=new URLSearchParams({task_id:taskId,source:'orca-im',_wv:'2'})
    return {...qrInfo(url,['q.qq.com'],300,2),taskId,key}
  },
  async poll({taskId,key,signal}){
    const data=await qq('poll_bind_result',{task_id:taskId},signal)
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
