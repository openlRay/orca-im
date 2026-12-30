import { createHash, randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { promisify } from 'node:util'
import { WSClient } from '@wecom/aibot-node-sdk'
import QRCode from 'qrcode'
import { WecomQrAuth } from './qr-auth.mjs'
import {routes} from './routes.js'
import {delivery,destinations,recover} from './delivery.js'
import {chat} from './chat.js'
import {defaults,models,preferences} from './preferences.js'
import {sessions} from './commands.js'
import { localCommand, agent, checkDedicatedChat, pairCandidate, validConfig, validTarget } from '../bridge.js'

const run = promisify(execFile)
const cli = '/Applications/Orca.app/Contents/Resources/bin/orca'
// 已安装的旧版继续使用原有绑定和去重记录。
const oldRoot = join(homedir(), 'wecom-orca-bridge')
const root = join(homedir(), 'orca-im')
const legacyData = join(oldRoot, '.local')
const local = existsSync(legacyData) ? legacyData : join(root, '.local')
const mask = s => s.length > 8 ? s.slice(0, 4) + '••••' + s.slice(-4) : '••••'
const hash = value => createHash('sha256').update(value).digest('hex')
const noop = () => {}
const logger = { debug: noop, info: noop, warn: noop, error: noop }
function check(path, directory) {
  const st = lstatSync(path)
  if (st.uid !== process.getuid() || (st.mode & 0o077) || !(directory ? st.isDirectory() : st.isFile())) throw Error()
}
function legacy() {
  check(local, true)
  const file = join(local, 'binding.json')
  check(file, false)
  const { botId, owner, session } = JSON.parse(readFileSync(file, 'utf8'))
  if (!validConfig({botId, owner, session})) throw Error()
  return { botId, owner, session }
}
function claim(msgid,prior) {
  mkdirSync(local, {recursive:true, mode:0o700})
  check(local, true)
  try {
    if (prior) {
      try { lstatSync(join(local,hash(prior))); return false } catch(e) {if(e.code!=='ENOENT') throw e}
    }
    writeFileSync(join(local,hash(msgid)), '', {flag:'wx',mode:0o600})
    return true
  } catch (e) {
    if (e.code === 'EEXIST') return false
    throw e
  }
}
async function oldRunning() {
  // 只检查本项目工作目录中的 Node 实例，不收集其他进程的启动参数。
  const {stdout} = await run('/usr/sbin/lsof',['-nP','-a','-c','node','-d','cwd','-Fpn'],{timeout:5000})
  const dirs = new Set(['n'+root, 'n'+oldRoot])
  const pids = stdout.split(/^p/m).filter(row=>row.split('\n').some(line=>dirs.has(line))).map(row=>row.split('\n')[0])
  if (!pids.length) return false
  const result = await run('/bin/ps',['-p',pids.join(','),'-o','command='],{timeout:4000})
  return result.stdout.split('\n').some(line=>{
    const script = line.match(/^\s*(?:\S*\/)?node\s+(\S+)/)?.[1]
    return ['main.js','./main.js',join(root,'main.js'),join(oldRoot,'main.js')].includes(script)
  })
}

export async function start(orca, {
  call = agent, runLocal = localCommand, running = oldRunning, readLegacy = legacy, dedup = claim,
  create = options => new WSClient(options), qr = new WecomQrAuth()
} = {}) {
  const directory = routes(runLocal)
  const slots = new Map()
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
  async function target(profile,id,title) {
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
    return {state:status?.state || (problem?'error':'idle'),reason:problem || status?.reason,
      selected:key, awaitingBot:!!status && !status.orcaId && !saved(key), pairing:status?.pairing,active:status?.active || 0,locked,profiles:cards}
  }
  function notify() {
    if (stopped) return
    const {profiles:cards} = view()
    const online = cards.filter(p=>p.state==='online').length
    const text = '企微 · '+online+'/'+cards.length+' 在线'
    orca.host.call('statusBar.update',{id:'im',text,tone:online?'success':'neutral',tooltip:text}).catch(noop)
    orca.panels.post('im.changed', {})
  }
  function slot(current) {
    let lastDirect=current.owner,outbound,syncTimer,lastError,client, pair, expiry, active = 0, state = 'idle', reason = '', changed = Date.now()
    function status() {
      return {key:current.key,bot:mask(current.botId),session:mask(current.session || ''),owner:mask(current.owner || ''),
        lastError,lastDirect:lastDirect?mask(lastDirect):null,model:current.choice?.model ?? current.preferences?.model,
        effort:current.choice?.effort ?? current.preferences?.effort,access:current.preferences?.access && ['direct','group'].some(k=>{
          const scope=current.preferences.access[k]
          return scope.mode==='open' || scope.allowlist.users.length
        }),title:current.sessions?.[current.session]?.title,name:current.name,orcaId:current.orcaId,orcaName:current.orcaName,state,reason,active,changed,
        pairing:pair ? {code:pair.code,candidate:pair.candidate || '',expires:pair.expires} : null}
    }
    function update(next,why='') {
      state=next
      reason=why
      changed=Date.now()
      notify()
    }
    function close() {
      clearInterval(syncTimer)
      outbound=null
      clearTimeout(expiry)
      const prev = client
      client = pair = null
      prev?.disconnect()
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
      try { if (await running()) return fail('LEGACY') } catch { return fail('PROCESS') }
      if (!profile.secret) return fail('CONFIG')
      try {
        if (profile.owner) {
          profile = await target(profile,profile.orcaId)
          current = profile
        } else if (profile.orcaId && !(await directory.list()).some(b=>b.id===profile.orcaId && !b.disabled)) throw Error()
      } catch { return fail('SESSION') }
      if (stopped) return
      const ws = create({botId:profile.botId, secret:profile.secret, logger, maxReconnectAttempts:-1, maxAuthFailureAttempts:2})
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
      let consumedCode
      on('authenticated', async () => {
        if (!profile.owner) {
          if (!pair) {
            pair = {code:randomBytes(16).toString('hex'),expires:Date.now()+120000}
            expiry = setTimeout(() => enqueue(() => pair && client === ws && fail('EXPIRED')),120000)
          }
          update('pairing')
        } else {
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
        }
      })
      on('disconnected', () => update('reconnecting','NETWORK'))
      on('reconnecting', () => update('reconnecting','NETWORK'))
      on('event.disconnected_event', () => disable('taken','TAKEN'))
      on('error', e => e.name === 'WSAuthFailureError' ? fail('AUTH') : update('reconnecting','NETWORK'))
      const inbound=frame=>{
        const {body}=frame
        if (pair && state === 'pairing') {
          const candidate = pairCandidate(body,profile.botId,pair.code)
          if (candidate && !pair.candidate && Date.now() < pair.expires && claimMessage(body.msgid)) {
            consumedCode = pair.code
            pair.candidate = candidate
            update('pairing')
          }
          return
        }
        if (state!=='online' || (consumedCode && body?.text?.content?.includes(consumedCode))) return
        return receive(frame)
      }
      for(const kind of ['text','voice','image','mixed','file'])on('message.'+kind,inbound)
      on('event.template_card_event',inbound)
      ws.connect()
    }

    async function handle({op,key,name,confirmed,orcaId,settings,session,access,destination,text}) {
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
      if (op==='confirm') {
        if (!pair?.candidate || confirmed!==true || key!==pair.code || state!=='pairing' || Date.now()>=pair.expires) return {error:'EXPIRED'}
        const targetId=current.orcaId || orcaId
        if (!targetId) return {error:'BOT'}
        let next
        try { next=await target({...current,owner:pair.candidate},targetId) }
        catch {return {error:'SESSION'}}
        if (Date.now()>=pair.expires || !client?.isConnected) return {error:'EXPIRED'}
        if(access==='open'){
          const scope={mode:'open',open:{defaultCanExecuteCommands:true,commandPermissionOverrides:[]},allowlist:{users:[]}}
          next.preferences={...defaults,access:{direct:scope,group:scope}}
        }
        await save(next)
        Object.assign(current,next)
        lastDirect=current.owner
        clearTimeout(expiry)
        pair=null
        enabled.add(current.key)
        await persist()
        update('online')
      } else if (op==='disconnect' || (op==='remove' && confirmed===true)) {
        await disable('idle')
        if (op==='remove') await save(current,true)
        if (!saved(current.key)) slots.delete(current.key)
        notify()
      } else if (op==='retry') {
        return await connect(current) || view()
      } else if (!saved(key)) return {error:'CONFIG'}
      else if (op==='configure' && confirmed===true){
        let prefs
        try {prefs=await preferences(settings,runLocal)} catch {return {error:'PREFERENCES'}}
        if(JSON.stringify(prefs).includes(current.secret))return {error:'CONFIG'}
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
        if(!current.orcaId || (session && current.sessions?.[session]?.bot!==current.orcaId))return {error:'SESSION'}
        let next
        try{
          const title=session?null:String(name || '企微专属私聊').slice(0,48)
          if(title?.includes(current.secret))return {error:'CONFIG'}
          next=await target(session?{...current,session}:current,current.orcaId,title)
        }catch{return {error:'SESSION'}}
        const resume=!!client
        close()
        await save(next)
        current=next
        update('idle')
        if(resume)await connect(current)
      } else if (op==='rename' && typeof name==='string') {
        const alias=name.trim().slice(0,32) || current.originalName || '企业微信机器人'
        if (alias.includes(current.secret)) return {error:'CONFIG'}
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
    const item={handle,status,close,connect:()=>connect(current),fail}
    slots.set(current.key,item)
    return item
  }
  async function request(input) {
    let {op,key,secret,botId,name,confirmed,orcaId}=input
    if (op==='state' || problem) return view()
    if (op==='bots') {
      try {return {bots:(await directory.list()).map(({chats,...bot})=>bot)}}
      catch {return {error:'SESSION'}}
    }
    if (op === 'legacy') {
      try {
        const prev = readLegacy()
        return {bot:mask(prev.botId),owner:mask(prev.owner),session:mask(prev.session),key:hash(JSON.stringify(prev))}
      } catch { return {error:'NO_LEGACY'} }
    }

    if (['disconnect','retry','confirm','rename','check','remove','switch','settings','configure','navigate','deliver','testMessage'].includes(op)) {
      const id=op==='confirm'?draft():key || (slots.size===1?selected:undefined)
      const item=slots.get(id)
      if (!item) return {error:op==='confirm'?'EXPIRED':'CONFIG'}
      selected=id
      try {return await item.handle({...input,key:key || id})}
      catch {await item.fail('STORAGE');return view()}
    }
    if (draft()) return {error:'BUSY'}
    if (op === 'cancelQR') return view()
    await protect()
    if (op === 'qr') {
      scan = null
      try {
        scan = {...await qr.start(),attemptId:randomBytes(16).toString('hex')}
        return {attemptId:scan.attemptId,pollIntervalMs:scan.pollIntervalMs,image:await QRCode.toDataURL(scan.verificationUrl,{width:480,margin:2}), expires:scan.expiresAt}
      } catch { return {error:'QR'} }
    }
    if (op === 'poll') {
      if (!scan || input.attemptId!==scan.attemptId || Date.now() >= scan.expiresAt) return {error:'QR_EXPIRED'}
      let result
      const attempt=scan
      try { result = await qr.poll(attempt) } catch { return {error:'QR'} }
      if (attempt!==scan || stopped || Date.now()>=attempt.expiresAt) return {error:'QR_EXPIRED'}
      if (result.status==='waiting') return {waiting:true}
      scan = null
      if (result.status !== 'success') return {error:result.status==='expired'?'QR_EXPIRED':'QR'}
      orcaId=undefined
      botId = result.remoteBotId
      secret = result.secret
    } else if (op !== 'bind' && op !== 'import') return {error:'CONFIG'}
    scan = null

    let profile={botId:typeof botId==='string'?botId.trim():'',orcaId}
    if (op==='import') {
      try {profile=readLegacy()} catch {return {error:'NO_LEGACY'}}
      if (confirmed!==true || hash(JSON.stringify(profile))!==key) return {error:'CONFIG'}
      profile.legacy=true
    } else if (op!=='poll' && !orcaId) return {error:'CONFIG'}
    if (!profile.botId || profile.botId.includes('\0') || typeof secret!=='string' || !secret.trim() ||
        secret.length>1024 || String(name || '').includes(secret.trim())) return {error:'CONFIG'}
    const nextKey=hash(profile.botId)
    if (slots.has(nextKey) || profiles.some(p=>p.botId===profile.botId || (profile.session && p.session===profile.session))) return {error:'DUPLICATE'}
    selected=nextKey
    const item=slot({...profile,key:selected,secret:secret.trim(),name:String(name || '企业微信机器人').slice(0,32)})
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
        if (!validConfig(p) || p.key!==hash(p.botId) || slots.has(p.key)) throw Error()
        if (!p.orcaId) p.legacy=true
        slot(p)
      }
      for (const p of profiles) {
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
  orca.panels.handle('im',input=>{
    // 正在轮询时取消或换码，旧响应不能再创建连接。
    if (input?.op==='cancelQR' && scan?.attemptId===input.attemptId) scan=null
    // Orca 面板只接受 JSON，缺省的可选字段不能携带 undefined。
    return enqueue(()=>request(input || {}).then(result=>JSON.parse(JSON.stringify(result)))
      .catch(()=>({error:locked?'KEYRING':'STORAGE'})))
  })
  await ready
  return ()=>{stopped=true;for(const item of slots.values()) item.close()}
}

// GitHub 安装使用仓库所有者命名空间，本地安装沿用 local。
export function installedKey(url) {
  return url.match(/\/(openlray\.im-wecom)\//i)?.[1] || 'local.im-wecom'
}

let dispose
export default async function activate(orca) {
  orca.commands.register('im.open',async () => {
    try { await run(cli,['plugin','open',installedKey(import.meta.url),'--panel','wecom','--environment','local','--json']) }
    catch { return '请从右侧边栏打开 IM for Orca' }
  })
  dispose = await start(orca)
}
export function deactivate() { dispose?.() }
