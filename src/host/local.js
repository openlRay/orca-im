import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { promisify } from 'node:util'
import {checkLocal,privateDirectory} from '../orca/platform.js'
import {validConfig} from '../orca/bridge.js'

const run = promisify(execFile)
// 已安装的旧版继续使用原有绑定和去重记录。
const oldRoot = join(homedir(), 'wecom-orca-bridge')
const root = join(homedir(), 'orca-im')
const legacyData = join(oldRoot, '.local')
export const local = existsSync(legacyData) ? legacyData : join(root, '.local')

export const hash = value => createHash('sha256').update(value).digest('hex')

export function legacy() {
  checkLocal(local, true)
  const file = join(local, 'binding.json')
  checkLocal(file, false)
  const { botId, owner, session } = JSON.parse(readFileSync(file, 'utf8'))
  if (!validConfig({botId, owner, session})) throw Error()
  return { botId, owner, session }
}
export function claim(msgid,prior) {
  privateDirectory(local)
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
export async function oldRunning() {
  if(process.platform!=='darwin')return false
  // 只检查本项目工作目录中的 Node 实例，不收集其他进程的启动参数。
  const {stdout} = await run('/usr/sbin/lsof',['-nP','-a','-c','node','-d','cwd','-Fpn'],{timeout:5000}).catch(error=>{
    if(error.code===1 && !error.stderr && !error.stdout)return {stdout:''}
    throw error
  })
  const dirs = new Set(['n'+root, 'n'+oldRoot])
  const pids = stdout.split(/^p/m).filter(row=>row.split('\n').some(line=>dirs.has(line))).map(row=>row.split('\n')[0])
  if (!pids.length) return false
  const result = await run('/bin/ps',['-p',pids.join(','),'-o','command='],{timeout:4000})
  return result.stdout.split('\n').some(line=>{
    const script = line.match(/^\s*(?:\S*\/)?node\s+(\S+)/)?.[1]
    return ['main.js','./main.js',join(root,'main.js'),join(oldRoot,'main.js')].includes(script)
  })
}
