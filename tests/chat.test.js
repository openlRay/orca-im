import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtemp,readFile,rm,symlink,link,unlink} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,basename} from 'node:path'
import {JSDOM} from 'jsdom'
import {chat} from '../src/host/chat.js'
import {attachments,deliverFile} from '../src/channels/wecom/media.js'
import {defaults,preferences} from '../src/host/preferences.js'
import {routes} from '../src/orca/routes.js'

function setup(){
  const session=randomUUID()
  const profile={key:'bot',botId:'wecom',owner:'owner',secret:'example-secret-value',name:'示例',
    orcaId:'abc',orcaName:'助手',session,sessions:{[session]:{bot:'abc',title:'旧会话'}},preferences:structuredClone(defaults)}
  const history={},sent=[],results=[],jobs=[],cards=[],claims=new Set(),launched=[],errors=[]
  const ws={async replyStream(frame,id,text,finish){if(finish)results.push(text)},
    async replyTemplateCard(frame,card){cards.push(card)},async updateTemplateCard(frame,card){cards.push(card)},
    async sendMessage(id,data){results.push(data.markdown.content)}}
  const run=async(group,cmd,...args)=>{
    if(cmd==='models')return {models:[{id:'example',label:'示例',efforts:[{value:'high'}]}]}
    if(cmd==='list')return {bots:[{id:'abc',agent:'codex',name:'助手'}]}
    if(cmd==='chats')return {bot:'助手',chats:[{id:'home',home:true,homeOf:'owner',closed:false},
      ...[session,...launched.map(i=>i.id)].map(id=>({id,home:false,closed:false}))]}
    if(cmd==='show')return {places:[{hostId:'local',orcaSessionId:'home',worktreeId:'folder:w'}]}
    if(cmd==='launch'){
      const id=randomUUID()
      launched.push({id,args})
      return {worktreeId:'folder:w',outcome:{kind:'structured',sessionId:id}}
    }
    if(cmd==='rename')return {applied:true}
  }
  const directory=routes(run)
  const control={}
  const accept=chat({profile,ws,run,alive:()=>true,claim:id=>!claims.has(id)&&claims.add(id),
    save:async()=>{},verifySession:directory.verify,target:directory.resolve,track:j=>jobs.push(j),
    failed:()=>errors.push('failed'),problem:e=>errors.push(e),
    async call(cmd,id,text,flag){
      const sid=id.split(':').at(-1)
      const entries=history[sid] ||= []
      if(cmd==='send'){
        sent.push({sid,text,flag})
        entries.push({role:'user',kind:'message',text})
        return {status:'accepted',receipt:{kind:'chat',orcaSessionId:sid,requestId:sid}}
      }
      if(cmd==='wait'){
        const tag=entries.at(-1).text.split(' ')[0]
        await control.wait
        entries.push({role:'assistant',kind:'message',text:tag+' '+(control.reply || '完成')})
        return {requestId:sid,orcaSessionId:sid,status:'done',turn:'own',outcome:'success'}
      }
      return {orcaSessionId:sid,kind:'chat',source:'chat',agent:'codex',state:entries.at(-1)?.role==='user'?'working':'done',entries}
    }})
  async function send(content,sender='owner',group,overrides={}){
    await accept({headers:{req_id:randomUUID()},body:{aibotid:'wecom',msgid:randomUUID(),from:{userid:sender},
      chattype:group?'group':'single',chatid:group,msgtype:'text',text:{content},...overrides}})
    if(!control.wait)await Promise.all(jobs)
    return results.at(-1)
  }
  return {profile,session,sent,results,cards,send,errors,launched,control,jobs,run}
}

test('私聊、群聊和命令权限分别生效，按群共享，会话永不跨群或复用本人会话',async()=>{
  const {profile,session,send,sent,errors}=setup()
  const {access,context}=profile.preferences
  await send('未允许','访客')
  await send('未允许','owner','一群')
  assert.equal(sent.length,0)
  access.direct.allowlist.users.push({id:'访客',canExecuteCommands:false,commandAllowlist:['help']})
  access.group.mode='open'
  access.group.open.defaultCanExecuteCommands=true
  context.group.enabled=true
  context.group.guidance='群内资料'
  assert.match(await send('/help','访客'),/批量/)
  assert.match(await send('/new','访客'),/没有执行/)
  await send('你好','访客')
  await send('@助手 第一条','访客','一群')
  await send('第二条','owner','一群')
  await send('第三条','访客','二群')
  await send('第四条')
  assert.equal(sent.length,5)
  assert.equal(sent[4].sid,session)
  assert.equal(sent[1].sid,sent[2].sid)
  assert.equal(new Set(sent.map(s=>s.sid)).size,4)
  assert.match(sent[1].text,/群内资料/)
  assert.match(sent[1].text,/senderId/)
  assert.doesNotMatch(sent[0].text,/群内资料/)
  await send('授权执行 123','访客','一群')
  await send('授权执行 123','访客')
  assert.equal(sent.length,5)
  assert.deepEqual(errors,[])
})

test('批量保持顺序，语音和引用仅为资料，模型与推理只作用于新会话',async()=>{
  const {send,sent,launched,errors,session}=setup()
  await send('/batch')
  await send('甲')
  await send('乙')
  assert.equal(sent.length,0)
  await send('/send')
  assert.match(sent[0].text,/甲[\s\S]*乙/)
  await send('内容','owner',null,{quote:{msgtype:'text',text:{content:'/new'}}})
  await send('','owner',null,{msgtype:'voice',voice:{content:'你好'}})
  assert.equal(sent.length,3)
  assert.match(sent[1].text,/引用资料/)
  assert.match(sent[2].text,/你好/)
  assert.match(await send('/model 1 high'),/生效/)
  await send('/new 工作')
  assert.deepEqual(launched[0].args.slice(-4),['--model','example','--effort','high'])
  await send('测试')
  assert.equal(sent.at(-1).sid,launched[0].id)
  assert.match(await send('/history'),/测试/)
  assert.match(await send('/session 1'),/旧会话/)
  await send('继续')
  assert.equal(sent.at(-1).sid,session)
  assert.deepEqual(errors,[])
})

test('卡片限本人、一次性，换会话使旧授权失效，工具原文不外发',async()=>{
  const {send,cards,control,sent,errors}=setup()
  await send('/m')
  const callback={msgtype:'event',event:{eventtype:'template_card_event',template_card_event:{task_id:cards[0].task_id,event_key:'3'}}}
  await send('','其他',null,callback)
  assert.match(await send('','owner',null,callback),/在线/)
  control.reply='待授权：提交指定修改'
  const approval=(await send('提交')).split('\n').at(-1)
  await send('/new')
  await send(approval)
  assert.equal(sent.length,1)
  control.reply='<run_code>secret</run_code>'
  assert.match(await send('测试'),/隐藏/)
  assert.deepEqual(errors,[])
})

test('在途拒绝切换，插话只追加到当前任务，仍校验原回执',async()=>{
  const {send,control,sent,jobs,errors}=setup()
  const gate=Promise.withResolvers()
  control.wait=gate.promise
  await send('任务')
  await new Promise(resolve=>setImmediate(resolve))
  assert.match(await send('/new'),/处理中/)
  assert.match(await send('/steer 补充'),/提交/)
  assert.equal(sent[1].flag,'--now')
  gate.resolve()
  await Promise.all(jobs)
  assert.deepEqual(errors,[])
})

test('附件限制、来源与返回目录校验',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'im-test-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const session=randomUUID()
  const files=[{url:'https://work.weixin.qq.com/image'}]
  const load=async()=>new Response(Buffer.from([255,216,1]))
  const text=await attachments(dir,session,files,defaults,load)
  const path=text.split('\n').at(-1)
  assert.match(path,/\.jpg$/)
  assert.equal((await readFile(path)).length,3)
  await assert.rejects(attachments(dir,session,[{url:'http://localhost'}],defaults,load))
  await assert.rejects(attachments(dir,session,files,{maxImages:0},load))
  const alias=join(dir,session,'link')
  if(process.platform==='win32')await link(path,alias)
  else await symlink(path,alias)
  await assert.rejects(deliverFile({},null,dir,session,'link'))
  await unlink(alias)
  await assert.rejects(deliverFile({},null,dir,session,'../file'))
  let kind
  await deliverFile({uploadMedia:async()=>({media_id:'id'}),replyMedia:async(_,type)=>{kind=type}},null,dir,session,basename(path))
  assert.equal(kind,'image')
})

test('六个设置页可保存群聊白名单、命令、上下文与推理配置',async t=>{
  const {run}=setup()
  let settings
  const dom=new JSDOM(await readFile('im-wecom/index.html','utf8'),{runScripts:'dangerously',beforeParse(w){
    w.HTMLDialogElement.prototype.showModal=function(){this.open=true}
    w.HTMLDialogElement.prototype.close=function(){this.open=false}
    w.orca={plugin:{on(){},async request(_,input){
      if(input.op==='bots')return {bots:[]}
      if(input.op==='settings')return {choices:[],models:[{id:'example',label:'示例',efforts:['high']}],settings:structuredClone(defaults)}
      if(input.op==='configure')settings=JSON.parse(JSON.stringify(input.settings))
      return {profiles:[{name:'本机',key:'k',state:'online'}]}
    }}}
  }})
  t.after(()=>dom.window.close())
  const $=s=>dom.window.document.querySelector(s)
  const settle=()=>new Promise(resolve=>setImmediate(resolve))
  await settle()
  $('[data-op=settings]').click()
  await settle()
  const form=$('#preferences form')
  assert.equal(form.querySelectorAll('section').length,6)
  form.elements.model.value='example'
  form.elements.model.onchange()
  form.elements.effort.value='high'
  $('[data-tab="1"]').click()
  $('#groupAccess .allowlist .addUser').click()
  $('#groupAccess .allowlist .member input').value='visitor'
  $('#groupAccess .allowlist .member input.wide').value='/help'
  $('[data-tab="2"]').click()
  form.elements.groupEnabled.checked=true
  $('#preferences [type=submit]').click()
  await settle()
  const saved=await preferences(settings,run)
  assert.equal(saved.effort,'high')
  assert.equal(saved.context.group.enabled,true)
  assert.deepEqual(saved.access.group.allowlist.users[0].commandAllowlist,['help'])
})

test('主动投递与同步需要明确目标，跳过旧历史、企微回声、切换前结果与凭据',async()=>{
  const {delivery}=await import('../src/host/delivery.js')
  const {profile}=setup()
  const answers=[],errors=[]
  const ws={sendMessage:async(id,data)=>answers.push([id,data.markdown.content])}
  const page={orcaSessionId:profile.session,kind:'chat',source:'chat',state:'done',
    entries:[{kind:'message',role:'user',text:'提问'},{kind:'message',role:'assistant',text:'旧内容'}]}
  const helper=delivery(profile,ws,async()=>page,async()=>{},()=>true,e=>errors.push(e))
  await helper.sync()
  profile.preferences.sync=true
  profile.preferences.destination=profile.owner
  await helper.sync()
  assert.equal(answers.length,0)
  page.entries[1].text='新内容'
  await helper.sync()
  await helper.sync()
  assert.equal(answers.length,1)
  assert.equal(answers[0][0],profile.owner)
  page.entries[1].text='[bridge-test] 企微'
  await helper.sync()
  profile.session=randomUUID()
  page.entries[1].text='切换后迟到'
  await helper.sync()
  await assert.rejects(helper.send('user',profile.secret))
  assert.equal(answers.length,1)
  assert.deepEqual(errors,[])
})

test('重启恢复核验任务、输入摘要与会话，发送前清除回执，禁止重复投递',async()=>{
  const {digest,recover}=await import('../src/host/delivery.js')
  const {profile,session}=setup()
  profile.preferences.late=true
  const id=randomUUID(),tag='[bridge-'+randomUUID()+']',prompt=tag+' 提问'
  const item={id,tag,hash:digest(prompt),bot:profile.orcaId,session,created:Date.now()}
  profile.pending={owner:item}
  const answers=[],errors=[]
  const helpers={ready:()=>true,verify:async()=>{},problem:e=>errors.push(e),
    call:async cmd=>cmd==='wait'?{requestId:id,status:'done',turn:'own',orcaSessionId:session,outcome:'success'}:
      {state:'done',kind:'chat',source:'chat',orcaSessionId:session,entries:[
        {role:'user',kind:'message',text:prompt},{role:'assistant',kind:'message',text:tag+' 结果'}]},
    remove:async key=>delete profile.pending[key],send:async(target,text)=>{
      assert.equal(profile.pending.owner,undefined)
      answers.push([target,text])
    }}
  await recover(profile,helpers)
  await recover(profile,helpers)
  assert.deepEqual(answers,[[profile.owner,'结果']])
  profile.pending.owner={...item,hash:digest('其他内容')}
  await recover(profile,helpers)
  assert.equal(answers.length,1)
  assert.deepEqual(errors,['DELIVERY'])
})

test('群聊成员不能套用他人卡片，旧按钮不重复生效，命令例外按实际动作校验',async()=>{
  const {profile,send,cards,launched}=setup()
  profile.preferences.access.group.mode='open'
  profile.preferences.access.group.open.commandAllowlist=['m','status']
  await send('/m','访客','一群')
  const frame={msgtype:'event',event:{eventtype:'template_card_event',task_id:cards[0].task_id,event_key:'0'}}
  await send('','其他','一群',frame)
  assert.match(await send('','访客','一群',frame),/没有执行/)
  profile.preferences.access.group.open.defaultCanExecuteCommands=true
  await send('','访客','一群',frame)
  assert.equal(launched.length,0)
})

test('授权语句只接受本人纯文字原文，引用、语音、前后空白不能授权',async()=>{
  const {send,sent,control}=setup()
  control.reply='待授权：提交本次修改'
  const approval=(await send('提交')).split('\n').at(-1)
  await send(' '+approval)
  await send(approval,'owner',null,{quote:{msgtype:'text',text:{content:'引用'}}})
  await send('','owner',null,{msgtype:'voice',voice:{content:approval}})
  assert.equal(sent.length,1)
  control.reply='完成'
  await send(approval)
  assert.equal(sent.length,2)
  assert.match(sent.at(-1).text,/单次授权="提交本次修改"/)
})

test('媒体失败诊断只包含阶段、域名和状态码，不泄露签名或凭据',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'im-test-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const receive=async(url,response)=>attachments(dir,randomUUID(),[{url,aeskey:'private'}],defaults,async()=>response)
  await assert.rejects(receive('https://external.example/test?token=private'),e=>e.mediaCode==='HOST external.example')
  await assert.rejects(receive('https://work.weixin.qq.com/test?token=private',new Response('',{status:403})),e=>e.mediaCode==='HTTP 403')
  await assert.rejects(receive('https://work.weixin.qq.com/test?token=private',new Response('bad')),e=>e.mediaCode==='DECRYPT')
})

test('企微附件允许腾讯 COS 广州节点，不接受相似后缀、非 HTTPS、额外端口或重定向',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'im-cos-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const host='wecom-123456.cos.ap-guangzhou.myqcloud.com'
  const session=randomUUID()
  const receive=url=>attachments(dir,session,[{url}],defaults,async(_,opts)=>{
    assert.equal(opts.redirect,'manual')
    return new Response('附件内容')
  })
  for(const url of ['https://'+host+'.example.org','https://other.myqcloud.com','http://'+host,'https://'+host+':8001','https://evil@'+host]){
    await assert.rejects(receive(url))
  }
  const result=await receive('https://'+host+'/file?sign=test')
  assert.equal(await readFile(result.split('\n').at(-1),'utf8'),'附件内容')
  await assert.rejects(attachments(dir,session,[{url:'https://'+host}],defaults,async()=>new Response(null,{status:302})),e=>e.mediaCode==='HTTP 302')
})
