import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setImmediate as flush} from 'node:timers/promises'
import {Server} from 'node:http'
import {EventEmitter,once} from 'node:events'
import {WecomCrypto} from '@wecom/aibot-node-sdk'
import {JSDOM} from 'jsdom'
import {textClient} from '../src/channels/index.js'
import {callback,callbackUrl} from '../src/channels/wecom-app.js'
import {start} from '../im-wecom/worker.mjs'
import {containsSecret,defaults} from '../src/host/preferences.js'

const bot={botId:'123',secret:'test-only',owner:null}
async function boot(t){
  const store={}
  const memory={get:async k=>store[k],set:async(k,v)=>{store[k]=v}}
  let request
  const dispose=await start({storage:memory,secrets:memory,host:{async call(){return {status:'os-keyring'}}},
    panels:{post(){},handle(_,fn){request=fn}}},{
    runLocal:async(group,cmd)=>cmd==='list'?{bots:[{id:'orca',name:'test',agent:'codex'}]}:
      {bot:'test',chats:[{id:'home',home:true,homeOf:'owner',closed:false}]},
    dedup:()=>true,call:async()=>{throw Error('unexpected agent call')}
  })
  t.after(dispose)
  return {store,send:(op='state',args={})=>request({op,...args})}
}

function socket(t){
  const original=globalThis.WebSocket
  const sockets=[]
  globalThis.WebSocket=class {
    constructor(url){this.url=url;this.sent=[];this.readyState=1;sockets.push(this)}
    send(value){this.sent.push(JSON.parse(value))}
    receive(data){this.onmessage({data:JSON.stringify(data)})}
    close(){this.readyState=3;this.onclose({code:1000})}
  }
  t.after(()=>{globalThis.WebSocket=original})
  return sockets
}

test('Slack 从授权工作区收取私聊与频道提及，确认事件并回复原讨论，双令牌均受保护',async t=>{
  const sockets=socket(t),sent=[]
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    if(url.endsWith('auth.test'))return Response.json({ok:true,user_id:'U123',team_id:'team'})
    if(url.endsWith('apps.connections.open'))return Response.json({ok:true,url:'wss://wss-primary.slack.com/link'})
    sent.push(JSON.parse(opts.body))
    return Response.json({ok:true})
  })
  const m=await boot(t)
  const input={channel:'slack',secret:'xoxb-test',appToken:'xapp-test',orcaId:'orca'}
  assert.equal((await m.send('bind',{...input,name:input.appToken})).error,'CONFIG')
  await m.send('bind',{...input,access:'open'})
  await flush()
  const [ws]=sockets
  ws.receive({type:'hello',connection_info:{app_id:'A'}})
  const state=await m.send()
  assert.equal(state.state,'online')
  assert.equal(containsSecret(input,JSON.stringify(state)),false)
  const emit=(fields,team_id='team')=>ws.receive({type:'events_api',envelope_id:'e',payload:{
    team_id,api_app_id:'A',event_id:'m'+ws.sent.length,
    event:{type:'app_mention',channel:'C',user:'U',text:'<@U123> /status',ts:'2.3',...fields}}})
  emit({bot_id:'other'})
  emit({},'foreign')
  emit({text:'not mentioned'})
  emit({thread_ts:'1.2'})
  emit({type:'message',channel_type:'im',channel:'D',text:'/help'})
  emit({type:'message',channel_type:'im',text:input.appToken})
  await m.send()
  assert.equal(ws.sent.length,6)
  assert.deepEqual(sent.map(m=>[m.channel,m.thread_ts]),[['C','1.2'],['D',undefined]])
  assert.ok(!containsSecret(input,JSON.stringify(sent)))
  await m.send('disconnect',{key:state.selected})
  assert.equal(ws.readyState,3)
})

test('Telegram 验证身份，默认限制陌生人，保留话题并原位完成回复',async t=>{
  const calls=[]
  let next
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    const path=url.split('/').at(-1)
    if(path==='getMe')return Response.json({ok:true,result:{is_bot:true,id:123,username:'helper_bot'}})
    if(path==='getWebhookInfo')return Response.json({ok:true,result:{url:''}})
    if(path==='getUpdates' && JSON.parse(opts.body).offset===-1)return Response.json({ok:true,result:[]})
    if(path==='getUpdates'){
      const pending=Promise.withResolvers()
      next=messages=>pending.resolve(Response.json({ok:true,result:messages.map((message,i)=>({message,update_id:i+1}))}))
      opts.signal.addEventListener('abort',()=>pending.reject(Error()),{once:true})
      return pending.promise
    }
    calls.push([path,JSON.parse(opts.body)])
    return Response.json({ok:true,result:{message_id:99}})
  })
  const {send}=await boot(t)
  await send('bind',{channel:'telegram',secret:'123:testing',userId:'42',orcaId:'orca'})
  await flush()
  const {selected:key,state}=await send()
  assert.equal(state,'online')
  const {settings}=await send('settings',{key})
  assert.equal(settings.access.direct.mode,'allowlist')
  const dm=(id,text)=>({chat:{id,type:'private'},from:{id},text,message_id:id})
  next([dm(42,'/help'),dm(43,'/status'),dm(44,'/start')])
  await flush()
  await send()
  assert.equal(calls.length,2)
  assert.deepEqual(calls.map(v=>v[1].chat_id).sort(),['42','44'])
  const ws=textClient({...bot,channel:'telegram',username:'helper_bot',preferences:defaults})
  t.after(()=>ws.disconnect())
  const ready=once(ws,'authenticated')
  ws.connect()
  await ready
  const received=once(ws,'message.text')
  next([{...dm(42,'/help@helper_bot'),chat:{type:'supergroup',id:-100},is_topic_message:true,message_thread_id:8}])
  const [frame]=await received
  assert.equal(frame.body.chatid,'-100.8')
  assert.equal(frame.body.text.content,'/help')
  await ws.replyStream(frame,'task','开始',false)
  await ws.replyStream(frame,'task','结果',true)
  assert.equal(calls.at(-2)[1].message_thread_id,8)
  assert.deepEqual(calls.at(-1),['editMessageText',{chat_id:-100,message_id:99,text:'结果'}])
})

test('Discord Gateway 握手和心跳，忽略机器人，只在提及后创建当前消息的讨论串',async t=>{
  const sockets=socket(t),calls=[]
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    calls.push([url,JSON.parse(opts.body)])
    return Response.json({id:'234',parent_id:'88',owner_id:'123'})
  })
  const ws=textClient({...bot,channel:'discord'})
  t.after(()=>ws.disconnect())
  ws.connect()
  await flush()
  const [gateway]=sockets
  gateway.receive({op:10,d:{heartbeat_interval:40000}})
  assert.equal(gateway.sent[0].op,2)
  gateway.receive({op:0,t:'READY',s:2,d:{user:{id:'123'},session_id:'session'}})
  gateway.receive({op:1})
  assert.deepEqual(gateway.sent.at(-1),{op:1,d:2})
  gateway.receive({op:0,t:'GUILD_CREATE',d:{channels:[{type:0,id:'88'}]}})
  const frames=[]
  ws.on('message.text',m=>frames.push(m))
  const emit=patch=>gateway.receive({op:0,t:'MESSAGE_CREATE',d:{id:'234',type:0,content:'<@123> 问题',author:{id:'456'},channel_id:'88',guild_id:'22',...patch}})
  emit({content:'普通消息'})
  emit({author:{id:'789',bot:true}})
  emit({})
  assert.equal(frames.length,1)
  assert.equal(await frames[0].openThread(),'234')
  await ws.replyStream(frames[0],'id','答复',true)
  assert.match(calls[1][0],/channels\/234\/messages$/)
  assert.deepEqual(calls[1][1].allowed_mentions.parse,[])
  emit({channel_id:'234',content:'继续'})
  assert.equal(frames[1].body.chatid,'234')
})

test('企微应用验证回调挑战和收件企业，拒绝过期、签名错误和其他应用',async t=>{
  const profile={...bot,key:'test',channel:'wecomApp',agentId:'9',corpId:'corp',callbackToken:'callbackToken',aesKey:randomBytes(32).toString('base64').slice(0,43)}
  const crypto=new WecomCrypto(profile.callbackToken,profile.aesKey,profile.corpId)
  const received=[]
  const route=callback(profile,(...args)=>received.push(args))
  const timestamp=String(Math.floor(Date.now()/1000)),nonce='random'
  const query=text=>{
    const {encrypt,signature}=crypto.encrypt(text,timestamp,nonce)
    return new URLSearchParams({timestamp,nonce,msg_signature:signature,echostr:encrypt})
  }
  assert.equal(route(query('challenge')),'challenge')
  const bad=query('bad')
  bad.set('msg_signature','0'.repeat(40))
  assert.throws(()=>route(bad))
  const stale=query('old')
  stale.set('timestamp','1')
  assert.throws(()=>route(stale))
  for(const agent of [9,10]){
    const q=query('<xml><AgentID>'+agent+'</AgentID><FromUserName><![CDATA[user]]></FromUserName><MsgType>text</MsgType><MsgId>99</MsgId><Content><![CDATA[你好]]></Content></xml>')
    const accept=()=>route(q,'<xml><Encrypt><![CDATA['+q.get('echostr')+']]></Encrypt></xml>')
    if(agent===10)assert.throws(accept)
    else assert.equal(accept(),'success')
  }
  assert.deepEqual(received,[['99','user','你好']])
  assert.ok(callbackUrl(profile.key).startsWith('http://127.0.0.1:'))
  const listen=Server.prototype.listen,localFetch=globalThis.fetch
  let listener
  t.mock.method(Server.prototype,'listen',function(port,host,done){
    assert.equal(host,'127.0.0.1')
    assert.equal(port,18799)
    listener=this
    return listen.call(this,0,host,done)
  })
  const sent=[]
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    if(url.includes('gettoken?'))return Response.json({errcode:0,access_token:'token',expires_in:7200})
    sent.push(JSON.parse(opts.body))
    return Response.json({errcode:0})
  })
  const ws=textClient(profile)
  t.after(()=>ws.disconnect())
  const ready=once(ws,'authenticated')
  ws.connect()
  await ready
  const local=new URL(callbackUrl(profile.key))
  local.port=listener.address().port
  local.search=query('local-challenge')
  assert.equal(await (await localFetch(local)).text(),'local-challenge')
  local.search=bad
  assert.equal((await localFetch(local)).status,403)
  await ws.sendMessage('user',{markdown:{content:'中'.repeat(1000)}})
  assert.equal(sent.length,2)
  assert.ok(sent.every(x=>x.touser==='user' && Buffer.byteLength(x.text.content)<=2048))
  await assert.rejects(ws.sendMessage('@all',{markdown:{content:'拒绝广播'}}))
})

test('WhatsApp 设备状态加密保存并恢复，过滤自聊回声、历史和未提及群消息',async t=>{
  const sdk=await import('@whiskeysockets/baileys')
  const {deviceState,removeWhatsapp}=await import('../src/channels/whatsapp.js')
  const homeKey=process.platform==='win32'?'USERPROFILE':'HOME'
  const old=process.env[homeKey],home=mkdtempSync(join(tmpdir(),'wa-test-'))
  t.after(()=>{process.env[homeKey]=old;rmSync(home,{recursive:true,force:true})})
  process.env[homeKey]=home
  const secret=randomBytes(32).toString('hex'),botId='15555550111@s.whatsapp.net'
  const state=deviceState(sdk,secret,false)
  state.auth.creds.me={id:botId}
  await state.auth.keys.set({session:{abc:Buffer.from('saved session')}})
  const dir=join(home,'orca-im/.local')
  assert.ok(!readFileSync(join(dir,readdirSync(dir)[0])).includes(botId))
  const restored=deviceState(sdk,secret,true)
  assert.deepEqual((await restored.auth.keys.get('session',['abc'])).abc,Buffer.from('saved session'))
  const ev=new EventEmitter(),sent=[],messages=[]
  const client=textClient({secret,botId,channel:'whatsapp'}, {},{whatsapp:async()=>({...sdk,
    makeWASocket:()=>({ev,user:{id:botId,lid:'171717@lid'},async end(){},sendMessage(id,body){sent.push([id,body.text])}})
  })})
  t.after(()=>client.disconnect())
  client.on('message.text',m=>messages.push(m))
  client.connect()
  await flush()
  ev.emit('connection.update',{connection:'open'})
  const self={key:{remoteJid:'171717@lid',id:'1',fromMe:true},message:{conversation:'你好'}}
  const group={key:{remoteJid:'123@g.us',participant:'12345@s.whatsapp.net',id:'2'},message:{conversation:'其他'}}
  ev.emit('messages.upsert',{type:'append',messages:[{...self,messageTimestamp:1}]})
  ev.emit('messages.upsert',{type:'notify',messages:[self,group,
    {...group,message:{extendedTextMessage:{text:'@171717 问题',contextInfo:{mentionedJid:['171717@lid']}}}}]})
  assert.equal(messages.length,2)
  assert.equal(messages[0].body.from.userid,botId)
  assert.equal(messages[1].body.chatid,'123@g.us')
  await client.replyStream(messages[0],'id','回复',true)
  assert.equal(sent[0][0],botId)
  ev.emit('messages.upsert',{type:'notify',messages:[{...self,message:{conversation:sent[0][1]}}]})
  assert.equal(messages.length,2)
  client.disconnect()
  removeWhatsapp(secret)
  assert.deepEqual(readdirSync(dir),[])
})

test('iMessage 只处理新增私聊、过滤回声和群聊，正文与地址作为独立参数传入',async t=>{
  const {DatabaseSync}=await import('node:sqlite')
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec(`CREATE TABLE message(guid,text,attributedBody,is_from_me,handle_id,service,associated_message_type,cache_has_attachments,thread_originator_guid);
    CREATE TABLE chat_message_join(message_id,chat_id);
    CREATE TABLE chat(style,service_name);
    CREATE TABLE handle(id);
    INSERT INTO handle VALUES ('+15555550111');
    INSERT INTO chat VALUES(45,'iMessage'),(43,'iMessage');
    INSERT INTO message VALUES ('old','之前的消息',NULL,0,1,'iMessage',0,0,NULL);
    INSERT INTO chat_message_join VALUES(1,1);`)
  const sent=[]
  async function run(file,args){
    if(file==='/usr/bin/sqlite3'){
      assert.equal(args[0],'-readonly')
      return {stdout:JSON.stringify(db.prepare(args.at(-1)).all())}
    }
    assert.equal(file,'/usr/bin/osascript')
    if(args.includes('--'))sent.push(args)
    return {stdout:'ok'}
  }
  const ws=textClient({...bot,channel:'imessage'}, {},{imessage:run})
  t.after(()=>ws.disconnect())
  const ready=once(ws,'authenticated'),received=[]
  ws.on('message.text',m=>received.push(m))
  ws.connect()
  await ready
  const next=once(ws,'message.text',{signal:AbortSignal.timeout(5000)})
  db.exec(`INSERT INTO message VALUES ('group','群聊',NULL,0,1,'iMessage',0,0,NULL),
    ('sent','自己发送',NULL,1,1,'iMessage',0,0,NULL),
    ('echo','🤖 IM for Orca'||char(10)||'回复',NULL,0,1,'iMessage',0,0,NULL),
    ('new',NULL,X'4E53537472696E672B026869',0,1,'iMessage',0,0,NULL);
    INSERT INTO chat_message_join VALUES(2,2),(3,1),(4,1),(5,1);`)
  const [frame]=await next
  assert.equal(received.length,1)
  assert.equal(frame.body.text.content,'hi')
  await ws.replyStream(frame,'id','包含 "引号" 和换行\n',true)
  assert.equal(sent[0].at(-2),'+15555550111')
  assert.equal(sent[0].at(-1),'🤖 IM for Orca\n包含 "引号" 和换行\n')
  assert.ok(!sent[0][1].includes('引号'))
})

test('六个新入口只显示对应的扫码或凭据表单，iMessage 须明确同意且禁止默认开放',async t=>{
  const dom=new JSDOM(readFileSync('im-wecom/index.html','utf8'),{runScripts:'dangerously',beforeParse(w){
    w.orca={plugin:{on(){},async request(_,q){
      if(q.op==='bots')return {bots:[{name:'示例',id:'bot'}]}
      return {state:'idle',platform:'darwin',profiles:[]}
    }}}
  }})
  t.after(()=>dom.window.close())
  const $=selector=>dom.window.document.querySelector(selector)
  await flush()
  assert.equal(dom.window.document.querySelectorAll('[data-channel]').length,11)
  const scrolled=[]
  Object.defineProperty($('#channels'),'scrollWidth',{value:1000})
  dom.window.HTMLElement.prototype.scrollIntoView=function(options){
    assert.equal(options.inline,'center')
    scrolled.push(this.dataset.channel)
  }
  for(const [channel,inputs] of Object.entries({slack:['appToken','secret'],discord:['secret'],telegram:['secret','userId'],
    imessage:['confirmed','userId'],wecomApp:['agentId','corpId','callbackToken','secret','aesKey']})){
    $('[data-channel='+channel+']').click()
    assert.equal($('.dim-scanButton').hidden,true)
    $('.dim-credentialButton').click()
    await flush()
    for(const input of inputs)assert.ok($('#stage [name='+input+']'),channel+':'+input)
    if(channel!=='imessage')assert.equal($('[name=access]').value,'allowlist')
    if(channel==='imessage')assert.equal($('[name=access]'),null)
  }
  $('[data-channel=whatsapp]').click()
  $('[data-channel=whatsapp]').click()
  assert.deepEqual(scrolled,['slack','discord','telegram','imessage','wecomApp','whatsapp','whatsapp'])
  assert.ok($('.dim-credentialButton').hidden)
  assert.equal($('.dim-scanButton').hidden,false)
  const {send}=await boot(t)
  assert.equal((await send('bind',{channel:'imessage',orcaId:'orca',userId:'+15555550111'})).error,'CONFIG')
  assert.equal((await send('bind',{channel:'whatsapp',orcaId:'orca',...bot})).error,'CONFIG')
  assert.equal((await send('qr',{channel:'discord'})).error,'CONFIG')
})

test('Discord 断线后使用上一条序号恢复，旧连接和手动断开后的消息不再投递',async t=>{
  const sockets=socket(t)
  const ws=textClient({...bot,channel:'discord'})
  t.after(()=>ws.disconnect())
  const messages=[]
  ws.on('message.text',frame=>messages.push(frame))
  ws.connect()
  await flush()
  const hello={op:10,d:{heartbeat_interval:40000}}
  const first=sockets[0]
  first.receive(hello)
  first.receive({op:0,t:'READY',s:55,d:{user:{id:'123'},session_id:'previous'}})
  first.close()
  await new Promise(resolve=>setTimeout(resolve,1150))
  const second=sockets[1]
  second.receive(hello)
  assert.equal(second.sent[0].op,6)
  assert.equal(second.sent[0].d.session_id,'previous')
  assert.equal(second.sent[0].d.seq,55)
  second.receive({op:0,t:'RESUMED',s:56})
  const event={op:0,t:'MESSAGE_CREATE',d:{id:'22',type:0,content:'你好',author:{id:'456'},channel_id:'88'}}
  first.receive(event)
  second.receive(event)
  ws.disconnect()
  second.receive(event)
  assert.equal(messages.length,1)
})

test('不接管已配置 Webhook 的 Telegram 机器人，Slack 非官方地址不建立长连接',async t=>{
  const sockets=socket(t)
  const urls=[]
  t.mock.method(globalThis,'fetch',async url=>{
    urls.push(url)
    if(url.endsWith('/getWebhookInfo'))return Response.json({ok:true,result:{url:'https://example.org/existing'}})
    return Response.json({ok:true,url:'wss://example.org/ws'})
  })
  for(const channel of ['telegram','slack']){
    const ws=textClient({...bot,channel})
    const failed=once(ws,'connectionFailed')
    ws.connect()
    await failed
    ws.disconnect()
  }
  assert.equal(sockets.length,0)
  assert.equal(urls.length,2)
})
