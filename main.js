import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { WSClient, WSAuthFailureError } from '@wecom/aibot-node-sdk'
import { agent, bridge, checkDedicatedChat, matchesPair, pairCandidate, validConfig, validTarget } from './bridge.js'

process.umask(0o077)
process.chdir(import.meta.dirname)
const file = '.local/binding.json'
const pairStart = process.argv[2] === 'pair-start'
const pairing = pairStart || process.argv[2] === 'pair'
const mode = ['readonly', 'task'].includes(process.argv[2]) ? process.argv[2] : undefined
const noop = () => {}
const display = text => JSON.stringify(text).replace(/[\p{Cf}\p{Cc}\p{Zl}\p{Zp}]/gu, '�')

function check(path, dir) {
  const stat = lstatSync(path)
  if (!(dir ? stat.isDirectory() : stat.isFile()) || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw Error()
}

function claim(id) {
  const path = '.local/' + createHash('sha256').update(id).digest('hex')
  try {
    writeFileSync(path, '', { flag: 'wx' })
    return true
  } catch (error) {
    if (error.code === 'EEXIST') return false
    throw error
  }
}

async function main() {
  if (!process.stdin.isTTY || !process.stdout.isTTY || (process.argv[2] && !pairing && !mode)) throw Error()
  mkdirSync('.local', { recursive: true })
  check('.local', true)
  const terminal = createInterface({
    input: process.stdin, terminal: true, historySize: 0,
    output: new Writable({ write(chunk, encoding, done) { done() } })
  })
  terminal.on('SIGINT', () => process.exit(0))
  terminal.on('close', () => process.exit(1))
  async function hidden(label, fallback = '') {
    process.stdout.write(label + '（不回显）> ')
    const value = (await terminal.question('')).trim() || fallback
    console.log()
    if (!value) throw Error()
    return value
  }

  let config
  if (pairing) {
    if (existsSync(file)) {
      console.error('已有绑定，未覆盖。请运行 npm start')
      process.exit(1)
    }
    if (pairStart && (process.argv.length !== 5 || !process.argv[4])) throw Error()
    const session = pairStart ? process.argv[3] : (await hidden('机器人专属 Orca 会话 ID')).replace(/^orca_session_id:/, '')
    if (pairStart) console.log('机器人专属会话', display(session), '\n请核对 Bot ID', display(process.argv[4]))
    const botId = pairStart ? await hidden('正确请直接回车，否则输入正确的 Bot ID', process.argv[4]) : await hidden('Bot ID')
    const owner = pairStart ? undefined : await hidden('从可信通讯录核实的本人 userid')
    config = { session, botId, owner }
  } else {
    check(file, false)
    config = JSON.parse(readFileSync(file, 'utf8'))
  }
  if (!(pairStart ? validTarget(config) : validConfig(config))) throw Error()
  const page = await agent('read', 'orca_session_id:' + config.session, '--limit', '1')
  if (page.kind !== 'chat' || page.orcaSessionId !== config.session || page.state === 'working') throw Error()
  if (mode) checkDedicatedChat(page, config.session)
  if (mode === 'task') console.log('任务模式：已启用流式回复，仅接收已配对本人私聊，可使用专属会话现有工具，保留平台审批。')
  if (mode === 'readonly') {
    console.log('本次运行将自动转发本人全部私聊文本至 Codex 会话', config.session)
    console.log('CLI 无法核验或锁定权限。须已隔离数据、关闭外部写入工具及远程审批，保持 Ask 模式。')
    const code = randomBytes(4).toString('hex')
    if (await hidden('已在本机核实上述条件，输入 ' + code + ' 开启本次免确认') !== code) throw Error()
  }
  const secret = await hidden('Bot Secret')
  const client = new WSClient({
    botId: config.botId, secret, maxReconnectAttempts: -1,
    logger: { debug: noop, info: noop, warn: noop, error: noop }
  })
  client.on('error', error => {
    console.error('企微连接异常')
    if (error instanceof WSAuthFailureError) process.exit(1)
  })
  client.on('event.disconnected_event', () => {
    console.error('其他客户端已接管，退出')
    process.exit(1)
  })
  client.on('reconnecting', () => console.log('正在重连'))
  client.on('authenticated', () => console.log('企微已认证'))
  let paired = !pairing
  let pairCode, timer, expires, confirming = false
  if (pairing) {
    client.once('authenticated', () => {
      pairCode = randomBytes(16).toString('hex')
      console.log('请在两分钟内用本人企微私聊机器人，仅发送下列一次性配对码\n' + pairCode)
      expires = Date.now() + 120000
      timer = setTimeout(() => { console.error('配对超时'); process.exit(1) }, 120000)
    })
  }
  const receive = bridge(config, {
    claim, mode,
    async approve(text) {
      const code = randomBytes(3).toString('hex')
      console.log('企微请求', display(text))
      return await hidden('仅授权文字咨询请输入 ' + code + '，拒绝输入 n') === code
    },
    async replyStream(frame, streamId, content, finish) {
      if (content.includes(secret)) {
        await client.replyStream(frame, streamId, '回复包含敏感信息，已拦截。', true)
        throw Error()
      }
      await client.replyStream(frame, streamId, content, finish)
    },
    failed() {
      console.error('请求失败或归属不明，不重试')
      if (mode) {
        console.error('已停止自动转发，请在本机核查会话')
        process.exit(1)
      }
    }
  })
  client.on('message.text', async ({ body, headers }) => {
    if (!paired) {
      if (!pairCode || confirming || Date.now() >= expires) return
      try {
        if (pairStart) {
          const candidate = pairCandidate(body, config.botId, pairCode)
          if (!candidate) return
          confirming = true
          console.log('收到正确配对码，候选企微 userid', display(candidate))
          const confirm = randomBytes(3).toString('hex')
          if (await hidden('仅当刚才是本人发送且账号正确时输入 ' + confirm + '，否则输入 n') !== confirm ||
              Date.now() >= expires) {
            console.error('未确认或已过期，未绑定')
            process.exit(1)
          }
          config.owner = candidate
        } else if (!matchesPair(body, config, pairCode)) return
        if (!claim(body.msgid)) throw Error()
        writeFileSync(file, JSON.stringify(config), { flag: 'wx' })
      } catch {
        console.error('无法保存绑定，请检查是否已配对')
        process.exit(1)
      }
      clearTimeout(timer)
      if (!pairStart) {
        console.log('配对成功，请运行 npm start')
        process.exit(0)
      }
      paired = true
      console.log('配对成功，已进入逐条确认模式。请保持窗口打开，Ctrl+C 停止')
      return
    }
    const text = body?.text?.content
    if (typeof text === 'string' && (text.includes(secret) || (pairCode && text.includes(pairCode)))) return
    receive(body, headers?.req_id)
  })
  client.connect()
}

main().catch(() => {
  console.error('启动失败，请检查本机交互终端、绑定、文件权限及 Orca 会话')
  process.exit(1)
})
