/**
 * Deterministic, readable glTF runtime names.
 *
 * Runtime names are independent of project ids. Control characters and
 * incidental whitespace are stripped so the exported file stays readable, then
 * collisions are resolved in document order with an increasing suffix.
 */

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]+/gu

/** Trim, collapse whitespace and replace control characters with a space. */
export function sanitizeRuntimeName(value: string, fallback: string): string {
  const cleaned = value
    .replace(CONTROL_CHARACTERS, ' ')
    .replace(/\s+/gu, ' ')
    .trim()

  return cleaned.length > 0 ? cleaned : fallback
}

/**
 * Allocate unique runtime names. The first use keeps the sanitized base name;
 * later collisions receive ` 2`, ` 3`, and so on. Allocating the same base again
 * is deterministic because allocation follows document order.
 */
export function createRuntimeNameAllocator(
  fallback: string,
): (base: string) => string {
  const used = new Set<string>()

  return (base: string): string => {
    const name = sanitizeRuntimeName(base, fallback)
    if (!used.has(name)) {
      used.add(name)
      return name
    }

    let suffix = 2
    while (used.has(`${name} ${suffix}`)) {
      suffix += 1
    }
    const unique = `${name} ${suffix}`
    used.add(unique)
    return unique
  }
}
