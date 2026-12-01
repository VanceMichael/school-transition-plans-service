// HTTP 服务：分流专员、接收校、家长共用一套只追加事件流，按 ?at= 重放。
import { createServer } from 'node:http'
import { project, buildSupportSummary } from './domain.js'

const send = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body, null, 2) + '\n')
}

const readJson = req => new Promise((resolve, reject) => {
  let raw = ''
  req.on('data', chunk => {
    raw += chunk
    if (raw.length > 1_000_000) reject(Object.assign(new Error('请求体过大'), { status: 413 }))
  })
  req.on('end', () => {
    if (!raw) return resolve({})
    try { resolve(JSON.parse(raw)) } catch { reject(Object.assign(new Error('JSON 无法解析'), { status: 400 })) }
  })
  req.on('error', reject)
})

const parseAt = (url, fallback) => {
  const raw = url.searchParams.get('at')
  if (raw === null) return fallback
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 0) {
    throw Object.assign(new Error('at 必须是非负整数（周一 0 时起累计分钟）'), { status: 400 })
  }
  return value
}

const ATTEMPT_KINDS = new Set(['accept', 'withdraw'])
const MESSAGE_KINDS = new Set([
  'registrationAccepted', 'takeoverConfirmed', 'classAttended',
  'supportAttended', 'supportSlotChanged'
])
// 正式学籍凭据与实际到课回执由不同工作人员提供。
const MESSAGE_STAFF = {
  registrationAccepted: 'registrar',
  takeoverConfirmed: 'registrar',
  classAttended: 'attendance',
  supportAttended: 'attendance',
  supportSlotChanged: 'attendance'
}

export function createApp (store, clock) {
  const now = () => clock()
  const requireBody = (body, keys) => {
    for (const key of keys) {
      if (body[key] === undefined || body[key] === null) {
        throw Object.assign(new Error(`缺少字段 ${key}`), { status: 400 })
      }
    }
  }
  const requireInt = (body, key) => {
    if (!Number.isSafeInteger(body[key]) || body[key] < 0) {
      throw Object.assign(new Error(`${key} 必须是非负整数`), { status: 400 })
    }
  }

  return createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    try {
      const at = parseAt(url, now())

      // ---- 分流专员 -----------------------------------------------------
      if (req.method === 'GET' && url.pathname === '/coordinator/state') {
        return send(res, 200, project(store.snapshot(at), at))
      }
      if (req.method === 'GET' && url.pathname === '/coordinator/shortages') {
        const state = project(store.snapshot(at), at)
        return send(res, 200, { at, shortages: state.shortages })
      }
      if (req.method === 'GET' && url.pathname === '/coordinator/materials') {
        const state = project(store.snapshot(at), at)
        return send(res, 200, { at, visibility: state.visibility })
      }

      // ---- 家长 ---------------------------------------------------------
      if (req.method === 'GET' && url.pathname.startsWith('/guardian/')) {
        const guardianId = decodeURIComponent(url.pathname.split('/')[2])
        const state = project(store.snapshot(at), at)
        const overview = state.guardianOverview.find(item => item.guardianId === guardianId)
        if (!overview) throw Object.assign(new Error('没有该家长的孩子'), { status: 404 })
        return send(res, 200, { at, ...overview })
      }
      if (req.method === 'POST' && url.pathname === '/guardian/preferences') {
        const body = await readJson(req)
        requireBody(body, ['childId', 'primarySlotId'])
        requireInt(body, 'at')
        if (body.supportSlotId !== undefined && typeof body.supportSlotId !== 'string') {
          throw Object.assign(new Error('supportSlotId 必须是时段号或省略'), { status: 400 })
        }
        const snapshot = store.snapshot()
        const child = snapshot.children.find(item => item.id === body.childId)
        if (!child) throw Object.assign(new Error('孩子不存在'), { status: 404 })
        const primary = snapshot.school_slots.find(item => item.id === body.primarySlotId)
        if (!primary || primary.kind !== 'primary') {
          throw Object.assign(new Error('主要就读地必须是 primary 时段'), { status: 400 })
        }
        if (body.supportSlotId) {
          const support = snapshot.school_slots.find(item => item.id === body.supportSlotId)
          if (!support || support.kind !== 'support') {
            throw Object.assign(new Error('支持安排必须是 support 时段'), { status: 400 })
          }
        }
        const pref = await store.append('preferences', {
          child: body.childId,
          primary: body.primarySlotId,
          preferred: body.supportSlotId ?? null,
          expires: Number.isSafeInteger(body.expires) ? body.expires : body.at + 1440,
          submittedAt: body.at,
          arrivalAt: Number.isSafeInteger(body.arrivalAt) ? body.arrivalAt : null,
          source: 'service'
        })
        return send(res, 201, { preference: pref })
      }
      if (req.method === 'POST' && url.pathname === '/guardian/attempts') {
        const body = await readJson(req)
        requireBody(body, ['preferenceId', 'kind', 'at'])
        requireInt(body, 'at')
        if (!ATTEMPT_KINDS.has(body.kind)) {
          throw Object.assign(new Error('kind 只能是 accept 或 withdraw'), { status: 400 })
        }
        const pref = store.snapshot().preferences.find(item => item.id === body.preferenceId)
        if (!pref) throw Object.assign(new Error('意向不存在'), { status: 404 })
        if (body.at > pref.expires) {
          throw Object.assign(new Error('已超过学校保留期限，意向已失效，请改投补办'), { status: 409 })
        }
        const attempt = await store.append('guardian_attempts', {
          preference: body.preferenceId, kind: body.kind, at: body.at
        })
        return send(res, 201, { attempt })
      }
      if (req.method === 'POST' && url.pathname === '/guardian/permissions') {
        const body = await readJson(req)
        requireBody(body, ['childId', 'school', 'scope', 'event', 'at'])
        requireInt(body, 'at')
        if (!['grant', 'revoke'].includes(body.event)) {
          throw Object.assign(new Error('event 只能是 grant 或 revoke'), { status: 400 })
        }
        const permission = await store.append('permissions', {
          child: body.childId, school: body.school, scope: body.scope,
          event: body.event, at: body.at
        })
        return send(res, 201, { permission })
      }

      // ---- 接收校 -------------------------------------------------------
      if (req.method === 'POST' && url.pathname === '/schools/offers') {
        const body = await readJson(req)
        requireBody(body, ['childId', 'school', 'primarySlotId', 'at'])
        requireInt(body, 'at')
        const snapshot = store.snapshot()
        const primary = snapshot.school_slots.find(item => item.id === body.primarySlotId)
        if (!primary || primary.school !== body.school || primary.kind !== 'primary') {
          throw Object.assign(new Error('学位承诺必须由该时段所属学校给出'), { status: 400 })
        }
        let support = null
        if (body.supportSlotId) {
          support = snapshot.school_slots.find(item => item.id === body.supportSlotId)
          if (!support || support.kind !== 'support') {
            throw Object.assign(new Error('支持时段无效'), { status: 400 })
          }
        }
        const offer = await store.append('offers', {
          child: body.childId,
          school: body.school,
          primarySlot: body.primarySlotId,
          supportSlot: body.supportSlotId ?? null,
          at: body.at
        })
        return send(res, 201, { offer })
      }
      if (req.method === 'GET' && url.pathname === '/schools/materials') {
        const childId = url.searchParams.get('childId')
        const school = url.searchParams.get('school')
        const scope = url.searchParams.get('scope')
        if (!childId || !school || !scope) {
          throw Object.assign(new Error('需要 childId、school、scope 查询参数'), { status: 400 })
        }
        const records = store.snapshot(at)
        const state = project(records, at)
        const result = buildSupportSummary(state, records, childId, school, scope, at)
        if (!result.ok) return send(res, result.status, result)
        return send(res, 200, { at, ...result })
      }
      if (req.method === 'GET' && url.pathname.startsWith('/schools/') && url.pathname.endsWith('/rosters')) {
        const school = decodeURIComponent(url.pathname.slice('/schools/'.length, -'/rosters'.length))
        const state = project(store.snapshot(at), at)
        const rosters = state.rosters.filter(item => item.school === school)
        if (!rosters.length) throw Object.assign(new Error('没有该校时段'), { status: 404 })
        return send(res, 200, { at, school, rosters })
      }
      if (req.method === 'POST' && url.pathname === '/schools/messages') {
        const body = await readJson(req)
        requireBody(body, ['childId', 'slotId', 'kind', 'actual', 'received', 'staffRole'])
        requireInt(body, 'actual'); requireInt(body, 'received')
        if (!MESSAGE_KINDS.has(body.kind)) {
          throw Object.assign(new Error(`未知回执类型：${body.kind}`), { status: 400 })
        }
        if (body.staffRole !== MESSAGE_STAFF[body.kind]) {
          throw Object.assign(new Error(`${body.kind} 须由 ${MESSAGE_STAFF[body.kind]} 工作人员登记`), { status: 403 })
        }
        if (body.received < body.actual) {
          throw Object.assign(new Error('收到时刻不能早于实际发生时刻'), { status: 400 })
        }
        const snapshot = store.snapshot()
        if (!snapshot.children.some(item => item.id === body.childId)) {
          throw Object.assign(new Error('孩子不存在'), { status: 404 })
        }
        if (!snapshot.school_slots.some(item => item.id === body.slotId)) {
          throw Object.assign(new Error('时段不存在'), { status: 404 })
        }
        const message = await store.append('school_messages', {
          child: body.childId, slot: body.slotId, kind: body.kind,
          actual: body.actual, received: body.received
        })
        return send(res, 201, { message })
      }

      if (req.method === 'GET' && url.pathname === '/health') {
        return send(res, 200, { ok: true, at })
      }
      send(res, 404, { code: 'NOT_FOUND', message: '没有这个端点' })
    } catch (error) {
      send(res, error.status ?? 500, { code: error.code ?? 'INTERNAL', message: error.message })
    }
  })
}
