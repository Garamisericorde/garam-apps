import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { buildDeviceInventory } from './device-inventory.mjs'

const admin = process.env.GARAM_ADMIN_TOKEN
if (!admin || admin.length < 32) throw new Error('Set GARAM_ADMIN_TOKEN to a random token of at least 32 characters.')
const data = resolve(process.env.GARAM_MANAGEMENT_DATA || 'tools/management/private')
const setupEnrollmentFlag = resolve(data, 'allow-setup-enrollment')
const setupEnrollmentMode = 'garam-setup-public-enrollment-v1'.padEnd(43, '_')
let setupRateWindow = 0
let setupRegistrations = 0
mkdirSync(data, { recursive: true, mode: 0o700 })
const db = new DatabaseSync(resolve(data, 'management.sqlite'))
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS enrollment (hash TEXT PRIMARY KEY, expires INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS installation (
    id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, app TEXT NOT NULL, label TEXT NOT NULL,
    device TEXT NOT NULL, os TEXT NOT NULL, arch TEXT NOT NULL, mac TEXT NOT NULL,
    version TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, applied INTEGER NOT NULL DEFAULT 1,
    seen INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS event (
    id INTEGER PRIMARY KEY, installation TEXT NOT NULL REFERENCES installation(id),
    time INTEGER NOT NULL, name TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS installation_events ON event(installation, id DESC);
`)

const apps = new Set(['g-snap', 'g-recorder', 'g-note', 'g-vector', 'g-dpi', 'g-presets', 'g-dpi-android'])
const events = new Set([
  'started', 'enabled', 'disabled', 'update-ready', 'update-failed', 'update-installing',
  'process-error', 'service-running', 'service-stopped', 'service-error',
  'waiting-for-discord', 'waiting-for-android', 'enrolled', 'policy-enabled', 'policy-disabled',
])
const assets = new Map([
  ['/', ['index.html', 'text/html']], ['/panel.js', ['panel.js', 'text/javascript']],
  ['/panel.css', ['panel.css', 'text/css']],
].map(([url, [file, type]]) => [url, [readFileSync(new URL(`./public/${file}`, import.meta.url)), type]]))
assets.set('/theme.css', [Buffer.concat(['tokens.css', 'accent-violet.css'].map((file) =>
  readFileSync(new URL(`../../packages/theme/src/${file}`, import.meta.url)))), 'text/css'])

const hash = (value) => createHash('sha256').update(value).digest('hex')
const adminHash = Buffer.from(hash(admin), 'hex')
const tokenValid = (value) => /^[A-Za-z0-9_-]{43}$/.test(value)
const bearer = (req) => (req.headers.authorization || '').match(/^Bearer ([^\s]+)$/)?.[1] || ''
const string = (value, n) => typeof value === 'string' ? value.trim().slice(0, n) : ''
const json = (res, code, value) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(value))
}
const online = (seen) => Date.now() - seen < 180_000

async function body(req) {
  if (!req.headers['content-type']?.startsWith('application/json')) throw new Error('Expected JSON')
  const chunks = []
  let length = 0
  for await (const chunk of req) {
    length += chunk.length
    if (length > 8192) throw new Error('Request too large')
    chunks.push(chunk)
  }
  const parsed = JSON.parse(Buffer.concat(chunks).toString())
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Expected an object')
  return parsed
}

function record(id, name) {
  db.prepare('INSERT INTO event(installation,time,name) VALUES(?,?,?)').run(id, Date.now(), name)
  db.prepare('DELETE FROM event WHERE installation = ? AND id < COALESCE((SELECT id FROM event WHERE installation = ? ORDER BY id DESC LIMIT 1 OFFSET 79), 0)').run(id, id)
}

const server = createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
  const path = req.url?.split('?')[0]
  const token = bearer(req)
  const asset = assets.get(path)
  if (req.method === 'GET' && asset) {
    res.writeHead(200, { 'Content-Type': asset[1] + '; charset=utf-8' })
    return res.end(asset[0])
  }
  if (path?.startsWith('/api/admin/') && !timingSafeEqual(Buffer.from(hash(token), 'hex'), adminHash)) {
    return json(res, 401, { error: 'Invalid admin token' })
  }

  try {
    if (req.method === 'POST' && path === '/api/admin/enrollment') {
      const code = randomBytes(32).toString('base64url')
      const expires = Date.now() + 30 * 60_000
      db.prepare('DELETE FROM enrollment WHERE expires < ?').run(Date.now())
      db.prepare('INSERT INTO enrollment VALUES(?,?)').run(hash(code), expires)
      return json(res, 201, { code, expires })
    }
    if (req.method === 'POST' && path === '/api/enroll') {
      if (!tokenValid(token)) return json(res, 401, { error: 'Invalid enrollment code' })
      const input = await body(req)
      if (!apps.has(input.app) || !tokenValid(input.token)) return json(res, 400, { error: 'Invalid installation' })
      const key = hash(input.token)
      const current = db.prepare('SELECT app FROM installation WHERE token = ?').get(key)
      if (current?.app === input.app) return json(res, 200, { enrolled: true })
      const now = Date.now()
      const fromSetup = token === setupEnrollmentMode && input.app !== 'g-dpi-android' && existsSync(setupEnrollmentFlag)
      if (fromSetup) {
        if (now >= setupRateWindow) {
          setupRateWindow = now + 60 * 60_000
          setupRegistrations = 0
        }
        if (setupRegistrations >= 120) return json(res, 429, { error: 'Setup enrollment rate limit reached' })
      } else {
        const enrollment = db.prepare('SELECT expires FROM enrollment WHERE hash = ?').get(hash(token))
        if (!enrollment || enrollment.expires < now) return json(res, 401, { error: 'Enrollment code expired' })
      }
      if (db.prepare('SELECT count(*) AS total FROM installation').get().total >= 1000) {
        return json(res, 409, { error: 'Installation limit reached' })
      }
      const id = randomUUID()
      db.prepare('INSERT INTO installation(id,token,app,label,device,os,arch,mac,version,seen) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(id, key, input.app, string(input.label, 120), '', '', '', '', '', 0)
      record(id, 'enrolled')
      if (fromSetup) setupRegistrations++
      return json(res, 201, { enrolled: true })
    }
    if (req.method === 'POST' && path === '/api/heartbeat') {
      const entry = tokenValid(token) && db.prepare('SELECT id,enabled FROM installation WHERE token = ?').get(hash(token))
      if (!entry) return json(res, 401, { error: 'Unknown installation' })
      const input = await body(req)
      if (typeof input.enabled !== 'boolean') return json(res, 400, { error: 'Missing applied state' })
      const mac = Array.isArray(input.mac) ? input.mac.slice(0, 12).filter((m) => typeof m === 'string' && /^[\da-f]{2}([:-][\da-f]{2}){5}$/i.test(m)) : []
      db.prepare('UPDATE installation SET device=?,os=?,arch=?,mac=?,version=?,applied=?,seen=? WHERE id=?')
        .run(string(input.device, 120), string(input.os, 120), string(input.arch, 32), JSON.stringify(mac),
          string(input.version, 32), Number(input.enabled), Date.now(), entry.id)
      if (Array.isArray(input.events)) {
        const allowed = input.events.slice(0, 12).filter((name) => events.has(name) && !name.startsWith('policy-') && name !== 'enrolled')
        for (const name of new Set(allowed)) record(entry.id, name)
      }
      const policy = db.prepare('SELECT enabled FROM installation WHERE id = ?').get(entry.id)
      return json(res, 200, { enabled: Boolean(policy.enabled) })
    }
    if (req.method === 'GET' && path === '/api/admin/installations') {
      const rows = db.prepare('SELECT id,app,label,device,os,arch,mac,version,enabled,applied,seen FROM installation ORDER BY label COLLATE NOCASE, device COLLATE NOCASE, app').all()
      return json(res, 200, rows.map((row) => ({ ...row, mac: JSON.parse(row.mac || '[]'), online: online(row.seen) })))
    }
    if (req.method === 'GET' && path === '/api/admin/devices') {
      const rows = db.prepare('SELECT rowid AS sequence,id,app,label,device,os,arch,mac,version,enabled,applied,seen FROM installation').all()
      return json(res, 200, buildDeviceInventory(rows))
    }
    const match = path?.match(/^\/api\/admin\/installations\/([0-9a-f-]{36})(\/events)?$/)
    if (match) {
      const [, id, logs] = match
      if (!db.prepare('SELECT id FROM installation WHERE id = ?').get(id)) return json(res, 404, { error: 'Unknown installation' })
      if (req.method === 'GET' && logs) {
        return json(res, 200, db.prepare('SELECT time,name FROM event WHERE installation = ? ORDER BY id DESC LIMIT 80').all(id))
      }
      if (req.method === 'PATCH' && !logs) {
        const { enabled } = await body(req)
        if (typeof enabled !== 'boolean') return json(res, 400, { error: 'Expected a boolean' })
        db.prepare('UPDATE installation SET enabled=? WHERE id=?').run(Number(enabled), id)
        record(id, enabled ? 'policy-enabled' : 'policy-disabled')
        return json(res, 200, { enabled })
      }
    }
    return json(res, 404, { error: 'Unknown route' })
  } catch {
    if (!res.headersSent && !res.destroyed) json(res, 400, { error: 'Could not process the request' })
  }
})

server.requestTimeout = 15_000
server.listen(Number(process.env.GARAM_MANAGEMENT_PORT || 8787), process.env.GARAM_MANAGEMENT_HOST || '127.0.0.1', () => {
  console.log(`Garam Device Management is listening on port ${server.address().port}.`)
})
