const macKey = (value) => value.toLowerCase().replaceAll('-', ':')
const byName = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })

function groupInstallations(rows) {
  const groups = []
  const computers = new Map()
  for (const row of rows) {
    const mac = JSON.parse(row.mac || '[]').map(macKey)
    const installation = { ...row, mac }
    if (row.app === 'g-dpi-android' || !row.device) {
      groups.push([installation])
      continue
    }
    const hostname = row.device.trim().toLowerCase()
    const list = computers.get(hostname) || []
    list.push(installation)
    computers.set(hostname, list)
  }
  for (const installations of computers.values()) {
    const withAddresses = installations.filter((item) => item.mac.length)
    const withoutAddresses = installations.filter((item) => !item.mac.length)
    const hosts = []
    for (const item of withAddresses) {
      const overlaps = hosts.filter((host) => host.some((existing) => existing.mac.some((mac) => item.mac.includes(mac))))
      const host = [item, ...overlaps.flat()]
      for (const match of overlaps) hosts.splice(hosts.indexOf(match), 1)
      hosts.push(host)
    }
    if (hosts.length === 1) hosts[0].push(...withoutAddresses)
    else if (hosts.length === 0) hosts.push(withoutAddresses)
    else hosts.push(...withoutAddresses.map((item) => [item]))
    groups.push(...hosts)
  }
  return groups
}

export function buildDeviceInventory(rows, now = Date.now()) {
  const result = groupInstallations(rows).map((group) => {
    const registered = [...group].sort((a, b) => a.sequence - b.sequence)
    const active = [...registered].sort((a, b) => b.seen - a.seen)
    const latest = active[0]
    return {
      id: registered[0].id,
      name: latest.label || latest.device || 'Awaiting first contact',
      hostname: latest.device,
      os: active.find((row) => row.os)?.os || '',
      arch: active.find((row) => row.arch)?.arch || '',
      mac: [...new Set(active.flatMap((row) => row.mac))].sort(),
      lastSeen: latest.seen,
      online: active.some((row) => row.seen > now - 180_000),
      installations: registered.map(({ sequence, ...row }) => ({
        ...row,
        online: row.seen > now - 180_000,
      })).sort((a, b) => byName(a.app, b.app)),
    }
  })
  return result.sort((a, b) => byName(a.name, b.name) || byName(a.id, b.id))
}
