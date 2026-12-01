// 分流入学领域投影：给定某一时刻 t，把合成事件重放为当前安排、名册、
// 过渡计划与资料授权视图。本文件只做纯计算，不读写文件、不接触 HTTP。

/** 两个周内时段是否重叠（起点/终点均为周一 0 时起累计分钟）。 */
export function overlaps (a, b) {
  return a.start < b.end && b.start < a.end
}

const byId = (rows = []) => new Map(rows.map(row => [row.id, row]))

/** 意向的提交时刻：服务录入带 submittedAt；演练资料取该意向最早一次家长操作时刻。 */
function submittedAtOf (preference, attempts) {
  if (Number.isSafeInteger(preference.submittedAt)) return preference.submittedAt
  const related = attempts.filter(item => item.preference === preference.id)
  return related.length ? Math.min(...related.map(item => item.at)) : 0
}

/** 计算 (孩子, 学校, scope) 在 t 时刻的最新授权状态。 */
export function effectivePermission (permissions, childId, school, scope, at) {
  const events = permissions
    .filter(item => item.child === childId && item.school === school && item.scope === scope && item.at <= at)
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
  if (!events.length) return { status: 'absent' }
  const latest = events.at(-1)
  if (latest.event === 'revoke') {
    return { status: 'revoked', grantedAt: events.find(item => item.event === 'grant')?.at ?? null, revokedAt: latest.at }
  }
  return { status: 'active', grantedAt: latest.at }
}

function supportNeeded (child) {
  return typeof child.requiredSupport === 'string' && child.requiredSupport.length > 0
}

/**
 * 核心投影。
 * @param {object} records 已按时刻过滤后的各表快照
 * @param {number} at 查询时刻（累计分钟）
 */
export function project (records, at) {
  const children = byId(records.children)
  const slots = byId(records.school_slots)
  const attempts = records.guardian_attempts ?? []
  const messages = records.school_messages ?? []
  const offers = records.offers ?? []
  const preferences = (records.preferences ?? []).map(pref => ({
    ...pref,
    submittedAt: submittedAtOf(pref, attempts)
  }))

  // ---- 1. 每条意向的家长接受情况与改选关系 ---------------------------------
  const acceptOf = new Map()
  for (const pref of preferences) {
    const mine = attempts
      .filter(item => item.preference === pref.id && item.at <= at && item.at <= pref.expires)
      .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
    acceptOf.set(pref.id, mine.at(-1) ?? null)
  }

  const arrangements = preferences.map(pref => {
    const child = children.get(pref.child)
    const primarySlot = slots.get(pref.primary)
    const supportSlot = pref.preferred ? slots.get(pref.preferred) : null
    const laterChoice = preferences.find(other =>
      other.child === pref.child &&
      other.submittedAt > pref.submittedAt &&
      other.submittedAt <= at)
    const accept = acceptOf.get(pref.id)
    const base = {
      preferenceId: pref.id,
      childId: pref.child,
      guardianId: child?.guardian ?? null,
      primarySlotId: pref.primary,
      supportSlotId: pref.preferred,
      acceptAt: accept?.at ?? null,
      holdExpiresAt: pref.expires,
      arrivalAt: pref.arrivalAt ?? null,
      status: 'submitted',
      reasons: []
    }
    if (laterChoice) return { ...base, status: 'superseded', reasons: ['GUARDIAN_CHANGED_CHOICE'] }
    if (!accept) {
      return { ...base, status: at > pref.expires ? 'expired' : 'submitted', reasons: at > pref.expires ? ['PAST_RETENTION_DEADLINE'] : [] }
    }
    return { ...base, status: 'accepted', reasons: [] }
  })

  // ---- 2. 回执与学籍凭据：先确定已确认席位与已实际发生的服务 ---------------
  const knownMessages = messages.filter(item => item.received <= at)
  const findMessage = (childId, slotId, kind) =>
    knownMessages
      .filter(item => item.child === childId && item.slot === slotId && item.kind === kind)
      .sort((a, b) => a.actual - b.actual || a.id.localeCompare(b.id))
      .at(-1) ?? null

  // 已实际到课/已接收入学的孩子受保护，重算时不能被当成空位挪走。
  // supportSlotChanged 只是变更通知，不是到课/学籍凭据，不产生占用。
  const PROTECTING_KINDS = new Set([
    'registrationAccepted', 'takeoverConfirmed', 'classAttended', 'supportAttended'
  ])
  const protectedOccupants = new Map() // slotId -> Set(childId)
  for (const message of knownMessages) {
    if (!PROTECTING_KINDS.has(message.kind)) continue
    if (!protectedOccupants.has(message.slot)) protectedOccupants.set(message.slot, new Set())
    protectedOccupants.get(message.slot).add(message.child)
  }

  const heldOccupants = new Map() // slotId -> Set(childId)，本轮暂留分配
  const addHeld = (slotId, childId) => {
    if (!heldOccupants.has(slotId)) heldOccupants.set(slotId, new Set())
    heldOccupants.get(slotId).add(childId)
  }
  const slotFree = (slotId, childId) => {
    const slot = slots.get(slotId)
    if (!slot) return false
    // 保护占用与暂留按孩子去重后合并，同一孩子不能被计两次。
    const occupants = new Set([...(protectedOccupants.get(slotId) ?? []), ...(heldOccupants.get(slotId) ?? [])])
    occupants.delete(childId)
    return occupants.size < slot.capacity
  }

  // ---- 3. 按 (接受时刻, 意向号) 确定性次序竞争适配容量 -----------------------
  const live = arrangements
    .filter(item => item.status === 'accepted')
    .sort((a, b) => a.acceptAt - b.acceptAt || a.preferenceId.localeCompare(b.preferenceId))

  for (const item of live) {
    const child = children.get(item.childId)
    const primarySlot = slots.get(item.primarySlotId)
    const supportSlot = item.supportSlotId ? slots.get(item.supportSlotId) : null
    const reasons = []

    const primaryRegistered = Boolean(findMessage(item.childId, item.primarySlotId, 'registrationAccepted'))
    const supportTakeover = supportSlot && findMessage(item.childId, supportSlot.id, 'takeoverConfirmed')
    const supportChange = supportSlot && findMessage(item.childId, supportSlot.id, 'supportSlotChanged')
    const supportConfirmed = Boolean(supportTakeover &&
      (!supportChange || supportTakeover.actual >= supportChange.actual))

    // 结构校验：时段种类、跨校重叠、可靠到校时间。
    if (!primarySlot || primarySlot.kind !== 'primary') reasons.push('PRIMARY_SLOT_INVALID')
    if (supportNeeded(child) && (!supportSlot || supportSlot.kind !== 'support')) reasons.push('SUPPORT_SLOT_INVALID')
    if (primarySlot && Number.isSafeInteger(item.arrivalAt) && item.arrivalAt > primarySlot.start) {
      reasons.push('CANNOT_ARRIVE_BEFORE_START')
    }
    const childSlots = [primarySlot, supportSlot].filter(Boolean)
    for (let i = 0; i < childSlots.length; i += 1) {
      for (let j = i + 1; j < childSlots.length; j += 1) {
        if (overlaps(childSlots[i], childSlots[j]) && childSlots[i].school !== childSlots[j].school) {
          reasons.push('OVERLAP_ACROSS_SCHOOLS')
        }
      }
    }

    const primaryOk = primarySlot?.kind === 'primary' && slotFree(item.primarySlotId, item.childId)
    if (primarySlot && !primaryOk && !reasons.includes('PRIMARY_SLOT_INVALID')) reasons.push('PRIMARY_CAPACITY_FULL')
    const supportOk = !supportNeeded(child) ||
      (Boolean(supportSlot) && slotFree(supportSlot.id, item.childId))
    if (supportNeeded(child) && supportSlot && !slotFree(supportSlot.id, item.childId)) {
      reasons.push('SUPPORT_CAPACITY_FULL')
    }
    if (supportChange) reasons.push('SUPPORT_SLOT_CHANGED')

    // 服务录入的意向必须先有学校给出的有效学位承诺；演练资料视为已有承诺。
    const pref = preferences.find(entry => entry.id === item.preferenceId)
    const committed = pref.source !== 'service' || offers.some(offer =>
      offer.child === item.childId &&
      offer.primarySlot === item.primarySlotId &&
      (offer.supportSlot ?? null) === (item.supportSlotId ?? null) &&
      offer.at <= at)
    if (!committed) reasons.push('SCHOOL_OFFER_MISSING')

    let status
    if (primaryRegistered && (!supportNeeded(child) || supportConfirmed)) {
      status = 'confirmed'
    } else if (!committed) {
      status = 'candidate' // 学校尚未给出可兑现承诺，不参与容量竞争、不生成待确认安排
    } else if (reasons.includes('PRIMARY_CAPACITY_FULL') || reasons.includes('PRIMARY_SLOT_INVALID')) {
      status = 'backlog' // 补办：主要学位无着落
    } else if (!supportOk || reasons.includes('SUPPORT_SLOT_CHANGED') || reasons.includes('SUPPORT_SLOT_INVALID')) {
      status = 'awaitingSupport' // 主要学位暂留，支持时段待落实/重算
    } else {
      status = 'pending' // 待确认安排：主要学位与支持时段均已暂留
    }

    if (status === 'confirmed' || status === 'pending' || status === 'awaitingSupport') {
      addHeld(item.primarySlotId, item.childId)
      if (supportSlot) addHeld(supportSlot.id, item.childId)
    }

    Object.assign(item, {
      status,
      reasons,
      primaryRegisteredAt: primaryRegistered ? findMessage(item.childId, item.primarySlotId, 'registrationAccepted').actual : null,
      supportConfirmed,
      supportChangedAt: supportChange ? supportChange.actual : null,
      primarySchool: primarySlot?.school ?? null,
      supportSchool: supportSlot?.school ?? null
    })
  }

  // ---- 4. 服务台账：如实记录临时课与支持，迟到回执按实际时段核对 -----------
  const services = knownMessages
    .sort((a, b) => a.actual - b.actual || a.id.localeCompare(b.id))
    .map(message => {
      const slot = slots.get(message.slot)
      const expectedKind = message.kind === 'registrationAccepted' || message.kind === 'classAttended'
        ? 'primary'
        : 'support'
      const late = slot ? message.received > slot.end : false
      return {
        messageId: message.id,
        childId: message.child,
        slotId: message.slot,
        school: slot?.school ?? null,
        kind: message.kind,
        slotKind: slot?.kind ?? null,
        actualAt: message.actual,
        receivedAt: message.received,
        late,
        verified: Boolean(slot) && slot.kind === expectedKind
      }
    })

  // ---- 5. 过渡计划：主要去向接收入学且首个适配支持时段可兑现才关闭 ---------
  const transitionPlans = []
  for (const child of children.values()) {
    const childArrangements = arrangements
      .filter(item => item.childId === child.id && !['superseded', 'expired'].includes(item.status))
      .sort((a, b) => b.preferenceId.localeCompare(a.preferenceId))
    const active = childArrangements[0] ?? null
    const childServices = services.filter(item => item.childId === child.id)
    const blockers = []
    let closedAt = null

    if (!active) {
      blockers.push('NO_ACTIVE_ARRANGEMENT')
    } else {
      if (!active.primaryRegisteredAt) blockers.push('PRIMARY_NOT_REGISTERED')
      if (supportNeeded(child) && !active.supportConfirmed) {
        blockers.push(active.reasons.includes('SUPPORT_SLOT_CHANGED') ? 'SUPPORT_SLOT_CHANGED' : 'SUPPORT_NOT_CONFIRMED')
      }
      if (active.reasons.includes('OVERLAP_ACROSS_SCHOOLS')) blockers.push('OVERLAP_ACROSS_SCHOOLS')
      if (blockers.length === 0) {
        const regReceived = knownMessages.find(item =>
          item.child === child.id && item.slot === active.primarySlotId && item.kind === 'registrationAccepted')?.received
        const takeReceived = supportNeeded(child)
          ? knownMessages.find(item => item.child === child.id && item.slot === active.supportSlotId && item.kind === 'takeoverConfirmed')?.received
          : regReceived
        closedAt = Math.max(regReceived, takeReceived)
      }
    }
    transitionPlans.push({
      childId: child.id,
      guardianId: child.guardian,
      status: closedAt !== null && closedAt <= at ? 'closed' : 'open',
      closedAt,
      blockers,
      activePreferenceId: active?.preferenceId ?? null,
      services: childServices
    })
  }

  // ---- 6. 名册与容量：同一时段不允许两校已入学名册，占用不超容量 -----------
  const rosters = []
  for (const slot of slots.values()) {
    const confirmed = []
    const held = []
    for (const item of arrangements.filter(entry => !['superseded', 'expired', 'backlog', 'candidate'].includes(entry.status))) {
      if (item.primarySlotId === slot.id || item.supportSlotId === slot.id) {
        if (item.status === 'confirmed') confirmed.push(item.childId)
        else held.push(item.childId)
      }
    }
    const protectedList = [...(protectedOccupants.get(slot.id) ?? [])]
    rosters.push({
      slotId: slot.id,
      school: slot.school,
      kind: slot.kind,
      detail: slot.detail,
      start: slot.start,
      end: slot.end,
      capacity: slot.capacity,
      confirmed: [...new Set(confirmed)].sort(),
      held: [...new Set(held)].sort(),
      protectedAttendance: protectedList.sort(),
      overCapacity: new Set([...confirmed, ...held, ...protectedList]).size > slot.capacity
    })
  }

  // ---- 7. 缺位视图：所有及时接受过的需求参与容量对比，区分拿到与补办 --------
  const shortages = []
  for (const slot of slots.values()) {
    const requested = new Set()
    const backlog = new Set()
    for (const item of arrangements) {
      if (item.acceptAt === null) continue
      if (['superseded', 'expired'].includes(item.status)) continue
      if (item.primarySlotId !== slot.id && item.supportSlotId !== slot.id) continue
      requested.add(item.childId)
      if (item.status === 'backlog' || item.reasons.includes('SUPPORT_CAPACITY_FULL') || item.reasons.includes('PRIMARY_CAPACITY_FULL')) {
        backlog.add(item.childId)
      }
    }
    if (requested.size > slot.capacity) {
      shortages.push({
        slotId: slot.id,
        school: slot.school,
        capacity: slot.capacity,
        demand: requested.size,
        gap: requested.size - slot.capacity,
        served: [...requested].filter(id => !backlog.has(id)).sort(),
        backlog: [...backlog].sort()
      })
    }
  }

  // ---- 8. 资料可见性：授权、撤回与失效去向 -------------------------------
  const visibility = []
  const permissionKeys = new Set()
  for (const permission of records.permissions ?? []) {
    permissionKeys.add(`${permission.child}|${permission.school}|${permission.scope}`)
  }
  for (const key of permissionKeys) {
    const [childId, school, scope] = key.split('|')
    const permission = effectivePermission(records.permissions ?? [], childId, school, scope, at)
    const linked = arrangements.find(item =>
      item.childId === childId &&
      (item.primarySchool === school || item.supportSchool === school) &&
      !['superseded', 'expired'].includes(item.status))
    visibility.push({
      childId,
      school,
      scope,
      ...permission,
      destinationActive: Boolean(linked),
      attachmentsEnabled: permission.status === 'active' && Boolean(linked)
    })
  }

  // ---- 9. 家长视图：下一处去哪里、是否还要确认、暂留何时失效 ---------------
  const guardianOverview = []
  for (const child of children.values()) {
    const active = transitionPlans.find(plan => plan.childId === child.id)
    const arrangement = arrangements
      .filter(item => item.childId === child.id && !['superseded', 'expired'].includes(item.status))
      .sort((a, b) => b.preferenceId.localeCompare(a.preferenceId))[0] ?? null
    guardianOverview.push({
      childId: child.id,
      guardianId: child.guardian,
      originalSchool: child.original,
      requiredSupport: child.requiredSupport,
      nextDestination: arrangement ? {
        primarySchool: arrangement.primarySchool,
        primarySlotId: arrangement.primarySlotId,
        supportSchool: arrangement.supportSchool,
        supportSlotId: arrangement.supportSlotId,
        status: arrangement.status,
        confirmationNeeded: arrangement.status !== 'confirmed',
        holdExpiresAt: arrangement.holdExpiresAt
      } : null,
      transitionPlanStatus: active?.status ?? 'open',
      planBlockers: active?.blockers ?? ['NO_ACTIVE_ARRANGEMENT']
    })
  }

  return {
    at,
    arrangements,
    transitionPlans,
    services,
    rosters,
    shortages,
    visibility,
    guardianOverview
  }
}

/** 接收校查阅教育支持摘要前的授权判定，返回 {ok,code} 与可披露内容。 */
export function buildSupportSummary (state, records, childId, school, scope, at) {
  const child = (records.children ?? []).find(item => item.id === childId)
  if (!child) return { ok: false, code: 'CHILD_NOT_FOUND', status: 404 }
  const permission = effectivePermission(records.permissions ?? [], childId, school, scope, at)
  if (permission.status === 'absent') return { ok: false, code: 'MISSING_CONSENT', status: 403 }
  if (permission.status === 'revoked') {
    return { ok: false, code: 'AUTHORIZATION_REVOKED', status: 403, revokedAt: permission.revokedAt, notice: '授权已撤回，请通过家长补齐后续支持依据' }
  }
  const linked = state.arrangements.find(item =>
    item.childId === childId &&
    (item.primarySchool === school || item.supportSchool === school) &&
    !['superseded', 'expired'].includes(item.status))
  if (!linked) return { ok: false, code: 'DESTINATION_INACTIVE', status: 403 }

  const services = state.services.filter(item => item.childId === childId)
  if (scope === '教育支持摘要') {
    return {
      ok: true,
      summary: {
        childId,
        requiredSupport: child.requiredSupport,
        supportServices: services
          .filter(item => item.slotKind === 'support')
          .map(({ slotId, school: serviceSchool, actualAt, verified }) => ({ slotId, school: serviceSchool, actualAt, verified }))
      }
    }
  }
  if (scope === '时段适配摘要') {
    const slots = new Map((records.school_slots ?? []).map(slot => [slot.id, slot]))
    return {
      ok: true,
      summary: {
        childId,
        requiredSupport: child.requiredSupport,
        fitting: [linked.primarySlotId, linked.supportSlotId].filter(Boolean).map(slotId => {
          const slot = slots.get(slotId)
          const roster = state.rosters.find(item => item.slotId === slotId)
          return {
            slotId,
            school: slot.school,
            kind: slot.kind,
            detail: slot.detail,
            start: slot.start,
            end: slot.end,
            capacity: slot.capacity,
            occupied: roster ? roster.confirmed.length + roster.held.length : 0
          }
        })
      }
    }
  }
  return { ok: false, code: 'UNKNOWN_SCOPE', status: 400 }
}
