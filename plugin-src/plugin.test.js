import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {EventEmitter} from 'node:events'
import {randomUUID} from 'node:crypto'
import {JSDOM} from 'jsdom'
import {installedKey,start} from '../im-wecom/worker.mjs'
import {WecomQrAuth} from './qr-auth.mjs'

const session = randomUUID()
const botId = 'example-bot-id'
const secret = 'simulated-credential'
const owner = 'example-owner'
const orcaId=randomUUID()
const base = {orcaId,botId,secret}
function mockBots() {
  const sessions=new Map()
  return async (group,cmd,flag,id)=>{
    if(cmd==='list')return {bots:[{id:orcaId,name:'示例助手',agent:'codex'}]}
    if(cmd==='chats')return {bot:'示例助手',chats:[{id:'home',closed:false,home:true,homeOf:'owner'},
      ...[...sessions.values()].map(id=>({id,home:false,closed:false}))]}
    if(cmd==='show')return {places:[{hostId:'local',orcaSessionId:'home',worktreeId:'folder:1'}]}
    if(cmd==='launch'){
      sessions.set('a',session)
      return {worktreeId:id,outcome:{kind:'structured',sessionId:session}}
    }
  }
}
const frame = (content, userid=owner) => ({
  headers:{req_id:randomUUID()},
  body:{msgid:randomUUID(),aibotid:botId,from:{userid},msgtype:'text',chattype:'single',text:{content}}
})
async function setup(store={}, opts={}) {
  let request, prompt
  const statuses=[], sockets=[], replies=[], claims=new Set(), calls=[]
  const orca={
    storage:{get:async k=>store[k],set:async(k,v)=>{store[k]=v}},
    secrets:{get:async k=>store[k],set:async(k,v)=>{store[k]=v}},
    host:{async call(method,args){
      if(method==='secrets.protection')return {status:opts.locked?'unavailable':'os-keyring'}
      statuses.push(args.text)
    }},
    panels:{handle(_,fn){request=fn},post(){}}
  }
  const requestId=randomUUID()
  const fake=mockBots()
  const dispose=await start(orca,{
    runLocal:opts.runLocal || ((group,cmd,...args)=> {
      if(cmd==='chats' && (store.profiles || opts.legacyRunning!==undefined))
        return {bot:'示例助手',chats:[{id:session,home:false,closed:false}]}
      return fake(group,cmd,...args)
    }),
    create(options) {
      assert.equal(options.botId,botId)
      assert.equal(options.secret,secret)
      const ws=Object.assign(new EventEmitter(),{
        connect(){this.isConnected=true},
        disconnect(){this.isConnected=false},
        async replyStream(...args){replies.push(args)}
      })
      sockets.push(ws)
      return ws
    },
    running:async()=>!!opts.legacyRunning,readLegacy:()=>({session,botId,owner}),
    dedup:id=>!claims.has(id)&&claims.add(id),
    qr:opts.qr,
    async call(cmd,id,text){
      calls.push(cmd)
      if(cmd==='send'){prompt=text;return {status:'accepted',receipt:{kind:'chat',orcaSessionId:session,requestId}}}
      if(cmd==='wait')return {requestId,orcaSessionId:session,status:'done',turn:'own',outcome:'success'}
      if(cmd==='list')return {agents:[{agent:'codex',kind:'chat',orcaSessionId:session,title:'示例助手'}]}
      return {kind:'chat',agent:'codex',source:'chat',state:'done',orcaSessionId:session,entries:prompt?[
        {kind:'message',role:'user',text:prompt},{kind:'message',role:'assistant',text:prompt.split(' ')[0]+' 核实完成'}
      ]:[]}
    }
  })
  const send=(op='state',input={})=>request({op,...input})
  return {send,store,sockets,calls,statuses,replies,dispose}
}
async function pair(m) {
  await m.send('bind',base)
  const ws=m.sockets[0]
  ws.emit('authenticated')
  const {pairing}=await m.send()
  ws.emit('message.text',frame('陌生消息','other'))
  ws.emit('message.text',frame(pairing.code))
  ws.emit('message.text',frame(pairing.code,'other'))
  assert.equal((await m.send()).pairing.candidate,owner)
  assert.equal(m.store.profiles,undefined)
  assert.equal((await m.send('confirm',{key:pairing.code})).error,'EXPIRED')
  const state=await m.send('confirm',{key:pairing.code,confirmed:true})
  assert.equal(state.state,'online')
  for(const value of [secret,owner,botId,session,pairing.code]) assert.ok(!JSON.stringify(state).includes(value))
  return ws
}
test('插件空配置与钥匙串不可用时均不连接，不写明文',async()=>{
  const m=await setup()
  assert.equal((await m.send()).state,'idle')
  assert.equal(m.sockets.length,0)
  const denied=await setup({},{locked:true})
  assert.equal((await denied.send('bind',base)).reason,'KEYRING')
  assert.equal(denied.sockets.length,0)
  assert.ok(!JSON.stringify(denied.store).includes(secret))
})
test('主人确认后才绑定，免逐条确认，串行同流回复，重放/陌生人/引用均拒绝',async()=>{
  const m=await setup()
  const ws=await pair(m)
  const input=frame('测试任务')
  for(const data of [frame('错误','other'),input,input])ws.emit('message.text',data)
  const quoted=frame('转发')
  quoted.body.quote={}
  ws.emit('message.text',quoted)
  await m.send()
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(m.calls,['read','read','send','wait','read'])
  assert.deepEqual(m.replies.map(r=>[r[0].headers.req_id,r[2],r[3]]),[
    [input.headers.req_id,'正在思考中…',false],[input.headers.req_id,'核实完成',true]])
  assert.equal(m.replies[0][1],m.replies[1][1])
  assert.equal((await m.send('check')).state,'online')
  m.dispose()
})
test('恢复启用连接、断网重连、被接管停机、手动重试与断开、删除',async()=>{
  const old=await setup()
  await pair(old)
  old.dispose()
  const m=await setup(old.store)
  const ws=m.sockets[0]
  ws.emit('authenticated')
  ws.emit('disconnected')
  assert.equal((await m.send()).state,'reconnecting')
  ws.emit('authenticated')
  assert.equal((await m.send()).state,'online')
  ws.emit('event.disconnected_event')
  ws.emit('authenticated')
  const state=await m.send()
  assert.equal(state.state,'taken')
  assert.equal(ws.isConnected,false)
  assert.equal((await setup(m.store)).sockets.length,0)
  const key=state.selected
  await m.send('retry',{key})
  assert.equal(m.sockets.length,2)
  m.sockets[1].emit('authenticated')
  await m.send('disconnect')
  assert.equal(m.store.enabled,null)
  assert.equal((await m.send('remove',{key,confirmed:true})).profiles.length,0)
  assert.equal(m.store.profiles,'[]')
  assert.ok(m.statuses.includes('企微 · 1/1 在线'))
})
test('旧绑定必须显式确认，旧服务运行时拒绝抢占；认证失败不保存',async()=>{
  const opts={legacyRunning:true}
  const m=await setup({},opts)
  const prior=await m.send('legacy')
  const input={secret,key:prior.key}
  assert.equal((await m.send('import',input)).error,'CONFIG')
  assert.equal((await m.send('import',{...input,confirmed:true})).reason,'LEGACY')
  assert.equal(m.sockets.length,0)
  opts.legacyRunning=false
  await m.send('retry',{key:(await m.send()).selected})
  m.sockets[0].emit('error',{name:'WSAuthFailureError',message:secret})
  const state=await m.send()
  assert.equal(state.reason,'AUTH')
  assert.ok(!JSON.stringify(state).includes(secret))
  assert.equal(m.store.profiles,undefined)
  await m.send('retry',{key:state.selected})
  m.sockets[1].emit('authenticated')
  assert.equal((await m.send()).profiles.length,1)
})
test('腾讯扫码仅访问官方域名，不向面板传回凭证，扫码后仍须主人配对',async()=>{
  const qr=new WecomQrAuth({fetch:async url=>{
    assert.equal(url.origin,'https://work.weixin.qq.com')
    const data=url.pathname.endsWith('generate')?{scode:'fake',auth_url:'https://work.weixin.qq.com/example'}:
      {status:'success',bot_info:{botid:botId,secret}}
    return {ok:true,json:async()=>({data})}
  }})
  const m=await setup({},{qr})
  const {attemptId,image}=await m.send('qr')
  assert.match(image,/^data:image\/png/)
  const status=await m.send('poll',{attemptId})
  assert.ok(!JSON.stringify(status).includes(secret))
  m.sockets[0].emit('authenticated')
  assert.equal((await m.send()).state,'pairing')
  const {pairing,awaitingBot}=await m.send()
  assert.equal(awaitingBot,true)
  m.sockets[0].emit('message.text',frame(pairing.code))
  const confirm={key:pairing.code,confirmed:true}
  assert.equal((await m.send('confirm',confirm)).error,'BOT')
  assert.equal(m.store.profiles,undefined)
  assert.equal((await m.send('confirm',{...confirm,orcaId})).profiles[0].orcaId,orcaId)
  m.dispose()
  const bad=new WecomQrAuth({fetch:async()=>({ok:true,json:async()=>({data:{scode:'bad',auth_url:'https://example.com'}})})})
  await assert.rejects(bad.start())
})

test('HTML 面板从空态到手动绑定，安全显示名称、脱敏诊断、接管及重试',async t=>{
  const model={state:'idle',profiles:[],active:0}
  let changed
  const dom = new JSDOM(readFileSync('im-wecom/index.html','utf8'),{
    runScripts:'dangerously',
    beforeParse(w){w.orca={plugin:{on(_,cb){changed=cb},async request(_,input){
      if(input.op==='bots')return {bots:[{id:orcaId,name:'测试机器人'}]}
      if(input.op==='bind'){
        assert.equal(input.secret,secret)
        Object.assign(model,{state:'online',selected:'bot',changed:Date.now(),profiles:[{state:'online',changed:Date.now(),name:'<b>示例助手</b>',key:'bot',session:'123•••',bot:'a•••',owner:'o•••'}]})
      }
      return model
    }}}}
  })
  t.after(()=>dom.window.close())
  const $=s=>dom.window.document.querySelector(s)
  const settle=()=>new Promise(resolve=>setImmediate(resolve))
  await settle()
  assert.match($('#stage').textContent,/尚未绑定/)
  $('.dim-credentialButton').click()
  await settle()
  assert.equal($('[name=secret]').type,'password')
  for(const [key,value] of Object.entries(base))$('[name='+key+']').value=value
  $('form').dispatchEvent(new dom.window.Event('input'))
  $('form button').click()
  await settle()
  assert.match($('#list').textContent,/运行正常/)
  assert.equal($('#list b'),null)
  assert.ok(!dom.serialize().includes(secret))
  model.profiles[0].state='taken'
  model.profiles[0].reason='TAKEN'
  await changed()
  assert.match($('#list').textContent,/其他客户端/)
  assert.ok($('[data-op=retry]'))
  assert.ok(!dom.window.document.querySelector('main').textContent.includes('飞书'))
})

test('配对超时主动断开，不保存也不接受迟到的确认',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']})
  const m=await setup()
  await m.send('bind',base)
  m.sockets[0].emit('authenticated')
  const {pairing}=await m.send()
  m.sockets[0].emit('message.text',frame(pairing.code))
  await m.send()
  t.mock.timers.tick(120001)
  assert.equal((await m.send()).reason,'EXPIRED')
  assert.equal((await m.send('confirm',{key:pairing.code,confirmed:true})).error,'EXPIRED')
  assert.equal(m.store.profiles,undefined)
  assert.equal(m.sockets[0].isConnected,false)
})

test('别名只更改显示，已连接时不允许抢占，断开后不允许重复绑定',async()=>{
  const m=await setup()
  await pair(m)
  const {selected}=await m.send()
  const renamed=await m.send('rename',{key:selected,name:'开发助手'})
  assert.equal(renamed.profiles[0].name,'开发助手')
  assert.equal((await m.send('retry',{key:selected})).error,'BUSY')
  await m.send('disconnect')
  assert.equal((await m.send('bind',{...base,botId:' '+botId})).error,'DUPLICATE')
  assert.equal(m.sockets.length,1)
})

test('双卡面板保留接入入口，暂停项禁选，按卡片和 Bot ID 确认更换',async t=>{
  const profiles=['a','b'].map(key=>({name:key,key,orcaId:key,orcaName:key,state:'online',changed:Date.now()}))
  const bots=['a','b','c'].map(id=>({name:id,id,disabled:id==='c',paused:id==='c'}))
  const inputs=[]
  const dom=new JSDOM(readFileSync('im-wecom/index.html','utf8'),{
    runScripts:'dangerously',
    beforeParse(w){
      w.HTMLDialogElement.prototype.showModal=function(){this.open=true}
      w.orca={plugin:{on(){},async request(_,input){
        inputs.push(input)
        return input.op==='bots'?{bots}:{profiles,selected:'a'}
      }}}
    }
  })
  t.after(()=>dom.window.close())
  const $=selector=>dom.window.document.querySelector(selector)
  await new Promise(resolve=>setImmediate(resolve))
  assert.match($('.dim-onlineBadge').textContent,/2 \/ 2/)
  assert.equal($('.dim-credentialButton').disabled,false)
  assert.equal($('.dim-scanButton').disabled,false)
  const field=$('[data-key=b] select')
  assert.equal(field.value,'b')
  assert.ok(field.options[3].disabled)
  field.value='a'
  $('[data-key=b] [data-op=choose]').click()
  await new Promise(resolve=>setImmediate(resolve))
  const dialog=$('#switch')
  assert.ok(dialog.open)
  dialog.returnValue='save'
  dialog.onclose()
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual({...inputs.at(-1)},{op:'switch',key:'b',orcaId:'a',confirmed:true})
})

test('二维码替换或取消后，旧轮询成功也不会建立连接',async()=>{
  const pending=Promise.withResolvers()
  const started=Promise.withResolvers()
  const m=await setup({},{qr:{
    start:async()=>({verificationUrl:'https://work.weixin.qq.com/example',expiresAt:Date.now()+300000}),
    poll(){started.resolve();return pending.promise}
  }})
  const old=await m.send('qr')
  const current=await m.send('qr')
  assert.equal((await m.send('poll',old)).error,'QR_EXPIRED')
  const reply=m.send('poll',current)
  await started.promise
  const cancelled=m.send('cancelQR',current)
  pending.resolve({status:'success',remoteBotId:botId,secret})
  await cancelled
  assert.equal((await reply).error,'QR_EXPIRED')
  assert.equal(m.sockets.length,0)
  m.dispose()
})

test('扫码入口直接出码，支持换码和取消，授权后才在本人确认页选 Bot',async t=>{
  let poll,changed
  const history=[]
  let model={profiles:[],state:'idle'}
  const dom=new JSDOM(readFileSync('im-wecom/index.html','utf8'),{
    runScripts:'dangerously',
    beforeParse(w){
      w.setTimeout=fn=>{poll=fn}
      w.orca={plugin:{on(_,cb){changed=cb},async request(_,input){
        history.push(input.op)
        if(input.op==='qr')return {attemptId:'mock',image:'data:image/png;base64,AA',expires:Date.now()+300000}
        if(input.op==='poll')model={profiles:[],selected:'bot',state:'connecting',awaitingBot:true}
        if(input.op==='bots')return {bots:[{id:orcaId,name:'样例'}]}
        if(input.op==='confirm')assert.equal(input.orcaId,orcaId)
        return model
      }}}
    }
  })
  t.after(()=>dom.window.close())
  const $=s=>dom.window.document.querySelector(s)
  const settle=()=>new Promise(resolve=>setImmediate(resolve))
  const click=async op=>{$('[data-op='+op+']').click();await settle()}
  await settle()
  await click('qr')
  assert.deepEqual(history,['state','qr'])
  assert.ok($('.dim-qrFrame img'))
  assert.equal($('#stage form'),null)
  assert.ok($('.dim-credentialButton').disabled)
  await click('newQR')
  assert.deepEqual(history.slice(-2),['cancelQR','qr'])
  await click('cancel')
  assert.equal($('.dim-qrFrame'),null)
  await click('qr')
  await poll()
  assert.match($('#stage').textContent,/企业微信已授权/)
  model={...model,state:'pairing',pairing:{candidate:'本人',code:'test',expires:Date.now()+120000}}
  await changed()
  await click('confirm')
  assert.equal(history.at(-1),'bots')
  $('#stage select').value=orcaId
  await click('confirm')
  assert.equal(history.at(-1),'confirm')
})

test('真实 worker 配置保存、重启、校验失败与关闭群聊不影响原连接',async()=>{
  const m=await setup()
  await pair(m)
  const key=(await m.send()).selected
  const {settings}=await m.send('settings',{key})
  const prefs=structuredClone(settings)
  prefs.access.group.mode='open'
  prefs.access.group.open.commandAllowlist=['help']
  const bad=await m.send('configure',{key,confirmed:true,settings:{...prefs,days:-1}})
  assert.equal(bad.error,'PREFERENCES')
  const state=await m.send('configure',{key,confirmed:true,settings:prefs})
  assert.equal(state.profiles[0].access,true)
  assert.equal(m.sockets.length,1)
  m.dispose()
  const restored=await setup(m.store)
  restored.sockets[0].emit('authenticated')
  assert.equal((await restored.send('settings',{key})).settings.access.group.mode,'open')
  const after=await restored.send('configure',{key,confirmed:true,settings})
  assert.equal(after.profiles[0].access,false)
  assert.equal(after.state,'online')
  restored.dispose()
})

test('检查连接不自动外发，需明确确认且目标保持不变',async()=>{
  const m=await setup()
  const ws=await pair(m)
  const outbound=[]
  ws.sendMessage=async(...args)=>outbound.push(args)
  const check=await m.send('check')
  assert.ok(check.testTarget)
  const input={key:check.selected,destination:check.testTarget}
  await m.send('testMessage',input)
  assert.equal(outbound.length,0)
  assert.equal((await m.send('testMessage',{...input,confirmed:true,destination:'other'})).error,'CHANGED')
  assert.equal((await m.send('testMessage',{...input,confirmed:true})).delivered,true)
  assert.deepEqual(outbound,[[owner,{msgtype:'markdown',markdown:{content:'IM for Orca 连接测试成功'}}]])
  m.dispose()
})

test('面板状态和设置 RPC 均为完整 JSON，不含 undefined 可选字段',async()=>{
  const m=await setup()
  const check=value=>assert.deepEqual(value,JSON.parse(JSON.stringify(value)))
  check(await m.send())
  await pair(m)
  const state=await m.send()
  check(state)
  check(await m.send('settings',{key:state.selected}))
  m.dispose()
})

test('打开面板使用当前安装的插件标识',()=>{
  assert.equal(installedKey('file:///plugins/openlray.im-wecom/hash/worker.mjs'),'openlray.im-wecom')
  assert.equal(installedKey('file:///plugins/local.im-wecom/hash/worker.mjs'),'local.im-wecom')
  assert.equal(installedKey('file:///orca-im/im-wecom/worker.mjs'),'local.im-wecom')
})
