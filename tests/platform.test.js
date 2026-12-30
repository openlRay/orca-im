import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,readFileSync,rmSync,chmodSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {setImmediate as flush} from 'node:timers/promises'
import {JSDOM} from 'jsdom'
import {cliLaunch,runOrca,reserveBot,privateDirectory,checkLocal} from '../src/orca/platform.js'
import {start} from '../im-wecom/worker.mjs'

test('优先使用宿主提供的 CLI 和当前用户配置，路径可包含空格及中文',()=>{
  const file='/Volumes/外接盘/My Apps/Orca.app/Contents/Resources/bin/orca'
  const result=cliLaunch('darwin',{ORCA_CLI_COMMAND:file,PATH:'/opt/bin::.:/usr/bin',
    ORCA_USER_DATA_PATH:'/Users/demo/Orca 2',API_KEY:'private',NODE_OPTIONS:'-r untrusted'},()=>true)
  assert.equal(result.file,file)
  assert.equal(cliLaunch('darwin',{ORCA_APP_RESOURCES_PATH:'/Volumes/外接盘/My Apps/Orca.app/Contents/Resources'},p=>p===file).file,file)
  assert.equal(result.env.PATH,'/opt/bin:/usr/bin')
  assert.equal(result.env.ORCA_USER_DATA_PATH,'/Users/demo/Orca 2')
  assert.equal(result.env.API_KEY,undefined)
  assert.equal(result.env.NODE_OPTIONS,undefined)
  assert.throws(()=>cliLaunch('darwin',{ORCA_CLI_COMMAND:file,PATH:'/opt/bin'},f=>f!==file),{code:'CLI'})
})

test('Windows 使用原生 exe、分号分隔的 Path 和当前系统用户目录，不通过 cmd',()=>{
  const env={SystemRoot:'C:\\Windows',APPDATA:'D:\\用户\\AppData',Path:'C:\\工具;.;D:\\My Apps\\bin'}
  const file='D:\\My Apps\\bin\\orca.exe'
  const launch=cliLaunch('win32',env,f=>f===file)
  assert.equal(launch.file,file)
  assert.equal(launch.env.PATH,'C:\\工具;D:\\My Apps\\bin')
  assert.equal(launch.env.APPDATA,env.APPDATA)
  assert.equal(launch.env.SystemRoot,env.SystemRoot)
  assert.equal(cliLaunch('win32',{ORCA_CLI_COMMAND:file.replace('.exe','.cmd')},()=>true).file,file)
  assert.throws(()=>cliLaunch('win32',{ORCA_CLI_COMMAND:'D:\\bin\\orca.bat'},()=>true),{code:'CLI'})
})

test('Linux 优先使用 Orca 托管的启动器，外部只找 orca-ide，拒绝 GNOME 阅读器',()=>{
  const shim='/home/demo/.config/orca/cli/bin/orca'
  assert.equal(cliLaunch('linux',{ORCA_CLI_COMMAND:shim},()=>true).file,shim)
  assert.equal(cliLaunch('linux',{PATH:'/usr/bin:/opt/bin'},()=>true).file,'/usr/bin/orca-ide')
  assert.equal(cliLaunch('linux',{HOME:'/home/demo'},()=>true).file,'/home/demo/.local/bin/orca-ide')
  assert.throws(()=>cliLaunch('linux',{PATH:'/usr/bin'},p=>p==='/usr/bin/orca'),{code:'CLI'})
  assert.throws(()=>cliLaunch('linux',{ORCA_CLI_COMMAND:'/usr/bin/orca'},()=>true),{code:'CLI'})
})

test('CLI 子进程原样接收多行消息和特殊字符，不传入进程密钥',async t=>{
  const saved=process.env.ORCA_CLI_COMMAND
  t.after(()=>{
    if(saved===undefined)delete process.env.ORCA_CLI_COMMAND
    else process.env.ORCA_CLI_COMMAND=saved
    delete process.env.IM_TEST_PRIVATE
  })
  process.env.ORCA_CLI_COMMAND=process.execPath
  process.env.IM_TEST_PRIVATE='private'
  const body='中文 带空格\n"test" %PATH% & | $HOME'
  const {stdout}=await runOrca(['-e','console.log(JSON.stringify([process.argv[1],process.env.IM_TEST_PRIVATE]))',body],5000)
  assert.deepEqual(JSON.parse(stdout),[body,null])
})

for(const platform of ['darwin','linux','win32'])test(platform+' 面板、后台绑定及历史恢复按宿主系统限制 iMessage',async t=>{
  const key=createHash('sha256').update('imessage\0macos-messages').digest('hex')
  const stored={key,channel:'imessage',botId:'macos-messages',owner:null,orcaId:'bot',name:'iMessage'}
  const store={profiles:JSON.stringify([stored]),enabled:key}
  const memory={get:async k=>store[k],set:async(k,v)=>store[k]=v}
  let request,connections=0
  const dispose=await start({storage:memory,secrets:memory,host:{async call(){return {status:'os-keyring'}}},
    panels:{handle(_,fn){request=fn},post(){}}},{platform,createText(){connections++;throw Error()},
    runLocal:async(_,cmd)=>cmd==='list'?{bots:[{id:'bot',name:'bot',agent:'codex'}]}:
      {bot:'bot',chats:[{closed:false,home:true}]}})
  t.after(dispose)
  const state=await request({op:'state'})
  assert.equal(state.platform,platform)
  const mac=platform==='darwin'
  assert.equal(connections,mac?1:0)
  assert.equal(state.profiles.length,mac?1:0)
  if(!mac){
    const denied=await request({op:'bind',channel:'imessage',confirmed:true,userId:'+15555550111',orcaId:'bot'})
    assert.equal(denied.error,'CONFIG')
    assert.equal(store.enabled,key)
    assert.deepEqual(JSON.parse(store.profiles),[stored])
  }
  const dom=new JSDOM(readFileSync('im-wecom/index.html','utf8'),{runScripts:'dangerously',beforeParse(w){
    w.orca={plugin:{on(){},request:(_,input)=>request(input)}}
  }})
  t.after(()=>dom.window.close())
  await flush()
  const nav=dom.window.document.querySelector('#channels')
  assert.equal(nav.querySelectorAll('button').length,mac?11:10)
  assert.equal(!!nav.querySelector('[data-channel=imessage]'),mac)
  assert.ok(nav.querySelector('[data-channel=whatsapp]'))
})

test('私有目录创建和权限检查，拒绝其他用户可读的目录',t=>{
  const root=mkdtempSync(join(tmpdir(),'orca im-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const dir=join(root,'用户 数据')
  privateDirectory(dir)
  checkLocal(dir,true)
  if(process.platform==='win32'){
    const icacls=join(process.env.SystemRoot,'System32','icacls.exe')
    execFileSync(icacls,[dir,'/grant','*S-1-1-0:(R)'],{windowsHide:true})
    assert.throws(()=>checkLocal(dir,true),{status:1})
  }else{
    chmodSync(dir,0o755)
    assert.throws(()=>checkLocal(dir,true))
  }
})

test('同一个机器人不能被两个客户端占用，释放后可重连',{skip:process.platform==='darwin'},async()=>{
  const id=randomUUID()
  const release=await reserveBot(id)
  try{await assert.rejects(reserveBot(id),{code:'EADDRINUSE'})}finally{release()}
  await flush()
  const again=await reserveBot(id)
  again()
})
