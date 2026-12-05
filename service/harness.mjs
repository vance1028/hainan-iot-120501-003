import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'

/** 测试/演示用：把四个设备台架各起一个进程，回传实际端口。 */
export async function spawnDevices(ids, site = 'data/venue.json') {
  const endpoints = {}
  const children = []
  for (const id of ids) {
    const child = spawn(process.execPath, ['bench/device.mjs', id, '0', site], {
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    children.push(child)
    const lines = createInterface({ input: child.stdout })
    const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(3000) })
    const status = JSON.parse(line)
    endpoints[status.device] = status.port
    lines.close()
  }
  const stop = async () => {
    for (const child of children) {
      if (child.exitCode === null) {
        const exited = once(child, 'exit')
        child.kill()
        await exited
      }
    }
  }
  return { endpoints, children, stop }
}
