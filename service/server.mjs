import { createServer } from 'node:http'
import { DomainError } from './errors.mjs'
import { Store } from './store.mjs'
import { sendFrame } from './protocol.mjs'
import {
  ingestObservation, openRoll, closeRoll, listFragments,
  recordControlCoordinate, recalibrateStation, ackKey,
} from './ingest.mjs'
import { assemble, saveAssembly } from './assembly.mjs'
import {
  requestSupplement, bookStand, moveStand, markSetup,
  produceForRequest, releaseStand,
} from './stand.mjs'
import {
  issueSheet, signSheet, returnSheet, disputeSheet, remarkSheet,
  reissueSheet, reviewSheets,
} from './sheets.mjs'

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

const readBody = async (req) => {
  let raw = ''
  for await (const chunk of req) {
    raw += chunk
    if (raw.length > 1_000_000) {
      const error = new DomainError(413, 'body-too-large', '请求体超过 1MB')
      throw error
    }
  }
  if (!raw) return {}
  try {
    return JSON.parse(raw)
  } catch {
    throw new DomainError(400, 'bad-json', '请求体不是合法 JSON')
  }
}

export function createFieldService(store, endpoints = {}) {
  const call = (handler) => async (req, res, params) => {
    try {
      const body = req.method === 'GET' ? {} : await readBody(req)
      const result = await store.mutate(state => handler(state, { ...params, ...body }))
      json(res, 200, { ok: true, data: result })
    } catch (error) {
      if (error instanceof DomainError) {
        const data = { code: error.code, message: error.message }
        for (const [key, value] of Object.entries(error)) {
          if (!['status', 'code', 'message'].includes(key)) data[key] = value
        }
        json(res, error.status, { ok: false, data })
      } else {
        json(res, 500, { ok: false, data: { code: 'internal', message: error.message } })
      }
    }
  }

  /** 真机来件：先把观测注入对应设备台架，拿到寄存器应答再记账。 */
  const liveIngest = async (state, body) => {
    const device = state.devices.find(candidate => candidate.id === body.device)
    if (!device) throw new DomainError(400, 'unknown-device', `场地设备表没有 ${body.device}`)
    const port = endpoints[device.id]
    if (!port) throw new DomainError(503, 'device-offline', `设备 ${body.device} 未接线`)
    const frame = {
      id: body.frameId ?? 1,
      operation: 'observe',
      tick: body.tick ?? 0,
      values: body.values,
    }
    const ack = await sendFrame(device, port, frame)
    if (!ack.ok) throw new DomainError(502, 'device-rejected', '设备台架拒绝了该观测')
    const row = {
      device: device.id,
      boot: ack.boot,
      sequence: ack.sequence,
      tick: ack.tick,
      values: ack.values,
      reference: body.reference,
      arrival: body.arrival,
      gateway: body.gateway ?? 'primary',
      adjacentTo: body.adjacentTo,
      rollId: body.rollId,
    }
    return ingestObservation(state, row)
  }

  const routes = [
    ['POST', /^\/admin\/import$/, call((state, body) => ingestObservation(state, body))],
    ['POST', /^\/ingest$/, call(liveIngest)],
    ['POST', /^\/devices\/reboot$/, call(async (state, body) => {
      const device = state.devices.find(candidate => candidate.id === body.device)
      if (!device) throw new DomainError(400, 'unknown-device', `场地设备表没有 ${body.device}`)
      const port = endpoints[device.id]
      if (!port) throw new DomainError(503, 'device-offline', `设备 ${body.device} 未接线`)
      const ack = await sendFrame(device, port, {
        id: body.frameId ?? 1, operation: 'reboot', tick: 0, values: [],
      })
      return { device: device.id, boot: ack.boot, sequence: ack.sequence }
    })],
    ['GET', /^\/fragments$/, call(state => listFragments(state))],
    ['GET', /^\/observations$/, call(state => [...state.observations.values()])],

    ['POST', /^\/rolls$/, call((state, body) => openRoll(state, body))],
    ['POST', /^\/rolls\/close$/, call((state, body) => closeRoll(state, body))],
    ['GET', /^\/rolls$/, call(state => state.rolls)],

    ['POST', /^\/controls$/, call((state, body) => recordControlCoordinate(state, body))],
    ['GET', /^\/controls$/, call(state => state.controls)],
    ['POST', /^\/stations\/recalibrate$/, call((state, body) => recalibrateStation(state, body))],
    ['GET', /^\/stations$/, call(state => [...state.stationCalibrations.values()])],

    ['POST', /^\/assembly$/, call((state, body) =>
      saveAssembly(state, assemble(state, {
        at: body.at, rollId: body.rollId, throughRollId: body.throughRollId,
      })))],
    ['GET', /^\/assembly\/latest$/, call(state => state.assemblies?.at(-1) ?? null)],

    ['POST', /^\/requests$/, call((state, body) => requestSupplement(state, body))],
    ['GET', /^\/requests$/, call(state => state.requests)],
    ['POST', /^\/requests\/produce$/, call((state, body) => produceForRequest(state, body))],

    ['POST', /^\/stands\/book$/, call((state, body) => bookStand(state, body))],
    ['POST', /^\/stands\/setup$/, call((state, body) => markSetup(state, body))],
    ['POST', /^\/stands\/move$/, call((state, body) => moveStand(state, body))],
    ['POST', /^\/stands\/release$/, call((state, body) => releaseStand(state, body))],
    ['GET', /^\/stands$/, call(state => state.bookings)],

    ['POST', /^\/sheets$/, call((state, body) => issueSheet(state, body))],
    ['GET', /^\/sheets$/, call((state, query) => reviewSheets(state, query))],
    ['POST', /^\/sheets\/sign$/, call((state, body) => signSheet(state, body))],
    ['POST', /^\/sheets\/return$/, call((state, body) => returnSheet(state, body))],
    ['POST', /^\/sheets\/dispute$/, call((state, body) => disputeSheet(state, body))],
    ['POST', /^\/sheets\/remark$/, call((state, body) => remarkSheet(state, body))],
    ['POST', /^\/sheets\/reissue$/, call((state, body) => reissueSheet(state, body))],

    ['GET', /^\/ledger$/, call(state => state.ledger)],
    ['GET', /^\/health$/, call(state => ({
      status: 'running',
      devices: state.devices.map(device => ({
        id: device.id,
        wired: Boolean(endpoints[device.id]),
        port: endpoints[device.id] ?? null,
      })),
      fragments: state.fragments.size,
      sheets: state.sheets.length,
    }))],
  ]

  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://field.local')
    const match = routes.find(([method, pattern]) =>
      method === req.method && pattern.test(url.pathname))
    if (!match) {
      json(res, 404, { ok: false, code: 'not-found', message: `${req.method} ${url.pathname}` })
      return
    }
    const query = Object.fromEntries(url.searchParams)
    match[2](req, res, query)
  })

  server.start = (port = 0, host = '127.0.0.1') => new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => resolve(server))
  })
  return server
}

export { Store, ackKey }
