import { fileURLToPath } from 'node:url'
import { EventStore } from './store.js'
import { createApp } from './server.js'

const samplePath = fileURLToPath(new URL('../samples/records.json', import.meta.url))
const livePath = process.env.LIVE_EVENTS_PATH ?? fileURLToPath(new URL('../data/live-events.json', import.meta.url))

const store = new EventStore(samplePath, livePath)
await store.load()

// 演练时钟默认推进到资料中最晚的接收时刻之后，保证迟到回执参与重放。
const latestReceived = Math.max(0, ...store.snapshot().school_messages.map(item => item.received))
const clock = () => latestReceived + 1

const port = Number(process.env.PORT ?? 3000)
const server = createApp(store, clock)
server.listen(port, () => {
  process.stdout.write(`分流入学服务已启动：http://localhost:${port}（当前重放时刻 t=${clock()}）\n`)
})
