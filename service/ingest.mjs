import { fail } from './errors.mjs'

export const ackKey = (row) => `${row.device}/${row.boot}/${row.sequence}`

export function parseSweep(values) {
  const [station, fragmentNo, startAngle, endAngle, localBay, maxDeviationMm] = values
  return { kind: 'sweep', station: `S${station}`, fragmentNo, startAngle, endAngle,
    localBay, maxDeviationMm }
}

export function parsePoints(values, venue) {
  const [station, fragmentNo, anchor, x, y, z, bayNo] = values
  // 第七个字段是梁跨号（序号从 1 起）：按场地梁跨表解析为梁位名
  const bayNames = venue ? Object.keys(venue.bays) : []
  const globalBay = bayNames[bayNo - 1] ?? `B${bayNo}`
  return { kind: 'points', station: `S${station}`, fragmentNo, anchor,
    coordinate: { x, y, z }, globalBay, adjacentTo: null }
}

export function parseTape(values) {
  const [controlA, controlB, measuredMm, errorMm, version] = values
  return { controlA, controlB, measuredMm, errorMm, version }
}

function validateRow(row, devices) {
  const device = devices.find(candidate => candidate.id === row.device)
  if (!device) fail(400, 'unknown-device', `场地设备表没有 ${row.device}`)
  if (!Number.isInteger(row.boot) || row.boot < 1) fail(400, 'bad-boot', '重启号非法')
  if (!Number.isInteger(row.sequence) || row.sequence < 1) fail(400, 'bad-sequence', '序号非法')
  if (!Array.isArray(row.values) || row.values.length !== device.width) {
    fail(400, 'bad-width', `来件宽度必须为 ${device.width}`, { device: device.id })
  }
  if (row.values.some(value => !Number.isInteger(value))) {
    fail(400, 'bad-values', '台架只收整数字段')
  }
  if (!Number.isFinite(row.reference) || !Number.isFinite(row.arrival) ||
      row.arrival < row.reference) {
    fail(400, 'bad-time', '到达时刻不得早于参考时刻')
  }
  return device
}

function pinStation(state, station, anchor, coordinate, at) {
  const pins = state.stationCalibrations
  const current = pins.get(station)
  const latest = (id) => state.controls
    .filter(control => control.id === id)
    .reduce((a, b) => (!a || b.version > a.version ? b : a), null)
  const control = latest(anchor)
  if (!control) fail(409, 'unregistered-control', `控制点 ${anchor} 尚未登记，无法钉站位`)
  if (!current) {
    pins.set(station, {
      station, pinnedVersion: control.version, anchors: [{
        anchor, version: control.version, coordinate, pinnedAt: at,
      }],
      recalibrations: [],
    })
    return { pinned: true, moved: false }
  }
  const known = current.anchors.some(item => item.anchor === anchor)
  if (control.version !== current.pinnedVersion) {
    fail(409, 'stale-calibration',
      `站位 ${station} 钉在控制点 v${current.pinnedVersion}，${anchor} 已改到 v${control.version}；先办重校`,
      { station, pinnedVersion: current.pinnedVersion, offeredVersion: control.version })
  }
  if (!known) current.anchors.push({ anchor, version: control.version, coordinate, pinnedAt: at })
  return { pinned: !known, moved: false }
}

/**
 * 收一份设备来件。重复来件（含备用网关积压补交）按 device/boot/sequence
 * 识别：值一致则保留原覆盖并标记 duplicate，值不一致直接拒绝，绝不静默换面。
 */
export function ingestObservation(state, row) {
  const device = validateRow(row, state.devices)
  const key = ackKey(row)
  const existing = state.observations.get(key)
  if (existing) {
    const same = JSON.stringify(existing.values) === JSON.stringify(row.values)
    if (!same) {
      fail(409, 'conflicting-redelivery',
        `同一序号 ${key} 出现不同观测，原覆盖的面必须保留，请换片段号补交`)
    }
    state.ledger.push({ at: row.arrival, event: 'duplicate-accepted', key,
      gateway: row.gateway ?? 'primary', keptFrom: existing.gateway })
    return { duplicate: true, key, fragmentId: existing.fragmentId ?? null }
  }

  const stored = { ...row, device: device.id, gateway: row.gateway ?? 'primary',
    receivedAt: row.arrival }
  state.observations.set(key, stored)

  let result = { duplicate: false, key }
  if (device.channel === 'sweep') {
    const parsed = parseSweep(row.values)
    const fragment = {
      id: `${device.id}-frag-${parsed.fragmentNo}`,
      key,
      device: device.id,
      station: parsed.station,
      fragmentNo: parsed.fragmentNo,
      kind: 'sweep',
      angles: [parsed.startAngle, parsed.endAngle],
      localBay: parsed.localBay,
      maxDeviationMm: parsed.maxDeviationMm,
      status: 'pending',
      rollId: row.rollId ?? null,
      reference: row.reference,
      arrival: row.arrival,
      covers: [],
    }
    state.fragments.set(key, fragment)
    stored.fragmentId = fragment.id
    result.fragmentId = fragment.id
    attachToOpenRoll(state, fragment, row.arrival)
  } else if (device.channel === 'points') {
    const parsed = parsePoints(row.values, state.venue)
    const pin = pinStation(state, parsed.station, parsed.anchor, parsed.coordinate, row.arrival)
    const fragment = {
      id: `${device.id}-frag-${parsed.fragmentNo}`,
      key,
      device: device.id,
      station: parsed.station,
      fragmentNo: parsed.fragmentNo,
      kind: 'points',
      anchor: parsed.anchor,
      coordinate: parsed.coordinate,
      globalBayHint: parsed.globalBay,
      adjacentTo: row.adjacentTo ?? null,
      status: 'pending',
      rollId: row.rollId ?? null,
      reference: row.reference,
      arrival: row.arrival,
      covers: [parsed.globalBay],
    }
    state.fragments.set(key, fragment)
    stored.fragmentId = fragment.id
    result.fragmentId = fragment.id
    result.pin = pin
    attachToOpenRoll(state, fragment, row.arrival)
  } else if (device.channel === 'tape') {
    const tape = parseTape(row.values)
    state.tapes.push({ ...tape, key, at: row.arrival, reference: row.reference })
    registerControlVersion(state, tape, row.arrival)
    result.tape = tape
  }
  state.ledger.push({ at: row.arrival, event: 'ingested', key, channel: device.channel })
  return result
}

/** 测绳记录携带版本号：出现新版本坐标即登记，但老站位仍钉在旧版，不自动迁移。 */
function registerControlVersion(state, tape, at) {
  for (const id of [tape.controlA, tape.controlB]) {
    const known = state.controls.some(control => control.id === id && control.version === tape.version)
    if (known) continue
    const prior = state.controls
      .filter(control => control.id === id)
      .reduce((a, b) => (!a || b.version > a.version ? b : a), null)
    state.controls.push({
      id,
      version: tape.version,
      x: null,
      y: null,
      registeredAt: at,
      movedFrom: prior ? prior.version : null,
      note: '坐标由控制点重测补录接口登记，测绳只给出版本与边长',
    })
  }
}

export function recordControlCoordinate(state, body) {
  const { id, version, x, y, at } = body
  const existing = state.controls.find(c => c.id === id && c.version === version)
  if (existing && existing.x !== null) {
    fail(409, 'control-version-exists', `控制点 ${id} v${version} 已有坐标，不能静默改写`)
  }
  if (existing) Object.assign(existing, { x, y })
  else {
    const prior = state.controls.filter(c => c.id === id).reduce((a, b) =>
      (!a || b.version > a.version ? b : a), null)
    state.controls.push({ id, version, x, y, registeredAt: at, movedFrom: prior?.version ?? null })
  }
  state.ledger.push({ at, event: 'control-coordinate', id, version })
  return state.controls.filter(c => c.id === id)
}

export function recalibrateStation(state, body) {
  const { station, anchor, at } = body
  const current = state.stationCalibrations.get(station)
  if (!current) fail(404, 'unknown-station', `站位 ${station} 还没有任何锚点，首测即自动钉版`)
  const latest = state.controls
    .filter(control => control.id === anchor)
    .reduce((a, b) => (!a || b.version > a.version ? b : a), null)
  if (!latest || latest.x === null) {
    fail(409, 'unregistered-control', `控制点 ${anchor} 的新版本坐标尚未补录`)
  }
  const oldVersion = current.pinnedVersion
  current.recalibrations.push({ fromVersion: oldVersion, toVersion: latest.version, at, anchor })
  current.pinnedVersion = latest.version
  current.anchors = [{ anchor, version: latest.version,
    coordinate: null, pinnedAt: at, note: '重校后待新扫描点补坐标' }]
  state.ledger.push({ at, event: 'recalibration', station, from: oldVersion, to: latest.version })
  return current
}

function attachToOpenRoll(state, fragment, at) {
  const roll = state.rolls.find(candidate => candidate.status === 'open')
  if (roll) {
    fragment.rollId = roll.id
    roll.fragmentKeys.push(fragment.key)
    roll.events.push({ at, key: fragment.key, event: 'attached' })
  }
}

/** 开卷：收卷之前分片都只能是 pending，施工侧看不到任何“已到机器”的确认。 */
export function openRoll(state, body) {
  const existing = state.rolls.find(roll => roll.status === 'open')
  if (existing) fail(409, 'roll-open', `卷 ${existing.id} 尚未收卷`)
  const roll = {
    id: `roll-${++state.counters.roll}`,
    openedAt: body.at,
    closedAt: null,
    status: 'open',
    fragmentKeys: [],
    events: [{ at: body.at, event: 'opened' }],
  }
  state.rolls.push(roll)
  return roll
}

export function closeRoll(state, body) {
  const roll = state.rolls.find(candidate => candidate.id === body.rollId && candidate.status === 'open')
  if (!roll) fail(404, 'roll-not-open', '没有这卷可收')
  roll.closedAt = body.at
  roll.status = 'confirmed'
  for (const key of roll.fragmentKeys) {
    const fragment = state.fragments.get(key)
    if (fragment) fragment.status = 'confirmed'
  }
  roll.events.push({ at: body.at, event: 'closed', count: roll.fragmentKeys.length })
  state.ledger.push({ at: body.at, event: 'roll-confirmed', rollId: roll.id,
    count: roll.fragmentKeys.length })
  return roll
}

export function listFragments(state) {
  return [...state.fragments.values()]
    .map(fragment => ({ ...fragment }))
    .sort((a, b) => a.fragmentNo - b.fragmentNo || a.arrival - b.arrival)
}
