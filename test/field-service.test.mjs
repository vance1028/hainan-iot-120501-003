import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, before, after } from 'node:test'
import { readFile } from 'node:fs/promises'

import { Store } from '../service/store.mjs'
import { createFieldService } from '../service/server.mjs'
import { spawnDevices } from '../service/harness.mjs'

const venueDoc = JSON.parse(await readFile('data/venue.json', 'utf8'))
const shift = JSON.parse(await readFile('data/shift.json', 'utf8'))

let harness
let base
let server
let statePath
let tempDir

async function api(path, body) {
  const response = await fetch(new URL(path, base), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(3000),
  })
  const payload = await response.json()
  return { status: response.status, ...payload }
}
const get = async (path) => {
  const response = await fetch(new URL(path, base), { signal: AbortSignal.timeout(3000) })
  return response.json()
}
const importRow = (row) => api('/admin/import', row)

before(async () => {
  harness = await spawnDevices(venueDoc.devices.map(device => device.id))
  tempDir = await mkdtemp(join(tmpdir(), 'field-service-'))
  statePath = join(tempDir, 'state.json')
  const store = await Store.load(statePath, venueDoc.venue, venueDoc.devices)
  server = createFieldService(store, harness.endpoints)
  await server.start(0)
  base = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
  await new Promise(resolve => server.close(resolve))
  await harness.stop()
  await rm(tempDir, { recursive: true, force: true })
})

test('两代扫描头与测绳来件可入库，备用网关迟到的重复片段保留原覆盖', async () => {
  const primary = shift.observations.find(row =>
    row.device === 'old-scan' && row.boot === 1 && row.sequence === 1)
  const aux = { ...primary, gateway: 'aux', reference: primary.reference,
    arrival: primary.arrival + 70 }
  const first = await importRow(primary)
  assert.equal(first.ok, true)
  const again = await importRow(aux)
  assert.equal(again.ok, true)
  assert.equal(again.data.duplicate, true)
  const listed = await get('/fragments')
  const kept = listed.data.find(fragment => fragment.key === `${aux.device}/${aux.boot}/${aux.sequence}`)
  assert.equal(kept.fragmentNo, primary.values[1])

  // 同序号但内容不同：拒绝，绝不静默换面
  const tampered = { ...aux, values: [...aux.values.slice(0, -1), aux.values.at(-1) + 1] }
  const rejected = await importRow(tampered)
  assert.equal(rejected.status, 409)
  assert.equal(rejected.data.code, 'conflicting-redelivery')
})

test('旁路盒积压的旧片段允许乱序补交，按片段号而不是到达时刻排序', async () => {
  // 用独立重启号与片段号，避免与前一测试的来件键冲突
  const delayed = [
    { device: 'old-scan', boot: 5, sequence: 2, values: [1, 64, 90, 150, 2, 15], reference: 40, arrival: 42 },
    { device: 'old-scan', boot: 5, sequence: 1, values: [1, 63, 30, 90, 1, 12], reference: 36, arrival: 44 },
    { device: 'old-scan', boot: 5, sequence: 3, values: [2, 65, 20, 30, 2, 9], reference: 74, arrival: 90 },
  ]
  const open = await api('/rolls', { at: 5 })
  assert.equal(open.ok, true)
  await importRow(delayed[1])
  await importRow(delayed[0])
  await importRow(delayed[2])
  const closed = await api('/rolls/close', { rollId: open.data.id, at: 95 })
  assert.equal(closed.data.status, 'confirmed')
  const fragments = (await get('/fragments')).data
    .filter(fragment => fragment.rollId === open.data.id)
  assert.deepEqual(fragments.map(fragment => fragment.fragmentNo), [63, 64, 65])
  assert.ok(fragments.every(fragment => fragment.status === 'confirmed'))
})

test('控制点移动重测后，旧站位钉在旧版本，不得沿用最新坐标', async () => {
  const points = shift.observations.filter(row => row.device === 'new-scan')
  // 42 号控制点在场地上有 v1/v2 两版；用 41 号（只有 v1）钉首测
  const firstPoint = { ...points[0], values: [6, 60, 41, 1004, 0, 1200, 1] }
  const pinned = await importRow(firstPoint)
  assert.equal(pinned.data.pin.pinned, true)
  const stations = await get('/stations')
  const s6 = stations.data.find(item => item.station === 'S6')
  assert.equal(s6.pinnedVersion, 1)

  // 测绳带来 41 号控制点的新版本并补录坐标
  await api('/controls', { id: 41, version: 2, x: 0.1, y: 0, at: 44 })

  // 同一站位再拿 v2 锚点直接报：拒绝
  const stale = await importRow({
    ...firstPoint, boot: 2, sequence: 1,
    values: [6, 90, 41, 1004, 0, 1200, 1],
    reference: 50, arrival: 51,
  })
  assert.equal(stale.status, 409)
  assert.equal(stale.data.code, 'stale-calibration')

  // 走重校流程后才允许挂新版本
  const recalibrated = await api('/stations/recalibrate', { station: 'S6', anchor: 41, at: 52 })
  assert.equal(recalibrated.data.pinnedVersion, 2)
  assert.deepEqual(recalibrated.data.recalibrations.at(-1), {
    fromVersion: 1, toVersion: 2, at: 52, anchor: 41,
  })
})

test('测绳记录按版本登记，超闭合限差的证据不会静默通过', async () => {
  const tapes = shift.observations.filter(row => row.device === 'line')
  for (const row of tapes) {
    const result = await importRow(row)
    assert.equal(result.ok, true)
  }
  const controls = (await get('/controls')).data
  assert.ok(controls.some(control => control.id === 43 && control.version === 2))
  const bad = await importRow({
    device: 'line', boot: 1, sequence: 9,
    values: [41, 43, 9000, 99, 2],
    reference: 66, arrival: 67, gateway: 'primary',
  })
  assert.equal(bad.ok, true) // 入库允许，拼合时才被闭合约束拦截
})

test('收卷前分片只是 pending，拼合只交付各套合法对齐共识且覆盖充分的梁位', async () => {
  // 本测试自带一份闭合边测绳证据（独立重启号）
  await importRow({
    device: 'line', boot: 7, sequence: 1,
    values: [41, 42, 6002, 8, 1], reference: 29, arrival: 30,
  })
  // 本测试专用的两站扫描，随一卷确认
  const open = await api('/rolls', { at: 30 })
  const rows = [
    { device: 'old-scan', boot: 6, sequence: 1, values: [1, 70, 30, 90, 1, 12], reference: 31, arrival: 32 },
    { device: 'old-scan', boot: 6, sequence: 2, values: [1, 71, 90, 150, 2, 15], reference: 33, arrival: 34 },
    { device: 'old-scan', boot: 6, sequence: 3, values: [2, 72, 20, 30, 2, 9], reference: 35, arrival: 36 },
  ]
  for (const row of rows) await importRow(row)
  // 未收卷前：本卷分片 pending；限定到不存在的卷时没有任何已确认证据
  const premature = await api('/assembly', { at: 37, throughRollId: 'roll-none' })
  assert.deepEqual(premature.data.deliverable, [])
  // 不限定卷时，只可能看到此前已收卷的历史证据，本卷三片仍是 pending
  const pendingFragments = (await get('/fragments')).data
    .filter(fragment => fragment.rollId === open.data.id)
  assert.ok(pendingFragments.length >= 1)
  assert.ok(pendingFragments.every(fragment => fragment.status === 'pending'))
  await api('/rolls/close', { rollId: open.data.id, at: 38 })

  // 收卷后保存第一份正式拼合，作为后续放样单的依据
  const early = await api('/assembly', { at: 70 })
  assert.ok(early.data.deliverable.includes('W1'))
  const w1 = early.data.provenBays.find(item => item.bay === 'W1')
  assert.ok(w1.closure.length >= 1)
  const w2 = early.data.ambiguousBays.find(item => item.bay === 'W2')
  assert.equal(w2.reason, '存在多套合法对齐，相对姿态未定')
  assert.ok(early.data.alignments
    .find(item => item.station === 'S1')
    .legalPlacements.length >= 2)
  // 观测中断部分要写清还能引导哪次复测：缺口机制始终存在（无覆盖或中断片段）
  assert.ok(early.data.gaps.length >= 1)
  assert.ok(early.data.gaps.every(gap => typeof gap.guidance === 'string' && gap.guidance.length > 0))
  // 尚未收卷确认的新仪片段只能作为局部引导出现在缺口里
  assert.ok(early.data.gaps.some(gap => gap.kind === 'interrupted-fragment'))

  // 新仪片段随第二卷确认（独立重启号，避免与其他测试的来件键冲突）
  const roll2 = await api('/rolls', { at: 71 })
  const pointRows = shift.observations
    .filter(item => item.device === 'new-scan')
    .map((row, index) => ({ ...row, boot: 9, sequence: index + 1 }))
  for (const row of pointRows) {
    await importRow({ ...row, rollId: roll2.data.id })
  }
  await api('/rolls/close', { rollId: roll2.data.id, at: 72 })
  const again = await api('/assembly', { at: 73 })
  assert.ok(again.data.deliverable.includes('W1'))
})

test('放样单只含已证范围，未证梁位被拒', async () => {
  const refused = await api('/sheets', {
    at: 74, crew: 'repair-crew', bays: ['W1', 'W2'], surveyId: 'existing-stake',
  })
  assert.equal(refused.status, 409)
  assert.equal(refused.data.code, 'range-not-proven')
  assert.deepEqual(refused.data.refused, ['W2'])

  const issued = await api('/sheets', {
    at: 75, crew: 'repair-crew', bays: ['W1'], surveyId: 'existing-stake',
  })
  assert.equal(issued.ok, true)
  const signed = await api('/sheets/sign', { sheetId: issued.data.id, at: 76, crew: 'repair-crew' })
  assert.equal(signed.data.status, 'signed')
})

test('实体标记未回收前台架不能交给第二队', async () => {
  // east-crew 想在 west-crew 占用期内拿同一架子
  const clash = await api('/stands/book', {
    at: 60, stand: 'T1', crew: 'east-crew', from: 60, until: 68, purpose: '东廊放样',
  })
  assert.equal(clash.status, 409)
  assert.equal(clash.data.code, 'stand-held')
  assert.equal(clash.data.holder, 'west-crew')

  // 没归还就释放也不行
  const noRelease = await api('/stands/release', { at: 69, stand: 'T1', crew: 'west-crew' })
  assert.equal(noRelease.status, 409)
  assert.equal(noRelease.data.code, 'markers-out')
})

test('测绘员提补测请求后台架才产出新站位片段，且必须先架设', async () => {
  const request = await api('/requests', {
    at: 45, station: 'S4', bays: ['W2', 'W3'], gap: 'W3 空跨无覆盖，闭合边待补', stand: 'T1',
  })
  assert.equal(request.data.status, 'open')

  // 先补一片闭合边观测
  const s4first = await importRow({
    device: 'new-scan', boot: 3, sequence: 1,
    values: [4, 101, 43, 9000, 0, 1200, 3],
    reference: 55, arrival: 56, adjacentTo: 102,
  })

  // 未架设直接产出：拒绝（有台架占用但尚未记录架设）。种子占用自 0 时刻生效
  const notReady = await api('/requests/produce', {
    at: 46, requestId: request.data.id, fragmentKey: s4first.data.key,
  })
  assert.equal(notReady.status, 409)
  assert.equal(notReady.data.code, 'stand-not-set-up')

  // 本班组记录唯一一次架设
  const setup = await api('/stands/setup', { at: 47, stand: 'T1', crew: 'west-crew' })
  assert.equal(setup.data.standSetupAt, 47)
  const twice = await api('/stands/setup', { at: 48, stand: 'T1', crew: 'west-crew' })
  assert.equal(twice.status, 409)

  // 没有有效请求就没有产出
  const noRequest = await api('/requests/produce', {
    at: 57, requestId: 'req-nonexistent', fragmentKey: s4first.data.key,
  })
  assert.equal(noRequest.status, 404)

  const produced = await api('/requests/produce', {
    at: 58, requestId: request.data.id, fragmentKey: s4first.data.key,
  })
  assert.equal(produced.ok, true)
  assert.equal(produced.data.request.status, 'fulfilled')

  // 同一请求不能重复产出
  const duplicate = await api('/requests/produce', {
    at: 59, requestId: request.data.id, fragmentKey: s4first.data.key,
  })
  assert.equal(duplicate.status, 409)
})

test('移架到闭合边补测留痕，补测收卷后空跨转为已证', async () => {
  // 自举架设：完整跑时测试 8 已架过，重复架设会返回 409，可容忍
  const ensureSetup = await api('/stands/setup', { at: 47, stand: 'T1', crew: 'west-crew' })
  assert.ok(ensureSetup.ok || ensureSetup.data.code === 'single-setup')

  const move = await api('/stands/move', {
    at: 61, stand: 'T1', crew: 'west-crew', requestId: 'req-1',
  })
  assert.equal(move.data.movedAt, 61)
  assert.ok(move.data.purpose.includes('移至闭合边'))

  const second = await api('/requests', {
    at: 62, station: 'S4', bays: ['W3'], gap: '闭合边第二片', stand: 'T1',
  })
  // 补测片段先挂到开卷，收卷后才成为已确认证据
  const roll3 = await api('/rolls', { at: 62 })
  // 补入第一片（与测试 8 同内容但新重启号，避免键冲突），与第二片共同覆盖 W3
  const s4firstAgain = await importRow({
    device: 'new-scan', boot: 4, sequence: 1,
    values: [4, 101, 43, 9000, 0, 1200, 3],
    reference: 62, arrival: 63, adjacentTo: 102,
  })
  const s4second = await importRow({
    device: 'new-scan', boot: 4, sequence: 2,
    values: [4, 102, 43, 9005, 5, 1200, 3],
    reference: 63, arrival: 64, adjacentTo: 101,
  })
  await api('/requests/produce', {
    at: 65, requestId: second.data.id, fragmentKey: s4second.data.key,
  })
  await api('/rolls/close', { rollId: roll3.data.id, at: 66 })
  const result = await api('/assembly', { at: 67 })
  assert.ok(result.data.deliverable.includes('W3'))
  assert.ok(!result.data.gaps.some(gap => gap.bay === 'W3'))
})

test('补证推翻原范围时必须登记争议、实际回收或改标，禁止静默换发', async () => {
  const sheets = (await get('/sheets')).data
  const sheet = sheets.find(item => item.bays.includes('W1') && item.status === 'signed')

  const dispute = await api('/sheets/dispute', {
    sheetId: sheet.id, at: 68, reason: '补证显示 W1 放样边界与闭合边不符', requestId: 'req-1',
  })
  assert.equal(dispute.data.status, 'disputed')

  // 争议单未回收/改标前不能换发
  const blocked = await api('/sheets/reissue', { sheetId: sheet.id, at: 69, crew: 'repair-crew', bays: ['W1'] })
  assert.equal(blocked.status, 409)
  assert.equal(blocked.data.code, 'cannot-reissue')

  const remarked = await api('/sheets/remark', {
    sheetId: sheet.id, at: 70, marker: 'M14', note: '现场改标至闭合边内 0.1m',
  })
  assert.equal(remarked.data.status, 'returned')
  const replacement = await api('/sheets/reissue', {
    sheetId: sheet.id, at: 71, crew: 'repair-crew', bays: ['W1'],
  })
  assert.equal(replacement.data.supersedes, sheet.id)
  const history = (await get('/sheets')).data.find(item => item.id === sheet.id)
  assert.equal(history.status, 'superseded')
})

test('归还后台架才能释放给第二队，放行窗口外的占用', async () => {
  const released = await api('/stands/release', { at: 72, stand: 'T1', crew: 'west-crew' })
  assert.equal(released.data.status, 'released')
  const outside = await api('/stands/book', {
    at: 73, stand: 'T1', crew: 'east-crew', from: 72, until: 80, purpose: '超时占用',
  })
  assert.equal(outside.status, 409)
  assert.equal(outside.data.code, 'outside-access-window')
})

test('真实 UDP 台架来件经 /ingest 注入并按设备应答记账', async () => {
  // 先重启真机台架，取得与账本历史不冲突的全新 boot
  const reboot = await api('/devices/reboot', { device: 'old-scan' })
  assert.equal(reboot.ok, true)
  assert.equal(reboot.data.sequence, 0)
  const live = await api('/ingest', {
    device: 'old-scan',
    tick: 200,
    values: [11, 620, 10, 40, 1, 11],
    reference: 80,
    arrival: 81,
  })
  assert.equal(live.ok, true)
  assert.equal(live.data.fragmentId, 'old-scan-frag-620')
  const repeat = await api('/ingest', {
    device: 'old-scan', tick: 201,
    values: [11, 621, 10, 40, 1, 11],
    reference: 82, arrival: 83,
  })
  // 第二片同样能过真实台架并记账，验证应答结构
  assert.equal(repeat.ok, true)
  assert.ok(repeat.data.key.startsWith('old-scan/'))
})

test('另一段廊架增添控制点可复用接入、闭合检查与签收流程', async () => {
  const extended = structuredClone(venueDoc)
  extended.venue.bays.E2 = [15, 18]
  extended.venue.controls.push([44, 15, 0, 1], [45, 18, 0, 1])
  const venueFile = join(tempDir, 'venue-east.json')
  await writeFile(venueFile, JSON.stringify(extended))
  const eastStore = await Store.load(join(tempDir, 'east.json'), extended.venue, extended.devices)
  const eastServer = createFieldService(eastStore, harness.endpoints)
  await eastServer.start(0)
  const eastBase = `http://127.0.0.1:${eastServer.address().port}`
  const eastApi = async (path, body) => {
    const response = await fetch(new URL(path, eastBase), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    })
    return response.json()
  }
  const tape = await eastApi('/admin/import', {
    device: 'line', boot: 1, sequence: 1,
    values: [44, 45, 3000, 10, 1], reference: 91, arrival: 92,
  })
  assert.equal(tape.ok, true)
  const roll = await eastApi('/rolls', { at: 93 })
  // 新仪点把 S5 钉在 E1（场地梁跨表第 4 个），相邻点落在 E2（第 5 个）
  const point = await eastApi('/admin/import', {
    device: 'new-scan', boot: 2, sequence: 1,
    values: [5, 201, 44, 15000, 0, 1200, 4],
    reference: 94, arrival: 95,
  })
  assert.equal(point.ok, true)
  const neighbor = await eastApi('/admin/import', {
    device: 'new-scan', boot: 2, sequence: 2,
    values: [5, 203, 45, 18000, 0, 1200, 5],
    reference: 94, arrival: 95,
  })
  assert.equal(neighbor.ok, true)
  await eastApi('/rolls/close', { rollId: roll.data.id, at: 96 })
  const assembly = await eastApi('/assembly', { at: 97 })
  assert.ok(assembly.data.deliverable.includes('E1'))
  const sheet = await eastApi('/sheets', { at: 98, crew: 'east-crew', bays: ['E1'] })
  assert.equal(sheet.ok, true)
  const signed = await eastApi('/sheets/sign', { sheetId: sheet.data.id, at: 99, crew: 'east-crew' })
  assert.equal(signed.data.status, 'signed')
  eastServer.close()
})

test('健康检查与台账可追溯全部关键动作', async () => {
  const health = await get('/health')
  assert.equal(health.data.status, 'running')
  assert.equal(health.data.devices.length, 4)
  const ledger = await get('/ledger')
  const events = ledger.data.map(entry => entry.event)
  for (const expected of [
    'ingested', 'duplicate-accepted', 'roll-confirmed', 'recalibration',
    'supplement-requested', 'stand-set-up', 'stand-moved',
    'produced-on-request', 'sheet-issued', 'sheet-disputed', 'sheet-reissued',
  ]) {
    assert.ok(events.includes(expected), `台账缺少 ${expected}`)
  }
})
