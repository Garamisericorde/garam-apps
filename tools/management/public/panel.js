const byId = (id) => document.getElementById(id)
const names = {
  'g-snap': 'G-Snap', 'g-recorder': 'G-Recorder', 'g-note': 'G-Note', 'g-vector': 'G-Vector',
  'g-dpi': 'G-DPI', 'g-presets': 'G-Presets', 'g-dpi-android': 'G-DPI Android',
}
const date = (time) => time ? new Date(time).toLocaleString() : 'Never'
const desktopMode = new URLSearchParams(location.search).get('desktop') === '1'
let token = ''
let devices = []
let lastInventory = null
let refreshSequence = 0

async function api(path, method = 'GET', input) {
  const response = await fetch('/api/admin/' + path, {
    method,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: input === undefined ? undefined : JSON.stringify(input),
  })
  const payload = await response.json()
  if (!response.ok) throw new Error(payload.error)
  return payload
}

function showError(error) {
  byId('error').hidden = !error
  byId('error').textContent = error?.message || ''
}

function element(tag, value, className) {
  const node = document.createElement(tag)
  node.textContent = value
  if (className) node.className = className
  return node
}

function button(title, action) {
  const node = element('button', title)
  node.addEventListener('click', async () => {
    node.disabled = true
    try { showError(); await action() } catch (error) { showError(error) } finally { node.disabled = false }
  })
  return node
}

function renderInventory() {
  const query = byId('filter').value.trim().toLowerCase()
  const visible = devices.filter((device) => [device.name, device.hostname, device.os, device.arch, ...device.mac,
    ...device.installations.map((item) => names[item.app])].join(' ').toLowerCase().includes(query))
  byId('summary').textContent = `${devices.length} registered devices · ${devices.filter((device) => device.online).length} online`
  byId('empty').hidden = visible.length !== 0
  byId('empty').textContent = query ? 'No matching devices.' : 'No registered devices.'
  byId('devices').replaceChildren(...visible.map((device) => {
    const tableRow = document.createElement('tr')
    tableRow.className = 'device-row'
    const cell = element('td', '')
    const link = element('a', device.name, 'device-link')
    link.href = '#device/' + device.id
    cell.append(link)
    if (device.hostname && device.name !== device.hostname) cell.append(element('small', device.hostname))
    const appNames = [...new Set(device.installations.map((item) => names[item.app]))]
    tableRow.addEventListener('click', (event) => {
      if (!event.target.closest('a')) location.hash = link.hash
    })
    tableRow.append(cell, element('td', appNames.join(', ')), element('td', device.os || '—'),
      element('td', device.online ? 'Online' : 'Offline', device.online ? 'online' : ''),
      element('td', date(device.lastSeen)))
    return tableRow
  }))
}

function renderDevice(device) {
  byId('device-title').textContent = device.name
  byId('device-status').textContent = `${device.online ? 'Online' : 'Offline'} · Last contact ${date(device.lastSeen)}`
  const facts = {
    'Device name': device.hostname || 'Unavailable',
    'Operating system': device.os || 'Unavailable',
    Architecture: device.arch || 'Unavailable',
    'MAC addresses': device.mac.join(', ') || 'Unavailable',
  }
  byId('device-facts').replaceChildren(...Object.entries(facts).map(([label, value]) => {
    const field = document.createElement('div')
    field.append(element('dt', label), element('dd', value))
    return field
  }))
  byId('device-apps').replaceChildren(...device.installations.map((row) => {
    const tableRow = document.createElement('tr')
    const app = element('td', '')
    app.append(element('strong', names[row.app]), element('small', row.version ? 'v' + row.version : '—'))
    const state = element('td', row.online ? 'Online' : 'Offline', row.online ? 'online' : '')
    const controls = element('td', '')
    const status = row.applied ? 'Enabled' : 'Disabled'
    controls.append(element('small', row.enabled !== row.applied ? status + ' · change pending' : status, row.enabled !== row.applied ? 'pending' : ''))
    controls.append(button(row.enabled ? 'Disable' : 'Enable', async () => {
      await api('installations/' + row.id, 'PATCH', { enabled: !row.enabled })
      await refresh()
    }), button('Logs', () => openLogs(device, row)))
    tableRow.append(app, state, element('td', date(row.seen)), controls)
    return tableRow
  }))
}

function render() {
  if (!token) return
  const selectedId = location.hash.match(/^#device\/([0-9a-f-]{36})$/)?.[1]
  const device = devices.find((item) => item.id === selectedId || item.installations.some((row) => row.id === selectedId))
  byId('device-detail').hidden = !device
  byId('inventory').hidden = Boolean(device)
  if (device) renderDevice(device)
  else renderInventory()
}

async function refresh() {
  if (!token) return
  const session = token
  const sequence = ++refreshSequence
  const nextDevices = await api('devices')
  if (token !== session || refreshSequence !== sequence) return
  const snapshot = JSON.stringify(nextDevices)
  if (snapshot === lastInventory) return
  lastInventory = snapshot
  devices = nextDevices
  render()
}

async function openLogs(device, row) {
  const logs = await api('installations/' + row.id + '/events')
  byId('details-title').textContent = device.name + ' · ' + names[row.app]
  byId('details-info').textContent = logs.length ? '' : 'No diagnostics received.'
  byId('logs').replaceChildren(...logs.map((item) => element('li', date(item.time) + ' · ' + item.name.replaceAll('-', ' '))))
  byId('details').showModal()
}

byId('sign-in').addEventListener('submit', async (event) => {
  event.preventDefault()
  token = byId('token').value.trim()
  try {
    await refresh()
    byId('token').value = ''
    byId('sign-in').hidden = true
    byId('sign-out').hidden = false
    showError()
  } catch (error) { token = ''; showError(error) }
})
byId('sign-out').onclick = () => {
  token = ''
  devices = []
  lastInventory = null
  byId('devices').replaceChildren()
  byId('logs').replaceChildren()
  byId('details-info').textContent = ''
  byId('sign-in').hidden = false
  byId('inventory').hidden = true
  byId('device-detail').hidden = true
  byId('sign-out').hidden = true
  byId('enrollment').hidden = true
  byId('code').value = ''
  showError()
}
byId('enroll').onclick = async () => {
  try {
    byId('code').value = (await api('enrollment', 'POST')).code
    byId('enrollment').hidden = false
  } catch (error) { showError(error) }
}
byId('copy').onclick = async () => {
  try { await navigator.clipboard.writeText(byId('code').value) }
  catch { byId('code').select() }
}
byId('close').onclick = () => byId('details').close()
byId('filter').oninput = renderInventory
function refreshVisible() { if (token) refresh().catch(showError) }
window.addEventListener('hashchange', () => { render(); window.scrollTo(0, 0) })
window.addEventListener('focus', refreshVisible)
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshVisible() })
setInterval(refreshVisible, 15_000)

if (desktopMode) {
  token = 'desktop-session'
  refresh().then(() => {
    byId('sign-in').hidden = true
  }).catch(() => { token = '' })
}
