/**
 * Offline deterministic o200k_base-compatible BPE tokenizer.
 *
 * The tokenizer is only used by benchmark reporting. It never runs in the
 * application request path and makes no network requests. Vocabulary data is
 * loaded from `LOWPOLY_O200K_VOCAB`, verified against the pinned SHA-256 and
 * parsed as either:
 *   - standard tiktoken text (`<base64 token> <rank>` per line), or
 *   - the compact length-prefixed rank-order vocabulary distributed with
 *     Copilot/VS Code (one byte length followed by token bytes, rank = index).
 *
 * Segmentation follows the OpenAI o200k_base pattern and merges follow
 * byte-pair encoding with lowest rank first. Special-token handling is omitted
 * because the benchmark only tokenizes emitted JSON inspection text.
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

export const O200K_TOKENIZER_NAME = 'o200k_base'
export const O200K_TOKENIZER_VERSION = 'o200k-bpe-v1'
export const O200K_DEFAULT_EXPECTED_VOCAB_SHA256 =
  'd4f3aed4bede01e9379bb52edb9b4b54d13315eb8ff60fad510ece42c4c0038d'
export const O200K_VOCAB_ENV = 'LOWPOLY_O200K_VOCAB'

/** OpenAI o200k_base split pattern with the inline (?i:...) contractions expanded. */
export const O200K_SPLIT_PATTERN =
  /[^\r\n\p{L}\p{N}]?[\p{Lu}\p{Ll}\p{Lt}\p{Lm}\p{Lo}\p{M}]*[\p{Ll}\p{Lm}\p{Lo}\p{M}]+(?:'[sStT]|'[rR][eE]|'[vV][eE]|'[mM]|'[lL][lL]|'[dD])?|[^\r\n\p{L}\p{N}]?[\p{Lu}\p{Lt}\p{Lm}\p{Lo}\p{M}]+[\p{Ll}\p{Lm}\p{Lo}\p{M}]*(?:'[sStT]|'[rR][eE]|'[vV][eE]|'[dD]|'[mM]|'[lL][lL])?|\p{N}{1,3}| ?[^\s\p{L}\p{N}]+[\r\n/]*|\s*[\r\n]+|\s+(?!\S)|\s+/gu

export class TokenizerUnavailableError extends Error {
  /**
   * @param {'missing-prereq'|'vocab-unreadable'|'vocab-sha256-mismatch'|'vocab-invalid'} code
   * @param {string} message
   * @param {{expectedSha256?: string|null, actualSha256?: string|null}} [details]
   */
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'TokenizerUnavailableError'
    this.code = code
    this.expectedSha256 = details.expectedSha256 ?? null
    this.actualSha256 = details.actualSha256 ?? null
  }
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Parse a tiktoken-style text vocabulary. Returns token list indexed by
 * explicit rank, requiring contiguous ranks starting at 0 when possible.
 */
function parseTextVocab(text) {
  const lines = text.split(/\r?\n/).filter((line) => line.length > 0)
  if (lines.length === 0) throw new Error('empty vocabulary')
  const tokens = []
  for (const line of lines) {
    const space = line.lastIndexOf(' ')
    if (space <= 0 || space === line.length - 1) {
      throw new Error('malformed tiktoken vocabulary line')
    }
    const encoded = line.slice(0, space)
    const rankText = line.slice(space + 1)
    if (!/^\d+$/.test(rankText)) throw new Error('malformed vocabulary rank')
    const rank = Number(rankText)
    if (!Number.isSafeInteger(rank) || rank < 0) {
      throw new Error('invalid vocabulary rank')
    }
    const token = Buffer.from(encoded, 'base64')
    if (token.length === 0) throw new Error('empty vocabulary token')
    if (tokens[rank] !== undefined) throw new Error('duplicate vocabulary rank')
    tokens[rank] = token
  }
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index] === undefined) throw new Error('missing vocabulary rank')
  }
  return { tokens, format: 'tiktoken-text' }
}

/**
 * Parse compact length-prefixed rank-order vocabulary:
 * repeated [uint8 byteLength][token bytes...], rank = token index.
 */
function parseCompactBinaryVocab(buffer) {
  if (buffer.length === 0) throw new Error('empty vocabulary')
  const tokens = []
  let offset = 0
  while (offset < buffer.length) {
    const length = buffer[offset]
    offset += 1
    if (length === 0 || offset + length > buffer.length) {
      throw new Error('malformed compact vocabulary entry')
    }
    tokens.push(Buffer.from(buffer.subarray(offset, offset + length)))
    offset += length
  }
  if (tokens.length === 0) throw new Error('empty vocabulary')
  return { tokens, format: 'compact-length-prefixed-rank-order' }
}

function looksLikeTextVocab(buffer) {
  if (buffer.includes(0)) return false
  const sample = buffer.subarray(0, Math.min(buffer.length, 4096)).toString('utf8')
  const firstLine = sample.split(/\r?\n/, 1)[0] ?? ''
  return /^[A-Za-z0-9+/]+=*\s+\d+$/.test(firstLine)
}

function buildRankLookup(tokens) {
  const ranks = new Map()
  for (let rank = 0; rank < tokens.length; rank += 1) {
    const key = tokens[rank].toString('latin1')
    if (ranks.has(key)) throw new TokenizerUnavailableError(
      'vocab-invalid',
      'vocabulary contains a duplicate token byte sequence',
    )
    ranks.set(key, rank)
  }
  // Every byte must have a singleton token or tokenization cannot be total.
  const singletons = new Set()
  for (let rank = 0; rank < tokens.length; rank += 1) {
    if (tokens[rank].length === 1) singletons.add(tokens[rank][0])
  }
  if (singletons.size !== 256) {
    throw new TokenizerUnavailableError(
      'vocab-invalid',
      'vocabulary does not cover all 256 single-byte tokens',
    )
  }
  return ranks
}

export class OfflineO200KTokenizer {
  /**
   * @param {Buffer[]} tokens
   * @param {'tiktoken-text'|'compact-length-prefixed-rank-order'} format
   * @param {{vocabSha256: string, vocabBytes: number}} provenance
   */
  constructor(tokens, format, provenance) {
    this.name = O200K_TOKENIZER_NAME
    this.version = O200K_TOKENIZER_VERSION
    this.format = format
    this.vocabSha256 = provenance.vocabSha256
    this.vocabBytes = provenance.vocabBytes
    this.tokenCount = tokens.length
    this._tokens = tokens
    this._ranks = buildRankLookup(tokens)
    /** @type {Map<string, number[]>} */
    this._pieceCache = new Map()
  }

  _bpePiece(piece) {
    const cached = this._pieceCache.get(piece)
    if (cached !== undefined) return cached
    const direct = this._ranks.get(piece)
    if (direct !== undefined) {
      const single = [direct]
      this._pieceCache.set(piece, single)
      return single
    }
    /** @type {string[]} */
    let parts = Array.from(piece)
    while (parts.length > 1) {
      let bestRank = Infinity
      let bestIndex = -1
      for (let index = 0; index < parts.length - 1; index += 1) {
        const rank = this._ranks.get(parts[index] + parts[index + 1])
        if (rank !== undefined && rank < bestRank) {
          bestRank = rank
          bestIndex = index
        }
      }
      if (bestIndex < 0) break
      parts = [
        ...parts.slice(0, bestIndex),
        parts[bestIndex] + parts[bestIndex + 1],
        ...parts.slice(bestIndex + 2),
      ]
    }
    const result = parts.map((part) => {
      const rank = this._ranks.get(part)
      if (rank === undefined) {
        throw new TokenizerUnavailableError(
          'vocab-invalid',
          'vocabulary cannot encode a segmented byte',
        )
      }
      return rank
    })
    this._pieceCache.set(piece, result)
    return result
  }

  /** @param {string} text @returns {number[]} */
  encode(text) {
    if (typeof text !== 'string') throw new TypeError('text must be a string')
    const tokens = []
    for (const match of text.matchAll(O200K_SPLIT_PATTERN)) {
      const piece = match[0]
      if (piece.length === 0) continue
      const bytes = Buffer.from(piece, 'utf8').toString('latin1')
      for (const rank of this._bpePiece(bytes)) tokens.push(rank)
    }
    return tokens
  }

  /** @param {string} text @returns {number} */
  count(text) {
    return this.encode(text).length
  }

  /** @param {number[]} tokens @returns {string} */
  decode(tokens) {
    const parts = []
    for (const rank of tokens) {
      if (!Number.isSafeInteger(rank) || rank < 0 || rank >= this._tokens.length) {
        throw new RangeError('token rank out of range')
      }
      parts.push(this._tokens[rank])
    }
    return Buffer.concat(parts).toString('utf8')
  }

  report() {
    return {
      name: this.name,
      version: this.version,
      status: 'measured',
      reason: null,
      vocabFormat: this.format,
      vocabSha256: this.vocabSha256,
      vocabBytes: this.vocabBytes,
      vocabTokenCount: this.tokenCount,
    }
  }
}

/**
 * Load and verify an o200k_base vocabulary from an explicit path.
 * @param {{vocabPath: string, expectedSha256?: string|null}} options
 */
export function loadTokenizer(options) {
  if (!options || typeof options.vocabPath !== 'string' || options.vocabPath.length === 0) {
    throw new TokenizerUnavailableError('missing-prereq', 'vocabulary path not provided')
  }
  let buffer
  try {
    buffer = readFileSync(options.vocabPath)
  } catch (error) {
    throw new TokenizerUnavailableError(
      'vocab-unreadable',
      `vocabulary could not be read (${error && typeof error.code === 'string' ? error.code : 'error'})`,
    )
  }
  const expectedSha256 = options.expectedSha256 ?? O200K_DEFAULT_EXPECTED_VOCAB_SHA256
  const actualSha256 = sha256Hex(buffer)
  if (expectedSha256 !== null && actualSha256 !== expectedSha256) {
    throw new TokenizerUnavailableError('vocab-sha256-mismatch', 'vocabulary SHA-256 does not match the supported pin', {
      expectedSha256,
      actualSha256,
    })
  }
  let parsed
  try {
    parsed = looksLikeTextVocab(buffer)
      ? parseTextVocab(buffer.toString('utf8'))
      : parseCompactBinaryVocab(buffer)
  } catch (error) {
    if (error instanceof TokenizerUnavailableError) throw error
    throw new TokenizerUnavailableError('vocab-invalid', error instanceof Error ? error.message : 'invalid vocabulary')
  }
  return new OfflineO200KTokenizer(parsed.tokens, parsed.format, {
    vocabSha256: actualSha256,
    vocabBytes: buffer.length,
  })
}

/**
 * Resolve `LOWPOLY_O200K_VOCAB`, verify and return a tokenizer. Missing or
 * invalid prerequisites throw `TokenizerUnavailableError` so callers can emit
 * explicit unavailable token fields while retaining byte/page/row counts.
 * @param {Record<string, string | undefined>} [env]
 * @param {{expectedSha256?: string|null}} [options]
 */
export function loadTokenizerFromEnv(env = process.env, options = {}) {
  const vocabPath = env[O200K_VOCAB_ENV]
  if (vocabPath === undefined || vocabPath.trim() === '') {
    throw new TokenizerUnavailableError('missing-prereq', `${O200K_VOCAB_ENV} is not set`)
  }
  return loadTokenizer({ vocabPath, expectedSha256: options.expectedSha256 })
}

/** Explicit sanitized unavailable descriptor (never zero or inferred). */
export function unavailableTokenizerReport(error) {
  const code =
    error instanceof TokenizerUnavailableError ? error.code : 'vocab-invalid'
  return {
    name: O200K_TOKENIZER_NAME,
    version: O200K_TOKENIZER_VERSION,
    status: 'unavailable',
    reason: code,
    vocabFormat: null,
    vocabSha256:
      error instanceof TokenizerUnavailableError ? error.actualSha256 : null,
    vocabBytes: null,
    vocabTokenCount: null,
    expectedVocabSha256:
      error instanceof TokenizerUnavailableError ? error.expectedSha256 : null,
  }
}
