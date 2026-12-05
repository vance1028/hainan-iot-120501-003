import { fail } from './errors.mjs'

/**
 * 西廊上午只允许架一次可通行基准三脚架。规则：
 *  - 同一台架在同一时段只能被一个班组持有；原放样人员未收回实体标记
 *    （未归还）之前，不能把同一架的工作时间交给第二队；
 *  - 本班组可申请把架子移到闭合边对空跨补测，移动要留痕；
 *  - 架设有通行窗口 access，超出窗口的请求一律拒绝；
 *  - 台架只有在收到测绘员的补测请求后，才允许产出新的站位片段。
 */

function activeBookings(state, standId, at) {
  return state.bookings.filter(booking =>
    booking.stand === standId && booking.status === 'active' &&
    booking.from <= at && at <= booking.until)
}

export function requestSupplement(state, body) {
  const { at, station, bays, gap, stand } = body
  if (!Array.isArray(bays) || bays.length === 0) {
    fail(400, 'bad-request', '补测请求必须注明要补的梁位')
  }
  for (const bay of bays) {
    if (!state.venue.bays[bay]) fail(404, 'unknown-bay', `场地没有梁位 ${bay}`)
  }
  const request = {
    id: `req-${++state.counters.request}`,
    type: 'supplement',
    at,
    station: station ?? null,
    bays,
    gap: gap ?? null,
    stand: stand ?? state.venue.stand?.id ?? null,
    status: 'open',
    fulfilledFragmentKeys: [],
  }
  state.requests.push(request)
  state.ledger.push({ at, event: 'supplement-requested', requestId: request.id, bays })
  return request
}

export function bookStand(state, body) {
  const { at, stand, crew, from, until, purpose } = body
  const standId = stand ?? state.venue.stand?.id
  if (!standId) fail(400, 'no-stand', '请求要指定台架编号')
  if (from > until) fail(400, 'bad-window', '起始时刻晚于结束时刻')
  const conflict = activeBookings(state, standId, from).concat(activeBookings(state, standId, until))
    .find(booking => booking.crew !== crew)
  if (conflict) {
    fail(409, 'stand-held',
      `台架 ${standId} 在该时段由 ${conflict.crew} 持有且实体标记未回收，不能交给 ${crew}`,
      { holder: conflict.crew, holderUntil: conflict.until })
  }
  // 场地约束：可通行架设窗口
  const venueStand = state.venue.stand
  if (venueStand && standId === venueStand.id) {
    if (from < venueStand.access[0] || until > venueStand.access[1]) {
      fail(409, 'outside-access-window',
        `西廊可通行窗口为 ${venueStand.access[0]}-${venueStand.access[1]} 班次秒`)
    }
  }
  const booking = {
    id: `booking-${++state.counters.booking}`,
    stand: standId,
    crew,
    from,
    until,
    purpose: purpose ?? '',
    status: 'active',
    standSetupAt: null,
    movedAt: null,
    requestId: body.requestId ?? null,
  }
  state.bookings.push(booking)
  state.ledger.push({ at, event: 'stand-booked', stand: standId, crew, from, until })
  return booking
}

/** 本班组把基准架从原跨移到闭合边：允许，但必须留痕且仍在通行窗口内。 */
export function moveStand(state, body) {
  const { at, stand, crew, requestId } = body
  const standId = stand ?? state.venue.stand?.id
  const booking = activeBookings(state, standId, at).find(item => item.crew === crew)
  if (!booking) {
    fail(409, 'not-holder', `${crew} 当前不持有台架 ${standId}，不能移动`)
  }
  if (booking.standSetupAt === null) {
    fail(409, 'not-set-up', '基准架尚未架设，先记录架设动作')
  }
  const venueStand = state.venue.stand
  if (venueStand && standId === venueStand.id && booking.movedAt === null) {
    // 上午只允许架一次：移动是同一架子换跨，不增加架设次数
  }
  booking.movedAt = at
  booking.purpose = `${booking.purpose}；${at} 移至闭合边补测（请求 ${requestId ?? '-'}）`
  state.ledger.push({ at, event: 'stand-moved', stand: standId, crew, requestId: requestId ?? null })
  return booking
}

export function markSetup(state, body) {
  const { at, stand, crew } = body
  const standId = stand ?? state.venue.stand?.id
  const booking = activeBookings(state, standId, at).find(item => item.crew === crew)
  if (!booking) fail(409, 'no-active-booking', '没有有效占用，不能记录架设')
  if (booking.standSetupAt !== null) {
    fail(409, 'single-setup', '同一班组在该窗口只能架一次基准三脚架')
  }
  booking.standSetupAt = at
  state.ledger.push({ at, event: 'stand-set-up', stand: standId, crew })
  return booking
}

/** 台架接到补测请求才产出新片段：产出时把片段挂到该请求上并核销。 */
export function produceForRequest(state, body) {
  const { at, requestId, fragmentKey } = body
  const request = state.requests.find(item => item.id === requestId)
  const standId = request?.stand ?? state.venue.stand?.id
  const booking = activeBookings(state, standId, at)[0]
  // 台架未架设时，任何请求都不能驱动产出——先于请求存在性检查
  if (!booking) fail(409, 'no-stand-access', `台架 ${standId} 此刻没有有效占用，不能产出站位片段`)
  if (booking.standSetupAt === null) {
    fail(409, 'stand-not-set-up', '基准架未架设，台架不得产出')
  }
  if (!request) fail(404, 'unknown-request', `补测请求 ${requestId} 不存在`)
  if (request.status !== 'open') fail(409, 'request-closed', '该请求已关闭，台架不得再为它产出')
  const fragment = state.fragments.get(fragmentKey)
  if (!fragment) fail(404, 'unknown-fragment', `片段键 ${fragmentKey} 不在账本`)
  if (!request.bays.some(bay => fragment.covers.includes(bay) || fragment.kind === 'sweep')) {
    fail(409, 'fragment-outside-request', '产出片段覆盖的梁位不在补测请求范围内')
  }
  fragment.requestId = requestId
  request.fulfilledFragmentKeys.push(fragmentKey)
  request.status = 'fulfilled'
  state.ledger.push({ at, event: 'produced-on-request', requestId, fragmentKey, stand: standId })
  return { request, fragment, booking }
}

export function releaseStand(state, body) {
  const { at, stand, crew } = body
  const standId = stand ?? state.venue.stand?.id
  const booking = state.bookings.find(item => item.stand === standId &&
    item.crew === crew && item.status === 'active')
  if (!booking) fail(404, 'no-booking', '没有找到该班组的有效占用')
  // 实体标记随“已发出但未归还/未处置”的单子在现场（issued 表示已领未签或待签收）
  const heldSheets = state.sheets.filter(sheet => sheet.crew === crew &&
    sheet.stand === standId && sheet.status !== 'superseded')
  const outstanding = heldSheets.some(sheet =>
    ['issued', 'signed', 'disputed'].includes(sheet.status))
  if (outstanding) {
    fail(409, 'markers-out', '实体标记尚未随放样单归还，不能释放台架')
  }
  booking.status = 'released'
  booking.until = at
  state.ledger.push({ at, event: 'stand-released', stand: standId, crew })
  return booking
}
