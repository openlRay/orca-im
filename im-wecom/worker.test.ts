import {assert, mockHost, mountWorker, test} from 'orca/testing'
import * as main from './worker.mjs'

test('空配置不发起连接，提供面板和状态栏', async () => {
  const host = mockHost({results:{'secrets.protection':{status:'os-keyring'},'statusBar.update':{ok:true}}})
  const worker = await mountWorker(main,{host})
  const result = await worker.request('im',{op:'state'})
  assert.equal(result.state,'idle')
  assert.deepEqual(result.profiles,[])
  assert.deepEqual(worker.refusals,[])
  await worker.deactivate()
})

test('钥匙串不可用时拒绝接入', async () => {
  const host = mockHost({results:{'secrets.protection':{status:'unavailable'},'statusBar.update':{ok:true}}})
  const worker = await mountWorker(main,{host})
  const result = await worker.request('im',{op:'state'})
  assert.equal(result.locked,true)
  assert.equal(result.reason,'KEYRING')
  await worker.deactivate()
})
