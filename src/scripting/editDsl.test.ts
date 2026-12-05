import { describe, expect, it } from 'vitest'
import {
  EDIT_DSL_VERSION,
  EditBatchValidationError,
  MAX_BATCH_COMMANDS,
  MAX_BATCH_LABEL_LENGTH,
  MAX_COLOR_CHANNEL,
  MAX_RESIZE_FACTOR,
  MAX_STABLE_ID_LENGTH,
  MIN_COLOR_CHANNEL,
  MIN_RESIZE_FACTOR,
  parseEditBatch,
  validateEditBatch,
  type EditBatchRequest,
  type EditDslIssueCode,
} from './editDsl'

function resizeBatch(overrides: Partial<EditBatchRequest> = {}): EditBatchRequest {
  return {
    dslVersion: EDIT_DSL_VERSION,
    baseRevision: 7,
    label: 'test batch',
    commands: [
      {
        type: 'resize-part',
        partId: 'part-wall',
        axis: 'y',
        factor: 1.5,
      },
    ],
    ...overrides,
  }
}

function fillBatch(): EditBatchRequest {
  return {
    dslVersion: EDIT_DSL_VERSION,
    baseRevision: 3,
    commands: [
      {
        type: 'fill-face',
        faceId: 'part-wall-face-front',
        color: [12, 34, 56, 255],
      },
    ],
  }
}

function codes(value: unknown): EditDslIssueCode[] {
  return validateEditBatch(value).map((issue) => issue.code)
}

describe('edit DSL versioned batch envelope', () => {
  it('accepts resize-part and fill-face batches', () => {
    expect(validateEditBatch(resizeBatch())).toEqual([])
    expect(validateEditBatch(fillBatch())).toEqual([])
  })

  it('accepts a mixed batch and parses it unchanged', () => {
    const batch: EditBatchRequest = {
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'resize-part',
          partId: 'part-box',
          axis: 'x',
          factor: 1,
        },
        {
          type: 'fill-face',
          faceId: 'face-top',
          color: [0, 0, 0, 255],
        },
      ],
    }

    expect(validateEditBatch(batch)).toEqual([])
    expect(parseEditBatch(batch)).toBe(batch)
  })

  it('rejects unknown or missing DSL versions', () => {
    expect(codes({ ...resizeBatch(), dslVersion: 2 })).toContain(
      'unsupported-version',
    )

    const missing: Record<string, unknown> = { ...resizeBatch() }
    delete missing.dslVersion
    expect(codes(missing)).toContain('missing-field')
  })

  it('rejects unknown envelope fields', () => {
    const issues = validateEditBatch({ ...resizeBatch(), extra: true })

    expect(issues).toContainEqual(
      expect.objectContaining({
        code: 'unknown-field',
        path: '$.extra',
        commandIndex: null,
        field: 'extra',
      }),
    )
  })

  it('accepts revision zero and rejects malformed revisions', () => {
    expect(validateEditBatch(resizeBatch({ baseRevision: 0 }))).toEqual([])

    for (const baseRevision of [-1, 1.5, NaN, Infinity, '7', null]) {
      expect(codes(resizeBatch({ baseRevision: baseRevision as number }))).toContain(
        'invalid-revision',
      )
    }
  })

  it('bounds the optional label', () => {
    expect(
      validateEditBatch(resizeBatch({ label: 'x'.repeat(MAX_BATCH_LABEL_LENGTH) })),
    ).toEqual([])
    expect(
      codes(resizeBatch({ label: 'x'.repeat(MAX_BATCH_LABEL_LENGTH + 1) })),
    ).toContain('invalid-label')
    expect(codes(resizeBatch({ label: '   ' }))).toContain('invalid-label')
    expect(codes(resizeBatch({ label: null as unknown as string }))).toContain(
      'invalid-label',
    )

    const unlabeled: Record<string, unknown> = { ...resizeBatch() }
    delete unlabeled.label
    expect(validateEditBatch(unlabeled)).toEqual([])
  })

  it('rejects a non-object batch', () => {
    expect(codes(null)).toContain('invalid-envelope')
    expect(codes([])).toContain('invalid-envelope')
    expect(codes('batch')).toContain('invalid-envelope')
  })
})

describe('edit DSL batch bounds', () => {
  it('rejects empty batches', () => {
    expect(codes(resizeBatch({ commands: [] }))).toContain('empty-batch')
  })

  it('accepts the command limit and rejects larger batches before validating commands', () => {
    const commands = Array.from({ length: MAX_BATCH_COMMANDS }, () => ({
      type: 'resize-part' as const,
      partId: 'part-box',
      axis: 'x' as const,
      factor: 1,
    }))

    expect(validateEditBatch(resizeBatch({ commands }))).toEqual([])

    const oversized = [
      ...commands,
      { type: 'not-a-command' },
      { type: 'fill-face', faceId: '', color: [999, 0, 0, 255] },
    ]
    const issues = validateEditBatch(resizeBatch({ commands: oversized as never }))

    expect(issues).toHaveLength(1)
    expect(issues[0]).toMatchObject({
      code: 'batch-too-large',
      path: 'commands',
      commandIndex: null,
      field: 'commands',
    })
  })

  it('rejects a non-array command list', () => {
    expect(codes(resizeBatch({ commands: {} as never }))).toContain(
      'invalid-envelope',
    )
  })
})

describe('edit DSL resize-part command', () => {
  it('accepts positive factors at the inclusive limits', () => {
    expect(
      validateEditBatch(
        resizeBatch({
          commands: [
            {
              type: 'resize-part',
              partId: 'part-a',
              axis: 'x',
              factor: MIN_RESIZE_FACTOR,
            },
            {
              type: 'resize-part',
              partId: 'part-b',
              axis: 'z',
              factor: MAX_RESIZE_FACTOR,
            },
          ],
        }),
      ),
    ).toEqual([])
  })

  it('rejects nonfinite, zero, negative, and out-of-range factors', () => {
    for (const factor of [
      0,
      -1,
      Number.MIN_VALUE,
      MIN_RESIZE_FACTOR - 0.0001,
      MAX_RESIZE_FACTOR + 1,
      Infinity,
      -Infinity,
      NaN,
      '1.5',
    ]) {
      const issues = validateEditBatch({
        ...resizeBatch(),
        commands: [
          {
            type: 'resize-part',
            partId: 'part-wall',
            axis: 'y',
            factor,
          },
        ],
      })

      expect(issues).toContainEqual(
        expect.objectContaining({
          code: 'invalid-factor',
          path: 'commands[0].factor',
          commandIndex: 0,
          field: 'factor',
        }),
      )
    }
  })

  it('rejects unknown axes and unknown command fields', () => {
    const issues = validateEditBatch({
      ...resizeBatch(),
      commands: [
        {
          type: 'resize-part',
          partId: 'part-wall',
          axis: 'w',
          factor: 1,
          speed: 2,
        },
      ],
    })

    expect(issues).toContainEqual(
      expect.objectContaining({
        code: 'invalid-axis',
        path: 'commands[0].axis',
        commandIndex: 0,
        field: 'axis',
      }),
    )
    expect(issues).toContainEqual(
      expect.objectContaining({
        code: 'unknown-field',
        path: 'commands[0].speed',
        commandIndex: 0,
        field: 'speed',
      }),
    )
  })

  it('identifies missing resize fields by command index and field', () => {
    const issues = validateEditBatch({
      ...resizeBatch(),
      commands: [{ type: 'resize-part' }],
    })

    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'missing-field',
          path: 'commands[0].partId',
          commandIndex: 0,
          field: 'partId',
        }),
        expect.objectContaining({
          code: 'missing-field',
          path: 'commands[0].axis',
          commandIndex: 0,
          field: 'axis',
        }),
        expect.objectContaining({
          code: 'missing-field',
          path: 'commands[0].factor',
          commandIndex: 0,
          field: 'factor',
        }),
      ]),
    )
  })
})

describe('edit DSL fill-face command', () => {
  it('accepts channel values at both limits', () => {
    expect(
      validateEditBatch(
        fillBatchWithColor([MIN_COLOR_CHANNEL, MIN_COLOR_CHANNEL, MIN_COLOR_CHANNEL, 0]),
      ),
    ).toEqual([])
    expect(
      validateEditBatch(
        fillBatchWithColor([
          MAX_COLOR_CHANNEL,
          MAX_COLOR_CHANNEL,
          MAX_COLOR_CHANNEL,
          255,
        ]),
      ),
    ).toEqual([])
  })

  it('rejects malformed colors', () => {
    const invalidColors: unknown[] = [
      [1, 2, 3],
      [1, 2, 3, 4, 5],
      [1.5, 2, 3, 4],
      [-1, 0, 0, 255],
      [256, 0, 0, 255],
      ['1', 2, 3, 4],
      null,
      { r: 1, g: 2, b: 3, a: 4 },
    ]

    invalidColors.forEach((color) => {
      const issues = validateEditBatch({
        ...fillBatch(),
        commands: [
          {
            type: 'fill-face',
            faceId: 'face-top',
            color,
          },
        ],
      })

      expect(issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'invalid-color',
            path: expect.stringMatching(/^commands\[0\]\.color/),
            commandIndex: 0,
            field: 'color',
          }),
        ]),
      )
    })
  })

  it('rejects unknown fill-face fields and missing fields', () => {
    const issues = validateEditBatch({
      ...fillBatch(),
      commands: [{ type: 'fill-face', opacity: 1 }],
    })

    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'unknown-field',
          path: 'commands[0].opacity',
          commandIndex: 0,
          field: 'opacity',
        }),
        expect.objectContaining({
          code: 'missing-field',
          path: 'commands[0].faceId',
          commandIndex: 0,
          field: 'faceId',
        }),
        expect.objectContaining({
          code: 'missing-field',
          path: 'commands[0].color',
          commandIndex: 0,
          field: 'color',
        }),
      ]),
    )
  })
})

describe('edit DSL command discrimination and ids', () => {
  it('rejects unknown command names', () => {
    const issues = validateEditBatch({
      ...resizeBatch(),
      commands: [{ type: 'move-part', partId: 'part-wall' }],
    })

    expect(issues).toEqual([
      expect.objectContaining({
        code: 'unknown-command',
        path: 'commands[0].type',
        commandIndex: 0,
        field: 'type',
      }),
    ])
  })

  it('rejects malformed command values and missing types', () => {
    expect(
      codes({ ...resizeBatch(), commands: [null as never] }),
    ).toContain('invalid-command')
    expect(
      codes({ ...resizeBatch(), commands: [{ partId: 'part-wall' } as never] }),
    ).toContain('missing-field')
    expect(
      codes({ ...resizeBatch(), commands: [{ type: 3 } as never] }),
    ).toContain('invalid-command')
  })

  it('rejects malformed part and face ids', () => {
    for (const id of [
      '',
      ' part-wall',
      'part wall',
      'part/wall',
      '-part',
      'part:wall',
      'ümlaut',
      'x'.repeat(MAX_STABLE_ID_LENGTH + 1),
      null,
      42,
    ]) {
      const resizeIssues = validateEditBatch({
        ...resizeBatch(),
        commands: [
          {
            type: 'resize-part',
            partId: id,
            axis: 'x',
            factor: 1,
          },
        ],
      })
      expect(resizeIssues).toContainEqual(
        expect.objectContaining({
          code: 'invalid-id',
          path: 'commands[0].partId',
          commandIndex: 0,
          field: 'partId',
        }),
      )

      const fillIssues = validateEditBatch({
        ...fillBatch(),
        commands: [
          {
            type: 'fill-face',
            faceId: id,
            color: [0, 0, 0, 255],
          },
        ],
      })
      expect(fillIssues).toContainEqual(
        expect.objectContaining({
          code: 'invalid-id',
          path: 'commands[0].faceId',
          commandIndex: 0,
          field: 'faceId',
        }),
      )
    }
  })

  it('accepts ids at the maximum length and the documented character grammar', () => {
    const id = `A${'b'.repeat(MAX_STABLE_ID_LENGTH - 1)}`
    expect(validateEditBatch(resizeBatch({
      commands: [
        {
          type: 'resize-part',
          partId: id,
          axis: 'x',
          factor: 1,
        },
      ],
    }))).toEqual([])

    expect(validateEditBatch(fillBatchWithFaceId('part_1.face-2'))).toEqual([])
  })
})

describe('edit DSL parse errors', () => {
  it('throws a structured validation error and exposes every issue', () => {
    const input = {
      ...resizeBatch(),
      commands: [
        {
          type: 'resize-part',
          partId: 'bad id',
          axis: 'q',
          factor: 0,
        },
      ],
    }

    try {
      parseEditBatch(input)
      throw new Error('expected parseEditBatch to throw')
    } catch (error) {
      expect(error).toBeInstanceOf(EditBatchValidationError)
      const validationError = error as EditBatchValidationError
      expect(validationError.issues.length).toBeGreaterThanOrEqual(3)
      expect(validationError.issues.every((issue) => issue.commandIndex === 0)).toBe(
        true,
      )
      expect(validationError.message).toContain('commands[0].partId')
    }
  })
})

function fillBatchWithColor(color: unknown): EditBatchRequest {
  return {
    ...fillBatch(),
    commands: [{ type: 'fill-face', faceId: 'face-top', color: color as never }],
  }
}

function fillBatchWithFaceId(faceId: string): EditBatchRequest {
  return {
    ...fillBatch(),
    commands: [
      {
        type: 'fill-face',
        faceId,
        color: [1, 2, 3, 255],
      },
    ],
  }
}
