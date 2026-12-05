import { readFile, writeFile, mkdir, rename } from 'node:fs/promises'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'

/**
 * 现场服务的单一状态库。所有写操作经 mutate 串行执行，并整体落盘成
 * JSON 快照；设备台架进程只是寄存器，真正的业务账本在这里。
 */
export class Store {
  #path
  #state
  #writing = null

  constructor(path, venue, devices) {
    this.#path = path
    this.#state = Store.seed(venue, devices)
  }

  static seed(venue, devices) {
    const now = 0
    // 场地资料里同一控制点可能列出多个版本：全部预登记，新版本坐标可后补。
    const controls = []
    for (const [id, x, y, version] of venue.controls) {
      const known = controls.find(control => control.id === id && control.version === version)
      if (known) continue
      const prior = venue.controls.find(row => row[0] === id && row[3] === version - 1)
      controls.push({
        id,
        version,
        x,
        y,
        registeredAt: now,
        movedFrom: prior ? version - 1 : null,
      })
    }
    const stand = venue.stand
    return {
      venue,
      devices: devices.map(device => ({ ...device })),
      counters: { fragment: 0, roll: 0, sheet: 0, request: 0, booking: 0, control: 0 },
      controls,
      // key: device/boot/sequence（备用网关重连来的同序号片段只能是同一份观测）
      observations: new Map(),
      // key: device/boot/sequence
      fragments: new Map(),
      stationCalibrations: new Map(),
      tapes: [],
      rolls: [],
      requests: [],
      bookings: [{
        id: 'booking-seed-1',
        stand: stand.id,
        crew: stand.holder,
        from: 0,
        until: 120,
        purpose: '既有放样标记 west-crew',
        status: 'active',
        standSetupAt: null,
        movedAt: null,
      }],
      // 西廊既有裂纹放样：实体标记已被 west-crew 领走、尚未归还
      sheets: [{
        id: 'sheet-seed-1',
        surveyId: 'existing-stake',
        crew: stand.holder,
        stand: stand.id,
        bays: ['W1'],
        issuedAt: 0,
        status: 'signed',
        versions: [{ version: 1, at: 0, bays: ['W1'], basis: ['W1'] }],
        signedAt: 1,
        returnedAt: null,
        history: [{ at: 0, event: 'issued', bays: ['W1'] },
          { at: 1, event: 'signed', crew: stand.holder }],
      }],
      ledger: [],
    }
  }

  static async load(path, venue, devices) {
    let raw
    try {
      raw = await readFile(path, 'utf8')
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      return new Store(path, venue, devices)
    }
    const store = new Store(path, venue, devices)
    const data = JSON.parse(raw)
    for (const key of ['observations', 'fragments', 'stationCalibrations']) {
      data[key] = new Map(Object.entries(data[key] ?? {}))
    }
    store.#state = { ...store.#state, ...data, venue, devices }
    return store
  }

  get state() {
    return this.#state
  }

  nextId(kind, prefix) {
    const n = ++this.#state.counters[kind]
    return `${prefix}-${String(n).padStart(4, '0')}`
  }

  newUuid() {
    return randomUUID()
  }

  mutate(fn) {
    const result = Promise.resolve().then(() => fn(this.#state))
    // 无论业务成功与否都落盘；失败时把原错误继续抛给调用方，不能逃逸成进程错误
    this.#writing = result
      .then(value => this.#persist().then(() => value),
        async error => {
          await this.#persist()
          throw error
        })
    return this.#writing
  }

  async #persist() {
    await mkdir(dirname(this.#path), { recursive: true })
    const tmp = `${this.#path}.${process.pid}.tmp`
    const data = structuredClone(this.#state)
    for (const key of ['observations', 'fragments', 'stationCalibrations']) {
      data[key] = Object.fromEntries(this.#state[key])
    }
    await writeFile(tmp, JSON.stringify(data, null, 2))
    await rename(tmp, this.#path)
  }

  async idle() {
    await this.#writing
  }
}
