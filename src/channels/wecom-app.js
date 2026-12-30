import {createServer} from 'node:http'
import {timingSafeEqual} from 'node:crypto'
import {WecomCrypto} from '@wecom/aibot-node-sdk'

const routes=new Map()
let server
export const callbackPath=key=>'/im/wecom/'+key
export const callbackUrl=key=>'http://127.0.0.1:18799'+callbackPath(key)

// 企业微信的回调支持 XML 和 JSON。先取出外层密文，验签后才解析消息。
function parse(content){
  if(!content.trimStart().startsWith('<'))return JSON.parse(content,(k,v,ctx)=>
    ['MsgId','msgid'].includes(k) && typeof v==='number'?ctx.source:v)
  const data=Object.create(null)
  for(const [,field,cdata,value] of content.matchAll(/<(\w+)>(?:<!\[CDATA\[([\s\S]*?)\]\]>|([^<>]*))<\/\1>/g)){
    if(Object.hasOwn(data,field))throw Error()
    data[field]=cdata??value
  }
  return data
}

export function callback(profile,incoming){
  const {corpId,agentId,callbackToken,aesKey}=profile
  const crypto=new WecomCrypto(callbackToken,aesKey,corpId)
  return (query,body)=>{
    const check=body==null
    const envelope=check?{}:parse(body)
    const encrypted=check?query.get('echostr'):envelope.Encrypt ?? envelope.encrypt
    const timestamp=String(envelope.TimeStamp ?? envelope.timestamp ?? query.get('timestamp'))
    const nonce=envelope.Nonce ?? envelope.nonce ?? query.get('nonce')
    const signature=query.get('msg_signature') || envelope.MsgSignature || envelope.msgsignature
    if(!nonce || !encrypted || !/^\d+$/.test(timestamp) || Math.abs(Date.now()/1000-Number(timestamp))>300 ||
      !/^[0-9a-f]{40}$/i.test(signature) || !timingSafeEqual(Buffer.from(signature,'hex'),
        Buffer.from(crypto.computeSignature(timestamp,nonce,encrypted),'hex')))throw Error()
    const plain=crypto.decrypt(encrypted)
    if(check)return plain
    const msg=parse(plain)
    const sender=msg.FromUserName ?? msg.from?.userid
    if(String(msg.AgentID ?? msg.agentid)!==agentId || (msg.ToUserName && msg.ToUserName!==corpId))throw Error()
    if((msg.MsgType ?? msg.msgtype)==='text' && !msg.ChatId && !msg.chatid && !msg.quote &&
      typeof sender==='string' && /^[\w.@+-]+$/.test(sender) && sender!=='@all'){
      incoming(msg.MsgId ?? msg.msgid,sender,msg.Content ?? msg.text?.content)
    }
    return 'success'
  }
}

async function handle(req,res){
  try{
    const url=new URL(req.url,'http://127.0.0.1')
    const route=routes.get(url.pathname)
    if(!route || !['GET','POST'].includes(req.method))return res.writeHead(404).end()
    const chunks=[]
    let length=0
    for await(const chunk of req){
      length+=chunk.length
      if(length>1024*1024)return res.writeHead(413).end()
      chunks.push(chunk)
    }
    if(route!==routes.get(url.pathname))throw Error()
    const result=route(url.searchParams,req.method==='GET'?null:Buffer.concat(chunks).toString())
    res.writeHead(200,{'Content-Type':'text/plain; charset=utf-8'}).end(result)
  }catch{res.writeHead(403).end()}
}

export function wecomApp(profile,{signal,ready,incoming}){
  const {corpId,agentId,secret,key}=profile
  const base='https://qyapi.weixin.qq.com/cgi-bin/'
  const path=callbackPath(key)
  let token,expires=0
  async function request(url,body){
    const response=await fetch(url,{method:body?'POST':'GET',redirect:'error',body:body && JSON.stringify(body),
      headers:{'content-type':'application/json'},signal:AbortSignal.any([signal,AbortSignal.timeout(15000)])})
    if(!response.ok)throw Error()
    const data=await response.json()
    if(data.errcode!==0 || data.invaliduser || data.unlicenseduser)throw Error()
    return data
  }
  async function access(){
    if(Date.now()>=expires){
      const data=await request(base+'gettoken?'+new URLSearchParams({corpid:corpId,corpsecret:secret}))
      if(!data.access_token)throw Error()
      token=data.access_token
      expires=Date.now()+(data.expires_in-60)*1000
    }
    return token
  }
  async function send(touser,text){
    if(!/^[\w.@+-]+$/.test(touser) || touser==='@all')throw Error()
    const chunks=[]
    let part=''
    for(const char of text){
      if(Buffer.byteLength(part)+Buffer.byteLength(char)>2048){chunks.push(part);part=''}
      part+=char
    }
    for(const content of [...chunks,part])await request(base+'message/send?access_token='+encodeURIComponent(await access()),
      {touser,agentid:Number(agentId),msgtype:'text',text:{content}})
  }
  const route=callback(profile,(id,user,text)=>incoming(id,user,null,text,reply=>send(user,reply)))
  async function connect(){
    await access()
    signal.throwIfAborted()
    if(!server){
      server=createServer({requestTimeout:10000,headersTimeout:8000},handle)
      server.listeningTask=new Promise((resolve,reject)=>{
        server.once('error',reject)
        server.listen(18799,'127.0.0.1',resolve)
      })
    }
    routes.set(path,route)
    await server.listeningTask
    ready()
  }
  function disconnect(){
    if(routes.get(path)!==route)return
    routes.delete(path)
    if(!routes.size){server.close();server=null}
  }
  return {connect,disconnect,send}
}
