import {test} from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {createHash,randomUUID} from 'node:crypto'
import {setImmediate as flush} from 'node:timers/promises'
import {start} from '../im-wecom/worker.mjs'

test('旧密文映射迁移，双实例同消息 ID 并发、拒绝串话、切换与重启隔离',async()=>{
  const key=id=>createHash('sha256').update(id).digest('hex')
  const session=randomUUID()
  const store={enabled:key('A'),profiles:JSON.stringify([{key:key('A'),name:'旧',session,botId:'A',owner:'A',secret:'secret-A'}])}
  const memory={get:async k=>store[k],set:async(k,v)=>store[k]=v}
  const bots=['a','b','paused'].map(id=>({id,name:id,paused:id==='paused',agent:'codex'}))
  const chats={a:[session],b:[],paused:[]}
  let request,dispose
  const host={storage:memory,secrets:memory,host:{async call(){return {status:'os-keyring'}}},
    panels:{handle(_,fn){request=fn},post(){}}}
  const sockets={},claims=new Set(),calls=[],prompts={},replies=[]
  const gate=Promise.withResolvers()
  async function boot(){
    dispose=await start(host,{
      running:async()=>false,dedup:id=>!claims.has(id)&&claims.add(id),
      async runLocal(group,cmd,flag,id){
        if(cmd==='list')return {bots}
        if(cmd==='chats')return {bot:id,chats:[{id,closed:false,home:true,homeOf:'owner'},...chats[id].map(id=>({id,home:false,closed:false}))]}
        if(cmd==='show')return {places:[{hostId:'local',orcaSessionId:flag.split(':')[1],worktreeId:'folder:'+flag.split(':')[1]}]}
        if(cmd==='launch'){
          const sessionId=randomUUID()
          chats[id.split(':')[1]].push(sessionId)
          return {worktreeId:id,outcome:{kind:'structured',sessionId}}
        }
      },
      create({botId,secret}){
        assert.equal(secret,'secret-'+botId)
        return sockets[botId]=Object.assign(new EventEmitter(),{
          connect(){this.isConnected=true;this.emit('authenticated')},disconnect(){this.isConnected=false},
          async replyStream(frame,stream,text,finish){if(finish)replies.push([botId,text])}
        })
      },
      async call(cmd,id,text){
        const sid=id.split(':').at(-1)
        if(cmd==='send'){
          calls.push(sid)
          prompts[sid]=text
          return {status:'accepted',receipt:{kind:'chat',orcaSessionId:sid,requestId:sid}}
        }
        if(cmd==='wait'){
          if(sid===session)await gate.promise
          return {requestId:sid,orcaSessionId:sid,status:'done',turn:'own',outcome:'success'}
        }
        const prompt=prompts[sid]
        return {kind:'chat',agent:'codex',source:'chat',state:'done',orcaSessionId:sid,entries:prompt?[
          {kind:'message',role:'user',text:prompt},{kind:'message',role:'assistant',text:prompt.split(' ')[0]+' '+prompt.split('\n').at(-1)}
        ]:[]}
      }
    })
  }
  const send=(op='state',id,extra={})=>request({op,key:id && key(id),...extra})
  const emit=(ws,id,content,msgid=randomUUID())=>ws.emit('message.text',{headers:{req_id:randomUUID()},
    body:{msgid,aibotid:id,from:{userid:id},msgtype:'text',chattype:'single',text:{content}}})
  await boot()
  assert.equal((await send()).profiles[0].orcaName,'a')
  assert.equal((await send('bots')).bots[2].disabled,true)
  await request({op:'bind',botId:'B',secret:'secret-B',orcaId:'b'})
  const {pairing}=await send()
  emit(sockets.B,'B',pairing.code)
  await request({op:'confirm',key:pairing.code,confirmed:true})
  assert.equal((await send()).profiles.length,2)
  const old=sockets.B
  emit(old,'A','串话')
  emit(sockets.A,'A','甲','same')
  emit(sockets.A,'A','重复','same')
  emit(sockets.A,'A','排队')
  emit(old,'B','乙','same')
  await flush()
  assert.deepEqual(calls,[session,chats.b[0]])
  assert.deepEqual(replies,[['B','乙']])
  const change=(id,orcaId)=>send('switch',id,{orcaId,confirmed:true})
  assert.equal((await change('A','b')).error,'BUSY')
  assert.equal((await change('B','paused')).error,'SESSION')
  await change('B','a')
  await send()
  emit(old,'B','过期')
  emit(sockets.B,'B','新会话')
  await flush()
  assert.deepEqual(calls,[session,chats.b[0],chats.a[1]])
  gate.resolve()
  await flush()
  assert.deepEqual(replies.slice(1),[['B','新会话'],['A','甲'],['A','排队']])
  await change('B','b')
  await send()
  dispose()
  await boot()
  assert.equal((await send()).profiles.filter(p=>p.state==='online').length,2)
  assert.equal(JSON.parse(store.profiles).find(p=>p.botId==='A').session,session)
  assert.equal(chats.b.length,1)
  await send('disconnect','A')
  await send('remove','A',{confirmed:true})
  assert.equal(sockets.A.isConnected,false)
  assert.equal(sockets.B.isConnected,true)
  emit(sockets.B,'B','继续')
  await flush()
  assert.equal(calls.at(-1),chats.b[0])
  assert.deepEqual(replies.at(-1),['B','继续'])
  dispose()
})
