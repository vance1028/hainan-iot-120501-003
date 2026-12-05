import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Store } from './store.mjs'
import { createFieldService } from './server.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const resolvePath = (path) => resolve(process.cwd(), path)

/**
 * 现场服务入口。
 *   node service/serve.mjs 7400 data/runtime/state.json [endpoints.json]
 * endpoints.json 形如 {"old-scan":7410,"new-scan":7411,"line":7412,"stake":7413}，
 * 由现场先按 README 启动各设备台架后填入；未接线的设备 /ingest 会回 503，
 * /admin/import 仍可交班导入。
 */
const [portArg = '7400', statePath = 'data/runtime/state.json', endpointsPath] = process.argv.slice(2)
const venueDoc = JSON.parse(await readFile(resolve(root, 'data/venue.json'), 'utf8'))
const endpoints = endpointsPath
  ? JSON.parse(await readFile(resolvePath(endpointsPath), 'utf8'))
  : {}
const store = await Store.load(resolvePath(statePath), venueDoc.venue, venueDoc.devices)
const server = createFieldService(store, endpoints)
await server.start(Number(portArg))
console.log(JSON.stringify({
  service: 'field-service',
  port: server.address().port,
  state: statePath,
  endpoints,
}))

const shutdown = async () => {
  await store.idle()
  server.close(() => process.exit(0))
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
