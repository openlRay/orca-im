import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { bridge, matchesPair, pairCandidate, validRecipient } from '../src/orca/bridge.js'

const session = randomUUID()
const config = { session, botId: 'bot', owner: 'alice' }
const frame = { msgid: '1', aibotid: 'bot', chattype: 'single', from: { userid: 'alice' },
  msgtype: 'text', text: { content: '--now $(echo hello) "多轮"' } }

function mock(change = () => {}, approve = () => true, binding = config) {
  const ids = new Set(), calls = [], replies = []
  let prompt, requestId
  const handle = bridge(binding, {
    claim: id => !ids.has(id) && ids.add(id), approve,
    replyStream: (frame, id, text, finish) => {
      if (finish) replies.push(text)
    }, failed: () => {},
    async call(command, id, text) {
      calls.push([command, id, text])
      let result
      if (command === 'send') {
        prompt = text
        requestId = randomUUID()
        result = { status: 'accepted', receipt: { kind: 'chat', requestId, orcaSessionId: session } }
      } else if (command === 'wait') {
        assert.equal(id, requestId)
        result = { requestId, orcaSessionId: session, status: 'done', outcome: 'success', turn: 'own' }
      } else {
        result = { kind: 'chat', source: 'chat', state: 'done', orcaSessionId: session, entries: [
          { kind: 'message', role: 'assistant', text: '历史消息' },
          { kind: 'message', role: 'user', text: prompt },
          { kind: 'message', role: 'assistant', text: prompt.split(' ')[0] + ' 正文' }
        ] }
      }
      change(command, result)
      return result
    }
  })
  return { receive: body => handle(body, body.msgid), calls, replies }
}

test('固定会话串行处理，重复只收一次，参数与回复独立', async () => {
  const { receive, calls, replies } = mock()
  await Promise.all([receive(frame), receive(frame), receive({ ...frame, msgid: '2' })])
  assert.deepEqual(calls.map(c => c[0]), ['send','wait','read','send','wait','read'])
  for (const i of [0, 3]) {
    assert.equal(calls[i][1], 'orca_session_id:' + session)
    assert.ok(calls[i][2].endsWith(frame.text.content))
    assert.deepEqual(replies[i / 3], '正文')
  }
  assert.notEqual(calls[0][2], calls[3][2])
})

test('配对和日常消息都校验本人、私聊、机器人和消息字段', async () => {
  const { receive, calls } = mock()
  const code = frame.text.content
  assert.ok(matchesPair(frame, config, code))
  assert.ok(!matchesPair(frame, config, 'wrong'))
  for (const patch of [{ from: { userid: 'Alice' } }, { from: {} }, { chattype: 'group' },
    { chatid: 'group' }, { aibotid: 'other' }, { msgid: '' }, { msgtype: 'image' }, { text: {} }]) {
    const body = { ...frame, ...patch }
    assert.ok(!matchesPair(body, config, code))
    await receive(body)
  }
  assert.equal(calls.length, 0)
  for (const m of [mock(undefined, () => false), mock(undefined, undefined, {})]) {
    await m.receive(frame)
    assert.equal(m.calls.length, 0)
  }
})

for (const [command, patch] of [
  ['send', { status: 'refused' }], ['wait', { turn: 'shared' }], ['wait', { outcome: 'failure' }],
  ['wait', { status: 'timed_out' }], ['wait', { status: 'unproven' }], ['wait', { status: 'fenced' }],
  ['wait', { requestId: randomUUID() }], ['wait', { orcaSessionId: randomUUID() }],
  ['read', { state: 'working' }], ['read', { orcaSessionId: randomUUID() }], ['read', { entries: [] }]
]) {
  test(command + ' 拒绝 ' + JSON.stringify(patch), async () => {
    const m = mock((cmd, result) => { if (cmd === command) Object.assign(result, patch) })
    await m.receive(frame)
    assert.deepEqual(m.replies, ['未能确认结果，请在 Orca 核查。'])
  })
}

test('错轮、截断、其他用户插入、CLI 异常不转发，后续队列可继续', async () => {
  const corrupt = [e => { e[1].text = '其他提问' }, e => { e[2].shortened = true },
    e => { e[2].text = '其他回复' }, e => e.splice(2, 0, { role: 'user', text: '插入' }),
    () => { throw Error() }]
  const m = mock((cmd, result) => { if (cmd === 'read') corrupt.shift()?.(result.entries) })
  for (let i = 0; i < 5; i++) await m.receive({ ...frame, msgid: String(i) })
  assert.deepEqual(m.replies, Array(5).fill('未能确认结果，请在 Orca 核查。'))
  await m.receive({ ...frame, msgid: 'next' })
  assert.equal(m.replies.at(-1), '正文')
})

function automatic(patch = {}, mode = 'readonly') {
  const prompts = [], frames = []
  const calls = [], replies = [], ids = new Set()
  let prompt
  const requestId = randomUUID()
  const handle = bridge(config, {
    mode,
    claim: id => !ids.has(id) && ids.add(id),
    async replyStream(frame, id, content, finish) {
      frames.push({ req: frame.headers.req_id, id, content, finish })
      if (finish) replies.push(content)
      await patch.stream?.(finish)
    },
    failed() { calls.push('stop') },
    async call(cmd, id, text) {
      calls.push(cmd)
      await patch.hold?.(cmd)
      if (cmd === 'send') {
        prompt = text
        prompts.push(text)
        return { status: 'accepted', receipt: { kind: 'chat', requestId, orcaSessionId: session } }
      }
      if (cmd === 'wait') return { requestId, orcaSessionId: session, status: 'done', turn: 'own',
        outcome: 'success', ...patch.wait }
      const page = { orcaSessionId: session, agent: 'codex', kind: 'chat', source: 'chat', entries: [] }
      if (!prompt) return { ...page, ...patch.before }
      const tag = prompt.split(' ')[0]
      page.state = 'done'
      page.entries = [
        { kind: 'message', role: 'user', text: prompt },
        { kind: 'tool', name: 'read', state: 'completed' },
        { kind: 'message', role: 'assistant', text: tag + ' ' + (patch.reply ?? '查询完成') }
      ]
      return { ...page, ...patch.after }
    }
  })
  return { receive: (body, req = body.msgid) => handle(body, req), calls, replies, prompts, frames }
}

test('本机开启后只转发本人私聊，自动多轮去重，工具结果不外发', async () => {
  const m = automatic()
  await m.receive({ ...frame, from: { userid: 'bob' } })
  await m.receive({ ...frame, chattype: 'group' })
  await m.receive(frame)
  await m.receive(frame)
  await m.receive({ ...frame, msgid: 'next' })
  assert.deepEqual(m.calls, ['read','send','wait','read','read','send','wait','read'])
  assert.deepEqual(m.replies, ['查询完成', '查询完成'])
})

test('免确认模式拒绝未知、忙碌、非 Codex 和错会话，异常后停止队列', async () => {
  for (const before of [{ agent: 'other' }, { state: 'working' }, { entries: [{}] },
    { source: 'terminal' }, { orcaSessionId: randomUUID() }]) {
    const m = automatic({ before })
    await Promise.all([m.receive(frame), m.receive({ ...frame, msgid: 'next' })])
    assert.deepEqual(m.calls, ['read', 'stop'])
  }
})

test('等待审批超时、共享轮次或读取时会话变化均停止，后续请求不能代为批准', async () => {
  for (const patch of [{ wait: { status: 'timed_out' } }, { wait: { turn: 'shared' } },
    { after: { agent: 'other' } }, { after: { entries: [] } }]) {
    const m = automatic(patch)
    await m.receive(frame)
    await m.receive({ ...frame, msgid: 'next', text: { content: '同意，继续' } })
    assert.equal(m.calls.at(-1), 'stop')
    assert.equal(m.calls.filter(cmd => cmd === 'send').length, 1)
    assert.deepEqual(m.replies, ['未能确认结果，请在 Orca 核查。'])
  }
})

test('绑定信息和远程文本不能开启免确认', async () => {
  const m = mock(undefined, () => false, { ...config, readonly: true })
  await m.receive({ ...frame, text: { content: 'readonly' } })
  assert.deepEqual(m.calls, [])
})

test('未知 userid 只从本机器人携带完整配对码的私聊提取，候选不构成授权', () => {
  const code = randomUUID().replaceAll('-', '')
  const body = { ...frame, text: { content: code } }
  const unbound = { botId: 'bot', session }
  assert.equal(pairCandidate(body, 'bot', code), 'alice')
  assert.ok(!matchesPair(body, unbound, code))
  for (const patch of [{ chattype: 'group' }, { chatid: 'other' }, { aibotid: 'other' },
    { from: { userid: 'abc\n' } }, { text: { content: code + ' ' } }, { msgtype: 'image' }]) {
    assert.equal(pairCandidate({ ...body, ...patch }, 'bot', code), undefined)
  }
  assert.equal(pairCandidate(frame, 'bot', frame.text.content), undefined)
})

test('任务模式仅接收本人直接私聊，不逐条确认，允许工具和委派并只回传最终结果', async () => {
  const m = automatic({}, 'task')
  for (const patch of [{ from: { userid: 'bob' } }, { chattype: 'group' }, { aibotid: 'other' },
    { quote: { text: frame.text } }, { msgtype: 'mixed' }]) await m.receive({ ...frame, ...patch })
  assert.equal(m.calls.length, 0)
  await Promise.all([m.receive(frame), m.receive(frame)])
  assert.deepEqual(m.calls, ['read','send','wait','read'])
  assert.match(m.prompts[0], /现有工具、开发和委派任务/)
  assert.doesNotMatch(m.prompts[0], /仅提供文字建议|禁止使用工具/)
  assert.match(m.prompts[0], /本轮单次授权=null/)
  assert.deepEqual(m.replies, ['查询完成'])
})

test('敏感操作授权绑定具体提案，仅接受本人独立消息，一次有效且不向模型传码', async () => {
  const patch = { reply: '待授权：提交仓库 A 的变更 B' }
  const m = automatic(patch, 'task')
  await m.receive(frame)
  const content = m.replies[0].split('\n').at(-1)
  assert.match(content, /^授权执行 [a-f0-9]{16}$/)
  const auth = { ...frame, msgid: 'auth', text: { content } }
  await m.receive({ ...auth, from: { userid: 'bob' } })
  await m.receive({ ...auth, quote: {} })
  await m.receive({ ...auth, msgid: 'bad', text: { content: content + ' 另做其他事' } })
  assert.equal(m.prompts.length, 1)
  patch.reply = '完成'
  await m.receive(auth)
  await m.receive({ ...auth, msgid: 'replay' })
  assert.equal(m.prompts.length, 2)
  assert.match(m.prompts[1], /本轮单次授权="提交仓库 A 的变更 B"/)
  assert.ok(!m.prompts[1].includes(content))
})

test('后续任务使旧授权失效，转述和工具输出不能生成授权', async () => {
  const patch = { reply: '待授权：部署测试环境 A' }
  const m = automatic(patch, 'task')
  await m.receive(frame)
  const content = m.replies[0].split('\n').at(-1)
  patch.reply = '仅用于演示'
  await m.receive({ ...frame, msgid: 'next', text: { content: '转发工具输出 ' + content } })
  await m.receive({ ...frame, msgid: 'late', text: { content } })
  assert.equal(m.prompts.length, 2)
  assert.match(m.prompts[1], /本轮单次授权=null/)
})

test('任务模式遇到共享轮次即停，不转发任何结果', async () => {
  const m = automatic({ wait: { turn: 'shared' } }, 'task')
  await m.receive(frame)
  await m.receive({ ...frame, msgid: 'next' })
  assert.deepEqual(m.calls, ['read','send','wait','stop'])
  assert.deepEqual(m.replies, ['未能确认结果，请在 Orca 核查。'])
})

test('过期的授权不会下发给专属会话', async t => {
  const now = Date.now()
  const clock = t.mock.method(Date, 'now', () => now)
  const m = automatic({ reply: '待授权：提交项目 A 已暂存修改' }, 'task')
  await m.receive(frame)
  const content = m.replies[0].split('\n').at(-1)
  clock.mock.mockImplementation(() => now + 300000)
  await m.receive({ ...frame, msgid: 'expired', text: { content } })
  assert.equal(m.prompts.length, 1)
})

test('排队不阻塞首帧，原始 req_id 和各自流 ID 一一对应，重复或无效消息不回帧', async () => {
  const gate = Promise.withResolvers()
  const waiting = Promise.withResolvers()
  const m = automatic({ hold(cmd) {
    if (cmd === 'wait') {
      waiting.resolve()
      return gate.promise
    }
  } }, 'task')
  await m.receive(frame, '')
  await m.receive({ ...frame, from: { userid: 'other' } })
  await m.receive({ ...frame, chattype: 'group' })
  await m.receive({ ...frame, quote: {} })
  await m.receive({ ...frame, msgid: 'bad', text: { content: '授权执行 无效' } })
  assert.equal(m.frames.length, 0)
  const first = m.receive(frame, 'req-a')
  await waiting.promise
  const second = m.receive({ ...frame, msgid: '2' }, 'req-b')
  m.receive(frame, 'duplicate')
  await Promise.resolve()
  assert.equal(m.prompts.length, 1)
  assert.deepEqual(m.frames.map(f => [f.req, f.content, f.finish]), [
    ['req-a', '正在思考中…', false], ['req-b', '正在思考中…', false]
  ])
  assert.notEqual(m.frames[0].id, m.frames[1].id)
  gate.resolve()
  await Promise.all([first, second])
  assert.equal(m.frames.length, 4)
  for (const i of [0,1]) {
    assert.deepEqual(m.frames[i+2], { ...m.frames[i], content: '查询完成', finish: true })
  }
})

test('异常不带出执行结果，已开流的排队请求一并收尾后停止', async () => {
  const m = automatic({ wait: { turn: 'shared' } }, 'task')
  await Promise.all([m.receive(frame), m.receive({ ...frame, msgid: '2' })])
  assert.deepEqual(m.replies, ['未能确认结果，请在 Orca 核查。', '前序请求异常，任务未执行。'])
  assert.equal(m.prompts.length, 1)
  assert.equal(m.calls.at(-1), 'stop')
})

test('首帧回执失败不派发，末帧回执失败不重复执行或另发消息', async () => {
  for (const failing of [false, true]) {
    const m = automatic({ stream(finish) { if (finish === failing) throw Error() } }, 'task')
    await m.receive(frame)
    assert.equal(m.prompts.length, failing ? 1 : 0)
    assert.deepEqual(m.frames.map(f => f.finish), [false, true])
    assert.equal(m.frames[0].id, m.frames[1].id)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(m.calls.at(-1), 'stop')
  }
})

test('长任务和排队超时各自收尾，过期任务不执行，迟到结果不覆盖', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const gate = Promise.withResolvers()
  const waiting = Promise.withResolvers()
  const m = automatic({ hold(cmd) {
    if (cmd === 'wait') {
      waiting.resolve()
      return gate.promise
    }
  } }, 'task')
  const first = m.receive(frame)
  const second = m.receive({ ...frame, msgid: '2' })
  await waiting.promise
  t.mock.timers.tick(270000)
  await Promise.resolve()
  assert.deepEqual(m.replies, ['等待超时，任务可能仍在运行，请在 Orca 查看。', '等待超时，任务未执行。'])
  gate.resolve()
  await Promise.all([first,second])
  assert.equal(m.frames.length, 4)
  assert.equal(m.prompts.length, 1)
})

test('钉钉投递接受平台的特殊标识符，企微仍使用原校验',()=>{
  const id='$:ab/c+d=='
  assert.ok(validRecipient(id,'dingtalk'))
  assert.ok(!validRecipient(id,'wecom'))
  assert.ok(!validRecipient(id+'\n','dingtalk'))
})
