const CONNECT_CODE = /LPM1:\d+:[0-9a-f]+/gi
const LOOPBACK_PAIRING_URL = /ws:\/\/127\.0\.0\.1:\d+\/lowpoly-texture\/v1/gi

export function redactEvidenceSecrets(value, key = '') {
  if (key === 'token' || key === 'url' || key === 'pairingCode' || key === 'connectCode') {
    return '<redacted>'
  }
  if (typeof value === 'string') return redactEvidenceText(value)
  if (Array.isArray(value)) {
    return value.map((item) => redactEvidenceSecrets(item))
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([childKey, child]) => [
        childKey,
        redactEvidenceSecrets(child, childKey),
      ]),
    )
  }
  return value
}

export function redactEvidenceText(value) {
  return String(value ?? '')
    .replace(CONNECT_CODE, 'LPM1:<redacted>')
    .replace(LOOPBACK_PAIRING_URL, 'ws://127.0.0.1:<port>/lowpoly-texture/v1')
}
