/**
 * Pure guarded TOON 4.4 projection adapter for C5.
 *
 * Uses the official pinned `@toon-format/toon` encoder/decoder (4.4 nested
 * field groups). This module is offline benchmark/helper code only: it never
 * runs in the production request path and never parses model output as an
 * editor command.
 *
 * `projectInspection(kind, canonical, originalModelText, options)` accepts one
 * validated host inspection result copy plus the exact original model text.
 * It allows only summary group rows, selected part fields and selected face
 * fields. Face `baseColor` arrays of exactly four integral bytes are mapped
 * to `{r,g,b,a}` only at that known row location and inverted there on decode.
 *
 * Every replacement is strict-decoded with the official decoder, inverted
 * and compared structurally to the original value. The label line, at least
 * four rows and a savings floor of max(64 UTF-8 bytes, 10% of the original
 * model text) are included in the guard. Any failure, ambiguity, unsupported
 * shape or insufficient saving returns `keep`; the caller emits the original
 * text byte-for-byte.
 */

import { encode as officialEncode, decode as officialDecode } from '@toon-format/toon'
import { performance } from 'node:perf_hooks'

export const TOON_ADAPTER_VERSION = 'toon-adapter-c5-v1'
export const TOON_SPEC_VERSION = '4.4'
export const TOON_CODEC_PACKAGE = '@toon-format/toon'
export const TOON_CODEC_VERSION = '4.4.0'

export const TOON_LABEL = 'TOON 4.4'
export const TOON_COLOR_LABEL =
  'TOON 4.4 (baseColor fields r,g,b,a in RGBA order)'

export const TOON_MIN_ROWS = 4
export const TOON_MIN_SAVED_BYTES = 64
export const TOON_MIN_SAVED_RATIO = 0.1

/** Contract limit enforced by the inspection helper (128 KiB). */
export const TOON_MAX_CANONICAL_BYTES = 128 * 1024
export const TOON_MAX_ORIGINAL_BYTES = 1024 * 1024
export const TOON_MAX_DURATION_MS = 2000

export const SUMMARY_GROUP_COLUMNS = Object.freeze([
  'groupId',
  'parentGroupId',
  'partCount',
  'groupCount',
  'faceCount',
  'paintableFaceCount',
])

export const PART_ALLOWED_COLUMNS = Object.freeze([
  'id',
  'name',
  'parentGroupId',
  'position',
  'rotation',
  'scale',
  'pivot',
  'bounds',
])

export const FACE_ALLOWED_COLUMNS = Object.freeze([
  'id',
  'partId',
  'baseColor',
  'textureId',
  'paintable',
  'materialId',
])

export const TOON_KEEP_REASONS = Object.freeze([
  'unsupported-kind',
  'invalid-input',
  'unsupported-shape',
  'unsupported-columns',
  'invalid-row',
  'invalid-number',
  'invalid-base-color',
  'non-uniform-rows',
  'too-few-rows',
  'input-too-large',
  'encode-failed',
  'decode-failed',
  'roundtrip-mismatch',
  'inverse-mismatch',
  'insufficient-savings',
  'time-limit',
  'unexpected-error',
])

const COLOR_COMPONENTS = ['r', 'g', 'b', 'a']

function keep(reason) {
  return { action: 'keep', reason }
}

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key)
}

function sameKeyOrder(left, right) {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

function sameKeySet(left, right) {
  if (left.length !== right.length) return false
  const set = new Set(left)
  for (const key of right) {
    if (!set.has(key)) return false
  }
  return true
}

function isNonNegativeSafeInteger(value) {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    Number.isSafeInteger(value) &&
    value >= 0
  )
}

function isValidFiniteNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return false
  if (Number.isInteger(value) && !Number.isSafeInteger(value)) return false
  return true
}

function isValidByte(value) {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 255
  )
}

/**
 * Structural equality including exact object key order and absence. Numbers
 * compare with Object.is so -0 and rounded values are not silently changed.
 */
export function structuralEqual(left, right) {
  if (typeof left === 'number' || typeof right === 'number') {
    return (
      typeof left === 'number' &&
      typeof right === 'number' &&
      Number.isFinite(left) &&
      Number.isFinite(right) &&
      Object.is(left, right)
    )
  }
  if (left === right) return true
  if (typeof left !== typeof right) return false
  if (left === null || right === null) return left === right
  if (typeof left === 'string' || typeof left === 'boolean') {
    return left === right
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false
    if (left.length !== right.length) return false
    for (let index = 0; index < left.length; index += 1) {
      if (!structuralEqual(left[index], right[index])) return false
    }
    return true
  }
  if (typeof left === 'object') {
    if (!isPlainObject(left) || !isPlainObject(right)) return false
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    if (!sameKeyOrder(leftKeys, rightKeys)) return false
    for (const key of leftKeys) {
      if (!hasOwn(right, key)) return false
      if (!structuralEqual(left[key], right[key])) return false
    }
    return true
  }
  return false
}

function isVec3(value) {
  if (!isPlainObject(value)) return false
  const keys = Object.keys(value)
  if (keys.length !== 3) return false
  for (const axis of ['x', 'y', 'z']) {
    if (!hasOwn(value, axis) || !isValidFiniteNumber(value[axis])) return false
  }
  return true
}

function isQuaternion(value) {
  if (!isPlainObject(value)) return false
  const keys = Object.keys(value)
  if (keys.length !== 4) return false
  for (const axis of ['x', 'y', 'z', 'w']) {
    if (!hasOwn(value, axis) || !isValidFiniteNumber(value[axis])) return false
  }
  return true
}

function isBounds(value) {
  if (!isPlainObject(value)) return false
  const keys = Object.keys(value)
  if (keys.length !== 2) return false
  if (!hasOwn(value, 'min') || !hasOwn(value, 'max')) return false
  return isVec3(value.min) && isVec3(value.max)
}

function validateCursor(cursor) {
  if (cursor === null) return true
  if (!isPlainObject(cursor)) return false
  const keys = Object.keys(cursor)
  if (!sameKeySet(keys, ['revision', 'offset'])) return false
  return (
    isNonNegativeSafeInteger(cursor.revision) &&
    isNonNegativeSafeInteger(cursor.offset)
  )
}

function validateSelection(selection) {
  if (!isPlainObject(selection)) return false
  const keys = Object.keys(selection)
  if (
    !sameKeySet(keys, ['partCount', 'groupCount', 'faceCount'])
  ) {
    return false
  }
  return (
    isNonNegativeSafeInteger(selection.partCount) &&
    isNonNegativeSafeInteger(selection.groupCount) &&
    isNonNegativeSafeInteger(selection.faceCount)
  )
}

function validateTotals(totals) {
  if (!isPlainObject(totals)) return false
  const keys = Object.keys(totals)
  if (
    !sameKeySet(keys, [
      'partCount',
      'groupCount',
      'faceCount',
      'paintableFaceCount',
      'clipCount',
      'materialCount',
    ])
  ) {
    return false
  }
  return Object.values(totals).every(isNonNegativeSafeInteger)
}

function validateScope(scope) {
  if (!isPlainObject(scope)) return false
  const keys = Object.keys(scope)
  if (!sameKeySet(keys, ['groupId', 'partId', 'includeDescendants'])) {
    return false
  }
  if (scope.includeDescendants !== true && scope.includeDescendants !== false) {
    return false
  }
  const groupOk = scope.groupId === null || typeof scope.groupId === 'string'
  const partOk = scope.partId === null || typeof scope.partId === 'string'
  if (!groupOk || !partOk) return false
  if (scope.groupId !== null && scope.partId !== null) return false
  return true
}

function validateSummaryMetadata(canonical) {
  const requiredKeys = ['kind', 'revision', 'selection', 'totals', 'groups', 'nextCursor']
  const optionalKeys = ['projectName', 'generation']
  const keys = Object.keys(canonical)
  const expected = [
    ...requiredKeys,
    ...optionalKeys.filter((key) => keys.includes(key)),
  ]
  if (!sameKeySet(keys, expected)) return false
  if (canonical.kind !== 'summary') return false
  if (!isNonNegativeSafeInteger(canonical.revision)) return false
  if (
    hasOwn(canonical, 'projectName') &&
    typeof canonical.projectName !== 'string'
  ) {
    return false
  }
  if (
    hasOwn(canonical, 'generation') &&
    typeof canonical.generation !== 'string'
  ) {
    return false
  }
  if (!validateSelection(canonical.selection)) return false
  if (!validateTotals(canonical.totals)) return false
  if (!Array.isArray(canonical.groups)) return false
  if (!validateCursor(canonical.nextCursor)) return false
  return true
}

function validateItemsMetadata(canonical, kind) {
  const keys = Object.keys(canonical)
  if (!sameKeySet(keys, ['kind', 'revision', 'scope', 'items', 'nextCursor'])) {
    return false
  }
  if (canonical.kind !== kind) return false
  if (!isNonNegativeSafeInteger(canonical.revision)) return false
  if (!validateScope(canonical.scope)) return false
  if (!Array.isArray(canonical.items)) return false
  if (!validateCursor(canonical.nextCursor)) return false
  return true
}

function resolveAllowedColumns(kind, options) {
  let supplied = null
  if (hasOwn(options, 'allowedColumns') && options.allowedColumns !== undefined) {
    if (
      !Array.isArray(options.allowedColumns) ||
      options.allowedColumns.some((column) => typeof column !== 'string')
    ) {
      return { ok: false }
    }
    supplied = options.allowedColumns
    if (new Set(supplied).size !== supplied.length) return { ok: false }
  }
  if (kind === 'summary') {
    const allowed = new Set(SUMMARY_GROUP_COLUMNS)
    if (supplied !== null) {
      for (const column of supplied) {
        if (!allowed.has(column)) return { ok: false }
      }
      return { ok: true, columns: new Set(supplied) }
    }
    return { ok: true, columns: allowed }
  }
  if (kind === 'parts') {
    const allowlist = new Set(PART_ALLOWED_COLUMNS)
    const columns = new Set(['id'])
    if (supplied !== null) {
      for (const column of supplied) {
        if (!allowlist.has(column)) return { ok: false }
        columns.add(column)
      }
      return { ok: true, columns }
    }
    return { ok: true, columns: allowlist }
  }
  const allowlist = new Set(FACE_ALLOWED_COLUMNS)
  const columns = new Set(['id', 'partId'])
  if (supplied !== null) {
    for (const column of supplied) {
      if (!allowlist.has(column)) return { ok: false }
      columns.add(column)
    }
    return { ok: true, columns }
  }
  return { ok: true, columns: allowlist }
}

function validateSummaryRow(row, allowedColumns) {
  if (!isPlainObject(row)) return { ok: false, reason: 'invalid-row' }
  const keys = Object.keys(row)
  if (keys.length === 0) return { ok: false, reason: 'invalid-row' }
  for (const key of keys) {
    if (!allowedColumns.has(key) || !SUMMARY_GROUP_COLUMNS.includes(key)) {
      return { ok: false, reason: 'unsupported-columns' }
    }
  }
  for (const key of keys) {
    const value = row[key]
    if (key === 'groupId') {
      if (typeof value !== 'string') return { ok: false, reason: 'invalid-row' }
    } else if (key === 'parentGroupId') {
      if (value !== null && typeof value !== 'string') {
        return { ok: false, reason: 'invalid-row' }
      }
    } else if (!isNonNegativeSafeInteger(value)) {
      return { ok: false, reason: 'invalid-row' }
    }
  }
  return { ok: true }
}

function validatePartRow(row, allowedColumns) {
  if (!isPlainObject(row)) return { ok: false, reason: 'invalid-row' }
  const keys = Object.keys(row)
  if (!keys.includes('id')) return { ok: false, reason: 'invalid-row' }
  for (const key of keys) {
    if (!allowedColumns.has(key) || !PART_ALLOWED_COLUMNS.includes(key)) {
      return { ok: false, reason: 'unsupported-columns' }
    }
  }
  for (const key of keys) {
    const value = row[key]
    if (key === 'id' || key === 'name') {
      if (typeof value !== 'string') return { ok: false, reason: 'invalid-row' }
    } else if (key === 'parentGroupId') {
      if (value !== null && typeof value !== 'string') {
        return { ok: false, reason: 'invalid-row' }
      }
    } else if (key === 'position' || key === 'scale' || key === 'pivot') {
      if (!isVec3(value)) return { ok: false, reason: 'invalid-number' }
    } else if (key === 'rotation') {
      if (!isQuaternion(value)) return { ok: false, reason: 'invalid-number' }
    } else if (key === 'bounds') {
      if (!isBounds(value)) return { ok: false, reason: 'invalid-number' }
    }
  }
  return { ok: true }
}

function validateFaceRow(row, allowedColumns) {
  if (!isPlainObject(row)) return { ok: false, reason: 'invalid-row' }
  const keys = Object.keys(row)
  if (!keys.includes('id') || !keys.includes('partId')) {
    return { ok: false, reason: 'invalid-row' }
  }
  for (const key of keys) {
    if (!allowedColumns.has(key) || !FACE_ALLOWED_COLUMNS.includes(key)) {
      return { ok: false, reason: 'unsupported-columns' }
    }
  }
  let hasBaseColor = false
  for (const key of keys) {
    const value = row[key]
    if (key === 'id' || key === 'partId') {
      if (typeof value !== 'string') return { ok: false, reason: 'invalid-row' }
    } else if (key === 'textureId' || key === 'materialId') {
      if (value !== null && typeof value !== 'string') {
        return { ok: false, reason: 'invalid-row' }
      }
    } else if (key === 'paintable') {
      if (typeof value !== 'boolean') return { ok: false, reason: 'invalid-row' }
    } else if (key === 'baseColor') {
      hasBaseColor = true
      if (!Array.isArray(value) || value.length !== 4) {
        return { ok: false, reason: 'invalid-base-color' }
      }
      for (let index = 0; index < 4; index += 1) {
        if (!isValidByte(value[index])) {
          return { ok: false, reason: 'invalid-base-color' }
        }
      }
    }
  }
  return { ok: true, hasBaseColor }
}

function validateRows(kind, rows, allowedColumns) {
  if (rows.length === 0) return { ok: true, colorProjection: false }
  if (!isPlainObject(rows[0])) return { ok: false, reason: 'invalid-row' }
  const firstKeys = Object.keys(rows[0])
  let colorProjection = false
  const colorPresence = []
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    if (!isPlainObject(row)) return { ok: false, reason: 'invalid-row' }
    const keys = Object.keys(row)
    if (!sameKeyOrder(keys, firstKeys)) {
      return { ok: false, reason: 'non-uniform-rows' }
    }
    let result
    if (kind === 'summary') {
      result = validateSummaryRow(row, allowedColumns)
    } else if (kind === 'parts') {
      result = validatePartRow(row, allowedColumns)
    } else {
      result = validateFaceRow(row, allowedColumns)
      if (result.ok) colorPresence.push(result.hasBaseColor)
    }
    if (!result.ok) return result
  }
  if (kind === 'faces') {
    const withColor = colorPresence.filter(Boolean).length
    if (withColor !== 0 && withColor !== rows.length) {
      return { ok: false, reason: 'invalid-base-color' }
    }
    colorProjection = withColor === rows.length && rows.length > 0
  }
  return { ok: true, colorProjection }
}

function mapColorObject(rgba) {
  return { r: rgba[0], g: rgba[1], b: rgba[2], a: rgba[3] }
}

function mapCanonicalForToon(kind, canonical, colorProjection) {
  if (kind !== 'faces' || !colorProjection) return canonical
  const mappedItems = canonical.items.map((row) => {
    const mapped = {}
    for (const key of Object.keys(row)) {
      mapped[key] = key === 'baseColor' ? mapColorObject(row.baseColor) : row[key]
    }
    return mapped
  })
  const mapped = {}
  for (const key of Object.keys(canonical)) {
    mapped[key] = key === 'items' ? mappedItems : canonical[key]
  }
  return mapped
}

function inverseColorProjection(mappedCanonical) {
  if (!Array.isArray(mappedCanonical.items)) {
    throw new Error('mapped items missing')
  }
  const items = mappedCanonical.items.map((row) => {
    if (!isPlainObject(row) || !hasOwn(row, 'baseColor')) {
      throw new Error('mapped baseColor missing')
    }
    const color = row.baseColor
    if (!isPlainObject(color)) throw new Error('mapped baseColor not object')
    const colorKeys = Object.keys(color)
    if (!sameKeyOrder(colorKeys, COLOR_COMPONENTS)) {
      throw new Error('mapped baseColor key order mismatch')
    }
    if (!COLOR_COMPONENTS.every((key) => isValidByte(color[key]))) {
      throw new Error('mapped baseColor bytes invalid')
    }
    const rebuilt = {}
    for (const key of Object.keys(row)) {
      rebuilt[key] =
        key === 'baseColor'
          ? [color.r, color.g, color.b, color.a]
          : row[key]
    }
    return rebuilt
  })
  const rebuilt = {}
  for (const key of Object.keys(mappedCanonical)) {
    rebuilt[key] = key === 'items' ? items : mappedCanonical[key]
  }
  return rebuilt
}

function resolveCodec(options) {
  if (hasOwn(options, 'codec') && options.codec !== undefined) {
    const codec = options.codec
    if (
      !isPlainObject(codec) ||
      typeof codec.encode !== 'function' ||
      typeof codec.decode !== 'function'
    ) {
      return null
    }
    return { encode: codec.encode, decode: codec.decode }
  }
  return { encode: officialEncode, decode: officialDecode }
}

function resolveMaxDuration(options) {
  if (
    hasOwn(options, 'maxDurationMs') &&
    options.maxDurationMs !== undefined
  ) {
    if (
      typeof options.maxDurationMs !== 'number' ||
      !Number.isFinite(options.maxDurationMs) ||
      options.maxDurationMs <= 0
    ) {
      return null
    }
    return options.maxDurationMs
  }
  return TOON_MAX_DURATION_MS
}

/**
 * Strictly decode one labeled TOON projection and invert face baseColor
 * objects only at the known `items[i].baseColor` location. Throws on a
 * malformed label, invalid strict TOON, or invalid color inverse.
 */
export function decodeProjectedInspection(kind, labeledText, options = {}) {
  if (!isPlainObject(options)) throw new Error('options must be an object')
  const codec = resolveCodec(options)
  if (codec === null) throw new Error('invalid codec option')
  if (typeof labeledText !== 'string') throw new Error('labeled text must be a string')
  const newline = labeledText.indexOf('\n')
  if (newline <= 0) throw new Error('missing label line')
  const label = labeledText.slice(0, newline)
  const body = labeledText.slice(newline + 1)
  if (label !== TOON_LABEL && label !== TOON_COLOR_LABEL) {
    throw new Error('unknown label')
  }
  const decoded = codec.decode(body, { strict: true, indentSize: 2 })
  if (label === TOON_COLOR_LABEL) {
    if (kind !== 'faces') throw new Error('color hint on non-face projection')
    if (!isPlainObject(decoded)) throw new Error('decoded value not object')
    return inverseColorProjection(decoded)
  }
  return decoded
}

/**
 * Pure C5 projection decision.
 *
 * @param {'summary'|'parts'|'faces'} kind
 * @param {unknown} canonical validated host inspection result copy
 * @param {string} originalModelText exact original model-facing text
 * @param {{allowedColumns?: string[], maxDurationMs?: number, codec?: {encode: Function, decode: Function}}} [options]
 * @returns {{action:'keep', reason:string} | {action:'replace', text:string, inputBytes:number, outputBytes:number}}
 */
export function projectInspection(kind, canonical, originalModelText, options = {}) {
  const started = performance.now()
  try {
    if (kind !== 'summary' && kind !== 'parts' && kind !== 'faces') {
      return keep('unsupported-kind')
    }
    if (typeof originalModelText !== 'string') return keep('invalid-input')
    if (!isPlainObject(options)) return keep('invalid-input')
    if (!isPlainObject(canonical)) return keep('unsupported-shape')

    const inputBytes = Buffer.byteLength(originalModelText, 'utf8')
    if (inputBytes > TOON_MAX_ORIGINAL_BYTES) return keep('input-too-large')

    let canonicalJsonBytes
    try {
      const canonicalText = JSON.stringify(canonical)
      if (typeof canonicalText !== 'string') return keep('invalid-input')
      canonicalJsonBytes = Buffer.byteLength(canonicalText, 'utf8')
    } catch {
      return keep('invalid-input')
    }
    if (canonicalJsonBytes > TOON_MAX_CANONICAL_BYTES) {
      return keep('input-too-large')
    }

    const codec = resolveCodec(options)
    if (codec === null) return keep('invalid-input')
    const maxDurationMs = resolveMaxDuration(options)
    if (maxDurationMs === null) return keep('invalid-input')

    if (kind === 'summary') {
      if (!validateSummaryMetadata(canonical)) return keep('unsupported-shape')
    } else if (!validateItemsMetadata(canonical, kind)) {
      return keep('unsupported-shape')
    }

    const allowed = resolveAllowedColumns(kind, options)
    if (!allowed.ok) return keep('unsupported-columns')
    const rows = kind === 'summary' ? canonical.groups : canonical.items
    const rowCheck = validateRows(kind, rows, allowed.columns)
    if (!rowCheck.ok) return keep(rowCheck.reason)

    if (rows.length < TOON_MIN_ROWS) return keep('too-few-rows')

    const colorProjection = rowCheck.colorProjection === true
    const mapped = mapCanonicalForToon(kind, canonical, colorProjection)

    let encoded
    try {
      encoded = codec.encode(mapped, { indentSize: 2, delimiter: ',' })
    } catch {
      return keep('encode-failed')
    }
    if (typeof encoded !== 'string' || encoded.length === 0) {
      return keep('encode-failed')
    }

    let decodedMapped
    try {
      decodedMapped = codec.decode(encoded, { strict: true, indentSize: 2 })
    } catch {
      return keep('decode-failed')
    }
    if (!structuralEqual(decodedMapped, mapped)) {
      return keep('roundtrip-mismatch')
    }

    let inverted
    try {
      inverted = colorProjection
        ? inverseColorProjection(decodedMapped)
        : decodedMapped
    } catch {
      return keep('inverse-mismatch')
    }
    if (!structuralEqual(inverted, canonical)) {
      return keep('inverse-mismatch')
    }

    const label = colorProjection ? TOON_COLOR_LABEL : TOON_LABEL
    const text = `${label}\n${encoded}`
    const outputBytes = Buffer.byteLength(text, 'utf8')
    const savedBytes = inputBytes - outputBytes
    const thresholdBytes = Math.max(
      TOON_MIN_SAVED_BYTES,
      TOON_MIN_SAVED_RATIO * inputBytes,
    )
    if (savedBytes < thresholdBytes) return keep('insufficient-savings')

    if (performance.now() - started > maxDurationMs) {
      return keep('time-limit')
    }

    return {
      action: 'replace',
      text,
      inputBytes,
      outputBytes,
    }
  } catch {
    return keep('unexpected-error')
  }
}
