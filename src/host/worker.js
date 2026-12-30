import { randomBytes } from 'node:crypto'
import { WSClient } from '@wecom/aibot-node-sdk'
import QRCode from 'qrcode'
import { WecomQrAuth } from '../channels/wecom/qr-auth.mjs'
import {textClient,names,accounts,qrProviders} from '../channels/index.js'
import {callbackUrl} from '../channels/wecom-app.js'
import {removeWhatsapp} from '../channels/whatsapp.js'
import {local,legacy,claim,oldRunning,hash} from './local.js'
import {routes} from '../orca/routes.js'
import {delivery,destinations,recover} from './delivery.js'
import {chat} from './chat.js'
import {defaults,models,preferences,containsSecret} from './preferences.js'
import {sessions} from './commands.js'
import { reserveBot } from '../orca/platform.js'
import { localCommand, agent, checkDedicatedChat, validConfig, validTarget, pairCandidate } from '../orca/bridge.js'

const mask = s => s.length > 8 ? s.slice(0, 4) + '••••' + s.slice(-4) : '••••'
// 保持旧企微绑定和去重键不变，其他渠道按来源隔离同名 ID。
const profileKey = ({channel,botId}) => hash(!channel || channel==='wecom'?botId:channel+'\0'+botId)
const noop = () => {}
const logger = { log: noop, trace: noop, debug: noop, info: noop, warn: noop, error: noop }

export async function start(orca, {
  platform = process.platform, call = agent, runLocal = localCommand, running = oldRunning, readLegacy = legacy, dedup = claim,
  create = options => new WSClient(options), createText = textClient, qr = new WecomQrAuth()
} = {}) {
  const directory = routes(runLocal)
  const supported=channel=>channel!=='imessage' || platform==='darwin'
  const slots = new Map()
  const registrations={...qrProviders,wecom:qr}
  let scan, locked = false, stopped = false, problem = '', selected
  let enabled = new Set(), profiles = []
  let serial = Promise.resolve()
  function enqueue(fn) {
    const result = serial.then(fn)
    serial = result.catch(noop)
    return result
  }
  async function protect() {
    locked = (await orca.host.call('secrets.protection',{})).status !== 'os-keyring'
    if (locked) throw Error()
  }

  const persist = () => orca.storage.set('enabled',enabled.size>1 ? [...enabled] : [...enabled][0] || null)
  async function save(profile,remove=false) {
    await protect()
    const items = profiles.filter(p=>p.key!==profile.key)
    if (!remove) items.push(profile)
    await orca.secrets.set('profiles',JSON.stringify(items))
    profiles = items
  }
  function initialPreferences(channel,access,userId){
    if(access==null)access=['weixin','whatsapp','telegram','imessage'].includes(channel)?'allowlist':'open'
    if(access==='allowlist' && userId){
      const preferences=structuredClone(defaults)
      preferences.access.direct.allowlist.users.push({id:userId,canExecuteCommands:true})
      return preferences
    }
    if(access!=='open')return defaults
    const scope={mode:'open',open:{defaultCanExecuteCommands:true,commandPermissionOverrides:[]},allowlist:{users:[]}}
    return {...defaults,access:{direct:scope,group:scope}}
  }
  async function target(profile,id,title) {
    // 平台未提供本人标识时，按实际联系人或群首次来信创建会话。
    if(profile.owner===null){
      const bot=(await directory.list()).find(b=>b.id===id && !b.disabled)
      if(!bot)throw Error()
      return {...profile,orcaId:id,orcaName:bot.name}
    }
    const next = await directory.resolve(profile,id,title)
    if (!validTarget(next)) throw Error()
    for (const p of profiles) {
      for (const entry of [p,...Object.values(p.rooms || {})]) {
        if (entry.session!==next.session && !entry.sessions?.[next.session] &&
            !Object.values(entry.history || {}).includes(next.session)) continue
        if (p.key!==profile.key || (profile.session!==next.session && !profile.sessions?.[next.session] &&
            !Object.values(profile.history || {}).includes(next.session))) throw Error()
      }
    }
    const page=await call('read','orca_session_id:'+next.session,'--limit','1')
    if(!(page.orcaSessionId===next.session && page.kind==='chat' && page.agent==='codex' && page.source==='chat' &&
      page.state==='working' && next.pending?.owner?.session===next.session)) checkDedicatedChat(page,next.session)
    return next
  }
  const saved = key => profiles.some(p=>p.key===key)
  const draft = () => [...slots.keys()].find(k=>!saved(k))
  function view() {
    const key = draft() || (slots.has(selected) ? selected : null)
    const status = slots.get(key)?.status()
    const cards = [...slots.values()].map(s=>s.status()).filter(p=>saved(p.key))
    return {platform,channel:status?.channel,state:status?.state || (problem?'error':'idle'),reason:problem || status?.reason,
      selected:key, awaitingBot:!!status && !status.orcaId && !saved(key), active:status?.active || 0,locked,profiles:cards}
  }
  function notify() {
    if (stopped) return
    const {profiles:cards} = view()
    const online = cards.filter(p=>p.state==='online').length
    const label=cards.length && cards.every(p=>p.channel==='wecom')?'企微':'IM for Orca'
    const text = label+' · '+online+'/'+cards.length+' 在线'
    orca.host.call('statusBar.update',{id:'im',text,tone:online?'success':'neutral',tooltip:text}).catch(noop)
    orca.panels.post('im.changed', {})
  }
  function slot(current) {
    let pairing
    let releaseBot,lastDirect=current.owner,outbound,syncTimer,lastError,client, active = 0, state = 'idle', reason = '', changed = Date.now()
    function status() {
      return {key:current.key,callback:current.channel==='wecomApp'?callbackUrl(current.key):undefined,channel:current.channel || 'wecom',bot:mask(current.botId),session:mask(current.session || ''),owner:current.owner?mask(current.owner):null,
        lastError,lastDirect:lastDirect?mask(lastDirect):null,model:current.choice?.model ?? current.preferences?.model,
        effort:current.choice?.effort ?? current.preferences?.effort,access:current.preferences?.access && ['direct','group'].some(k=>{
          const scope=current.preferences.access[k]
          return scope.mode==='open' || scope.allowlist.users.length
        }),title:current.sessions?.[current.session]?.title,name:current.name,orcaId:current.orcaId,orcaName:current.orcaName,state,reason,active,changed}
    }
    function update(next,why='') {
      if(next!=='online')pairing=null
      state=next
      reason=why
      changed=Date.now()
      notify()
    }
    function close() {
      pairing=null
      clearInterval(syncTimer)
      outbound=null
      const prev = client
      client = null
      prev?.disconnect()
      releaseBot?.()
      releaseBot=null
    }
    async function disable(next, problem) {
      close()
      enabled.delete(current.key)
      update(next, problem)
      await persist()
    }
    function fail(problem) {
      return disable('error', problem).catch(() => update('error','STORAGE'))
    }
    async function connect(profile) {
      if (client || active || stopped) return {error:'BUSY'}
      current = profile
      await protect()
      const wecom=!profile.channel || profile.channel==='wecom'
      try { if (wecom && await running()) return fail('LEGACY') } catch { return fail('PROCESS') }
      if (!profile.secret && profile.channel!=='imessage') return fail('CONFIG')
      try {
        if (profile.orcaId || profile.legacy) {
          profile = await target(profile,profile.orcaId)
          current = profile
        }
      } catch(error) { return fail(error.code==='CLI'?'CLI':'SESSION') }
      if (stopped) return
      if(wecom){
        try{releaseBot=await reserveBot(profile.botId)}
        catch(error){return fail(error.code==='EADDRINUSE'?'LEGACY':'PROCESS')}
        if(stopped)return close()
      }
      const ws = wecom ? create({botId:profile.botId, secret:profile.secret, logger, maxReconnectAttempts:-1, maxAuthFailureAttempts:2}) : createText(profile,logger)
      client = ws
      update('connecting')
      const on = (event, fn) => ws.on(event, (...args) => {
        if (ws !== client || stopped) return
        enqueue(async () => {
          if (ws === client && !stopped) await fn(...args)
        }).catch(() => enqueue(()=>client===ws && fail('STORAGE')))
      })
      const claimMessage = id => dedup(profile.key+':'+id,profile.legacy ? id : undefined)
      const problem=code=>{lastError={code,time:Date.now()};notify()}
      outbound=delivery(profile,ws,call,directory.verify,()=>client===ws && state==='online' && !stopped,problem)
      syncTimer=setInterval(()=>{if(profile.preferences?.sync)outbound?.sync()},15000)
      syncTimer.unref()
      const record=(key,item)=>enqueue(async()=>{
        if(client!==ws || stopped)throw Error()
        const pending={...profile.pending,[key]:item}
        await save({...profile,pending})
        profile.pending=pending
      })
      const remove=(key,id)=>enqueue(async()=>{
        if(client!==ws || stopped || profile.pending?.[key]?.id!==id)return false
        const pending={...profile.pending}
        delete pending[key]
        await save({...profile,pending})
        profile.pending=pending
        return true
      })
      let restored=false
      const recovering=new Set()
      const receive=chat({
        pairOwner(body){
          if(!pairing || pairing.candidate || Date.now()>=pairing.expires)return
          const candidate=pairCandidate(body,profile.botId,pairing.code)
          if(candidate && claimMessage(body.msgid))pairing.candidate=candidate
        },
        record,remove,recovering,rememberDirect:id=>{lastDirect=id},
        profile,ws,call,run:runLocal,root:local,claim:claimMessage,target,verifySession:directory.verify,
        alive:()=>client===ws && !stopped,
        save:async next=>{await save(next);notify()},
        failed:()=>enqueue(()=>client===ws && fail('DELIVERY')),
        problem,
        track(job){
          active++
          notify()
          job.finally(()=>{active--;notify()})
        }
      })
      on('authenticated', async () => {
        if(!profile.orcaId)return update('selectBot')
        await save(profile)
        enabled.add(profile.key)
        await persist()
        update('online')
        if(profile.preferences?.sync)outbound.sync()
        if(!restored && Object.keys(profile.pending || {}).length){
          restored=true
          for(const k of Object.keys(profile.pending))recovering.add(k)
          active++
          recover(profile,{call,verify:directory.verify,send:outbound.send,remove,problem,
            ready:()=>client===ws && state==='online' && !stopped}).finally(()=>{recovering.clear();active--;notify()})
        }
      })
      if(['weixin','telegram'].includes(profile.channel))on('cursor',async cursor=>{
        profile.cursor=cursor
        if(saved(profile.key))await save(profile)
      })
      on('connectionFailed',fail)
      on('disconnected', () => update('reconnecting','NETWORK'))
      on('reconnecting', () => update('reconnecting','NETWORK'))
      on('event.disconnected_event', () => disable('taken','TAKEN'))
      on('error', e => e.name === 'WSAuthFailureError' ? fail('AUTH') : update('reconnecting','NETWORK'))
      const inbound=frame=>state==='online' && receive(frame)
      for(const kind of ['text','voice','image','mixed','file'])on('message.'+kind,inbound)
      on('event.template_card_event',inbound)
      ws.connect()
    }

    async function pairOwner({key,action,attemptId,confirmed,candidate}){
      if(!saved(key) || current.channel!=='wecom' || current.owner!==null)return {error:'PAIR'}
      if(state!=='online' || !client?.isConnected)return {error:'NETWORK'}
      if(action==='start'){
        pairing={attemptId:randomBytes(16).toString('hex'),code:'绑定本人 '+randomBytes(16).toString('hex'),expires:Date.now()+120000}
        return pairing
      }
      if(pairing && Date.now()>=pairing.expires)pairing=null
      if(!pairing || pairing.attemptId!==attemptId)return {error:'PAIR'}
      if(action==='cancel'){pairing=null;return {}}
      if(action==='check')return {candidate:pairing.candidate}
      if(action!=='confirm' || confirmed!==true || !candidate || candidate!==pairing.candidate)return {error:'PAIR'}
      if(active)return {error:'BUSY'}
      // 仅迁移此账号的私聊，保留在不同 Orca Bot 下的会话和历史选择。
      const rooms={...current.rooms},sessions={},history={}
      let choice
      for(const [id,room] of Object.entries(rooms)){
        if(room.type!=='direct' || room.recipient!==candidate)continue
        Object.assign(sessions,room.sessions)
        if(room.session)history[room.orcaId]=room.session
        if(room.orcaId===current.orcaId)choice=room.choice
        delete rooms[id]
      }
      let next
      try{
        next=await target({...current,owner:candidate,rooms,sessions,history,session:history[current.orcaId],choice},current.orcaId)
      }catch{return {error:'SESSION'}}
      if(stopped || !client?.isConnected || Date.now()>=pairing.expires)return {error:'PAIR'}
      try{await save(next)}catch{return {error:locked?'KEYRING':'STORAGE'}}
      Object.assign(current,next)
      pairing=null
      lastDirect=current.owner
      outbound.reset()
      notify()
      return view()
    }
    async function handle(input) {
      const {op,key,name,confirmed,orcaId,settings,session,access,destination,text}=input
      if(op==='pairOwner')return pairOwner(input)
      if(op==='settings' && saved(key)){
        return {settings:current.preferences || defaults,targets:destinations(current).map(({id,type,owner})=>({id,type,owner})),choices:sessions(current).map(([id,s])=>({id,title:s.title})),
          current:current.session,models:await models(runLocal).catch(()=>[])}
      }
      if(op==='testMessage' && saved(key) && confirmed===true){
        if(!outbound || state!=='online' || !client?.isConnected)return {error:'NETWORK'}
        if(!lastDirect || destination!==hash(lastDirect))return {error:'CHANGED'}
        try{await outbound.send(lastDirect,'IM for Orca 连接测试成功');return {delivered:true}}catch{return {error:'DELIVERY'}}
      }
      if(op==='deliver' && saved(key) && confirmed===true){
        if(!outbound || state!=='online')return {error:'NETWORK'}
        try{await outbound.send(destination,text);return {delivered:true}}catch{return {error:'DELIVERY'}}
      }
      if (active) return {error:'BUSY'}
      if (op==='link') {
        if(state!=='selectBot' || saved(key) || !client?.isConnected)return {error:'NETWORK'}
        if(!orcaId)return {error:'BOT'}
        let next
        try {next=await target({...current,preferences:initialPreferences(current.channel,access)},orcaId)}
        catch {return {error:'SESSION'}}
        if(!client.isConnected || stopped)return {error:'NETWORK'}
        await save(next)
        Object.assign(current,next)
        enabled.add(current.key)
        await persist()
        update('online')
      } else if (op==='disconnect' || (op==='remove' && confirmed===true)) {
        await disable('idle')
        if (op==='remove') await save(current,true)
        if (!saved(current.key)){
          slots.delete(current.key)
          cleanup()
        }
        notify()
      } else if (op==='retry') {
        return await connect(current) || view()
      } else if (!saved(key)) return {error:'CONFIG'}
      else if (op==='configure' && confirmed===true){
        let prefs
        try {prefs=await preferences(settings,runLocal,current.channel)} catch {return {error:'PREFERENCES'}}
        if(current.channel==='imessage' && prefs.access.direct.mode!=='allowlist')return {error:'PREFERENCES'}
        if(containsSecret(current,JSON.stringify(prefs)))return {error:'CONFIG'}
        if(prefs.sync && !destinations(current).some(d=>d.id===prefs.destination && d.type==='direct' && d.session))return {error:'SYNC'}
        const changedModel=prefs.model!==(current.preferences?.model || '') || prefs.effort!==(current.preferences?.effort || '')
        const next={...current,preferences:prefs,choice:changedModel?null:current.choice}
        await save(next)
        Object.assign(current,next)
        lastDirect=current.owner
        outbound?.reset()
        if(prefs.sync)outbound?.sync()
        notify()
      } else if (op==='navigate' && confirmed===true){
        if(!current.owner || !current.orcaId || (session && current.sessions?.[session]?.bot!==current.orcaId))return {error:'SESSION'}
        let next
        try{
          const title=session?null:String(name || names[current.channel || 'wecom']+'专属私聊').slice(0,48)
          if(containsSecret(current,title))return {error:'CONFIG'}
          next=await target(session?{...current,session}:current,current.orcaId,title)
        }catch{return {error:'SESSION'}}
        const resume=!!client
        close()
        await save(next)
        current=next
        update('idle')
        if(resume)await connect(current)
      } else if (op==='rename' && typeof name==='string') {
        const alias=name.trim().slice(0,32) || current.originalName || names[current.channel || 'wecom']+'机器人'
        if (containsSecret(current,alias)) return {error:'CONFIG'}
        current.originalName ||= current.name
        await save({...current,name:alias})
        current.name=alias
        notify()
      } else if (op==='check') {
        if (state!=='online' || !client?.isConnected) return {error:'NETWORK'}
        try { current.orcaName=(await target(current,current.orcaId)).orcaName }
        catch {return {error:'SESSION'}}
        update('online')
        return {...view(),testTarget:lastDirect?hash(lastDirect):null}
      } else if (op==='switch' && orcaId && confirmed===true) {
        let next
        try {next=await target({...current,choice:null},orcaId)} catch {return {error:'SESSION'}}
        const resume=!!client
        close()
        await save(next)
        current=next
        update('idle')
        if (resume) await connect(current)
      } else return {error:'CONFIG'}
      return view()
    }
    function cleanup(){
      if(current.channel==='whatsapp')removeWhatsapp(current.secret)
    }
    const item={handle,status,close,cleanup,connect:()=>connect(current),fail}
    slots.set(current.key,item)
    return item
  }
  function cancelScan(){
    if(!scan)return
    clearTimeout(scan.timer)
    scan.controller.abort()
    scan=null
  }
  async function beginScan(channel){
    cancelScan()
    const controller=new AbortController()
    const attempt={channel,controller,signal:controller.signal,attemptId:randomBytes(16).toString('hex')}
    scan=attempt
    try{
      attempt.timer=setTimeout(()=>controller.abort(),25000)
      const info=await registrations[channel].start({signal:attempt.signal})
      const image=await QRCode.toDataURL(info.verificationUrl,{width:480,margin:2})
      if(scan!==attempt || attempt.signal.aborted || stopped)throw Error()
      clearTimeout(attempt.timer)
      Object.assign(attempt,info)
      attempt.timer=setTimeout(cancelScan,info.expiresAt-Date.now())
      attempt.timer.unref()
      return {attemptId:attempt.attemptId,pollIntervalMs:info.pollIntervalMs,image,expires:info.expiresAt}
    }catch{
      if(scan===attempt)cancelScan()
      return {error:channel==='whatsapp'?'WHATSAPP':'QR'}
    }
  }
  async function request(input,polled,identity) {
    let {op,key,secret,botId,name,confirmed,orcaId}=input
    if (op==='state' || problem) return view()
    if (op==='bots') {
      try {return {bots:(await directory.list()).map(({chats,...bot})=>bot)}}
      catch(error){return {error:error.code==='CLI'?'CLI':'SESSION'}}
    }
    if (op === 'legacy') {
      try {
        const prev = readLegacy()
        return {bot:mask(prev.botId),owner:mask(prev.owner),session:mask(prev.session),key:hash(JSON.stringify(prev))}
      } catch { return {error:'NO_LEGACY'} }
    }

    if (['disconnect','retry','link','rename','check','remove','switch','settings','configure','navigate','deliver','testMessage','pairOwner'].includes(op)) {
      const id=key || (slots.size===1?selected:undefined)
      const item=slots.get(id)
      if (!item) return {error:'CONFIG'}
      selected=id
      try {return await item.handle({...input,key:key || id})}
      catch {await item.fail('STORAGE');return view()}
    }
    if (draft()) return {error:'BUSY'}
    if (op === 'cancelQR') return view()
    await protect()
    let channel=input.channel ?? 'wecom',login
    if(typeof channel!=='string' || !Object.hasOwn(names,channel) || !supported(channel))return {error:'CONFIG'}
    if (op === 'qr')return registrations[channel]?{starting:beginScan(channel)}:{error:'CONFIG'}
    if (op === 'poll') {
      if (!scan || input.attemptId!==scan.attemptId || Date.now() >= scan.expiresAt) return {error:'QR_EXPIRED'}
      channel=scan.channel
      const result=polled
      if(!result || stopped){cancelScan();return {error:'QR'}}
      if (result.status==='verify')return {verify:true}
      if (result.status==='waiting') return {waiting:true}
      if (result.status !== 'success'){
        cancelScan()
        return {error:result.status==='expired'?'QR_EXPIRED':'QR'}
      }
      if(channel==='whatsapp'){
        if(slots.has(profileKey({channel,botId:result.remoteBotId}))){cancelScan();return {error:'DUPLICATE'}}
        result.claimed=true
      }
      orcaId=undefined
      login={owner:result.user ?? null,baseUrl:result.baseUrl,lark:result.lark}
      botId = result.remoteBotId
      secret = result.secret
    } else if (op !== 'bind' && op !== 'import') return {error:'CONFIG'}
    cancelScan()

    if(op==='bind'){
      if(!orcaId || ['weixin','whatsapp'].includes(channel))return {error:'CONFIG'}
      const userId=typeof input.userId==='string'?input.userId.trim():''
      if(channel==='imessage'){
        if(confirmed!==true || !/^(?:\+?\d{5,20}|[\w.+-]+@[\w.-]+)$/.test(userId))return {error:'CONFIG'}
        botId='macos-messages'
        secret=undefined
      }else{
        if(typeof secret!=='string' || !secret.trim() || secret.length>1024)return {error:'CONFIG'}
        secret=secret.trim()
      }
      if(channel==='telegram' && userId && !/^\d{1,20}$/.test(userId))return {error:'CONFIG'}
      if(!['imessage','telegram'].includes(channel) && userId)return {error:'CONFIG'}
      login={owner:null,preferences:initialPreferences(channel,channel==='imessage'?'allowlist':input.access,userId)}
      if(Object.hasOwn(accounts,channel)){
        if(!identity)return {error:'AUTH'}
        Object.assign(login,identity)
        botId=identity.botId
      }else if(channel==='wecomApp'){
        const {corpId,agentId,callbackToken,aesKey}=input
        if(![corpId,agentId,callbackToken,aesKey].every(v=>typeof v==='string') ||
           !/^[\w-]{1,64}$/.test(corpId) || !/^[1-9]\d{0,12}$/.test(agentId) ||
           !/^[a-zA-Z0-9]{3,32}$/.test(callbackToken) || !/^[a-zA-Z0-9+/]{43}$/.test(aesKey))return {error:'CONFIG'}
        Object.assign(login,{corpId,agentId,callbackToken,aesKey})
        botId=corpId+'.'+agentId
      }
    }
    let profile={channel,...login,botId:typeof botId==='string'?botId.trim():'',orcaId}
    if (op==='import') {
      try {profile=readLegacy()} catch {return {error:'NO_LEGACY'}}
      if (confirmed!==true || hash(JSON.stringify(profile))!==key) return {error:'CONFIG'}
      profile.legacy=true
    } else if (op!=='poll' && !orcaId) return {error:'CONFIG'}
    if (!profile.botId || profile.botId.includes('\0') ||
      (profile.channel!=='imessage' && (typeof secret!=='string' || !secret.trim() || secret.length>1024)))return {error:'CONFIG'}
    profile.secret=secret?.trim()
    if(containsSecret(profile,String(name || '')))return {error:'CONFIG'}
    const nextKey=profileKey(profile)
    if (slots.has(nextKey) || (profile.session && profiles.some(p=>p.session===profile.session))) return {error:'DUPLICATE'}
    selected=nextKey
    const item=slot({...profile,key:selected,name:String(name || names[profile.channel || 'wecom']+'机器人').slice(0,32)})
    try {await item.connect()} catch {await item.fail('STORAGE')}
    return view()
  }
  const ready=enqueue(async()=>{
    try {
      await protect()
      profiles=JSON.parse(await orca.secrets.get('profiles') || '[]')
      const keys=await orca.storage.get('enabled')
      enabled=new Set(Array.isArray(keys)?keys:keys?[keys]:[])
      for (const p of profiles) {
        if(!supported(p.channel))continue
        const noOwner=p.owner===null && p.channel && !['whatsapp','weixin'].includes(p.channel) &&
          typeof p.botId==='string' && p.botId.trim() && !p.botId.includes('\0') &&
          typeof p.orcaId==='string' && p.orcaId.trim() && !p.session
        if ((!noOwner && !validConfig(p)) || !Object.hasOwn(names,p.channel ?? 'wecom') || p.key!==profileKey(p) || slots.has(p.key)) throw Error()
        if (!p.orcaId) p.legacy=true
        slot(p)
      }
      for (const p of profiles) {
        if(!supported(p.channel))continue
        if (enabled.has(p.key)) {
          selected=p.key
          const item=slots.get(p.key)
          try {await item.connect()} catch {await item.fail('STORAGE')}
        } else if (!p.orcaId) {
          try {Object.assign(p,await directory.resolve(p))} catch {}
        }
      }
      notify()
    } catch {problem=locked?'KEYRING':'STORAGE';notify()}
  })
  orca.panels.handle('im',async input=>{
    if(input?.op==='cancelQR' && scan?.attemptId===input.attemptId)cancelScan()
    // 网络请求不占用消息队列，轮询返回后再核对当前扫码任务。
    let polled
    if(input?.op==='poll' && scan && input.attemptId===scan.attemptId && Date.now()<scan.expiresAt){
      try{polled=await registrations[scan.channel].poll(scan,input.verifyCode)}catch{polled=null}
    }
    try{
      let identity
      if(input?.op==='bind' && typeof input.channel==='string' && Object.hasOwn(accounts,input.channel)){
        if(typeof input.secret!=='string' || !input.secret.trim() || input.secret.length>1024 || !input.orcaId)return {error:'CONFIG'}
        const appToken=typeof input.appToken==='string'?input.appToken.trim():''
        if(appToken.length>1024)return {error:'CONFIG'}
        await protect()
        try{identity=await accounts[input.channel](input.secret.trim(),appToken)}catch{return {error:'AUTH'}}
        if(stopped)return {error:'HOST'}
      }
      const result=await enqueue(()=>request(input || {},polled,identity))
      // 面板只接受 JSON，缺省的可选字段不能携带 undefined。
      return result.starting || JSON.parse(JSON.stringify(result))
    }catch{return {error:locked?'KEYRING':'STORAGE'}}
  })
  await ready
  return ()=>{
    stopped=true
    cancelScan()
    for(const [key,item] of slots){
      item.close()
      if(!saved(key))item.cleanup()
    }
  }
}

// GitHub 安装使用仓库所有者命名空间，本地安装沿用 local。
export function installedKey(url) {
  return url.match(/\/(openlray\.im-wecom)\//i)?.[1] || 'local.im-wecom'
}

let dispose
export default async function activate(orca) {
  orca.commands.register('im.open',async () => {
    try { await localCommand('plugin','open',installedKey(import.meta.url),'--panel','wecom') }
    catch { return '请从右侧边栏打开 IM for Orca' }
  })
  dispose = await start(orca)
}
export function deactivate() { dispose?.() }
