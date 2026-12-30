import {execFile,execFileSync} from 'node:child_process'
import {accessSync,constants,lstatSync,mkdirSync,statSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {createServer} from 'node:net'
import {posix,win32,resolve} from 'node:path'
import {promisify} from 'node:util'

const run=promisify(execFile)
const systemKeys=new Set(['HOME','USERPROFILE','USER','USERNAME','LOGNAME','LANG','LC_ALL','LC_CTYPE',
  'TMP','TEMP','TMPDIR','SYSTEMROOT','SYSTEMDRIVE','WINDIR','APPDATA','LOCALAPPDATA','PROGRAMDATA',
  'ORCA_USER_DATA_PATH','ORCA_CLI_BIN_DIR','XDG_RUNTIME_DIR','XDG_CONFIG_HOME','DBUS_SESSION_BUS_ADDRESS'])

function executable(file){
  try{
    accessSync(file,constants.X_OK)
    return statSync(file).isFile()
  }catch{return false}
}

function systemEnv(platform,source){
  const env={}
  for(const [key,value] of Object.entries(source)){
    const name=platform==='win32'?key.toUpperCase():key
    if(name==='PATH')env.PATH=value
    else if(systemKeys.has(name))env[key]=value
  }
  return env
}

export function cliLaunch(platform=process.platform,source=process.env,available=executable){
  const windows=platform==='win32'
  const path=windows?win32:posix
  const env=systemEnv(platform,source)
  const absolute=file=>path.isAbsolute(file) && (!windows || path.parse(file).root.length>1)
  const dirs=(env.PATH || '').split(path.delimiter).filter(absolute)
  if(dirs.length)env.PATH=dirs.join(path.delimiter)
  else delete env.PATH
  const command=source.ORCA_CLI_COMMAND
  // 优先跟随启动插件的 Orca 实例。Windows 不经 cmd.exe 转发聊天正文。
  const candidates=[]
  if(command && absolute(command)){
    candidates.push(windows?command.replace(/\.cmd$/i,'.exe'):command)
  }else{
    const bin=source.ORCA_CLI_BIN_DIR
    if(bin && absolute(bin))candidates.push(path.join(bin,windows?'orca.exe':'orca'))
    // Linux 的 /usr/bin/orca 通常是 GNOME 屏幕阅读器。
    const name=windows?'orca.exe':platform==='linux'?'orca-ide':'orca'
    const resources=source.ORCA_APP_RESOURCES_PATH
    if(resources && absolute(resources))candidates.push(path.join(resources,'bin',name))
    for(const dir of dirs)candidates.push(path.join(dir,name))
    if(platform==='darwin')candidates.push('/Applications/Orca.app/Contents/Resources/bin/orca')
    if(platform==='linux' && source.HOME)candidates.push(path.join(source.HOME,'.local/bin/orca-ide'))
  }
  const file=candidates.find(p=>absolute(p) && (!windows || /\.exe$/i.test(p)) &&
    !(platform==='linux' && ['/usr/bin/orca','/bin/orca'].includes(path.normalize(p))) && available(p))
  if(!file)throw Object.assign(Error('未找到当前 Orca 的 CLI，请在 Orca 设置中安装命令行工具。'),{code:'CLI'})
  env.ORCA_CLI_COMMAND=file
  return {file,env}
}

export function runOrca(args,timeout){
  const {file,env}=cliLaunch()
  return run(file,args,{env,timeout,windowsHide:true})
}

// Windows 的 mode 和 uid 不能反映 NTFS 权限。只为新目录设置 ACL，已有文件只检查。
const aclCheck=`
$ErrorActionPreference='Stop'
$path=$env:IM_CHECK_PATH
$me=[System.Security.Principal.WindowsIdentity]::GetCurrent().User
$item=if ($env:IM_DIRECTORY -eq '1') {[IO.DirectoryInfo]::new($path)} else {[IO.FileInfo]::new($path)}
function Read-LocalAcl {
  if ($PSVersionTable.PSEdition -eq 'Core') {return [IO.FileSystemAclExtensions]::GetAccessControl($item)}
  return $item.GetAccessControl()
}
$acl=Read-LocalAcl
if ($acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -ne $me.Value) {exit 1}
if ($env:IM_NEW_DIR -eq '1') {
  $acl.SetAccessRuleProtection($true,$false)
  $rule=[System.Security.AccessControl.FileSystemAccessRule]::new($me,'FullControl','ContainerInherit,ObjectInherit','None','Allow')
  $acl.SetAccessRule($rule)
  if ($PSVersionTable.PSEdition -eq 'Core') {[IO.FileSystemAclExtensions]::SetAccessControl($item,$acl)}
  else {$item.SetAccessControl($acl)}
  $acl=Read-LocalAcl
}
$trusted=@($me.Value,'S-1-5-18','S-1-5-32-544')
$rules=$acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])
if ($rules.Count -eq 0) {exit 1}
foreach ($rule in $rules) {
  if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $trusted) {exit 1}
}
exit 0`

export function checkLocal(file,directory,created=false){
  const st=lstatSync(file)
  if(!(directory?st.isDirectory():st.isFile() && st.nlink===1))throw Error()
  if(process.platform==='win32'){
    const root=process.env.SystemRoot
    // 直接读写 .NET 文件权限，避免启动时自动发现和加载 ACL 模块。
    const programFiles=process.env.ProgramFiles || win32.join(win32.parse(root).root,'Program Files')
    const core=win32.join(programFiles,'PowerShell','7','pwsh.exe')
    const powershell=executable(core)?core:win32.join(root,'System32','WindowsPowerShell','v1.0','powershell.exe')
    const env=systemEnv('win32',process.env)
    execFileSync(powershell,['-NoLogo','-NoProfile','-NonInteractive','-Command',aclCheck],{
      env:{...env,SystemRoot:root,WINDIR:root,ProgramFiles:programFiles,POWERSHELL_TELEMETRY_OPTOUT:'1',
        IM_CHECK_PATH:resolve(file),IM_DIRECTORY:directory?'1':'0',IM_NEW_DIR:created?'1':'0'},
      timeout:10000,windowsHide:true,input:'',stdio:'pipe'
    })
  }else if(st.uid!==process.getuid() || (st.mode&0o077))throw Error()
  return st
}

export function privateDirectory(dir){
  const created=mkdirSync(dir,{recursive:true,mode:0o700})
  checkLocal(dir,true,created!==undefined)
}

// 同一企微 Bot 在插件和终端间互斥。命名管道和 Linux 抽象套接字随进程退出自动释放。
export async function reserveBot(botId){
  if(process.platform==='darwin')return
  const name='orca-im-'+createHash('sha256').update(botId).digest('hex')
  const path=process.platform==='win32'?'\\\\.\\pipe\\'+name:'\0'+name
  const server=createServer(socket=>socket.destroy())
  await new Promise((resolve,reject)=>{
    server.once('error',reject)
    server.listen(path,resolve)
  })
  server.unref()
  return ()=>server.close()
}
