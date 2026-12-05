import { createSocket } from 'node:dgram'

/**
 * 与 bench/device.mjs 台架通信：旧扫描头是 ASCII UDP，其余是 HTTP。
 * 这里只负责把来件真正送到设备并拿回寄存器应答；业务记账由 ingest 负责。
 */
export function udpFrame(port, frame) {
  const operations = ['read', 'observe', 'write', 'reboot']
  const payload = [operations.indexOf(frame.operation) + 1, frame.id, frame.tick ?? 0,
    ...(frame.values ?? [])].join(',')
  return new Promise((resolve, reject) => {
    const socket = createSocket('udp4')
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      socket.close()
      reject(new Error('udp 台架应答超时'))
    }, 2000)
    socket.once('error', error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.close()
      reject(error)
    })
    socket.once('message', packet => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const [ok, id, boot, sequence, tick, ...values] =
        packet.toString().trim().split(',').map(Number)
      socket.close()
      resolve({ ok: Boolean(ok), id, boot, sequence, tick, values })
    })
    socket.send(payload, port, '127.0.0.1')
  })
}

export async function httpFrame(port, frame) {
  const response = await fetch('http://127.0.0.1:' + port + '/frame', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(frame),
    signal: AbortSignal.timeout(2000),
  })
  if (!response.ok) throw new Error(`http 台架应答 ${response.status}`)
  return response.json()
}

export function sendFrame(device, port, frame) {
  return device.wire === 'udp' ? udpFrame(port, frame) : httpFrame(port, frame)
}
