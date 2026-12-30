import {test} from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter,once} from 'node:events'
import {setImmediate as flush} from 'node:timers/promises'
import {taskQueue} from '../src/orca/bridge.js'
import {randomUUID} from 'node:crypto'
import {textClient} from '../src/channels/index.js'
import {progressReply} from '../src/channels/shared/progress.js'
import {startDingCard} from '../src/channels/dingtalk.js'

async function connect(t,channel,Client,progress=true){
  const ws=textClient({channel,botId:'robot',secret:'secret',preferences:{progress}}, {},{[channel]:Client})
  t.after(()=>ws.disconnect())
  const ready=once(ws,'authenticated')
  ws.connect()
  await ready
  return ws
}

test('飞书同一条卡片串行更新，迟到进度不覆盖最终答复',async t=>{
  let bot
  const updates=[],gate=Promise.withResolvers()
  class Client extends EventEmitter{
    async connect(){bot=this}
    disconnect(){}
    rawClient={im:{v1:{message:{
      reply:async input=>{
        updates.push(input)
        return {code:0,data:{message_id:'card-message'}}
      },
      patch:async input=>{
        if(updates.length===1)await gate.promise
        updates.push(input)
        return {code:0}
      }
    }}}}
  }
  const ws=await connect(t,'feishu',Client)
  const received=once(ws,'message.text')
  bot.emit('message',{messageId:'original',chatId:'group1',chatType:'group',mentionedBot:true,
    senderId:'sender',raw:{sender:{sender_type:'user'}},rawContentType:'text',content:'问题'})
  const [frame]=await received
  const write=(text,end=false)=>ws.replyStream(frame,'id',text,end)
  await write('已排队')
  const pending=write('已调用工具 2 次')
  const done=write('核验后的结论',true)
  await flush()
  assert.equal(updates.length,1)
  gate.resolve()
  await Promise.all([pending,done,write('过时进度')])
  assert.equal(updates[0].data.msg_type,'interactive')
  assert.deepEqual(updates.map(v=>v.path.message_id),['original','card-message','card-message'])
  assert.deepEqual(updates.map(v=>JSON.parse(v.data.content).body.elements[0].content),
    ['已排队','已调用工具 2 次','核验后的结论'])
})

test('钉钉群聊投放、进度、结束与持久化使用同一张 AI Card',async t=>{
  let bot
  const requests=[]
  class Client extends EventEmitter{
    constructor(){super();this.connected=true;this.socket=new EventEmitter()}
    async connect(){bot=this}
    disconnect(){}
    registerCallbackListener(topic,cb){this.on(topic,cb)}
    socketCallBackResponse(){}
  }
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    if(url.endsWith('/accessToken'))return Response.json({accessToken:'token',expireIn:7200})
    requests.push({url,options,body:JSON.parse(options.body)})
    return Response.json({success:true})
  })
  const ws=await connect(t,'dingtalk',Client)
  const received=once(ws,'message.text')
  bot.emit('/v1.0/im/bot/messages/get',{headers:{messageId:'ack'},data:{
    conversationType:'2',conversationId:'cid123==',isInAtList:true,msgtype:'text',
    senderStaffId:'user',msgId:'id',text:{content:'问题'},sessionWebhook:'https://oapi.dingtalk.com/robot/send'
  }})
  const [frame]=await received
  await ws.replyStream(frame,'task','开始',false)
  await ws.replyStream(frame,'task','正在处理',false)
  await ws.replyStream(frame,'task','最终结果',true)
  const root='https://api.dingtalk.com/v1.0/card/'
  assert.deepEqual(requests.map(r=>r.url),['instances/createAndDeliver','streaming','streaming','streaming','instances'].map(p=>root+p))
  assert.deepEqual(requests.map(r=>r.options.method),['POST','PUT','PUT','PUT','PUT'])
  assert.ok(requests.every(r=>r.options.headers['x-acs-dingtalk-access-token']==='token'))
  assert.equal(new Set(requests.map(r=>r.body.outTrackId)).size,1)
  assert.equal(requests[0].body.openSpaceId,'dtv1.card//IM_GROUP.cid123==')
  assert.deepEqual(requests.slice(1,4).map(r=>[r.body.content,r.body.isFinalize]),[['开始',false],['正在处理',false],['最终结果',true]])
  assert.equal(requests[4].body.cardData.cardParamMap.flowStatus,'3')
  assert.equal(requests[4].body.cardData.cardParamMap.msgContent,'最终结果')
})

test('关闭卡片只发最终文字，授权指令单独发，拒绝更新时只回退一次',async t=>{
  const answers=[],cards=[]
  let bot
  class Client extends EventEmitter{
    async connect(){bot=this}
    disconnect(){}
    send(id,{text}){answers.push(text)}
  }
  const ws=await connect(t,'feishu',Client,false)
  const received=once(ws,'message.text')
  bot.emit('message',{messageId:'id',chatId:'chat',chatType:'p2p',senderId:'sender',
    raw:{sender:{sender_type:'user'}},rawContentType:'text',content:'问题'})
  const [frame]=await received
  assert.equal(frame.progress,null)
  await ws.replyStream(frame,'id','进度',false)
  await ws.replyStream(frame,'id','文字',true)
  const make=()=>progressReply(async()=>async text=>{
    cards.push(text)
    if(text==='拒绝')throw Error()
  },text=>answers.push(text),new AbortController().signal)
  for(const text of ['待授权：一次性指令','拒绝']){
    const write=make()
    await write('开始',false)
    await write(text,true)
    await write(text,true)
  }
  assert.deepEqual(answers,['文字','待授权：一次性指令','拒绝'])
  assert.ok(!JSON.stringify(cards).includes('一次性指令'))
})

test('钉钉结果已投递或投递超时未确认时不重复发文字',async()=>{
  for(const timeout of [false,true]){
    const answers=[]
    const request=async(path,body)=>{
      if(body.isFinalize && timeout)throw new DOMException('timeout','TimeoutError')
      if(path==='card/instances')return {success:false}
      return {success:true}
    }
    const write=progressReply(text=>startDingCard(request,'bot',false,'user',text),
      text=>answers.push(text),new AbortController().signal)
    await write('开始',false)
    if(timeout)await assert.rejects(write('结果',true),{name:'TimeoutError'})
    else await write('结果',true)
    assert.equal(answers.length,0)
  }
})

test('任务队列每 15 秒只展示耗时和工具计数，核验回执后才显示答案',async t=>{
  t.mock.timers.enable({apis:['Date','setInterval']})
  const session=randomUUID(),requestId=randomUUID(),gate=Promise.withResolvers()
  const visible=[],entries=[]
  let state='done'
  const write=progressReply(async text=>{
    visible.push(text)
    return async content=>visible.push(content)
  },()=>assert.fail('不应额外发文字'),new AbortController().signal)
  const submit=taskQueue({botId:'bot',session},{
    mode:'task',turn:{},failed:()=>assert.fail('任务失败'),progress:()=>true,
    replyStream:(_frame,_id,text,finish)=>write(text,finish),
    async call(cmd,id,text){
      if(cmd==='read')return {orcaSessionId:session,agent:'codex',source:'chat',kind:'chat',state,entries}
      if(cmd==='send'){
        state='working'
        entries.push({kind:'message',role:'user',text},{kind:'tool',text:'隐藏的参数'},
          {kind:'message',role:'assistant',text:'未经核验的内容'})
        return {status:'accepted',receipt:{kind:'chat',orcaSessionId:session,requestId}}
      }
      await gate.promise
      state='done'
      entries.push({kind:'message',role:'assistant',text:entries[0].text.split(' ')[0]+' 完成'})
      return {status:'done',turn:'own',outcome:'success',orcaSessionId:session,requestId:id}
    }
  })
  const job=submit('msg','req','任务')
  await flush()
  t.mock.timers.tick(15000)
  await flush()
  assert.deepEqual(visible,['正在思考中…','已调用工具 1 次 · 已用 15 秒'])
  gate.resolve()
  await job
  assert.deepEqual(visible,['正在思考中…','已调用工具 1 次 · 已用 15 秒','完成'])
})
