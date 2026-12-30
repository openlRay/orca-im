import {createCipheriv,createDecipheriv,createHash,randomBytes} from 'node:crypto'
import {privateDirectory} from '../orca/platform.js'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {readFileSync,writeFileSync,renameSync,rmSync} from 'node:fs'

const home=()=>join(homedir(),'orca-im')
const prefix='🤖 IM for Orca\n'
const silent=()=>{}
const logger={level:'silent',trace:silent,debug:silent,info:silent,warn:silent,error:silent,fatal:silent,child(){return this}}
const fileFor=key=>join(home(),'.local','wa-'+createHash('sha256').update(key).digest('hex'))
export function removeWhatsapp(secret){
  rmSync(fileFor(secret),{force:true})
}

// 只在用户接入 WhatsApp 时加载本机安装的独立 SDK。
export async function whatsappSdk(){
  const dir=join(home(),'node_modules/@whiskeysockets/baileys')
  const pkg=JSON.parse(readFileSync(join(dir,'package.json'),'utf8'))
  if(pkg.name!=='@whiskeysockets/baileys' || pkg.version!=='7.0.0-rc14')throw Error()
  return import(pathToFileURL(join(dir,'lib/index.js')).href)
}

// 设备密钥数量会增长。只把加密密钥交给 Orca，状态文件原子替换，避免写入明文。
export function deviceState(sdk,secret,restore){
  const key=Buffer.from(secret,'hex')
  const path=fileFor(secret)
  const dir=join(home(),'.local')
  privateDirectory(dir)
  let state
  if(restore){
    const data=readFileSync(path)
    const cipher=createDecipheriv('aes-256-gcm',key,data.subarray(0,12))
    cipher.setAuthTag(data.subarray(12,28))
    state=JSON.parse(Buffer.concat([cipher.update(data.subarray(28)),cipher.final()]).toString(),sdk.BufferJSON.reviver)
  }else state={creds:sdk.initAuthCreds(),records:{}}
  function save(){
    const iv=randomBytes(12)
    const cipher=createCipheriv('aes-256-gcm',key,iv)
    const bytes=Buffer.concat([cipher.update(JSON.stringify(state,sdk.BufferJSON.replacer)),cipher.final()])
    const temp=path+'.'+iv.toString('hex')
    try{
      writeFileSync(temp,Buffer.concat([iv,cipher.getAuthTag(),bytes]),{mode:0o600,flag:'wx'})
      renameSync(temp,path)
    }finally{rmSync(temp,{force:true})}
  }
  const keys={
    async get(type,ids){
      return Object.fromEntries(ids.map(id=>{
        const value=state.records[type+'-'+id]
        return [id,type==='app-state-sync-key' && value?sdk.proto.Message.AppStateSyncKeyData.fromObject(value):value]
      }))
    },
    async set(data){
      for(const [type,items] of Object.entries(data))for(const [id,value] of Object.entries(items)){
        if(value)state.records[type+'-'+id]=value
        else delete state.records[type+'-'+id]
      }
      save()
    }
  }
  return {auth:{creds:state.creds,keys},save}
}

function session(sdk,secret,restore,{signal,qr,open,offline,fail,message}){
  const {auth,save}=deviceState(sdk,secret,restore)
  const began=Date.now()
  let socket,retry,delay=1000,version
  function start(){
    if(signal.aborted)return
    const ws=sdk.makeWASocket({auth,logger,browser:sdk.Browsers.appropriate('IM for Orca'),
      markOnlineOnConnect:false,syncFullHistory:false,shouldSyncHistoryMessage:()=>false,
      getMessage:async()=>undefined,...version?{version}:{}})
    socket=ws
    const live=()=>socket===ws && !signal.aborted
    ws.ev.on('creds.update',data=>{
      if(!live())return
      Object.assign(auth.creds,data)
      try{save()}catch{fail()}
    })
    ws.ev.on('connection.update',async update=>{
      if(!live())return
      try{
        if(update.qr){
          if(!qr)return fail({auth:true})
          qr(update.qr)
        }
        if(update.connection==='open'){
          const user=sdk.jidNormalizedUser(ws.user?.id || auth.creds.me?.id)
          if(!/^\d+@(s\.whatsapp\.net|lid)$/.test(user))return fail({auth:true})
          save()
          delay=1000
          open(user)
        }
        if(update.connection!=='close')return
        socket=null
        const code=update.lastDisconnect?.error?.output?.statusCode
        if([401,403,440].includes(code))return fail({auth:true})
        if(code===405 && !version){
          const current=await sdk.fetchLatestWaWebVersion({signal:AbortSignal.any([signal,AbortSignal.timeout(5000)])})
          if(current.isLatest)version=current.version
        }else if(qr && code!==515)return fail()
        offline?.()
        retry=setTimeout(()=>{try{start()}catch{fail()}},code===515?0:delay)
        delay=Math.min(delay*2,30000)
      }catch{fail()}
    })
    if(message)ws.ev.on('messages.upsert',({type,messages})=>{
      if(!live() || !['notify','append'].includes(type))return
      for(const m of messages){
        if(type==='append' && !(Number(m.messageTimestamp)*1000>=began-60000))continue
        message(ws,m,sdk.jidNormalizedUser)
      }
    })
  }
  signal.addEventListener('abort',()=>{
    clearTimeout(retry)
    socket?.end(undefined).catch(silent)
  },{once:true})
  start()
  return (jid,text)=>socket.sendMessage(jid,{text})
}

export const whatsappQr={
  async start({signal}){
    const sdk=await whatsappSdk()
    signal.throwIfAborted()
    const secret=randomBytes(32).toString('hex')
    const issued=Promise.withResolvers()
    const attempt={status:'waiting'}
    signal.addEventListener('abort',()=>{
      issued.reject(Error())
      if(!attempt.claimed)removeWhatsapp(secret)
    },{once:true})
    session(sdk,secret,false,{signal,
      qr(value){
        if(attempt.qr && attempt.qr!==value)attempt.status='expired'
        attempt.qr=value
        issued.resolve({verificationUrl:value,attempt,expiresAt:Date.now()+60000,pollIntervalMs:1500})
      },
      open(user){Object.assign(attempt,{status:'success',remoteBotId:user,user,secret})},
      fail(){attempt.status='failed';issued.reject(Error())}
    })
    return issued.promise
  },
  poll({attempt}){return attempt}
}

export function whatsapp({secret,botId},{signal,ready,offline,fail,incoming},load=whatsappSdk){
  let deliver
  const send=(jid,text)=>{
    if(!/^[\d-]+@(s\.whatsapp\.net|lid|g\.us)$/.test(jid))throw Error()
    return deliver(jid,jid===botId?prefix+text:text)
  }
  async function connect(){
    const sdk=await load()
    deliver=session(sdk,secret,true,{signal,offline,fail,
      open(user){if(user===botId)ready();else fail({auth:true})},
      message(ws,m,normalize){
        const jid=normalize(m.key?.remoteJid)
        if(!jid || !m.key.id || !/^[\d-]+@(s\.whatsapp\.net|lid|g\.us)$/.test(jid))return
        const self=[botId,normalize(ws.user?.lid)].filter(Boolean)
        const group=jid.endsWith('@g.us')
        if(!!m.key.fromMe!==self.includes(jid))return
        const ext=m.message?.extendedTextMessage
        let text=m.message?.conversation || ext?.text
        if(!text || text.startsWith(prefix) || ext?.contextInfo?.isForwarded)return
        if(group){
          const ctx=ext?.contextInfo
          if(!ctx?.mentionedJid?.some(id=>self.includes(normalize(id))) && !self.includes(normalize(ctx?.participant)))return
          for(const id of self)text=text.replace('@'+id.split('@')[0],'')
        }
        const sender=group?normalize(m.key.participant):m.key.fromMe?botId:jid
        if(!sender || (group && self.includes(sender)))return
        incoming(m.key.id,sender,group?jid:null,text,answer=>send(m.key.fromMe?botId:jid,answer))
      }
    })
  }
  return {connect,send}
}
