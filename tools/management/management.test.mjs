import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const token = () => randomBytes(32).toString('base64url')
const tempPath = () => mkdtemp(join(tmpdir(), 'garam-management-test-'))
async function clean(path) {
  if (!resolve(path).startsWith(resolve(tmpdir(), 'garam-management-test-')) || path.endsWith(sep)) {
    throw new Error('Refusing to remove an unexpected test directory.')
  }
  await rm(path, { recursive: true, force: true })
}

async function startPanel(dataPath, admin) {
  const proc = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], {
    env: { ...process.env, GARAM_MANAGEMENT_DATA: dataPath, GARAM_ADMIN_TOKEN: admin,
      GARAM_MANAGEMENT_HOST: '127.0.0.1', GARAM_MANAGEMENT_PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const port = await new Promise((resolvePort, reject) => {
    proc.once('exit', () => reject(new Error('Panel exited during startup.')))
    proc.on('error', reject)
    proc.stdout.on('data', (chunk) => {
      const match = chunk.toString().match(/port (\d+)/)
      if (match) resolvePort(match[1])
    })
  })
  return {
    origin: 'http://127.0.0.1:' + port,
    async close() {
      const stopped = once(proc, 'exit')
      proc.kill()
      await stopped
    },
  }
}

const powerShell = join(process.env.SystemRoot || 'C:/Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const core = fileURLToPath(new URL('./windows/management-core.ps1', import.meta.url))
function runPowerShell(code, env = {}) {
  const command = Buffer.from(". $env:GARAM_TEST_CORE\n" + code, 'utf16le').toString('base64')
  return execFileSync(powerShell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', command], {
    env: { ...process.env, GARAM_TEST_CORE: core, ...env }, encoding: 'utf8',
  }).trim()
}

test('enrollment, device auth, diagnostics, and pending enable or disable survive restart', async () => {
  const path = await tempPath()
  const admin = token()
  let panel = await startPanel(path, admin)
  async function call(route, credential, method = 'GET', data) {
    const reply = await fetch(panel.origin + '/api/' + route, {
      method, headers: { Authorization: 'Bearer ' + credential, 'Content-Type': 'application/json' },
      body: data && JSON.stringify(data),
    })
    return [reply.status, await reply.json()]
  }
  try {
    assert.equal((await call('admin/installations', token()))[0], 401)
    const [status, { code }] = await call('admin/enrollment', admin, 'POST')
    assert.equal(status, 201)
    const first = token()
    assert.equal((await call('enroll', code, 'POST', { app: 'g-note', token: first, label: 'Studio' }))[0], 201)
    assert.equal((await call('enroll', code, 'POST', { app: 'g-note', token: first, label: 'Studio' }))[0], 200)
    const second = token()
    assert.equal((await call('enroll', code, 'POST', { app: 'g-dpi-android', token: second, label: 'Phone' }))[0], 201)
    const info = { device: 'Studio PC', os: 'Windows 11', arch: 'amd64', version: '1.1.1', enabled: true,
      mac: ['00:22:44:66:88:aa', 'bad'], events: ['started', 'private path', 'policy-disabled'] }
    assert.deepEqual(await call('heartbeat', first, 'POST', info), [200, { enabled: true }])
    const [, rows] = await call('admin/installations', admin)
    const desktop = rows.find((row) => row.app === 'g-note')
    assert.equal(desktop.online, true)
    assert.deepEqual(desktop.mac, ['00:22:44:66:88:aa'])
    assert.equal(rows.find((row) => row.app === 'g-dpi-android').online, false)
    const row = 'admin/installations/' + desktop.id
    assert.equal((await call(row, first, 'PATCH', { enabled: false }))[0], 401)
    assert.deepEqual(await call(row, admin, 'PATCH', { enabled: false }), [200, { enabled: false }])
    assert.deepEqual(await call('heartbeat', first, 'POST', info), [200, { enabled: false }])
    assert.deepEqual(await call('heartbeat', second, 'POST', { ...info, mac: [] }), [200, { enabled: true }])
    const [, pending] = await call('admin/installations', admin)
    assert.equal(pending.find((item) => item.id === desktop.id).applied, 1)
    await panel.close()
    panel = await startPanel(path, admin)
    assert.deepEqual(await call('heartbeat', first, 'POST', { ...info, enabled: false, events: ['disabled'] }), [200, { enabled: false }])
    const [, logs] = await call(row + '/events', admin)
    assert.deepEqual([...new Set(logs.map((event) => event.name))], ['disabled', 'started', 'policy-disabled', 'enrolled'])
    assert.deepEqual(await call(row, admin, 'PATCH', { enabled: true }), [200, { enabled: true }])

    if (process.platform === 'win32') {
      const clientPath = join(path, 'client')
      const fs = await import('node:fs/promises')
      await fs.mkdir(clientPath)
      let windowsCode = code
      for (let attempt = 0; attempt < 40 && !windowsCode.includes('I'); attempt += 1) {
        const [, result] = await call('admin/enrollment', admin, 'POST')
        windowsCode = result.code
      }
      await writeFile(join(clientPath, 'enrollment.json'), JSON.stringify({ server: panel.origin, label: 'Windows agent', code: windowsCode }))
      const result = await new Promise((resolveResult, reject) => {
        const code = "[Threading.Thread]::CurrentThread.CurrentCulture = [Globalization.CultureInfo]::GetCultureInfo('tr-TR')\n. $env:GARAM_TEST_CORE\nSend-ManagementHeartbeat 'g-vector' $env:GARAM_TEST_HOME '0.2.1' $true @('started') | ConvertTo-Json -Compress"
        const child = spawn(powerShell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand',
          Buffer.from(code, 'utf16le').toString('base64')], {
          env: { ...process.env, GARAM_TEST_CORE: core, GARAM_TEST_HOME: clientPath },
          stdio: ['ignore', 'pipe', 'inherit'],
        })
        let output = ''
        child.stdout.on('data', (chunk) => { output += chunk })
        child.on('error', reject)
        child.on('exit', (exit) => exit === 0 ? resolveResult(JSON.parse(output)) : reject(new Error('Windows agent failed.')))
      })
      assert.equal(result.enabled, true)
      assert.equal((await call('admin/installations', admin))[1].find((item) => item.app === 'g-vector').online, true)
    }
  } finally {
    await panel.close()
    await clean(path)
  }
})

test('standard Setup enrollment is enabled by the panel owner and is idempotent', async () => {
  const path = await tempPath()
  const admin = token()
  const panel = await startPanel(path, admin)
  const mode = 'garam-setup-public-enrollment-v1'.padEnd(43, '_')
  const credential = token()
  const post = (route, key, body) => fetch(panel.origin + '/api/' + route, {
    method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  try {
    const device = { app: 'g-snap', token: credential }
    assert.equal((await post('enroll', mode, device)).status, 401)
    await writeFile(join(path, 'allow-setup-enrollment'), '')
    assert.equal((await post('enroll', mode, device)).status, 201)
    assert.equal((await post('enroll', mode, device)).status, 200)
    assert.equal((await post('enroll', mode, { app: 'g-dpi-android', token: token() })).status, 401)
    assert.equal((await post('heartbeat', credential, { enabled: true, device: 'Test PC' })).status, 200)
    const inventory = await fetch(panel.origin + '/api/admin/devices', { headers: { Authorization: 'Bearer ' + admin } })
    const devices = await inventory.json()
    assert.equal(devices.length, 1)
    assert.equal(devices[0].name, 'Test PC')
  } finally {
    await panel.close()
    await clean(path)
  }
})

test('Windows verifier rejects a changed signature, artifact, and catalog URL', { skip: process.platform !== 'win32' }, async () => {
  const path = await tempPath()
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const { n, e } = publicKey.export({ format: 'jwk' })
  const fixture = Buffer.from('package')
  const signed = (url) => {
    const payload = Buffer.from(JSON.stringify({ schemaVersion: 1, apps: [{ id: 'g-note', version: '1.1.9',
      sizeBytes: fixture.length, installer: { fileName: 'G-Note-1.1.9-setup.exe', url,
        sha256: createHash('sha256').update(fixture).digest('hex') } }] }))
    return { payload: payload.toString('base64'), signature: sign('RSA-SHA256', payload, privateKey).toString('base64') }
  }
  try {
    const legitimate = signed('https://github.com/Garamisericorde/garam-apps/releases/download/g-note-v1.1.9/G-Note-1.1.9-setup.exe')
    await writeFile(join(path, 'key.xml'), `<RSAKeyValue><Modulus>${Buffer.from(n, 'base64url').toString('base64')}</Modulus><Exponent>${Buffer.from(e, 'base64url').toString('base64')}</Exponent></RSAKeyValue>`)
    await writeFile(join(path, 'good.json'), JSON.stringify(legitimate))
    await writeFile(join(path, 'bad-url.json'), JSON.stringify(signed('https://example.com/G-Note-1.1.9-setup.exe')))
    await writeFile(join(path, 'bad-signature.json'), JSON.stringify({ ...legitimate, signature: Buffer.alloc(256).toString('base64') }))
    await writeFile(join(path, 'asset.exe'), fixture)
    const output = runPowerShell(`
      $key = Join-Path $env:GARAM_TEST_HOME 'key.xml'
      $signed = Join-Path $env:GARAM_TEST_HOME 'good.json'
      $artifact = Join-Path $env:GARAM_TEST_HOME 'asset.exe'
      $release = Get-VerifiedRelease 'g-note' ([IO.File]::ReadAllText($signed)) $key
      if (-not (Test-StagedArtifact $release $artifact)) { throw 'Valid artifact rejected' }
      [IO.File]::WriteAllText($artifact, 'changed')
      if (Test-StagedArtifact $release $artifact) { throw 'Tampered artifact accepted' }
      foreach ($file in @('bad-url.json','bad-signature.json')) {
        $accepted = $false
        try { $null = Get-VerifiedRelease 'g-note' ([IO.File]::ReadAllText((Join-Path $env:GARAM_TEST_HOME $file))) $key; $accepted = $true } catch {}
        if ($accepted) { throw "$file was accepted" }
      }
      Write-Output 'verified'
    `, { GARAM_TEST_HOME: path })
    assert.equal(output, 'verified')
  } finally { await clean(path) }
})
