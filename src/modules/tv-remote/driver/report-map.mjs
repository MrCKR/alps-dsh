/** Offline only: count Input fields in a supplier's raw HID Report Map (2A4B).
 * No device access. This is a length check, not a descriptor validity checker. */
import { pathToFileURL } from 'node:url'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'

export function measuredReportMap() {
  const fixture = JSON.parse(readFileSync(new URL('./011b-report-map.json', import.meta.url), 'utf8'))
  const hex = fixture.hex.join(' ')
  const data = Buffer.from(hex.replace(/\s/g, ''), 'hex')
  if (data.length !== fixture.bytes || createHash('sha256').update(data).digest('hex') !== fixture.sha256) {
    throw new Error('Measured Report Map length or checksum mismatch')
  }
  const refs = fixture.reportReferences.filter(r => r.value === '02 01')
  if (refs.length !== 1 || refs[0].declaration !== '002A' || refs[0].descriptor !== '002D') {
    throw new Error('Missing or ambiguous Report 2 input reference')
  }
  return { fixture, hex }
}

// HID fields are grouped by (ID, type), not just ID. For example, 01 01
// and 01 02 label different characteristics even though both use ID 1.
function reportGroups(hex) {
  if (typeof hex !== 'string' || hex.length > 4096 ||
      !/^[\da-f]{2}(?:[\s:-]*[\da-f]{2})*$/i.test(hex.trim())) {
    throw new Error('Expected hexadecimal byte pairs, without a log header or 0x prefixes')
  }
  const bytes = Buffer.from(hex.replace(/[\s:-]/g, ''), 'hex')
  if (bytes.length > 512) throw new Error('Expected one Report Map, not a packet log')
  const stack = [], groups = new Map()
  let state = { id: 0, size: 0, count: 0, page: 0 }, depth = 0
  const error = (offset, reason) => { throw new Error(`Offset ${offset}: ${reason}`) }
  for (let i = 0; i < bytes.length;) {
    const offset = i, prefix = bytes[i++]
    if (prefix === 0xfe) error(offset, 'unsupported long item')
    const length = [0, 1, 2, 4][prefix & 3]
    if (i + length > bytes.length) error(offset, 'truncated item')
    const value = length ? bytes.readUIntLE(i, length) : 0
    i += length
    const type = (prefix >> 2) & 3, tag = prefix >> 4
    if (type === 3) error(offset, 'reserved item type')
    if (type === 2) continue // Local usages do not change field widths.
    if (type === 1) {
      switch (tag) {
        case 0: state.page = value; break
        case 7: state.size = value; break
        case 8:
          if (length !== 1 || !value) error(offset, 'invalid report ID')
          state.id = value
          break
        case 9: state.count = value; break
        case 10:
          if (length) error(offset, 'invalid PUSH')
          stack.push({ ...state })
          break
        case 11:
          if (length || !stack.length) error(offset, 'invalid POP')
          state = stack.pop()
          break
        default: if (tag > 11) error(offset, 'unknown global item')
      }
      continue
    }
    if (tag === 10) {
      if (length !== 1) error(offset, 'invalid Collection')
      depth++
    } else if (tag === 12) {
      if (length || !depth) error(offset, 'invalid End Collection')
      depth--
    } else if (tag === 8 || tag === 9 || tag === 11) {
      if (!depth || !length || !state.size || !state.count) error(offset, 'incomplete report field')
      const kind = tag === 8 ? 1 : tag === 9 ? 2 : 3
      const key = `${state.id}:${kind}`
      const group = groups.get(key) ?? { id: state.id, kind, bits: 0, fields: [] }
      const width = state.size * state.count
      if (!Number.isSafeInteger(width) || width + group.bits > 65528) error(offset, 'excessive report size')
      group.fields.push({ offset, bit: group.bits, size: state.size, count: state.count, page: state.page,
        constant: !!(value & 1), variable: !!(value & 2), nullState: !!(value & 0x40) })
      group.bits += width // Include constant padding, round only after the final field.
      groups.set(key, group)
    } else error(offset, 'unknown main item')
  }
  if (depth || stack.length) error(bytes.length, 'unbalanced collection or global state')
  return groups
}

export function auditReferences(hex, references) {
  if (!Array.isArray(references) || references.length > 768) throw new Error('Invalid report references')
  const map = reportGroups(hex)
  const refs = new Map(), handles = new Set()
  for (const ref of references) {
    if (!/^[\da-f]{2} 0[123]$/i.test(ref?.value) || !/^[\da-f]{4}$/i.test(ref?.descriptor) ||
        !/^[\da-f]{4}$/i.test(ref?.declaration)) throw new Error('Invalid report reference')
    const descriptor = ref.descriptor.toUpperCase(), declaration = ref.declaration.toUpperCase()
    if (declaration === '0000' || declaration >= descriptor || handles.has(descriptor) || handles.has(declaration)) {
      throw new Error('Invalid or duplicate report handle')
    }
    handles.add(declaration); handles.add(descriptor)
    const [id, kind] = ref.value.split(' ').map(x => Number.parseInt(x, 16))
    const key = `${id}:${kind}`
    if (!refs.has(key)) refs.set(key, [])
    refs.get(key).push(descriptor)
  }
  const rows = []
  for (const key of new Set([...map.keys(), ...refs.keys()])) {
    const report = map.get(key), descriptors = refs.get(key) ?? []
    const [id, kind] = key.split(':').map(Number)
    const reference = [id, kind].map(x => x.toString(16).padStart(2, '0').toUpperCase()).join(' ')
    const status = !report ? 'no-map-field' : !descriptors.length ? 'no-reference' : descriptors.length > 1 ? 'ambiguous' : 'matched'
    rows.push({ reference, type: ['','Input','Output','Feature'][kind], descriptors,
      payloadBytes: report ? Math.ceil(report.bits / 8) : null, status })
  }
  return rows.sort((a,b) => a.reference.localeCompare(b.reference))
}

export function report2Layout(hex) {
  const report = reportGroups(hex).get('2:1')
  if (!report) throw new Error('No Input Report 2 found')
  const { bits, fields } = report
  const payloadBytes = Math.ceil(bits / 8)
  return { reportId: 2, inputBits: bits, payloadBytes, bytesWithId: payloadBytes + 1,
    differenceFromObservedTwoBytes: payloadBytes - 2, fields }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3) throw new Error('Usage: node report-map.mjs --measured | --references | "<complete 2A4B hex>"')
    if (process.argv[2] === '--references') {
      const { fixture, hex } = measuredReportMap()
      console.log(JSON.stringify(auditReferences(hex, fixture.reportReferences), null, 2))
    } else {
      const hex = process.argv[2] === '--measured' ? measuredReportMap().hex : process.argv[2]
      console.log(JSON.stringify(report2Layout(hex), null, 2))
    }
  } catch (err) {
    console.error(err.message)
    process.exitCode = 1
  }
}
