import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { project, overlaps, effectivePermission, buildSupportSummary } from '../src/domain.js'

const load = async name => JSON.parse(await readFile(new URL('../samples/' + name, import.meta.url), 'utf8'))
const records = await load('records.json')
const find = (rows, id) => rows.find(item => item.id === id)
const T = 716 // 覆盖最晚回执 F2（715）之后

test('同一时段只有一份适配容量时，按接受时刻+意向号分清拿到与补办', () => {
  const early = project(records, 464)
  const p1 = early.arrangements.find(item => item.preferenceId === 'P1')
  const p2 = early.arrangements.find(item => item.preferenceId === 'P2')
  assert.equal(p1.status, 'pending') // C1 实际拿到暂留
  assert.ok(p2.reasons.includes('SUPPORT_CAPACITY_FULL'))
  assert.equal(p2.status, 'awaitingSupport') // C2 的支持进入补办重排
  const shortageS2 = early.shortages.find(item => item.slotId === 'S2')
  assert.deepEqual(shortageS2.backlog, ['C2'])
  assert.deepEqual(shortageS2.served, ['C1'])
})

test('家长改选后旧意向标记 superseded，且不再占容量、不算当前需求', () => {
  const state = project(records, T)
  const p2 = state.arrangements.find(item => item.preferenceId === 'P2')
  const p3 = state.arrangements.find(item => item.preferenceId === 'P3')
  assert.equal(p2.status, 'superseded')
  assert.deepEqual(p2.reasons, ['GUARDIAN_CHANGED_CHOICE'])
  assert.notEqual(p3.status, 'superseded')
  assert.equal(state.shortages.find(item => item.slotId === 'S2'), undefined)
})

test('接收校给出有效学位与可兑现时段后才进入待确认安排', () => {
  const base = structuredClone(records)
  base.preferences.push({
    id: 'P9', child: 'C3', primary: 'S1', preferred: null,
    expires: 900, submittedAt: 400, source: 'service', arrivalAt: 500
  })
  base.guardian_attempts.push({ id: 'G9', preference: 'P9', kind: 'accept', at: 410 })
  const withoutOffer = project(base, 420)
  assert.equal(withoutOffer.arrangements.find(item => item.preferenceId === 'P9').status, 'candidate')

  base.offers = [{ id: 'O9', child: 'C3', school: '东小学', primarySlot: 'S1', supportSlot: null, at: 415 }]
  const withOffer = project(base, 420)
  assert.equal(withOffer.arrangements.find(item => item.preferenceId === 'P9').status, 'pending')
})

test('超过保留期限未接受的意向失效，迟到的接受不能恢复暂留', () => {
  const base = structuredClone(records)
  base.guardian_attempts = base.guardian_attempts.filter(item => item.preference !== 'P1')
  const state = project(base, 500)
  const p1 = state.arrangements.find(item => item.preferenceId === 'P1')
  assert.equal(p1.status, 'expired')
  assert.deepEqual(p1.reasons, ['PAST_RETENTION_DEADLINE'])
})

test('已实际到课的学生受保护，容量重算时不会被后来者顶替', () => {
  // 最小合成数据：唯一容量 1 的主要时段，C1 已到课，C2 后来接受。
  const mini = {
    children: [
      { id: 'C1', guardian: 'H1', original: '旧校', requiredSupport: null },
      { id: 'C2', guardian: 'H2', original: '旧校', requiredSupport: null }
    ],
    school_slots: [{ id: 'S1', school: '东小学', kind: 'primary', detail: '课堂', start: 540, end: 600, capacity: 1 }],
    preferences: [
      { id: 'P1', child: 'C1', primary: 'S1', preferred: null, expires: 900, submittedAt: 400 },
      { id: 'P2', child: 'C2', primary: 'S1', preferred: null, expires: 900, submittedAt: 401 }
    ],
    permissions: [],
    school_messages: [
      { id: 'F1', child: 'C1', slot: 'S1', kind: 'classAttended', actual: 550, received: 555 }
    ],
    guardian_attempts: [
      { id: 'G1', preference: 'P1', kind: 'accept', at: 460 },
      { id: 'G2', preference: 'P2', kind: 'accept', at: 465 }
    ],
    offers: []
  }
  const state = project(mini, 558)
  const later = state.arrangements.find(item => item.preferenceId === 'P2')
  assert.equal(later.status, 'backlog')
  assert.ok(later.reasons.includes('PRIMARY_CAPACITY_FULL'))
  const roster = state.rosters.find(item => item.slotId === 'S1')
  assert.deepEqual(roster.protectedAttendance, ['C1'])
  assert.equal(roster.overCapacity, false)
})

test('支持时段变化触发重新核算，主要学位仍暂留等候', () => {
  const state = project(records, T)
  const p3 = state.arrangements.find(item => item.preferenceId === 'P3')
  assert.equal(p3.status, 'awaitingSupport')
  assert.ok(p3.reasons.includes('SUPPORT_SLOT_CHANGED'))
  const rosterS1 = state.rosters.find(item => item.slotId === 'S1')
  assert.ok(rosterS1.held.includes('C2'))
})

test('同一孩子同一时段不能在两校生成已入学名册：跨校重叠被拦截', () => {
  const base = structuredClone(records)
  // S3（南中心 650-695）与 S1（东小学 540-600）不重叠，构造一个与 S1 重叠的支持槽。
  base.school_slots.push({
    id: 'S9', school: '南中心', kind: 'support', detail: '个别辅导',
    start: 580, end: 620, capacity: 1
  })
  base.preferences.push({
    id: 'P11', child: 'C3', primary: 'S1', preferred: 'S9',
    expires: 900, submittedAt: 400, arrivalAt: 500
  })
  base.guardian_attempts.push({ id: 'G11', preference: 'P11', kind: 'accept', at: 410 })
  const state = project(base, 420)
  const item = state.arrangements.find(entry => entry.preferenceId === 'P11')
  assert.ok(item.reasons.includes('OVERLAP_ACROSS_SCHOOLS'))
  const plan = state.transitionPlans.find(plan => plan.childId === 'C3')
  assert.ok(plan.blockers.includes('OVERLAP_ACROSS_SCHOOLS'))
})

test('重叠判定与可靠到校时间校验', () => {
  assert.equal(overlaps({ start: 10, end: 20 }, { start: 20, end: 30 }), false)
  assert.equal(overlaps({ start: 10, end: 20 }, { start: 15, end: 30 }), true)
  const base = structuredClone(records)
  base.preferences.push({
    id: 'P12', child: 'C3', primary: 'S1', preferred: null,
    expires: 900, submittedAt: 400, arrivalAt: 560
  })
  base.guardian_attempts.push({ id: 'G12', preference: 'P12', kind: 'accept', at: 410 })
  const state = project(base, 420)
  assert.ok(state.arrangements.find(item => item.preferenceId === 'P12').reasons.includes('CANNOT_ARRIVE_BEFORE_START'))
})

test('迟到到课回执按实际时段核对，临时课与支持如实入账', () => {
  const state = project(records, T)
  const f2 = state.services.find(item => item.messageId === 'F2')
  assert.equal(f2.late, true)
  assert.equal(f2.verified, true)
  assert.equal(f2.actualAt, 653)
  const planC1 = state.transitionPlans.find(plan => plan.childId === 'C1')
  assert.deepEqual(planC1.services.map(item => item.messageId), ['F1', 'F2', 'F3'])
})

test('只有主要去向接收入学且首个适配支持可兑现，过渡计划才关闭', () => {
  const state = project(records, T)
  const c1 = state.transitionPlans.find(plan => plan.childId === 'C1')
  assert.equal(c1.status, 'closed')
  assert.equal(c1.closedAt, 671)
  for (const id of ['C2', 'C3']) {
    const plan = state.transitionPlans.find(plan => plan.childId === id)
    assert.equal(plan.status, 'open')
  }
  const c2 = state.transitionPlans.find(plan => plan.childId === 'C2')
  assert.ok(c2.blockers.includes('SUPPORT_SLOT_CHANGED'))
})

test('开学前旧校临时课与支持不被清掉：F4 始终保留在台账', () => {
  for (const at of [464, 558, T]) {
    const state = project(records, at)
    const f4 = state.services.find(item => item.messageId === 'F4')
    if (at >= 557) assert.ok(f4 && f4.verified)
  }
})

test('授权撤回后停发附件内容，但历史服务与学籍状态据实保留', () => {
  const state = project(records, T)
  const visibility = state.visibility.find(item =>
    item.childId === 'C1' && item.school === '西中心' && item.scope === '时段适配摘要')
  assert.equal(visibility.status, 'revoked')
  assert.equal(visibility.attachmentsEnabled, false)

  const denied = buildSupportSummary(state, records, 'C1', '西中心', '时段适配摘要', T)
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'AUTHORIZATION_REVOKED')
  // 历史服务仍在台账
  assert.ok(state.services.some(item => item.messageId === 'F2' && item.childId === 'C1'))
  // 撤回前仍可查
  const before = project(records, 690)
  const allowed = buildSupportSummary(before, records, 'C1', '西中心', '时段适配摘要', 690)
  assert.equal(allowed.ok, true)
})

test('失效或被拒绝的去向不能继续查阅摘要', () => {
  const state = project(records, 460)
  // 东小学对 C1 有授权，但此刻还没有任何活跃去向
  const result = buildSupportSummary(state, records, 'C1', '东小学', '教育支持摘要', 460)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'DESTINATION_INACTIVE')
  const noConsent = buildSupportSummary(state, records, 'C2', '东小学', '教育支持摘要', 460)
  assert.equal(noConsent.code, 'MISSING_CONSENT')
})

test('授权有效且去向活跃时，按 scope 返回脱敏摘要', () => {
  const state = project(records, 700)
  const result = buildSupportSummary(state, records, 'C1', '东小学', '教育支持摘要', 700)
  assert.equal(result.ok, true)
  assert.equal(result.summary.requiredSupport, '个别辅导')
  assert.ok(result.summary.supportServices.some(item => item.slotId === 'S2'))
})

test('家长视图说明下一处、是否确认与暂留失效时刻', () => {
  const state = project(records, T)
  const c2 = state.guardianOverview.find(item => item.childId === 'C2')
  assert.equal(c2.nextDestination.primarySchool, '东小学')
  assert.equal(c2.nextDestination.confirmationNeeded, true)
  assert.equal(c2.nextDestination.holdExpiresAt, 485)
  const c3 = state.guardianOverview.find(item => item.childId === 'C3')
  assert.equal(c3.nextDestination, null)
})

test('专员视图给出缺位、承担方与各接收方材料可见性', () => {
  const state = project(records, 464)
  assert.ok(state.shortages.some(item => item.slotId === 'S2' && item.gap === 1))
  const roster = state.rosters.find(item => item.slotId === 'S2')
  assert.equal(roster.school, '西中心')
  assert.ok(state.visibility.some(item => item.school === '东小学' && item.attachmentsEnabled))
})

test('effectivePermission 按最新事件判定 grant/revoke', () => {
  const permissions = find(records.permissions, 'A4')
  assert.equal(effectivePermission(records.permissions, 'C1', '西中心', '时段适配摘要', 694).status, 'active')
  assert.equal(effectivePermission(records.permissions, 'C1', '西中心', '时段适配摘要', 695).status, 'revoked')
  assert.equal(effectivePermission([permissions], 'C1', '东小学', '教育支持摘要', 999).status, 'absent')
})
