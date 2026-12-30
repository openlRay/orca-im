import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {EventEmitter} from 'node:events'
import {randomUUID} from 'node:crypto'
import {JSDOM} from 'jsdom'
import {installedKey,start} from '../im-wecom/worker.mjs'
import {textClient} from '../src/channels/index.js'
import {setImmediate as flush} from 'node:timers/promises'
import {WecomQrAuth} from '../src/channels/wecom/qr-auth.mjs'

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
      const sessionId=sessions.size?randomUUID():session
      sessions.set(sessionId,sessionId)
      return {worktreeId:id,outcome:{kind:'structured',sessionId}}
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
  const existing=!!store.profiles
  const dispose=await (opts.start || start)(orca,{
    runLocal:opts.runLocal || ((group,cmd,...args)=> {
      if(cmd==='chats' && (existing || opts.legacyRunning!==undefined))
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
    qr:opts.qr,createText:opts.createText,
    async call(cmd,id,text){
      calls.push(cmd)
      if(cmd==='read' && id!=='orca_session_id:'+session)return {
        kind:'chat',agent:'codex',source:'chat',state:'done',orcaSessionId:id.split(':')[1],entries:[]}
      if(cmd==='send'){prompt=text;return {status:'accepted',receipt:{kind:'chat',orcaSessionId:session,requestId}}}
      if(cmd==='wait')return {requestId,orcaSessionId:session,status:'done',turn:'own',outcome:'success'}
      if(cmd==='list')return {agents:[{agent:'codex',kind:'chat',orcaSessionId:session,title:'示例助手'}]}
      return {kind:'chat',agent:'codex',source:'chat',state:'done',orcaSessionId:session,entries:prompt?[
        {kind:'message',role:'user',text:prompt},{kind:'message',role:'assistant',text:prompt.split(' ')[0]+' 核实完成'}
      ]:[]}
    }
  })
  const send=(op='state',input={})=>request({op,...input})
  return {send,store,sockets,calls,statuses,replies,dispose,get prompt(){return prompt}}
}
async function bind(m,access){
  await m.send('bind',{...base,access})
  const ws=m.sockets[0]
  assert.equal(m.store.profiles,undefined)
  ws.emit('authenticated')
  const state=await m.send()
  assert.equal(state.state,'online')
  assert.equal(state.profiles[0].owner,null)
  assert.equal(state.pairing,undefined)
  for(const value of [secret,owner,botId,session])assert.ok(!JSON.stringify(state).includes(value))
  return ws
}
function assertOwnerAccess(profile,expected=owner){
  const {direct,group}=profile.preferences.access
  assert.equal(profile.owner,expected)
  assert.equal(direct.mode,'allowlist')
  assert.equal(group.mode,'allowlist')
  assert.deepEqual(direct.allowlist.users,expected?[{id:expected,canExecuteCommands:true}]:[])
  assert.deepEqual(group.allowlist.users,[])
}

test('未指定访问范围时，私聊、群聊和命令全部默认拒绝',async t=>{
  const m=await setup()
  t.after(m.dispose)
  const ws=await bind(m)
  assertOwnerAccess(JSON.parse(m.store.profiles)[0],null)
  for(const text of ['你好','/status']){
    ws.emit('message.text',frame(text))
    const group=frame(text)
    Object.assign(group.body,{chattype:'group',chatid:'room'})
    ws.emit('message.text',group)
  }
  await m.send()
  assert.deepEqual(m.calls,[])
  assert.deepEqual(m.replies,[])
})

test('插件空配置与钥匙串不可用时均不连接，不写明文',async()=>{
  const m=await setup()
  assert.equal((await m.send()).state,'idle')
  assert.equal(m.sockets.length,0)
  const denied=await setup({},{locked:true})
  assert.equal((await denied.send('bind',base)).reason,'KEYRING')
  assert.equal(denied.sockets.length,0)
  assert.ok(!JSON.stringify(denied.store).includes(secret))
})
test('旧版企微本人绑定仍保留原权限，串行同流回复，重放/陌生人/引用均拒绝',async()=>{
  const m=await setup({},{legacyRunning:false})
  const prior=await m.send('legacy')
  await m.send('import',{key:prior.key,secret,confirmed:true})
  const ws=m.sockets[0]
  ws.emit('authenticated')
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
  await bind(old)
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
  m.dispose()
})
test('腾讯扫码仅访问官方域名，不向面板传回凭证，扫码后选择 Bot 即上线',async()=>{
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
  const {state,selected:key}=await m.send()
  assert.equal(state,'selectBot')
  assert.equal((await m.send('link',{key})).error,'BOT')
  assert.equal(m.store.profiles,undefined)
  assert.equal((await m.send('link',{key,orcaId})).profiles[0].orcaId,orcaId)
  assert.equal(JSON.parse(m.store.profiles)[0].owner,null)
  assert.equal((await m.send('settings',{key})).settings.access.direct.mode,'allowlist')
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

test('手动接入无需发送消息，首个私聊用户不能冒领本人权限',async t=>{
  const m=await setup()
  t.after(m.dispose)
  const ws=await bind(m,'open')
  const key=(await m.send()).selected
  assert.equal((await m.send('check')).testTarget,null)
  assert.deepEqual((await m.send('settings',{key})).targets,[])
  ws.emit('message.text',frame('授权执行 示例'))
  ws.emit('message.text',frame('/file'))
  await m.send()
  assert.match(m.replies.at(-1)[2],/仅本人/)
  assert.equal(m.calls.length,0)
  ws.emit('message.text',frame('第一条消息'))
  await m.send()
  await flush()
  assert.equal(m.replies.at(-1)[2],'核实完成')
  assert.equal(JSON.parse(m.store.profiles)[0].owner,null)
  assert.equal((await m.send('settings',{key})).targets[0].id,owner)
})

test('企微主人必须先私聊配对再在本机确认，沿用本人会话，重启后只对本人私聊生效',async t=>{
  const m=await setup()
  t.after(m.dispose)
  const ws=await bind(m,'open')
  const key=(await m.send()).selected
  const profile=()=>JSON.parse(m.store.profiles)[0]
  ws.emit('message.text',frame('原有私聊'))
  await m.send()
  await flush()
  ws.emit('message.text',frame('/new 同事会话','other'))
  await m.send()
  const before=profile()
  const {code,attemptId}=await m.send('pairOwner',{key,action:'start'})
  assert.match(code,/^绑定本人 [a-f0-9]{32}$/)
  const pair=(action,extra)=>m.send('pairOwner',{key,action,attemptId,...extra})
  const confirm={candidate:owner,confirmed:true}
  const count=m.calls.length
  for(const patch of [{aibotid:'other'},{chattype:'group',chatid:'room'},{quote:frame('引用').body},
    {text:{content:code+' '}},{from:{userid:'bad id'}},{msgtype:'voice',voice:{content:code}}]){
    const input=frame(code)
    Object.assign(input.body,patch)
    ws.emit('message.'+input.body.msgtype,input)
  }
  assert.equal((await pair('confirm',confirm)).error,'PAIR')
  ws.emit('message.text',frame(code))
  ws.emit('message.text',frame(code,'other'))
  assert.equal((await pair('check')).candidate,owner)
  assert.equal(m.calls.length,count)
  assert.deepEqual(profile(),before)
  assert.ok(!JSON.stringify(await m.send()).includes(code))
  assert.equal((await pair('confirm',{candidate:owner})).error,'PAIR')
  assert.equal((await pair('confirm',{...confirm,candidate:'other'})).error,'PAIR')
  const result=await pair('confirm',confirm)
  assert.ok(result.profiles[0].owner)
  assert.equal(profile().owner,owner)
  assert.equal(profile().session,session)
  assert.deepEqual(profile().preferences,before.preferences)
  assert.deepEqual(Object.values(profile().rooms),Object.values(before.rooms).filter(r=>r.recipient==='other'))
  assert.equal((await pair('start')).error,'PAIR')
  assert.equal((await pair('confirm',confirm)).error,'PAIR')
  ws.emit('message.text',frame('确认任务模式'))
  await m.send()
  await flush()
  assert.match(m.prompt,/任务模式/)
  ws.emit('message.text',frame('/file','other'))
  const group=frame('/file')
  Object.assign(group.body,{chattype:'group',chatid:'room'})
  ws.emit('message.text',group)
  await m.send()
  for(const reply of m.replies.slice(-2))assert.match(reply[2],/仅本人/)
  m.dispose()
  const restored=await setup(m.store)
  t.after(restored.dispose)
  restored.sockets[0].emit('authenticated')
  assert.equal((await restored.send()).profiles[0].owner,result.profiles[0].owner)
})

test('企微空白名单可以配对，换码、取消、过期、断线均使配对失效',async t=>{
  const m=await setup()
  t.after(m.dispose)
  const ws=await bind(m)
  const key=(await m.send()).selected
  const start=()=>m.send('pairOwner',{key,action:'start'})
  const confirm=({attemptId})=>m.send('pairOwner',{key,action:'confirm',attemptId,confirmed:true,candidate:owner})
  const old=await start(),next=await start()
  ws.emit('message.text',frame(old.code))
  assert.equal((await confirm(old)).error,'PAIR')
  assert.equal((await confirm(next)).error,'PAIR')
  ws.emit('message.text',frame(next.code))
  assert.equal((await m.send('pairOwner',{key,action:'check',attemptId:next.attemptId})).candidate,owner)
  await m.send('pairOwner',{key,action:'cancel',attemptId:next.attemptId})
  assert.equal((await confirm(next)).error,'PAIR')
  const expired=await start()
  ws.emit('message.text',frame(expired.code))
  await m.send()
  t.mock.method(Date,'now',()=>expired.expires)
  assert.equal((await confirm(expired)).error,'PAIR')
  const lost=await start()
  ws.emit('message.text',frame(lost.code))
  ws.emit('disconnected')
  ws.emit('authenticated')
  assert.equal((await confirm(lost)).error,'PAIR')
  assert.equal(m.calls.length,0)
  const valid=await start()
  ws.emit('message.text',frame(valid.code))
  assert.ok((await confirm(valid)).profiles[0].owner)
  assert.equal(JSON.parse(m.store.profiles)[0].session,session)
})

test('企微访问设置可复制配对码、核对账号并确认，关闭设置取消配对',async t=>{
  const m=await setup()
  t.after(m.dispose)
  const ws=await bind(m)
  let poll,code,attemptId
  const dom=new JSDOM(readFileSync('im-wecom/index.html','utf8'),{runScripts:'dangerously',beforeParse(w){
    w.HTMLDialogElement.prototype.showModal=function(){this.open=true}
    w.HTMLDialogElement.prototype.close=function(){this.open=false;this.onclose?.()}
    w.navigator.clipboard={async writeText(value){code=value}}
    w.setTimeout=fn=>{poll=fn}
    w.orca={plugin:{on(){},async request(_,input){
      const result=await m.send(input.op,input)
      if(result.attemptId)attemptId=result.attemptId
      return result
    }}}
  }})
  t.after(()=>dom.window.close())
  const $=s=>dom.window.document.querySelector(s)
  async function access(){
    $('[data-op=settings]').click()
    await flush()
    $('[data-tab="1"]').click()
  }
  await flush()
  await access()
  $('#startOwner').click()
  await flush()
  $('#dismiss').click()
  const key=(await m.send()).selected
  assert.equal((await m.send('pairOwner',{key,action:'check',attemptId})).error,'PAIR')
  await access()
  $('#startOwner').click()
  await flush()
  $('#copyOwner').click()
  assert.match(code,/^绑定本人 [a-f0-9]{32}$/)
  assert.ok($('#confirmOwner').hidden)
  ws.emit('message.text',frame(code))
  await poll()
  assert.ok($('#ownerBinding').textContent.includes(owner))
  assert.ok(!$('#ownerBinding').textContent.includes(code))
  assert.ok(!$('#confirmOwner').hidden)
  assert.equal(JSON.parse(m.store.profiles)[0].owner,null)
  $('#confirmOwner').click()
  await flush()
  assert.equal(JSON.parse(m.store.profiles)[0].owner,owner)
  await access()
  assert.ok(!$('#startOwner'))
  assert.match($('#ownerBinding').textContent,/已绑定本人/)
  assert.ok(!$('[data-tab="4"]').hidden)
})

test('企微主人身份保存失败时仍按原私聊权限处理',async t=>{
  const opts={}
  const m=await setup({},opts)
  t.after(m.dispose)
  const ws=await bind(m,'open')
  const key=(await m.send()).selected
  ws.emit('message.text',frame('/new 原私聊'))
  await m.send()
  const saved=m.store.profiles
  const {code,attemptId}=await m.send('pairOwner',{key,action:'start'})
  ws.emit('message.text',frame(code))
  opts.locked=true
  const result=await m.send('pairOwner',{key,action:'confirm',attemptId,confirmed:true,candidate:owner})
  assert.equal(result.error,'KEYRING')
  assert.equal(m.store.profiles,saved)
  assert.equal((await m.send()).profiles[0].owner,null)
  ws.emit('message.text',frame('/file'))
  await m.send()
  assert.match(m.replies.at(-1)[2],/仅本人/)
})

test('别名只更改显示，已连接时不允许抢占，断开后不允许重复绑定',async()=>{
  const m=await setup()
  await bind(m)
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

test('扫码入口直接出码，支持换码和取消，授权后直接选 Bot 和访问范围',async t=>{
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
        if(input.op==='link')assert.equal(input.orcaId,orcaId)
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
  model={...model,state:'selectBot'}
  await changed()
  await click('link')
  assert.equal(history.at(-1),'bots')
  assert.equal($('#stage [name=access]').value,'allowlist')
  $('#stage select').value=orcaId
  await click('link')
  assert.equal(history.at(-1),'link')
  assert.doesNotMatch($('#stage').textContent,/配对码|确认是我/)
})

test('真实 worker 配置保存、重启、校验失败与关闭群聊不影响原连接',async()=>{
  const m=await setup()
  await bind(m,'allowlist')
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
  const ws=await bind(m,'open')
  const outbound=[]
  ws.sendMessage=async(...args)=>outbound.push(args)
  ws.emit('message.text',frame('/status'))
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
  await bind(m)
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

for(const channel of ['feishu','qq','dingtalk'])test(channel+' 原生事件、直接连接、群聊 @、去重、原会话回传与重启',async t=>{
  const answers=[],acks=[],attempts=[]
  let bot
  class Client extends EventEmitter{
    constructor(){super();bot=this;this.socket=new EventEmitter()}
    rawClient={im:{v1:{message:{reply:async({path})=>{
      attempts.push(path.message_id)
      return {code:230001}
    }}}}}
    async connect(){setImmediate(()=>this.socket.emit('open'))}
    async start(){this.emit('ready')}
    stop(){}
    disconnect(){}
    registerCallbackListener(topic,fn){this.on(topic,fn)}
    socketCallBackResponse(id){acks.push(id)}
    send(id,{text},{replyTo}){answers.push([replyTo,text])}
    sendText(target,text){answers.push([target.msgId,text])}
  }
  const emit=(text,id=randomUUID(),group=false,mention=false,quoted=false)=>{
    if(channel==='feishu')bot.emit('message',{rawContentType:'text',senderId:owner,chatId:'chat',
      raw:{sender:{sender_type:'user'}},messageId:id,content:text,chatType:group?'group':'p2p',
      mentionedBot:mention,replyToMessageId:quoted?'old':null})
    if(channel==='qq')bot.emit('message',null,{kind:group?'group':'c2c',messageId:id,senderId:owner,
      replyTarget:{msgId:id},content:text,groupOpenid:'chat',refMsgIdx:quoted?'old':null,
      rawEventType:mention?'GROUP_AT_MESSAGE_CREATE':''})
    if(channel==='dingtalk')bot.emit('/v1.0/im/bot/messages/get',{headers:{messageId:id},data:JSON.stringify({
      msgId:id,msgtype:'text',text:{content:text,isReplyMsg:quoted},senderStaffId:owner,conversationType:group?'2':'1',
      isInAtList:mention,conversationId:'chat',sessionWebhook:'https://oapi.dingtalk.com/robot/send?id='+id})})
  }
  if(channel==='dingtalk')t.mock.method(globalThis,'fetch',async(url,options)=>{
    if(String(url).endsWith('/accessToken'))return Response.json({accessToken:'test',expireIn:7200})
    if(String(url).endsWith('/card/instances/createAndDeliver')){
      attempts.push(JSON.parse(options.body).openSpaceId)
      return Response.json({success:false})
    }
    answers.push([url.searchParams.get('id'),JSON.parse(options.body).text.content])
    return Response.json({errcode:0})
  })
  const opts={createText:(profile,logger)=>textClient(profile,logger,{[channel]:Client})}
  const m=await setup({},opts)
  t.after(m.dispose)
  await m.send('bind',{channel,...base,access:'open'})
  await flush()
  const result=await m.send()
  assert.equal(result.profiles[0].owner,null)
  assert.equal((await m.send('pairOwner',{key:result.selected,action:'start'})).error,'PAIR')
  const {settings}=await m.send('settings',{key:result.selected})
  for(const scope of Object.values(settings.access)){
    assert.equal(scope.mode,'open')
    assert.equal(scope.open.defaultCanExecuteCommands,true)
  }
  emit('引用','quote',false,false,true)
  assert.equal(result.profiles[0].channel,channel)
  assert.equal(result.state,'online')
  assert.ok(!JSON.stringify(result).includes(secret))
  emit('/status','silent',true)
  emit('/status','group-mention',true,true)
  emit('你好','first')
  emit('你好','first')
  await m.send()
  await flush()
  assert.equal(answers.length,2)
  assert.equal(answers[0][0],'group-mention')
  assert.deepEqual(answers[1],['first','核实完成'])
  assert.deepEqual(attempts,channel==='feishu'?['first']:channel==='dingtalk'?['dtv1.card//IM_ROBOT.'+owner]:[])
  assert.equal(m.calls.filter(c=>c==='send').length,1)
  if(channel==='dingtalk')assert.ok(acks.includes('first'))
  m.dispose()
  const resumed=await setup(m.store,opts)
  t.after(resumed.dispose)
  await flush()
  assert.equal((await resumed.send()).state,'online')
  assert.equal((await resumed.send('bind',{...base,channel})).error,'DUPLICATE')
  assert.equal((await resumed.send('bind',base)).state,'connecting')
  assert.equal(resumed.sockets.length,1)
})

test('微信扫码拒绝假域名，换码、验证码、扫码人直接绑定、长轮询续传和分段回复',async t=>{
  const replies=[],updates=[]
  let pending,host='example.org',status='confirmed'
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(url.hostname,'ilinkai.weixin.qq.com')
    assert.equal(options.redirect,'error')
    if(url.pathname.endsWith('/get_bot_qrcode'))return Response.json({qrcode:'ticket',qrcode_img_content:'https://'+host+'/qr'})
    if(url.pathname.endsWith('/get_qrcode_status')){
      if(status==='confirmed')assert.equal(url.searchParams.get('verify_code'),'1234')
      return Response.json({status,ilink_user_id:owner,ilink_bot_id:botId,bot_token:secret})
    }
    assert.equal(options.headers.Authorization,'Bearer '+secret)
    const body=JSON.parse(options.body)
    if(url.pathname.endsWith('/sendmessage')){
      replies.push(body.msg)
      return Response.json({ret:0})
    }
    assert.ok(url.pathname.endsWith('/getupdates'))
    updates.push(body.get_updates_buf)
    pending=Promise.withResolvers()
    options.signal.addEventListener('abort',()=>pending.reject(Error()),{once:true})
    return pending.promise
  })
  const m=await setup()
  t.after(m.dispose)
  const qr=()=>m.send('qr',{channel:'weixin'})
  assert.equal((await qr()).error,'QR')
  host='weixin.qq.com'
  const old=await qr()
  const {attemptId}=await qr()
  assert.equal((await m.send('poll',{attemptId:old.attemptId})).error,'QR_EXPIRED')
  status='need_verifycode'
  assert.ok((await m.send('poll',{attemptId})).verify)
  status='confirmed'
  const state=await m.send('poll',{attemptId,verifyCode:'1234'})
  assert.ok(!JSON.stringify(state).includes(secret))
  const push=async(msgs,cursor)=>{
    pending.resolve(Response.json({ret:0,msgs,get_updates_buf:cursor}))
    await flush()
    return m.send()
  }
  const msg=(text,from=owner)=>({message_type:1,message_id:randomUUID(),from_user_id:from,
    item_list:[{type:1,text_item:{text}}],context_token:'context',run_id:'run'})
  const {selected:key}=await push([],'first')
  const online=await m.send('link',{key,orcaId})
  assert.equal(online.profiles[0].channel,'weixin')
  assertOwnerAccess(JSON.parse(m.store.profiles)[0])
  await push([msg('不允许','other')],'second')
  await push([],'third')
  await push([msg('任务'),msg('绕过','other')],'fourth')
  await flush()
  assert.deepEqual(replies.map(r=>[r.to_user_id,r.context_token,r.run_id,r.item_list[0].text_item.text]),[[owner,'context','run','核实完成']])
  await m.send('deliver',{key:online.selected,destination:owner,text:'a'.repeat(2000),confirmed:true})
  assert.deepEqual(replies.slice(1).map(r=>r.item_list[0].text_item.text.length),[1800,200])
  m.dispose()
  const next=await setup(m.store)
  t.after(next.dispose)
  assert.deepEqual(updates,['','first','second','third','fourth','fourth'])
})

test('面板按渠道切换接入方式，清除上个表单凭据，手动接入默认白名单',async t=>{
  const sent=[]
  const dom=new JSDOM(readFileSync('im-wecom/index.html','utf8'),{
    runScripts:'dangerously',
    beforeParse(w){
      w.orca={plugin:{on(){},async request(_,input){
        if(input.op==='bots')return {bots:[{id:orcaId,name:'示例'}]}
        if(input.op==='bind'){
          sent.push(input)
          return {profiles:[],state:'connecting',selected:'draft',channel:input.channel}
        }
        return {profiles:[],state:'idle'}
      }}}
    }
  })
  t.after(()=>dom.window.close())
  const $=s=>dom.window.document.querySelector(s)
  await flush()
  $('[data-channel=weixin]').click()
  assert.ok($('.dim-credentialButton').hidden)
  assert.equal($('.dim-scanButton').hidden,false)
  for(const [id,label] of [['feishu','App ID'],['dingtalk','Client ID'],['qq','AppID']]){
    $('[data-channel='+id+']').click()
    assert.equal($('.dim-scanButton').hidden,false)
    assert.ok($('#stage [data-op=qr]'))
    $('.dim-credentialButton').click()
    await flush()
    assert.equal($('[name=access]').value,'allowlist')
    assert.ok($('[name=botId]').placeholder.includes(label))
    assert.equal($('[name=secret]').value,'')
    for(const [k,v] of Object.entries(base))$('[name='+k+']').value=v
  }
  $('#stage form').dispatchEvent(new dom.window.Event('input'))
  $('#stage form button').click()
  await flush()
  assert.equal(sent[0].channel,'qq')
  assert.equal(sent[0].access,'allowlist')
  assert.ok($('[data-channel=feishu]').disabled)
  assert.ok(!dom.serialize().includes(secret))
})

test('飞书 SDK 仅预设收发文字权限，扫码身份随凭据返回，取消后丢弃结果',async t=>{
  const {defaultHttpInstance}=await import('@larksuiteoapi/node-sdk')
  const {gunzipSync}=await import('node:zlib')
  const {feishuQr}=await import('../src/channels/feishu.js')
  const pending=Promise.withResolvers()
  t.mock.method(defaultHttpInstance,'post',async(url,body)=>{
    assert.equal(url,'https://accounts.feishu.cn/oauth/v1/app/registration')
    if(new URLSearchParams(body).get('action')==='begin')return {
      verification_uri_complete:'https://open.feishu.cn/create',device_code:'device',expires_in:3600}
    return pending.promise
  })
  const controller=new AbortController()
  const attempt=await feishuQr.start({signal:controller.signal})
  t.after(()=>controller.abort())
  const query=new URL(attempt.verificationUrl).searchParams
  assert.equal(query.get('createOnly'),'true')
  const addons=JSON.parse(gunzipSync(Buffer.from(query.get('addons'),'base64url')))
  assert.equal(addons.preset,false)
  assert.deepEqual(addons.events.items.tenant,['im.message.receive_v1'])
  assert.deepEqual(addons.scopes.tenant,['im:message.p2p_msg:readonly','im:message.group_at_msg:readonly','im:message:send_as_bot'])
  assert.equal(feishuQr.poll(attempt).status,'waiting')
  const cancelled=new AbortController()
  const old=await feishuQr.start({signal:cancelled.signal})
  cancelled.abort()
  pending.resolve({client_id:botId,client_secret:secret,user_info:{open_id:owner}})
  await flush()
  assert.equal(feishuQr.poll(old).status,'failed')
  assert.deepEqual(feishuQr.poll(attempt),{status:'success',remoteBotId:botId,secret,user:owner,lark:false})
})

for(const channel of ['qq','dingtalk'])test(channel+' 扫码、失效、拒绝异常结果、凭据隔离和直接绑定',async t=>{
  const {createCipheriv,randomBytes}=await import('node:crypto')
  let status='waiting',key
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(options.redirect,'error')
    const body=JSON.parse(options.body)
    if(channel==='dingtalk'){
      assert.equal(new URL(url).hostname,'oapi.dingtalk.com')
      if(url.endsWith('/init'))return Response.json({errcode:0,nonce:'nonce'})
      if(url.endsWith('/begin')){
        assert.deepEqual(body,{nonce:'nonce'})
        return Response.json({errcode:0,device_code:'device',interval:2,expires_in:7200,
          verification_uri_complete:'https://open-dev.dingtalk.com/auth'})
      }
      assert.deepEqual(body,{device_code:'device'})
      return Response.json({errcode:0,status:status.toUpperCase(),client_id:botId,client_secret:secret})
    }
    assert.equal(new URL(url).hostname,'q.qq.com')
    if(url.endsWith('/create_bind_task')){
      key=Buffer.from(body.key,'base64')
      return Response.json({retcode:0,data:{task_id:'task'}})
    }
    assert.deepEqual(body,{task_id:'task'})
    const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv)
    const payload=Buffer.concat([iv,cipher.update(secret),cipher.final(),cipher.getAuthTag()])
    if(status==='fail')payload[13]^=1
    return Response.json({retcode:0,data:{status:status==='waiting'?1:status==='expired'?3:2,
      user_openid:owner,bot_appid:botId,bot_encrypt_secret:payload.toString('base64')}})
  })
  const m=await setup({},{createText:profile=>{
    assert.equal(profile.botId,botId)
    assert.equal(profile.secret,secret)
    return Object.assign(new EventEmitter(),{connect(){this.isConnected=true;this.emit('authenticated')},disconnect(){}})
  }})
  t.after(m.dispose)
  const startScan=async()=>{
    const result=await m.send('qr',{channel})
    assert.match(result.image,/^data:image\/png/)
    assert.deepEqual(Object.keys(result).sort(),['attemptId','expires','image','pollIntervalMs'])
    return {attemptId:result.attemptId}
  }
  const first=await startScan()
  assert.ok((await m.send('poll',first)).waiting)
  status='expired'
  assert.equal((await m.send('poll',first)).error,'QR_EXPIRED')
  status='fail'
  assert.equal((await m.send('poll',await startScan())).error,'QR')
  assert.equal(m.store.profiles,undefined)
  status='success'
  const scan=await startScan()
  const connected=await m.send('poll',scan)
  assert.equal(connected.channel,channel)
  assert.ok(!JSON.stringify(connected).includes(secret))
  const {selected,state}=await m.send()
  assert.equal(state,'selectBot')
  assert.equal(m.store.profiles,undefined)
  const online=await m.send('link',{key:selected,orcaId})
  assertOwnerAccess(JSON.parse(m.store.profiles)[0],channel==='qq'?owner:null)
  assert.equal(online.state,'online')
  assert.equal(online.profiles[0].channel,channel)
  assert.equal((await m.send('poll',scan)).error,'QR_EXPIRED')
})

test('飞书扫码直接识别本人，首条消息可用，其他联系人新建会话不占用本人会话',async t=>{
  const {start}=await import('../src/host/worker.js')
  const {defaultHttpInstance}=await import('@larksuiteoapi/node-sdk')
  t.mock.method(defaultHttpInstance,'post',async(_,body)=>new URLSearchParams(body).get('action')==='begin'?
    {verification_uri_complete:'https://open.feishu.cn/create',device_code:'test'}:
    {client_id:botId,client_secret:secret,user_info:{open_id:owner}})
  const answers=[]
  const ws=Object.assign(new EventEmitter(),{
    connect(){this.isConnected=true;this.emit('authenticated')},disconnect(){},
    async replyStream(frame,id,text,finish){if(finish)answers.push(text)}
  })
  const m=await setup({},{start,createText:()=>ws})
  t.after(m.dispose)
  const {attemptId}=await m.send('qr',{channel:'feishu'})
  await flush()
  await m.send('poll',{attemptId})
  const {state,selected:key}=await m.send()
  assert.equal(state,'selectBot')
  ws.emit('message.text',frame('尚未选择 Bot'))
  const linked=await m.send('link',{key,orcaId})
  assert.equal(linked.state,'online')
  assert.equal(answers.length,0)
  ws.emit('message.text',frame('首条消息'))
  await m.send()
  await flush()
  assert.deepEqual(answers,['核实完成'])
  assertOwnerAccess(JSON.parse(m.store.profiles)[0])
  ws.emit('message.text',frame('/new','other'))
  await m.send()
  const {settings,targets:before}=await m.send('settings',{key})
  assert.deepEqual(before.map(x=>x.id),[owner])
  assert.equal(answers.length,1)
  settings.access.direct.allowlist.users.push({id:'other',canExecuteCommands:true})
  await m.send('configure',{key,confirmed:true,settings})
  ws.emit('message.text',frame('/new','other'))
  await m.send()
  const {targets}=await m.send('settings',{key})
  assert.deepEqual(targets.map(x=>x.id),[owner,'other'])
  const [profile]=JSON.parse(m.store.profiles)
  assert.equal(profile.owner,owner)
  assert.equal(profile.session,session)
  const [other]=Object.values(profile.rooms)
  assert.ok(other.session && other.session!==session)
})
