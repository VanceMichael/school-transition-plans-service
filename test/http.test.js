import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { EventStore } from '../src/store.js'
import { createApp } from '../src/server.js'

const samplePath = new URL('../samples/records.json', import.meta.url)
let dir
let server
let base
let currentTime = 800

const request = async (method, path, body) => {
  const res = await fetch(base + path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined
  })
  const json = await res.json()
  return { status: res.status, json }
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'transition-http-'))
  const store = new EventStore(samplePath, join(dir, 'live.json'))
  await store.load()
  server = createApp(store, () => currentTime)
  await new Promise(resolve => server.listen(0, resolve))
  base = `http://localhost:${server.address().port}`
})

after(async () => {
  await new Promise(resolve => server.close(resolve))
  await rm(dir, { recursive: true, force: true })
})

test('健康检查与时间点重放', async () => {
  const health = await request('GET', '/health')
  assert.equal(health.status, 200)
  const replay = await request('GET', '/coordinator/state?at=464')
  assert.equal(replay.status, 200)
  assert.equal(replay.json.at, 464)
})

test('家长提交意向并接受；缺学校承诺时只能是候选', async () => {
  const created = await request('POST', '/guardian/preferences', {
    childId: 'C3', primarySlotId: 'S5', at: 720, arrivalAt: 520, expires: 900
  })
  assert.equal(created.status, 201)
  const prefId = created.json.preference.id

  const accepted = await request('POST', '/guardian/attempts', {
    preferenceId: prefId, kind: 'accept', at: 730
  })
  assert.equal(accepted.status, 201)

  const state = await request('GET', '/coordinator/state?at=730')
  const item = state.json.arrangements.find(entry => entry.preferenceId === prefId)
  assert.equal(item.status, 'candidate')
  assert.deepEqual(item.reasons, ['SCHOOL_OFFER_MISSING'])

  // 错误时段种类被拒
  const bad = await request('POST', '/guardian/preferences', {
    childId: 'C3', primarySlotId: 'S2', at: 720
  })
  assert.equal(bad.status, 400)
})

test('接收校给出有效学位与支持时段后，安排进入待确认', async () => {
  const prefId = (await request('GET', '/coordinator/state?at=730'))
    .json.arrangements.find(entry => entry.childId === 'C3' && entry.status === 'candidate').preferenceId
  const offer = await request('POST', '/schools/offers', {
    childId: 'C3', school: '旧校甲', primarySlotId: 'S5', at: 740
  })
  assert.equal(offer.status, 201)
  // 别校不能替旧校甲承诺
  const foreign = await request('POST', '/schools/offers', {
    childId: 'C3', school: '南中心', primarySlotId: 'S5', at: 741
  })
  assert.equal(foreign.status, 400)

  const state = await request('GET', '/coordinator/state?at=741')
  const item = state.json.arrangements.find(entry => entry.preferenceId === prefId)
  assert.equal(item.status, 'pending')
})

test('超过保留期限的接受被拒', async () => {
  const created = await request('POST', '/guardian/preferences', {
    childId: 'C3', primarySlotId: 'S5', at: 760, expires: 780
  })
  const prefId = created.json.preference.id
  const late = await request('POST', '/guardian/attempts', {
    preferenceId: prefId, kind: 'accept', at: 781
  })
  assert.equal(late.status, 409)
})

test('授权撤回后学校拿不到附件，历史服务仍保留', async () => {
  // 对东小学的 C1 教育支持摘要授权在 t=705 撤回（A1 原授权仍在）
  const revoked = await request('POST', '/guardian/permissions', {
    childId: 'C1', school: '东小学', scope: '教育支持摘要', event: 'revoke', at: 705
  })
  assert.equal(revoked.status, 201)

  const denied = await request('GET', '/schools/materials?childId=C1&school=东小学&scope=教育支持摘要&at=706')
  assert.equal(denied.status, 403)
  assert.equal(denied.json.code, 'AUTHORIZATION_REVOKED')
  assert.match(denied.json.notice, /补齐/)

  const before = await request('GET', '/schools/materials?childId=C1&school=东小学&scope=教育支持摘要&at=704')
  assert.equal(before.status, 200)

  const state = await request('GET', '/coordinator/state?at=706')
  assert.ok(state.json.services.some(item => item.childId === 'C1'))
})

test('失效去向不能继续查；无授权返回 MISSING_CONSENT', async () => {
  // 西中心对 C1 的授权已于 t=695 撤回
  const revoked = await request('GET', '/schools/materials?childId=C1&school=西中心&scope=时段适配摘要&at=700')
  assert.equal(revoked.status, 403)
  const none = await request('GET', '/schools/materials?childId=C3&school=东小学&scope=教育支持摘要&at=800')
  assert.equal(none.json.code, 'MISSING_CONSENT')
})

test('学籍凭据与到课回执由不同工作人员登记', async () => {
  const wrongRole = await request('POST', '/schools/messages', {
    childId: 'C3', slotId: 'S1', kind: 'registrationAccepted',
    actual: 550, received: 560, staffRole: 'attendance'
  })
  assert.equal(wrongRole.status, 403)

  const ok = await request('POST', '/schools/messages', {
    childId: 'C3', slotId: 'S1', kind: 'registrationAccepted',
    actual: 550, received: 560, staffRole: 'registrar'
  })
  assert.equal(ok.status, 201)
  const badTime = await request('POST', '/schools/messages', {
    childId: 'C3', slotId: 'S1', kind: 'classAttended',
    actual: 600, received: 599, staffRole: 'attendance'
  })
  assert.equal(badTime.status, 400)
})

test('家长能查下一处、是否确认与暂留失效时刻', async () => {
  const view = await request('GET', '/guardian/H2?at=716')
  assert.equal(view.status, 200)
  assert.equal(view.json.nextDestination.primarySchool, '东小学')
  assert.equal(view.json.nextDestination.confirmationNeeded, true)
  assert.equal(view.json.nextDestination.holdExpiresAt, 485)
})

test('专员能查缺位、承担方与材料可见性', async () => {
  const shortage = await request('GET', '/coordinator/shortages?at=464')
  assert.ok(shortage.json.shortages.some(item => item.slotId === 'S2' && item.gap === 1))
  const materials = await request('GET', '/coordinator/materials?at=700')
  assert.ok(materials.json.visibility.some(item => item.school === '西中心' && item.status === 'revoked'))
})

test('学校名册只返回本校时段，且包含暂留与受保护占用', async () => {
  const rosters = await request('GET', '/schools/旧校甲/rosters?at=716')
  assert.equal(rosters.status, 200)
  assert.deepEqual(rosters.json.rosters.map(item => item.school), ['旧校甲', '旧校甲'])
  const s5 = rosters.json.rosters.find(item => item.slotId === 'S5')
  assert.deepEqual(s5.protectedAttendance, ['C2'])
})

test('非法参数返回结构化错误', async () => {
  assert.equal((await request('GET', '/coordinator/state?at=-1')).status, 400)
  assert.equal((await request('GET', '/nope')).status, 404)
})
