// 只追加的事件存储：演练资料从 samples/records.json 载入，运行期新增事件
// 落到独立文件，原始合成资料永不被改写。查询时按 t 过滤事件，支持重放。
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'

const TABLES = [
  'children', 'school_slots', 'preferences', 'permissions',
  'school_messages', 'guardian_attempts', 'offers'
]

export class EventStore {
  constructor (samplePath, livePath) {
    this.samplePath = samplePath
    this.livePath = livePath
    this.sample = null
    this.live = {}
    this.sequence = 0
  }

  async load () {
    this.sample = JSON.parse(await readFile(this.samplePath, 'utf8'))
    try {
      this.live = JSON.parse(await readFile(this.livePath, 'utf8'))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      this.live = {}
    }
    for (const table of TABLES) {
      this.live[table] ??= []
    }
  }

  #all (table) {
    return [...(this.sample[table] ?? []), ...(this.live[table] ?? [])]
  }

  /** 截至 at 时刻（含）可见的快照；不传 at 取全部。 */
  snapshot (at) {
    const records = {}
    for (const table of TABLES) {
      const rows = this.#all(table)
      records[table] = at === undefined
        ? rows
        : rows.filter(row => (row.at ?? row.submittedAt ?? row.received ?? 0) <= at)
    }
    return records
  }

  #nextId (table) {
    const prefix = {
      preferences: 'LP', permissions: 'LA', school_messages: 'LF',
      guardian_attempts: 'LG', offers: 'LO'
    }[table] ?? 'LX'
    this.sequence += 1
    return `${prefix}${this.sequence}`
  }

  async append (table, event) {
    if (!TABLES.includes(table) || table === 'children' || table === 'school_slots') {
      throw Object.assign(new Error('该表不接受运行期写入'), { code: 'TABLE_READ_ONLY', status: 400 })
    }
    const row = { id: this.#nextId(table), ...event }
    this.live[table].push(row)
    await mkdir(dirname(this.livePath), { recursive: true })
    await writeFile(this.livePath, JSON.stringify(this.live, null, 2) + '\n')
    return row
  }
}
