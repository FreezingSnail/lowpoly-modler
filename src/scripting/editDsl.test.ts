import { describe, expect, it } from 'vitest'
import { PRIMITIVE_KINDS } from '../editor/primitives'
import {
  EDIT_COMMAND_ALIASES,
  EDIT_DSL_VERSION,
  EditBatchValidationError,
  InspectionError,
  InspectionQueryValidationError,
  MAX_BATCH_COMMANDS,
  MAX_BATCH_LABEL_LENGTH,
  MAX_CLIP_NAME_LENGTH,
  MAX_COLOR_CHANNEL,
  MAX_RESIZE_FACTOR,
  MAX_STABLE_ID_LENGTH,
  MIN_COLOR_CHANNEL,
  MIN_RESIZE_FACTOR,
  explainInspectionQueryRejection,
  parseEditBatch,
  parseInspectionQuery,
  validateEditBatch,
  validateEditBatchTransaction,
  validateInspectionQuery,
  type EditBatchRequest,
  type EditCommand,
  type EditDslIssue,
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

  it('accepts the includeCompactResult opt-in only as a boolean', () => {
    expect(validateEditBatch(resizeBatch({ includeCompactResult: true }))).toEqual(
      [],
    )
    expect(
      validateEditBatch(resizeBatch({ includeCompactResult: false })),
    ).toEqual([])

    for (const includeCompactResult of ['yes', 1, null, {}, []]) {
      const issues = validateEditBatch(
        resizeBatch({ includeCompactResult: includeCompactResult as never }),
      )
      expect(issues).toContainEqual(
        expect.objectContaining({
          code: 'invalid-compact-result',
          path: 'includeCompactResult',
          commandIndex: null,
          field: 'includeCompactResult',
        }),
      )
    }
  })

  it('rejects look-alike compact result envelope fields as unknown', () => {
    for (const field of ['compactResult', 'compact', 'includeCompactResults']) {
      const issues = validateEditBatch({ ...resizeBatch(), [field]: true })
      expect(issues).toContainEqual(
        expect.objectContaining({
          code: 'unknown-field',
          path: `$.${field}`,
          commandIndex: null,
          field,
        }),
      )
    }

    const nested = validateEditBatch({
      ...resizeBatch(),
      commands: [
        {
          type: 'resize-part',
          partId: 'part-wall',
          axis: 'y',
          factor: 1.5,
          includeCompactResult: true,
        },
      ],
    })
    expect(nested).toContainEqual(
      expect.objectContaining({
        code: 'unknown-field',
        path: 'commands[0].includeCompactResult',
        commandIndex: 0,
        field: 'includeCompactResult',
      }),
    )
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

describe('edit DSL set-part command', () => {
  it('accepts a stored part id with a name, a base colour or both', () => {
    expect(
      validateEditBatch(
        commandBatch({ type: 'set-part', partId: 'part with space', name: 'Sign' }),
      ),
    ).toEqual([])
    expect(
      validateEditBatch(
        commandBatch({ type: 'set-part', partId: 'part-sign', name: 'Sign' }),
      ),
    ).toEqual([])
    expect(
      validateEditBatch(
        commandBatch({
          type: 'set-part',
          partId: 'part-sign',
          baseColor: [1, 2, 3, 255],
        }),
      ),
    ).toEqual([])
    expect(
      validateEditBatch(
        commandBatch({
          type: 'set-part',
          partId: 'part-sign',
          name: 'Sign',
          baseColor: [1, 2, 3, 0],
        }),
      ),
    ).toEqual([])
  })

  it('requires at least one editable field', () => {
    expect(
      commandCodes({ type: 'set-part', partId: 'part-sign' }),
    ).toContain('invalid-part-update')
  })

  it('reuses display-name, colour and field validation', () => {
    expect(
      commandCodes({ type: 'set-part', partId: '   ', name: 'Sign' }),
    ).toContain('invalid-id')
    expect(
      commandCodes({ type: 'set-part', partId: 'part-sign', name: '   ' }),
    ).toContain('invalid-name')
    expect(
      commandCodes({
        type: 'set-part',
        partId: 'part-sign',
        name: 'x'.repeat(MAX_CLIP_NAME_LENGTH + 1),
      }),
    ).toContain('invalid-name')
    expect(
      commandCodes({
        type: 'set-part',
        partId: 'part-sign',
        baseColor: [1, 2, 3],
      }),
    ).toContain('invalid-color')
    expect(commandCodes({ type: 'set-part', partId: 'part-sign', speed: 2 }))
      .toContain('unknown-field')
  })

  it('reports a malformed base colour on the baseColor field', () => {
    const issues = validateEditBatch(
      commandBatch({
        type: 'set-part',
        partId: 'part-sign',
        baseColor: [1, 2, 3, 256],
      }),
    )

    expect(issues).toContainEqual(
      expect.objectContaining({
        code: 'invalid-color',
        path: 'commands[0].baseColor[3]',
        commandIndex: 0,
        field: 'baseColor',
      }),
    )
  })
})

describe('edit DSL set-pivot command', () => {
  it('accepts a stored part id with a finite local pivot', () => {
    expect(
      validateEditBatch({
        dslVersion: 1,
        baseRevision: 7,
        commands: [
          {
            type: 'set-pivot',
            partId: 'part with space',
            pivot: { x: 0, y: 0.5, z: -0.25 },
          },
        ],
      }),
    ).toEqual([])
  })

  it('requires a part id and pivot', () => {
    expect(codes({ type: 'set-pivot', partId: 'part-sign' })).toContain(
      'missing-field',
    )
    expect(codes({ type: 'set-pivot', pivot: { x: 0, y: 0, z: 0 } })).toContain(
      'missing-field',
    )
  })

  it('rejects blank ids and malformed pivots on the pivot field', () => {
    const batch = (command: unknown) => ({
      dslVersion: 1,
      baseRevision: 0,
      commands: [command],
    })

    expect(
      codes(
        batch({
          type: 'set-pivot',
          partId: '   ',
          pivot: { x: 0, y: 0, z: 0 },
        }),
      ),
    ).toContain('invalid-id')

    for (const pivot of [
      { x: 0, y: Number.NaN, z: 0 },
      { x: 0, y: Number.POSITIVE_INFINITY, z: 0 },
      { x: '0', y: 0, z: 0 },
      { x: 0, y: 0 },
    ]) {
      expect(
        validateEditBatch(
          batch({ type: 'set-pivot', partId: 'part-sign', pivot }),
        ),
      ).toContainEqual(
        expect.objectContaining({
          code: 'invalid-transform',
          field: 'pivot',
        }),
      )
    }
  })

  it('rejects unknown pivot members and command fields', () => {
    const issues = validateEditBatch({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'set-pivot',
          partId: 'part-sign',
          pivot: { x: 0, y: 0, z: 0, w: 1 },
          speed: 2,
        },
      ],
    })

    expect(issues).toContainEqual(
      expect.objectContaining({
        code: 'unknown-field',
        path: 'commands[0].speed',
        field: 'speed',
      }),
    )
    expect(issues).toContainEqual(
      expect.objectContaining({
        code: 'unknown-field',
        path: 'commands[0].pivot.w',
        field: 'pivot',
      }),
    )
  })
})

describe('edit DSL group pivot, shared rig and loop closure commands', () => {
  function batch(command: unknown): unknown {
    return { dslVersion: 1, baseRevision: 0, commands: [command] }
  }

  it('accepts exact stored group and clip ids with finite pivots', () => {
    expect(
      validateEditBatch(
        batch({
          type: 'set-group-pivot',
          groupId: 'group with space',
          pivot: { x: 0, y: 0.5, z: -0.25 },
        }),
      ),
    ).toEqual([])
    expect(
      validateEditBatch(batch({ type: 'close-loop', clipId: 'clip-loop' })),
    ).toEqual([])
    expect(
      validateEditBatch(batch({ type: 'clear-shared-rig' })),
    ).toEqual([])
  })

  it('requires group, pivot and clip ids', () => {
    expect(
      codes(batch({ type: 'set-group-pivot', pivot: { x: 0, y: 0, z: 0 } })),
    ).toContain('missing-field')
    expect(
      codes(batch({ type: 'set-group-pivot', groupId: 'group-a' })),
    ).toContain('missing-field')
    expect(codes(batch({ type: 'close-loop' }))).toContain('missing-field')
    expect(codes(batch({ type: 'close-loop', clipId: '   ' }))).toContain(
      'invalid-id',
    )
  })

  it('rejects malformed pivots and unknown fields on the new commands', () => {
    expect(
      validateEditBatch(
        batch({
          type: 'set-group-pivot',
          groupId: 'group-a',
          pivot: { x: 0, y: Number.NaN, z: 0 },
        }),
      ),
    ).toContainEqual(
      expect.objectContaining({ code: 'invalid-transform', field: 'pivot' }),
    )
    expect(
      validateEditBatch(
        batch({ type: 'clear-shared-rig', rootGroupId: 'group-a' }),
      ),
    ).toContainEqual(
      expect.objectContaining({
        code: 'unknown-field',
        path: 'commands[0].rootGroupId',
        field: 'rootGroupId',
      }),
    )
  })

  it('accepts a valid shared-rig namespace with optional boolean replace', () => {
    expect(
      validateEditBatch(
        batch({
          type: 'capture-shared-rig',
          rootGroupId: 'group-body',
          exportNamespace: 'car_2',
        }),
      ),
    ).toEqual([])
    expect(
      validateEditBatch(
        batch({
          type: 'capture-shared-rig',
          rootGroupId: 'group-body',
          exportNamespace: 'car',
          replace: false,
        }),
      ),
    ).toEqual([])
  })

  it('requires a root group id and namespace for capture', () => {
    expect(
      codes(batch({ type: 'capture-shared-rig', exportNamespace: 'car' })),
    ).toContain('missing-field')
    expect(
      codes(
        batch({ type: 'capture-shared-rig', rootGroupId: 'group-body' }),
      ),
    ).toContain('missing-field')
    expect(
      codes(
        batch({
          type: 'capture-shared-rig',
          rootGroupId: '  ',
          exportNamespace: 'car',
        }),
      ),
    ).toContain('invalid-id')
  })

  it('rejects invalid namespaces on exportNamespace with the editor grammar', () => {
    for (const exportNamespace of ['Car', '2car', 'car-rig', 'car rig', '', 7]) {
      expect(
        validateEditBatch(
          batch({
            type: 'capture-shared-rig',
            rootGroupId: 'group-body',
            exportNamespace,
          }),
        ),
        String(exportNamespace),
      ).toContainEqual(
        expect.objectContaining({
          code: 'invalid-rig-namespace',
          path: 'commands[0].exportNamespace',
          commandIndex: 0,
          field: 'exportNamespace',
        }),
      )
    }
  })

  it('keeps replace an explicit boolean', () => {
    for (const replace of ['yes', 1, null]) {
      expect(
        validateEditBatch(
          batch({
            type: 'capture-shared-rig',
            rootGroupId: 'group-body',
            exportNamespace: 'car',
            replace,
          }),
        ),
        String(replace),
      ).toContainEqual(
        expect.objectContaining({
          code: 'invalid-replace',
          path: 'commands[0].replace',
          commandIndex: 0,
          field: 'replace',
        }),
      )
    }
  })
})

describe('edit DSL discrete modeling commands', () => {
  function batch(command: unknown): unknown {
    return { dslVersion: 1, baseRevision: 0, commands: [command] }
  }

  it('accepts exact stored part, vertex and face ids with bounded parameters', () => {
    expect(
      validateEditBatch(
        batch({
          type: 'set-edge-length',
          partId: 'part awning',
          vertexIds: ['vertex-front-left', 'vertex-front-right'],
          length: 1.5,
        }),
      ),
    ).toEqual([])
    expect(
      validateEditBatch(
        batch({
          type: 'set-face-shading',
          partId: 'part-box',
          smoothShading: true,
        }),
      ),
    ).toEqual([])
    expect(
      validateEditBatch(
        batch({
          type: 'set-face-shading',
          partId: 'part-box',
          smoothShading: false,
          faceIds: ['face-box-front'],
        }),
      ),
    ).toEqual([])
    for (const direction of [0, 1]) {
      expect(
        validateEditBatch(
          batch({
            type: 'cut-face',
            partId: 'part-sign',
            faceId: 'face sign front',
            direction,
            fraction: 0.5,
          }),
        ),
      ).toEqual([])
    }
    for (const segments of [1, 2, 3]) {
      expect(
        validateEditBatch(
          batch({
            type: 'bevel-edge',
            partId: 'part-box',
            vertexIds: ['vertex-a', 'vertex-b'],
            width: 0.1,
            segments,
          }),
        ),
      ).toEqual([])
    }
  })

  it('requires a distinct vertex pair and a positive finite length or width', () => {
    for (const command of [
      { type: 'set-edge-length', partId: 'part-a', length: 1 },
      { type: 'set-edge-length', partId: 'part-a', vertexIds: ['v0'], length: 1 },
      { type: 'set-edge-length', partId: 'part-a', vertexIds: 'v0', length: 1 },
      {
        type: 'bevel-edge',
        partId: 'part-a',
        vertexIds: ['v0', 'v1', 'v2'],
        width: 0.1,
        segments: 1,
      },
    ]) {
      expect(codes(batch(command)), JSON.stringify(command)).toContain(
        command.vertexIds === undefined ? 'missing-field' : 'invalid-vertex-pair',
      )
    }
    expect(
      codes(
        batch({
          type: 'set-edge-length',
          partId: 'part-a',
          vertexIds: ['v0', 'v0'],
          length: 1,
        }),
      ),
    ).toContain('invalid-vertex-pair')
    expect(
      codes(
        batch({
          type: 'set-edge-length',
          partId: 'part-a',
          vertexIds: ['v0', '  '],
          length: 1,
        }),
      ),
    ).toContain('invalid-id')

    for (const length of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '1']) {
      expect(
        codes(
          batch({
            type: 'set-edge-length',
            partId: 'part-a',
            vertexIds: ['v0', 'v1'],
            length,
          }),
        ),
        String(length),
      ).toContain('invalid-edge-length')
    }
    expect(
      codes(
        batch({
          type: 'bevel-edge',
          partId: 'part-a',
          vertexIds: ['v0', 'v1'],
          width: 0,
          segments: 1,
        }),
      ),
    ).toContain('invalid-bevel-width')
    expect(
      codes(
        batch({
          type: 'bevel-edge',
          partId: 'part-a',
          vertexIds: ['v0', 'v1'],
          segments: 1,
        }),
      ),
    ).toContain('missing-field')
  })

  it('keeps smoothShading boolean and faceIds a nonempty unique list', () => {
    expect(
      codes(batch({ type: 'set-face-shading', partId: 'part-a' })),
    ).toContain('missing-field')
    expect(
      codes(
        batch({
          type: 'set-face-shading',
          partId: 'part-a',
          smoothShading: 'yes',
        }),
      ),
    ).toContain('invalid-smooth-shading')
    expect(
      codes(
        batch({
          type: 'set-face-shading',
          partId: 'part-a',
          smoothShading: true,
          faceIds: [],
        }),
      ),
    ).toContain('invalid-face-ids')
    expect(
      codes(
        batch({
          type: 'set-face-shading',
          partId: 'part-a',
          smoothShading: true,
          faceIds: 'face-a',
        }),
      ),
    ).toContain('invalid-face-ids')
    expect(
      validateEditBatch(
        batch({
          type: 'set-face-shading',
          partId: 'part-a',
          smoothShading: true,
          faceIds: ['face-a', 'face-a', ' '],
        }),
      ),
    ).toContainEqual(
      expect.objectContaining({
        code: 'invalid-face-ids',
        path: 'commands[0].faceIds[1]',
        field: 'faceIds',
      }),
    )
    expect(
      codes(
        batch({
          type: 'set-face-shading',
          partId: 'part-a',
          smoothShading: true,
          faceIds: ['face-a', ' '],
        }),
      ),
    ).toContain('invalid-id')
  })

  it('bounds cut direction and fraction to the editor control range', () => {
    for (const direction of [2, -1, 0.5, '0', true, null]) {
      expect(
        codes(
          batch({
            type: 'cut-face',
            partId: 'part-a',
            faceId: 'face-a',
            direction,
            fraction: 0.5,
          }),
        ),
        String(direction),
      ).toContain('invalid-cut-direction')
    }
    for (const fraction of [0, 0.04, 0.96, 1, Number.NaN, '0.5']) {
      expect(
        codes(
          batch({
            type: 'cut-face',
            partId: 'part-a',
            faceId: 'face-a',
            direction: 0,
            fraction,
          }),
        ),
        String(fraction),
      ).toContain('invalid-cut-fraction')
    }
    for (const fraction of [0.05, 0.95]) {
      expect(
        validateEditBatch(
          batch({
            type: 'cut-face',
            partId: 'part-a',
            faceId: 'face-a',
            direction: 1,
            fraction,
          }),
        ),
      ).toEqual([])
    }
    expect(
      codes(batch({ type: 'cut-face', partId: 'part-a', direction: 0, fraction: 0.5 })),
    ).toContain('missing-field')
  })

  it('keeps bevel segments to 1, 2 or 3 and rejects unknown fields', () => {
    for (const segments of [0, 4, 1.5, '2', null]) {
      expect(
        codes(
          batch({
            type: 'bevel-edge',
            partId: 'part-a',
            vertexIds: ['v0', 'v1'],
            width: 0.1,
            segments,
          }),
        ),
        String(segments),
      ).toContain('invalid-segments')
    }
    expect(
      validateEditBatch(
        batch({
          type: 'bevel-edge',
          partId: 'part-a',
          vertexIds: ['v0', 'v1'],
          width: 0.1,
          segments: 1,
          depth: 0.2,
        }),
      ),
    ).toContainEqual(
      expect.objectContaining({
        code: 'unknown-field',
        path: 'commands[0].depth',
        field: 'depth',
      }),
    )
    expect(
      validateEditBatch(
        batch({
          type: 'cut-face',
          partId: 'part-a',
          faceId: 'face-a',
          direction: 0,
          fraction: 0.5,
          segments: 2,
        }),
      ),
    ).toContainEqual(
      expect.objectContaining({ code: 'unknown-field', field: 'segments' }),
    )
  })
})

describe('edit DSL shared transform and grouping commands', () => {
  function batch(command: unknown): unknown {
    return { dslVersion: 1, baseRevision: 0, commands: [command] }
  }

  it('accepts explicit sibling/shared part lists with strict delta records', () => {
    expect(
      validateEditBatch(
        batch({
          type: 'transform-parts',
          partIds: ['part seat a', 'part-seat-b'],
          translation: { x: 0.5, y: 0, z: -1 },
        }),
      ),
    ).toEqual([])
    expect(
      validateEditBatch(
        batch({
          type: 'transform-parts',
          partIds: ['part-a', 'part-b'],
          rotation: { x: 0, y: 0, z: 0, w: 2 },
          scale: { x: 1.5, y: 1, z: 1 },
        }),
      ),
    ).toEqual([])
    expect(
      validateEditBatch(
        batch({
          type: 'group-parts',
          partIds: ['part-a', 'part-b'],
          groupId: 'group-seat',
          name: 'Seat',
        }),
      ),
    ).toEqual([])
    expect(
      validateEditBatch(
        batch({
          type: 'weld-parts',
          partIds: ['part-seat-base', 'part-seat-back'],
          destinationId: 'part-seat-base',
        }),
      ),
    ).toEqual([])
  })

  it('requires a unique part list of at least two stored ids', () => {
    for (const command of [
      { type: 'transform-parts', translation: { x: 1, y: 0, z: 0 } },
      { type: 'group-parts', groupId: 'group-a', name: 'A' },
    ]) {
      expect(codes(batch(command)), JSON.stringify(command)).toContain(
        'missing-field',
      )
    }
    for (const partIds of [
      [],
      ['part-a'],
      'part-a',
      ['part-a', 'part-a'],
      ['part-a', 'part-b', 'part-a'],
    ]) {
      expect(
        codes(
          batch({
            type: 'transform-parts',
            partIds,
            translation: { x: 1, y: 0, z: 0 },
          }),
        ),
        JSON.stringify(partIds),
      ).toContain('invalid-part-ids')
      expect(
        codes(
          batch({
            type: 'group-parts',
            partIds,
            groupId: 'group-a',
            name: 'A',
          }),
        ),
        JSON.stringify(partIds),
      ).toContain('invalid-part-ids')
    }
    expect(
      validateEditBatch(
        batch({
          type: 'transform-parts',
          partIds: ['part-a', 'part-a'],
          translation: { x: 1, y: 0, z: 0 },
        }),
      ),
    ).toContainEqual(
      expect.objectContaining({
        code: 'invalid-part-ids',
        path: 'commands[0].partIds[1]',
        field: 'partIds',
      }),
    )
    expect(
      codes(
        batch({
          type: 'group-parts',
          partIds: ['part-a', ' '],
          groupId: 'group-a',
          name: 'A',
        }),
      ),
    ).toContain('invalid-id')
  })

  it('requires at least one strict delta field for transform-parts', () => {
    expect(
      validateEditBatch(
        batch({ type: 'transform-parts', partIds: ['part-a', 'part-b'] }),
      ),
    ).toContainEqual(
      expect.objectContaining({
        code: 'invalid-transform',
        path: 'commands[0]',
        field: 'transform',
      }),
    )
    for (const translation of [
      { x: 0, y: 0 },
      { x: 0, y: 0, z: 0, w: 1 },
      { x: Number.NaN, y: 0, z: 0 },
      'east',
    ]) {
      expect(
        codes(
          batch({
            type: 'transform-parts',
            partIds: ['part-a', 'part-b'],
            translation,
          }),
        ),
        JSON.stringify(translation),
      ).toContain(
        typeof translation === 'object' &&
          translation !== null &&
          Object.keys(translation).length === 4
          ? 'unknown-field'
          : 'invalid-transform',
      )
    }
    for (const rotation of [
      { x: 0, y: 0, z: 0, w: 0 },
      { x: 0, y: 0, z: 0 },
      { x: Number.POSITIVE_INFINITY, y: 0, z: 0, w: 1 },
    ]) {
      expect(
        codes(
          batch({
            type: 'transform-parts',
            partIds: ['part-a', 'part-b'],
            rotation,
          }),
        ),
      ).toContain('invalid-transform')
    }
    for (const scale of [
      { x: 0, y: 1, z: 1 },
      { x: -1, y: 1, z: 1 },
      { x: 1, y: 1 },
      { x: 1, y: 1, z: 1, q: 1 },
      { x: Number.NaN, y: 1, z: 1 },
    ]) {
      expect(
        codes(
          batch({
            type: 'transform-parts',
            partIds: ['part-a', 'part-b'],
            scale,
          }),
        ),
        JSON.stringify(scale),
      ).toContain(
        'q' in scale ? 'unknown-field' : 'invalid-transform',
      )
    }
    expect(
      validateEditBatch(
        batch({
          type: 'transform-parts',
          partIds: ['part-a', 'part-b'],
          translation: { x: 1, y: 0, z: 0 },
          speed: 2,
        }),
      ),
    ).toContainEqual(
      expect.objectContaining({
        code: 'unknown-field',
        path: 'commands[0].speed',
        field: 'speed',
      }),
    )
  })

  it('requires a fresh stable group id and a nonblank name for group-parts', () => {
    for (const groupId of ['', 'group seat', ' group-a', '-group', 7]) {
      expect(
        codes(
          batch({
            type: 'group-parts',
            partIds: ['part-a', 'part-b'],
            groupId,
            name: 'Seat',
          }),
        ),
        String(groupId),
      ).toContain('invalid-id')
    }
    expect(
      codes(
        batch({
          type: 'group-parts',
          partIds: ['part-a', 'part-b'],
          groupId: 'group-a',
        }),
      ),
    ).toContain('missing-field')
    for (const name of ['', '  ', 'x'.repeat(121), 9]) {
      expect(
        codes(
          batch({
            type: 'group-parts',
            partIds: ['part-a', 'part-b'],
            groupId: 'group-a',
            name,
          }),
        ),
        String(name),
      ).toContain('invalid-name')
    }
    expect(
      validateEditBatch(
        batch({
          type: 'group-parts',
          partIds: ['part-a', 'part-b'],
          groupId: 'group-a',
          name: 'Seat',
          parentGroupId: null,
        }),
      ),
    ).toContainEqual(
      expect.objectContaining({
        code: 'unknown-field',
        path: 'commands[0].parentGroupId',
        field: 'parentGroupId',
      }),
    )
  })

  it('requires a unique part list and a destination reference for weld-parts', () => {
    expect(
      validateEditBatch(
        batch({ type: 'weld-parts', partIds: ['part-a', 'part-b'] }),
      ),
    ).toContainEqual(
      expect.objectContaining({
        code: 'missing-field',
        path: 'commands[0].destinationId',
        field: 'destinationId',
      }),
    )
    for (const partIds of [[], ['part-a'], ['part-a', 'part-a'], 'part-a']) {
      expect(
        codes(
          batch({
            type: 'weld-parts',
            partIds,
            destinationId: 'part-a',
          }),
        ),
        JSON.stringify(partIds),
      ).toContain('invalid-part-ids')
    }
    expect(
      codes(
        batch({
          type: 'weld-parts',
          partIds: ['part-a', 'part-b'],
          destinationId: ' ',
        }),
      ),
    ).toContain('invalid-id')
    expect(
      validateEditBatch(
        batch({
          type: 'weld-parts',
          partIds: ['part-a', 'part-b'],
          destinationId: 'part-a',
          groupId: 'group-a',
        }),
      ),
    ).toContainEqual(
      expect.objectContaining({
        code: 'unknown-field',
        path: 'commands[0].groupId',
        field: 'groupId',
      }),
    )
  })
})

describe('edit DSL delete-part and duplicate-part commands', () => {
  function batch(command: unknown): unknown {
    return { dslVersion: 1, baseRevision: 0, commands: [command] }
  }

  it('accepts stored ids, an explicit new id and optional mirror name/axis', () => {
    expect(
      validateEditBatch(
        batch({ type: 'delete-part', partId: 'part with space' }),
      ),
    ).toEqual([])
    expect(
      validateEditBatch(
        batch({
          type: 'duplicate-part',
          partId: 'part-fin',
          newPartId: 'part-fin-port',
        }),
      ),
    ).toEqual([])
    expect(
      validateEditBatch(
        batch({
          type: 'duplicate-part',
          partId: 'part-fin',
          newPartId: 'part-fin-port',
          name: 'Port fin',
          mirrorAxis: 'x',
        }),
      ),
    ).toEqual([])
  })

  it('requires the referenced part and an explicit stable new id', () => {
    expect(codes(batch({ type: 'delete-part' }))).toContain('missing-field')
    expect(codes(batch({ type: 'duplicate-part', partId: 'part-fin' }))).toContain(
      'missing-field',
    )
    expect(
      codes(batch({ type: 'duplicate-part', newPartId: 'part-fin-port' })),
    ).toContain('missing-field')
    expect(
      codes(
        batch({
          type: 'duplicate-part',
          partId: 'part-fin',
          newPartId: '-bad',
        }),
      ),
    ).toContain('invalid-id')
  })

  it('rejects a bad mirror axis, blank name and unknown fields', () => {
    expect(
      codes(
        batch({
          type: 'duplicate-part',
          partId: 'part-fin',
          newPartId: 'part-fin-port',
          mirrorAxis: 'w',
        }),
      ),
    ).toContain('invalid-axis')
    expect(
      codes(
        batch({
          type: 'duplicate-part',
          partId: 'part-fin',
          newPartId: 'part-fin-port',
          name: '   ',
        }),
      ),
    ).toContain('invalid-name')

    const issues = validateEditBatch(
      batch({
        type: 'duplicate-part',
        partId: 'part-fin',
        newPartId: 'part-fin-port',
        speed: 2,
      }),
    )
    expect(issues).toContainEqual(
      expect.objectContaining({
        code: 'unknown-field',
        path: 'commands[0].speed',
        field: 'speed',
      }),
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

  it('rejects sparse four-slot color arrays from the direct API', () => {
    const sparse = new Array(4) as unknown[]
    sparse[0] = 1
    sparse[2] = 3
    sparse[3] = 255

    expect(codes(fillBatchWithColor(sparse))).toContain('invalid-color')
    expect(codes(fillBatchWithColor([1, undefined, 3, 255]))).toContain(
      'invalid-color',
    )
    // Parsed JSON is dense, so the legacy wire behavior is unchanged.
    expect(codes(fillBatchWithColor(JSON.parse('[1,2,3,255]')))).toEqual([])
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

function addBatch(overrides: Record<string, unknown> = {}): EditBatchRequest {
  return {
    dslVersion: EDIT_DSL_VERSION,
    baseRevision: 0,
    commands: [
      {
        type: 'add-part',
        primitive: 'box',
        position: { x: 0, y: 0, z: 0 },
        ...overrides,
      },
    ],
  } as EditBatchRequest
}

function transformBatch(
  fields: Record<string, unknown>,
): EditBatchRequest {
  return {
    dslVersion: EDIT_DSL_VERSION,
    baseRevision: 2,
    commands: [
      {
        type: 'transform-part',
        partId: 'part-box',
        ...fields,
      },
    ],
  } as EditBatchRequest
}

describe('edit DSL add-part command', () => {
  it('accepts every canonical primitive kind with explicit placement', () => {
    for (const primitive of PRIMITIVE_KINDS) {
      expect(
        validateEditBatch(
          addBatch({
            primitive,
            position: { x: 1.5, y: -2, z: 3 },
            rotation: { x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2 },
            scale: { x: 2, y: 0.5, z: 1 },
          }),
        ),
      ).toEqual([])
    }
  })

  it('requires the primitive name and position', () => {
    const missingPrimitive = addBatch()
    delete (missingPrimitive.commands[0] as unknown as Record<string, unknown>)
      .primitive
    expect(validateEditBatch(missingPrimitive)).toContainEqual(
      expect.objectContaining({
        code: 'missing-field',
        path: 'commands[0].primitive',
        commandIndex: 0,
        field: 'primitive',
      }),
    )

    const missingPosition = addBatch()
    delete (missingPosition.commands[0] as unknown as Record<string, unknown>)
      .position
    expect(validateEditBatch(missingPosition)).toContainEqual(
      expect.objectContaining({
        code: 'missing-field',
        path: 'commands[0].position',
        commandIndex: 0,
        field: 'position',
      }),
    )
  })

  it('rejects unknown primitives', () => {
    for (const primitive of ['cube', 'Box', '', null, 3]) {
      expect(
        validateEditBatch(addBatch({ primitive })),
      ).toContainEqual(
        expect.objectContaining({
          code: 'unknown-primitive',
          path: 'commands[0].primitive',
          commandIndex: 0,
          field: 'primitive',
        }),
      )
    }
  })

  it('rejects malformed positions, rotations and scales', () => {
    const cases: Array<Record<string, unknown>> = [
      { position: null },
      { position: { x: 0, y: 0 } },
      { position: { x: 0, y: 0, z: Infinity } },
      { rotation: { x: 0, y: 0, z: 0, w: 0 } },
      { rotation: { x: 0, y: NaN, z: 0, w: 1 } },
      { scale: { x: 1, y: 0, z: 1 } },
      { scale: { x: -1, y: 1, z: 1 } },
      { scale: { x: 1, y: 1 } },
    ]

    for (const fields of cases) {
      const issues = validateEditBatch(addBatch(fields))
      expect(issues).toContainEqual(
        expect.objectContaining({
          code: 'invalid-transform',
          path: expect.stringMatching(/^commands\[0\]\.(position|rotation|scale)/),
          commandIndex: 0,
        }),
      )
    }
  })

  it('accepts optional name, baseColor and parentGroupId', () => {
    expect(
      validateEditBatch(
        addBatch({
          name: 'Weevil thorax',
          baseColor: [18, 52, 86, 255],
          parentGroupId: 'group-body',
        }),
      ),
    ).toEqual([])
    expect(
      validateEditBatch(addBatch({ parentGroupId: null })),
    ).toEqual([])
  })

  it('rejects malformed names, colours and parent references', () => {
    const cases: Array<{ fields: Record<string, unknown>; expected: object }> = [
      {
        fields: { name: '' },
        expected: expect.objectContaining({
          code: 'invalid-name',
          path: 'commands[0].name',
          commandIndex: 0,
          field: 'name',
        }),
      },
      {
        fields: { name: '   ' },
        expected: expect.objectContaining({
          code: 'invalid-name',
          path: 'commands[0].name',
          commandIndex: 0,
          field: 'name',
        }),
      },
      {
        fields: { name: 'x'.repeat(MAX_CLIP_NAME_LENGTH + 1) },
        expected: expect.objectContaining({
          code: 'invalid-name',
          path: 'commands[0].name',
          commandIndex: 0,
          field: 'name',
        }),
      },
      {
        fields: { baseColor: [0, 0, 0] },
        expected: expect.objectContaining({
          code: 'invalid-color',
          path: 'commands[0].baseColor',
          commandIndex: 0,
          field: 'baseColor',
        }),
      },
      {
        fields: { baseColor: [0, 0, 0, 1.5] },
        expected: expect.objectContaining({
          code: 'invalid-color',
          path: 'commands[0].baseColor[3]',
          commandIndex: 0,
          field: 'baseColor',
        }),
      },
      {
        fields: { parentGroupId: '' },
        expected: expect.objectContaining({
          code: 'invalid-id',
          path: 'commands[0].parentGroupId',
          commandIndex: 0,
          field: 'parentGroupId',
        }),
      },
      {
        fields: { parentGroupId: 7 },
        expected: expect.objectContaining({
          code: 'invalid-id',
          path: 'commands[0].parentGroupId',
          commandIndex: 0,
          field: 'parentGroupId',
        }),
      },
    ]

    for (const { fields, expected } of cases) {
      expect(validateEditBatch(addBatch(fields))).toContainEqual(expected)
    }
  })

  it('accepts segments 8, 16 and 32 for cylinder, tube and sphere only', () => {
    for (const primitive of ['cylinder', 'tube', 'sphere']) {
      for (const segments of [8, 16, 32]) {
        expect(
          validateEditBatch(addBatch({ primitive, segments })),
        ).toEqual([])
      }
    }
    // Omission keeps the pre-existing default requests valid.
    for (const primitive of PRIMITIVE_KINDS) {
      expect(validateEditBatch(addBatch({ primitive }))).toEqual([])
    }
  })

  it('rejects invalid segment values with invalid-segments', () => {
    for (const segments of [0, 7, 9, 12, 33, 16.5, '16', null, true, NaN]) {
      expect(
        validateEditBatch(
          addBatch({ primitive: 'tube', segments }),
        ),
      ).toContainEqual(
        expect.objectContaining({
          code: 'invalid-segments',
          path: 'commands[0].segments',
          commandIndex: 0,
          field: 'segments',
        }),
      )
    }
  })

  it('rejects segments on non-round primitives with invalid-segments', () => {
    for (const primitive of PRIMITIVE_KINDS) {
      if (primitive === 'cylinder' || primitive === 'tube' || primitive === 'sphere') {
        continue
      }
      for (const segments of [8, 16, 32]) {
        expect(
          validateEditBatch(addBatch({ primitive, segments })),
        ).toContainEqual(
          expect.objectContaining({
            code: 'invalid-segments',
            path: 'commands[0].segments',
            commandIndex: 0,
            field: 'segments',
          }),
        )
      }
    }
  })

  it('accepts smoothShading booleans for cylinder, tube and sphere only', () => {
    for (const primitive of ['cylinder', 'tube', 'sphere']) {
      for (const smoothShading of [true, false]) {
        expect(
          validateEditBatch(addBatch({ primitive, smoothShading })),
        ).toEqual([])
      }
    }
    for (const primitive of PRIMITIVE_KINDS) {
      if (primitive === 'cylinder' || primitive === 'tube' || primitive === 'sphere') {
        continue
      }
      expect(
        validateEditBatch(addBatch({ primitive, smoothShading: true })),
      ).toContainEqual(
        expect.objectContaining({
          code: 'invalid-smooth-shading',
          path: 'commands[0].smoothShading',
          commandIndex: 0,
          field: 'smoothShading',
        }),
      )
    }
  })

  it('rejects non-boolean smoothShading with invalid-smooth-shading', () => {
    for (const smoothShading of ['yes', 1, null, {}, []]) {
      expect(
        validateEditBatch(addBatch({ primitive: 'tube', smoothShading })),
      ).toContainEqual(
        expect.objectContaining({
          code: 'invalid-smooth-shading',
          path: 'commands[0].smoothShading',
          commandIndex: 0,
          field: 'smoothShading',
        }),
      )
    }
  })

  it('rejects unknown add-part fields', () => {
    expect(validateEditBatch(addBatch({ speed: 2 }))).toContainEqual(
      expect.objectContaining({
        code: 'unknown-field',
        path: 'commands[0].speed',
        commandIndex: 0,
        field: 'speed',
      }),
    )
  })
})

describe('edit DSL transform-part command', () => {
  it('accepts each transform field alone and together', () => {
    expect(
      validateEditBatch(transformBatch({ position: { x: 1, y: 2, z: 3 } })),
    ).toEqual([])
    expect(
      validateEditBatch(
        transformBatch({ rotation: { x: 0, y: 0, z: 0, w: 1 } }),
      ),
    ).toEqual([])
    expect(
      validateEditBatch(transformBatch({ scale: { x: 2, y: 2, z: 2 } })),
    ).toEqual([])
    expect(
      validateEditBatch(
        transformBatch({
          position: { x: 1, y: 2, z: 3 },
          rotation: { x: 0, y: 1, z: 0, w: 0 },
          scale: { x: 2, y: 2, z: 2 },
        }),
      ),
    ).toEqual([])
  })

  it('requires a part id and at least one transform field', () => {
    const missingId = transformBatch({ position: { x: 0, y: 0, z: 0 } })
    delete (missingId.commands[0] as unknown as Record<string, unknown>).partId
    expect(validateEditBatch(missingId)).toContainEqual(
      expect.objectContaining({
        code: 'missing-field',
        path: 'commands[0].partId',
        commandIndex: 0,
        field: 'partId',
      }),
    )

    expect(validateEditBatch(transformBatch({}))).toContainEqual(
      expect.objectContaining({
        code: 'invalid-transform',
        path: 'commands[0]',
        commandIndex: 0,
        field: 'transform',
      }),
    )
  })

  it('rejects invalid fields, ids and transform values', () => {
    expect(
      validateEditBatch(transformBatch({ position: { x: 0, y: 0, z: 0 }, speed: 1 })),
    ).toContainEqual(
      expect.objectContaining({
        code: 'unknown-field',
        path: 'commands[0].speed',
        commandIndex: 0,
        field: 'speed',
      }),
    )

    expect(
      validateEditBatch(transformBatch({ partId: 'bad id', scale: { x: 1, y: 1, z: 1 } })),
    ).toContainEqual(
      expect.objectContaining({
        code: 'invalid-id',
        path: 'commands[0].partId',
        commandIndex: 0,
        field: 'partId',
      }),
    )

    expect(
      validateEditBatch(transformBatch({ scale: { x: 1, y: 1, z: 0 } })),
    ).toContainEqual(
      expect.objectContaining({
        code: 'invalid-transform',
        path: 'commands[0].scale.z',
        commandIndex: 0,
        field: 'scale',
      }),
    )
  })
})

describe('edit DSL group commands', () => {
  it('accepts root and nested create-group commands with optional transforms', () => {
    expect(
      validateEditBatch(
        commandBatch({
          type: 'create-group',
          groupId: 'group-body',
          name: 'Body',
        }),
      ),
    ).toEqual([])
    expect(
      validateEditBatch(
        commandBatch({
          type: 'create-group',
          groupId: 'group-arm',
          name: 'Arm',
          parentGroupId: 'group-body',
          position: { x: 1, y: 2, z: 3 },
          rotation: { x: 0, y: 1, z: 0, w: 0 },
          scale: { x: 2, y: 2, z: 2 },
        }),
      ),
    ).toEqual([])
    expect(
      validateEditBatch(
        commandBatch({
          type: 'create-group',
          groupId: 'group-root',
          name: 'Root',
          parentGroupId: null,
        }),
      ),
    ).toEqual([])
  })

  it('requires a new stable id, a display name and valid parent and transform fields', () => {
    expect(commandCodes({ type: 'create-group', name: 'Body' })).toContain(
      'missing-field',
    )
    expect(
      commandCodes({ type: 'create-group', groupId: 'group-body' }),
    ).toContain('missing-field')
    expect(
      commandCodes({
        type: 'create-group',
        groupId: 'group-body',
        name: '   ',
      }),
    ).toContain('invalid-name')
    expect(
      commandCodes({
        type: 'create-group',
        groupId: 'bad id',
        name: 'Body',
      }),
    ).toContain('invalid-id')
    expect(
      commandCodes({
        type: 'create-group',
        groupId: 'group-body',
        name: 'Body',
        parentGroupId: '   ',
      }),
    ).toContain('invalid-id')
    expect(
      commandCodes({
        type: 'create-group',
        groupId: 'group-body',
        name: 'Body',
        parentGroupId: 4,
      }),
    ).toContain('invalid-id')
    expect(
      commandCodes({
        type: 'create-group',
        groupId: 'group-body',
        name: 'Body',
        scale: { x: 1, y: 0, z: 1 },
      }),
    ).toContain('invalid-transform')
    expect(
      commandCodes({
        type: 'create-group',
        groupId: 'group-body',
        name: 'Body',
        speed: 1,
      }),
    ).toContain('unknown-field')
  })

  it('accepts reparent-node with a stored node id and a nullable parent', () => {
    expect(
      validateEditBatch(
        commandBatch({
          type: 'reparent-node',
          nodeId: 'part with space',
          parentGroupId: 'group-body',
        }),
      ),
    ).toEqual([])
    expect(
      validateEditBatch(
        commandBatch({
          type: 'reparent-node',
          nodeId: 'group-arm',
          parentGroupId: null,
        }),
      ),
    ).toEqual([])
  })

  it('requires both reparent-node fields and rejects blank parents', () => {
    expect(commandCodes({ type: 'reparent-node', parentGroupId: null })).toContain(
      'missing-field',
    )
    expect(commandCodes({ type: 'reparent-node', nodeId: 'part-sign' })).toContain(
      'missing-field',
    )
    expect(
      commandCodes({
        type: 'reparent-node',
        nodeId: '   ',
        parentGroupId: 'group-body',
      }),
    ).toContain('invalid-id')
    expect(
      commandCodes({
        type: 'reparent-node',
        nodeId: 'part-sign',
        parentGroupId: '   ',
      }),
    ).toContain('invalid-id')
  })

  it('accepts each transform-group field alone and together', () => {
    expect(
      validateEditBatch(
        commandBatch({
          type: 'transform-group',
          groupId: 'group-body',
          position: { x: 1, y: 2, z: 3 },
        }),
      ),
    ).toEqual([])
    expect(
      validateEditBatch(
        commandBatch({
          type: 'transform-group',
          groupId: 'group-body',
          rotation: { x: 0, y: 0, z: 0, w: 1 },
        }),
      ),
    ).toEqual([])
    expect(
      validateEditBatch(
        commandBatch({
          type: 'transform-group',
          groupId: 'group-body',
          scale: { x: 2, y: 2, z: 2 },
        }),
      ),
    ).toEqual([])
  })

  it('requires a group id and at least one transform-group field', () => {
    expect(
      commandCodes({
        type: 'transform-group',
        position: { x: 0, y: 0, z: 0 },
      }),
    ).toContain('missing-field')
    expect(
      commandCodes({ type: 'transform-group', groupId: 'group-body' }),
    ).toContain('invalid-transform')
    expect(
      commandCodes({
        type: 'transform-group',
        groupId: 'bad id',
        position: { x: 0, y: 0, z: 0 },
      }),
    ).toContain('invalid-id')
    expect(
      commandCodes({
        type: 'transform-group',
        groupId: 'group-body',
        rotation: { x: 0, y: 0, z: 0, w: 0 },
      }),
    ).toContain('invalid-transform')
  })
})

function commandBatch(...commands: unknown[]): EditBatchRequest {
  return {
    dslVersion: EDIT_DSL_VERSION,
    baseRevision: 0,
    commands: commands as EditCommand[],
  }
}

function commandCodes(...commands: unknown[]): EditDslIssueCode[] {
  return validateEditBatch(commandBatch(...commands)).map((issue) => issue.code)
}

describe('edit DSL create-clip command', () => {
  it('accepts explicit and defaulted clips and Unicode name boundaries', () => {
    expect(
      validateEditBatch(
        commandBatch({
          type: 'create-clip',
          clipId: 'clip-wave',
          name: 'Wave',
          endFrame: 48,
          loop: true,
        }),
      ),
    ).toEqual([])
    expect(
      validateEditBatch(
        commandBatch({
          type: 'create-clip',
          clipId: 'clip-idle',
          name: `  ${'😀'.repeat(MAX_CLIP_NAME_LENGTH - 2)}`,
        }),
      ),
    ).toEqual([])
  })

  it('requires the new-id grammar only for the chosen clip id', () => {
    for (const clipId of [
      '',
      '  ',
      'clip wave',
      'clip/wave',
      'ümlaut',
      'x'.repeat(MAX_STABLE_ID_LENGTH + 1),
      null,
      42,
    ]) {
      expect(
        commandCodes({ type: 'create-clip', clipId, name: 'Wave' }),
      ).toContain('invalid-id')
    }
  })

  it('rejects blank and oversized names while preserving inner whitespace', () => {
    for (const name of ['', '   ', '😀'.repeat(MAX_CLIP_NAME_LENGTH + 1), null, 42]) {
      expect(
        commandCodes({ type: 'create-clip', clipId: 'clip-a', name }),
      ).toContain('invalid-name')
    }

    expect(
      validateEditBatch(
        commandBatch({
          type: 'create-clip',
          clipId: 'clip-a',
          name: '  Two  Words  ',
        }),
      ),
    ).toEqual([])
  })

  it('rejects malformed end frames and loop flags', () => {
    for (const endFrame of [0, -1, 1.5, NaN, Infinity, '24']) {
      expect(
        commandCodes({
          type: 'create-clip',
          clipId: 'clip-a',
          name: 'Wave',
          endFrame,
        }),
      ).toContain('invalid-frame')
    }

    for (const loop of ['true', 1, null]) {
      expect(
        commandCodes({
          type: 'create-clip',
          clipId: 'clip-a',
          name: 'Wave',
          loop,
        }),
      ).toContain('invalid-loop')
    }
  })

  it('rejects unknown fields and missing required fields', () => {
    const unknown = validateEditBatch({
      ...commandBatch(),
      commands: [
        {
          type: 'create-clip',
          clipId: 'clip-a',
          name: 'Wave',
          fps: 24,
        },
      ],
    })
    expect(unknown).toContainEqual(
      expect.objectContaining({
        code: 'unknown-field',
        path: 'commands[0].fps',
        commandIndex: 0,
        field: 'fps',
      }),
    )

    const missing = validateEditBatch({
      ...commandBatch(),
      commands: [{ type: 'create-clip' }],
    })
    expect(missing).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'missing-field',
          path: 'commands[0].clipId',
          field: 'clipId',
        }),
        expect.objectContaining({
          code: 'missing-field',
          path: 'commands[0].name',
          field: 'name',
        }),
      ]),
    )
  })
})

describe('edit DSL update-clip and delete-clip commands', () => {
  it('accepts each metadata field and stored ids with spaces', () => {
    expect(
      validateEditBatch(
        commandBatch(
          { type: 'update-clip', clipId: 'clip wave', name: 'Wave 2' },
          { type: 'update-clip', clipId: 'clip wave', endFrame: 96 },
          { type: 'update-clip', clipId: 'clip wave', loop: false },
        ),
      ),
    ).toEqual([])
  })

  it('requires at least one metadata field at the command type', () => {
    expect(
      validateEditBatch(commandBatch({ type: 'update-clip', clipId: 'clip-a' })),
    ).toContainEqual(
      expect.objectContaining({
        code: 'invalid-clip-update',
        path: 'commands[0].type',
        commandIndex: 0,
        field: 'type',
      }),
    )
  })

  it('rejects invalid metadata values and unknown fields', () => {
    expect(
      commandCodes({ type: 'update-clip', clipId: 'clip-a', name: '  ' }),
    ).toContain('invalid-name')
    expect(
      commandCodes({ type: 'update-clip', clipId: 'clip-a', endFrame: 0 }),
    ).toContain('invalid-frame')
    expect(
      commandCodes({ type: 'update-clip', clipId: 'clip-a', loop: 'yes' }),
    ).toContain('invalid-loop')

    expect(
      validateEditBatch({
        ...commandBatch(),
        commands: [
          { type: 'update-clip', clipId: 'clip-a', name: 'Wave', speed: 2 },
        ],
      }),
    ).toContainEqual(
      expect.objectContaining({
        code: 'unknown-field',
        path: 'commands[0].speed',
        field: 'speed',
      }),
    )
  })

  it('accepts stored delete ids and rejects blank ones', () => {
    expect(
      validateEditBatch(
        commandBatch({ type: 'delete-clip', clipId: 'clip wave' }),
      ),
    ).toEqual([])
    expect(
      commandCodes({ type: 'delete-clip', clipId: '   ' }),
    ).toContain('invalid-id')
  })
})

function pose(
  overrides: Record<string, unknown> = {},
): EditCommand {
  return {
    type: 'set-key',
    clipId: 'clip-a',
    nodeId: 'part-a',
    frame: 0,
    position: { x: 0, y: 1, z: 2 },
    rotation: { x: 0, y: 0, z: 0, w: 2 },
    ...overrides,
  } as EditCommand
}

describe('edit DSL set-key command', () => {
  it('accepts frame zero, stored ids with spaces and any nonzero quaternion', () => {
    expect(
      validateEditBatch(
        commandBatch(
          pose({ nodeId: 'part with space', frame: 0 }),
          pose({ frame: 24, rotation: { x: 0, y: 0, z: 0, w: 0.5 } }),
        ),
      ),
    ).toEqual([])
  })

  it('rejects malformed frames and unsafe integers', () => {
    for (const frame of [-1, 1.5, NaN, Infinity, '0', Number.MAX_SAFE_INTEGER + 1]) {
      expect(commandCodes(pose({ frame }))).toContain('invalid-frame')
    }
  })

  it('rejects unknown nested position and rotation members', () => {
    const positionIssue = validateEditBatch(
      commandBatch(pose({ position: { x: 0, y: 0, z: 0, q: 1 } })),
    )
    expect(positionIssue).toContainEqual(
      expect.objectContaining({
        code: 'unknown-field',
        path: 'commands[0].position.q',
        commandIndex: 0,
        field: 'position',
      }),
    )

    const rotationIssue = validateEditBatch(
      commandBatch(pose({ rotation: { x: 0, y: 0, z: 0, w: 1, a: 1 } })),
    )
    expect(rotationIssue).toContainEqual(
      expect.objectContaining({
        code: 'unknown-field',
        path: 'commands[0].rotation.a',
        commandIndex: 0,
        field: 'rotation',
      }),
    )
  })

  it('rejects zero, nonfinite and overflowing rotations', () => {
    for (const rotation of [
      { x: 0, y: 0, z: 0, w: 0 },
      { x: 0, y: NaN, z: 0, w: 1 },
      { x: 0, y: Infinity, z: 0, w: 1 },
      { x: 1e308, y: 1e308, z: 1e308, w: 1e308 },
      { x: 0, y: 0, z: 0 },
    ]) {
      expect(commandCodes(pose({ rotation }))).toContain('invalid-transform')
    }
  })

  it('accepts an optional finite scale and rejects malformed scales', () => {
    expect(
      validateEditBatch(
        commandBatch(pose({ scale: { x: 2, y: 0.5, z: -1 } })),
      ),
    ).toEqual([])

    for (const scale of [
      { x: 0, y: Infinity, z: 0 },
      { x: NaN, y: 1, z: 1 },
      { x: 1, y: 1 },
      'unit',
    ]) {
      expect(commandCodes(pose({ scale }))).toContain('invalid-transform')
    }

    expect(
      commandCodes(pose({ scale: { x: 1, y: 1, z: 1, w: 1 } })),
    ).toContain('unknown-field')
  })

  it('rejects nonfinite positions and missing pose members', () => {
    expect(
      commandCodes(pose({ position: { x: 0, y: Infinity, z: 0 } })),
    ).toContain('invalid-transform')

    const missing = validateEditBatch({
      ...commandBatch(),
      commands: [
        {
          type: 'set-key',
          clipId: 'clip-a',
          nodeId: 'part-a',
          frame: 0,
        },
      ],
    })
    expect(missing).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'missing-field', field: 'position' }),
        expect.objectContaining({ code: 'missing-field', field: 'rotation' }),
      ]),
    )
  })

  it('rejects blank node ids while accepting legacy spaces', () => {
    expect(commandCodes(pose({ nodeId: '   ' }))).toContain('invalid-id')
    expect(commandCodes(pose({ nodeId: 'part with space' }))).not.toContain(
      'invalid-id',
    )
  })
})

describe('edit DSL move-key and delete-key commands', () => {
  it('accepts explicit frames including zero', () => {
    expect(
      validateEditBatch(
        commandBatch(
          {
            type: 'move-key',
            clipId: 'clip-a',
            nodeId: 'part-a',
            fromFrame: 0,
            toFrame: 12,
          },
          {
            type: 'delete-key',
            clipId: 'clip-a',
            nodeId: 'part-a',
            frame: 12,
          },
        ),
      ),
    ).toEqual([])
  })

  it('rejects negative and noninteger frames', () => {
    expect(
      commandCodes({
        type: 'move-key',
        clipId: 'clip-a',
        nodeId: 'part-a',
        fromFrame: -1,
        toFrame: 2,
      }),
    ).toContain('invalid-frame')
    expect(
      commandCodes({
        type: 'move-key',
        clipId: 'clip-a',
        nodeId: 'part-a',
        fromFrame: 1,
        toFrame: 1.5,
      }),
    ).toContain('invalid-frame')
    expect(
      commandCodes({
        type: 'delete-key',
        clipId: 'clip-a',
        nodeId: 'part-a',
        frame: -2,
      }),
    ).toContain('invalid-frame')
  })
})

describe('edit DSL make-face-paintable command', () => {
  it('accepts stored face ids with spaces and rejects blank ids', () => {
    expect(
      validateEditBatch(
        commandBatch({ type: 'make-face-paintable', faceId: 'face with space' }),
      ),
    ).toEqual([])
    expect(
      commandCodes({ type: 'make-face-paintable', faceId: '   ' }),
    ).toContain('invalid-id')
  })
})

function drawShape(
  overrides: Record<string, unknown> = {},
): EditCommand {
  return {
    type: 'draw-face-shape',
    faceId: 'face-a',
    kind: 'line',
    start: { x: 0, y: 0 },
    end: { x: 10, y: 10 },
    color: [1, 2, 3, 255],
    ...overrides,
  } as EditCommand
}

describe('edit DSL draw-face-shape command', () => {
  it('accepts image space by default and explicit face space', () => {
    expect(validateEditBatch(commandBatch(drawShape()))).toEqual([])
    expect(
      validateEditBatch(
        commandBatch(
          drawShape({ kind: 'rectangle', space: 'image' }),
          drawShape({
            kind: 'rectangle',
            space: 'face',
            start: { x: 0, y: 0 },
            end: { x: 1, y: 0.5 },
          }),
          drawShape({ kind: 'filled-rectangle', start: { x: 2, y: 2 }, end: { x: 6, y: 5 } }),
          drawShape({
            kind: 'filled-ellipse',
            space: 'face',
            start: { x: 0.1, y: 0.2 },
            end: { x: 0.9, y: 0.8 },
          }),
        ),
      ),
    ).toEqual([])
  })

  it('rejects unknown shapes and coordinate spaces', () => {
    expect(commandCodes(drawShape({ kind: 'arrow' }))).toContain('invalid-shape')
    expect(commandCodes(drawShape({ space: 'uv' }))).toContain(
      'invalid-coordinate-space',
    )
  })

  it('rejects image endpoints that are negative, fractional or unsafe', () => {
    const cases: Array<[EditCommand, string]> = [
      [drawShape({ start: { x: -1, y: 0 } }), 'start.x'],
      [drawShape({ end: { x: 1.5, y: 0 } }), 'end.x'],
      [
        drawShape({ end: { x: Number.MAX_SAFE_INTEGER + 1, y: 0 } }),
        'end.x',
      ],
    ]

    for (const [command, path] of cases) {
      const issues = validateEditBatch(commandBatch(command))
      expect(issues).toContainEqual(
        expect.objectContaining({
          code: 'invalid-pixel-coordinate',
          path: `commands[0].${path}`,
          commandIndex: 0,
          field: path.split('.')[0],
        }),
      )
    }
  })

  it('rejects face endpoints outside 0..1 and image points under default space', () => {
    expect(
      commandCodes(
        drawShape({ space: 'face', start: { x: 1.5, y: 0 } }),
      ),
    ).toContain('invalid-pixel-coordinate')
    expect(
      commandCodes(
        drawShape({ space: 'face', end: { x: 0.5, y: NaN } }),
      ),
    ).toContain('invalid-pixel-coordinate')
    expect(
      commandCodes(drawShape({ start: { x: 0.5, y: 0 } })),
    ).toContain('invalid-pixel-coordinate')
  })

  it('rejects unknown point members and missing required fields', () => {
    expect(
      validateEditBatch(commandBatch(drawShape({ start: { x: 0, y: 0, z: 1 } }))),
    ).toContainEqual(
      expect.objectContaining({
        code: 'unknown-field',
        path: 'commands[0].start.z',
        commandIndex: 0,
        field: 'start',
      }),
    )

    const missing = validateEditBatch({
      ...commandBatch(),
      commands: [
        {
          type: 'draw-face-shape',
          faceId: 'face-a',
          kind: 'line',
          end: { x: 1, y: 1 },
          color: [1, 2, 3, 255],
        },
      ],
    })
    expect(missing).toContainEqual(
      expect.objectContaining({
        code: 'missing-field',
        path: 'commands[0].start',
        field: 'start',
      }),
    )
  })

  it('rejects malformed colours and unknown top-level fields', () => {
    expect(commandCodes(drawShape({ color: [1, 2, 3] }))).toContain(
      'invalid-color',
    )
    expect(commandCodes(drawShape({ width: 2 }))).toContain('unknown-field')
  })
})

describe('edit DSL inspection query validation', () => {
  it('accepts the nine strict query shapes and cursors', () => {
    const queries = [
      { kind: 'summary' },
      { kind: 'parts' },
      { kind: 'parts', groupId: 'group-a', fields: ['name', 'position'] },
      {
        kind: 'parts',
        groupId: 'group-a',
        includeDescendants: true,
        fields: [],
        cursor: { revision: 7, offset: 64 },
      },
      { kind: 'parts', partId: 'part-a', fields: ['id', 'bounds'] },
      { kind: 'faces' },
      { kind: 'faces', partId: 'part-a', fields: ['baseColor'] },
      {
        kind: 'faces',
        groupId: 'group-a',
        includeDescendants: false,
        fields: ['id', 'partId', 'paintable'],
        cursor: { revision: 7, offset: 64 },
      },
      { kind: 'summary', cursor: { revision: 0, offset: 1 } },
      { kind: 'clips' },
      { kind: 'clips', cursor: { revision: 0, offset: 1 } },
      { kind: 'clips', includeLibraryEligibility: true },
      { kind: 'clips', includeLibraryEligibility: false },
      { kind: 'shared-rig' },
      { kind: 'shared-rig', cursor: { revision: 7, offset: 64 } },
      { kind: 'keys', clipId: 'clip with space' },
      {
        kind: 'keys',
        clipId: 'clip-a',
        cursor: { revision: 7, offset: 64 },
      },
      { kind: 'keys', clipId: 'clip-a', nodeId: 'part-a' },
      {
        kind: 'keys',
        clipId: 'clip-a',
        nodeId: 'group-a',
        includeDescendants: true,
        cursor: { revision: 7, offset: 64 },
      },
      { kind: 'groups' },
      { kind: 'groups', cursor: { revision: 7, offset: 64 } },
      { kind: 'groups', parentGroupId: 'group-a' },
      {
        kind: 'groups',
        parentGroupId: 'group-a',
        includeDescendants: true,
        cursor: { revision: 7, offset: 64 },
      },
      { kind: 'face-paint', faceId: 'face with space' },
      { kind: 'intersections' },
      { kind: 'intersections', nodeIds: ['part-a', 'part b'] },
      {
        kind: 'intersections',
        nodeIds: [],
        cursor: { revision: 7, offset: 64 },
      },
      { kind: 'part-topology', partId: 'part wall', element: 'vertices' },
      { kind: 'part-topology', partId: 'part-wall', element: 'edges' },
      {
        kind: 'part-topology',
        partId: 'part-wall',
        element: 'faces',
        cursor: { revision: 7, offset: 64 },
      },
    ]

    for (const query of queries) {
      expect(validateInspectionQuery(query)).toEqual([])
      expect(parseInspectionQuery(query)).toBe(query)
    }
  })

  it('rejects malformed envelopes, kinds and unknown fields', () => {
    for (const query of [
      null,
      [],
      {},
      { kind: 3 },
      { kind: 'frames' },
      { kind: 'summary', faceId: 'face-a' },
      { kind: 'summary', cursor: { revision: 7, offset: 0 } },
      { kind: 'clips', clipId: 'clip-a' },
      { kind: 'keys' },
      { kind: 'keys', clipId: 'clip-a', includeDescendants: true },
      { kind: 'keys', clipId: 'clip-a', includeDescendants: 'yes' },
      { kind: 'keys', clipId: 'clip-a', nodeId: '   ' },
      { kind: 'keys', clipId: 'clip-a', nodeId: 3 },
      { kind: 'keys', clipId: 'clip-a', nodeIds: [] },
      { kind: 'keys', clipId: 'clip-a', nodeIds: ['part-a', 'part-a'] },
      { kind: 'keys', clipId: 'clip-a', nodeIds: Array.from({ length: 33 }, (_, i) => `part-${i}`) },
      { kind: 'keys', clipId: 'clip-a', nodeIds: ['part-a'], nodeId: 'part-a' },
      { kind: 'keys', clipId: 'clip-a', channels: [] },
      { kind: 'keys', clipId: 'clip-a', channels: ['position', 'position'] },
      { kind: 'keys', clipId: 'clip-a', channels: ['velocity'] },
      { kind: 'keys', clipId: 'clip-a', subtree: true },
      { kind: 'groups', parentGroupId: '   ' },
      { kind: 'groups', parentGroupId: 3 },
      { kind: 'groups', includeDescendants: true },
      { kind: 'groups', parentGroupId: 'group-a', includeDescendants: 'yes' },
      { kind: 'groups', groupId: 'group-a' },
      { kind: 'groups', nodeId: 'part-a' },
      { kind: 'face-paint' },
      { kind: 'face-paint', faceId: 'face-a', cursor: { revision: 0, offset: 1 } },
      { kind: 'intersections', faceId: 'face-a' },
      { kind: 'intersections', nodeIds: 'part-a' },
      { kind: 'intersections', nodeIds: ['part-a', '  '] },
      { kind: 'intersections', nodeIds: [3] },
      { kind: 'shared-rig', clipId: 'clip-a' },
      { kind: 'shared-rig', includeLibraryEligibility: true },
      { kind: 'part-topology', element: 'edges' },
      { kind: 'part-topology', partId: 'part-wall' },
      { kind: 'part-topology', partId: 'part-wall', element: 'corners' },
      { kind: 'part-topology', partId: 'part-wall', element: 3 },
      {
        kind: 'part-topology',
        partId: 'part-wall',
        element: 'faces',
        faceId: 'face-a',
      },
      {
        kind: 'part-topology',
        partId: 'part-wall',
        element: 'vertices',
        cursor: { revision: 7, offset: 0 },
      },
      { kind: 'clips', includeLibraryEligibility: 'yes' },
      { kind: 'clips', includeLibraryEligibility: null },
      { kind: 'clips', includeLibraryEligibility: 1 },
      { kind: 'parts', fields: ['bogus'] },
      { kind: 'parts', fields: ['name', 'name'] },
      { kind: 'parts', fields: 'name' },
      { kind: 'parts', groupId: 'group-a', partId: 'part-a' },
      { kind: 'parts', includeDescendants: true },
      { kind: 'parts', groupId: 'group-a', includeDescendants: 'yes' },
      { kind: 'parts', faceId: 'face-a' },
      { kind: 'faces', fields: ['vertexIds'] },
      { kind: 'faces', fields: ['baseColor', 'baseColor'] },
      { kind: 'faces', groupId: 'group-a', partId: 'part-a' },
      { kind: 'faces', partId: 'part-a', includeDescendants: true },
      { kind: 'faces', fields: [3] },
    ]) {
      const issues = validateInspectionQuery(query)
      expect(issues.length).toBeGreaterThan(0)
      expect(issues.every((issue) => issue.code === 'invalid-arguments')).toBe(
        true,
      )
    }
  })

  it('rejects blank references and malformed cursors', () => {
    const queries = [
      { kind: 'keys', clipId: '   ' },
      { kind: 'groups', parentGroupId: '   ' },
      { kind: 'part-topology', partId: '   ', element: 'edges' },
      { kind: 'part-topology', partId: 9, element: 'faces' },
      { kind: 'face-paint', faceId: '  ' },
      { kind: 'clips', cursor: null },
      { kind: 'clips', cursor: {} },
      { kind: 'clips', cursor: { revision: 0, offset: 0 } },
      { kind: 'clips', cursor: { revision: 0, offset: 1.5 } },
      { kind: 'clips', cursor: { revision: -1, offset: 1 } },
      { kind: 'clips', cursor: { revision: 0.5, offset: 1 } },
      {
        kind: 'clips',
        cursor: { revision: 0, offset: 1, selector: 'clips' },
      },
    ]

    for (const query of queries) {
      expect(validateInspectionQuery(query).length).toBeGreaterThan(0)
    }
  })

  it('throws a typed invalid-arguments error from the parser', () => {
    try {
      parseInspectionQuery({ kind: 'face-paint' })
      throw new Error('expected parseInspectionQuery to throw')
    } catch (error) {
      expect(error).toBeInstanceOf(InspectionQueryValidationError)
      expect(error).toBeInstanceOf(InspectionError)
      const validationError = error as InspectionQueryValidationError
      expect(validationError.code).toBe('invalid-arguments')
      expect(validationError.issues).toContainEqual(
        expect.objectContaining({ code: 'invalid-arguments', field: 'faceId' }),
      )
      expect(validationError.message).toContain('faceId')
    }
  })
})

function singleCommandIssues(command: unknown): EditDslIssue[] {
  return validateEditBatch({
    dslVersion: EDIT_DSL_VERSION,
    baseRevision: 0,
    commands: [command],
  })
}

function expectExamplePassesPreflight(issue: EditDslIssue): void {
  expect(issue.example).toBeTypeOf('string')
  expect(issue.batchExample).toBeTypeOf('string')
  const command = JSON.parse(issue.example as string) as unknown
  expect(
    validateEditBatch({
      dslVersion: EDIT_DSL_VERSION,
      baseRevision: 0,
      commands: [command],
    }),
  ).toEqual([])
  const batch = JSON.parse(issue.batchExample as string) as unknown
  if (issue.path.startsWith('chunks[')) {
    expect(validateEditBatchTransaction(batch)).toEqual([])
  } else {
    expect(validateEditBatch(batch)).toEqual([])
  }
}

describe('edit DSL targeted repair guidance', () => {
  it('maps curated command aliases to canonical examples and reference calls', () => {
    for (const [alias, canonical] of Object.entries(EDIT_COMMAND_ALIASES)) {
      const hyphenated = alias.replace(/ /g, '-')
      const issues = singleCommandIssues({ type: hyphenated })
      expect(issues, alias).toHaveLength(1)
      const issue = issues[0]
      expect(issue).toMatchObject({
        code: 'unknown-command',
        path: 'commands[0].type',
        commandIndex: 0,
        field: 'type',
        suggestion: canonical,
      })
      expect(issue.reference).toBe(
        `get_modeling_reference {"topic":"command","name":"${canonical}"}`,
      )
      expectExamplePassesPreflight(issue)
    }
  })

  it('suggests size corrections and never echoes unrecognized command text', () => {
    const batch = {
      dslVersion: EDIT_DSL_VERSION,
      baseRevision: 0,
      commands: [
        {
          type: 'transform-part',
          partId: 'part-1',
          position: { x: 0, y: 0, z: 0 },
          size: { x: 2, y: 2, z: 2 },
        },
      ],
    }
    const before = JSON.stringify(batch)
    const [sizeIssue] = validateEditBatch(batch)
    expect(sizeIssue).toMatchObject({
      code: 'unknown-field',
      path: 'commands[0].size',
      commandIndex: 0,
      field: 'size',
      suggestion: 'scale',
    })
    expect(sizeIssue.guidance).toContain('set-dimensions')
    expect(sizeIssue.reference).toContain('"name":"set-dimensions"')
    expectExamplePassesPreflight(sizeIssue)
    expect(JSON.stringify(batch)).toBe(before)

    const [dimensionsIssue] = singleCommandIssues({
      type: 'set-dimensions',
      partId: 'part-1',
      size: { x: 2 },
    })
    expect(dimensionsIssue).toMatchObject({
      code: 'unknown-field',
      path: 'commands[0].size',
      suggestion: 'dimensions',
    })
    expectExamplePassesPreflight(dimensionsIssue)

    const secret = 'secret-token-xyz'
    const [unknownIssue] = singleCommandIssues({ type: secret })
    expect(unknownIssue.code).toBe('unknown-command')
    expect(unknownIssue.reference).toBe(
      'get_modeling_reference {"topic":"index"}',
    )
    for (const field of [
      unknownIssue.guidance,
      unknownIssue.reference,
      unknownIssue.example,
      unknownIssue.batchExample,
      unknownIssue.suggestion,
    ]) {
      expect(field ?? '').not.toContain(secret)
    }
  })

  it('explains position arrays, rotation missing w and invalid RGBA with safe examples', () => {
    const secret = 'secret-token-xyz'
    const [positionIssue] = singleCommandIssues({
      type: 'add-part',
      primitive: 'box',
      position: [1, 2, 3],
    })
    expect(positionIssue).toMatchObject({
      code: 'invalid-transform',
      path: 'commands[0].position',
      commandIndex: 0,
      field: 'position',
    })
    expect(positionIssue.guidance).toContain('{ x, y, z }')
    expect(JSON.stringify(positionIssue)).not.toContain('1,2,3')
    expectExamplePassesPreflight(positionIssue)

    const [rotationIssue] = singleCommandIssues({
      type: 'transform-part',
      partId: 'part-1',
      rotation: { x: 0, y: 0, z: 0 },
    })
    expect(rotationIssue).toMatchObject({
      code: 'invalid-transform',
      path: 'commands[0].rotation.w',
      commandIndex: 0,
      field: 'rotation',
    })
    expect(rotationIssue.guidance).toContain('w')
    expectExamplePassesPreflight(rotationIssue)

    const [strictRotationIssue] = singleCommandIssues({
      type: 'set-key',
      clipId: 'clip-1',
      nodeId: 'part-1',
      frame: 0,
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0 },
    })
    expect(strictRotationIssue).toMatchObject({
      code: 'invalid-transform',
      path: 'commands[0].rotation.w',
      field: 'rotation',
    })
    expect(strictRotationIssue.guidance).toContain('w')
    expectExamplePassesPreflight(strictRotationIssue)

    const [colorIssue] = singleCommandIssues({
      type: 'fill-face',
      faceId: 'face-1',
      color: [secret, 2, 3],
    })
    expect(colorIssue).toMatchObject({
      code: 'invalid-color',
      path: 'commands[0].color',
      commandIndex: 0,
      field: 'color',
    })
    expect(colorIssue.guidance).toContain('0 through 255')
    expect(JSON.stringify(colorIssue)).not.toContain(secret)
    expectExamplePassesPreflight(colorIssue)

    const [channelIssue] = singleCommandIssues({
      type: 'fill-face',
      faceId: 'face-1',
      color: [1, 2, 300, 255],
    })
    expect(channelIssue).toMatchObject({
      code: 'invalid-color',
      path: 'commands[0].color[2]',
      field: 'color',
    })
    expect(channelIssue.guidance).toContain('RGBA')
    expectExamplePassesPreflight(channelIssue)
  })

  it('keeps chunk paths and global command indices with repair guidance', () => {
    const transaction = {
      dslVersion: EDIT_DSL_VERSION,
      baseRevision: 0,
      chunks: [
        {
          commands: [
            {
              type: 'resize-part',
              partId: 'part-1',
              axis: 'x',
              factor: 2,
            },
          ],
        },
        {
          commands: [
            {
              type: 'resize-part',
              partId: 'part-1',
              axis: 'y',
              factor: 2,
            },
            { type: 'paint-face', faceId: 'face-1' },
          ],
        },
      ],
    }
    const issues = validateEditBatchTransaction(transaction)
    expect(issues).toHaveLength(1)
    const [issue] = issues
    expect(issue).toMatchObject({
      code: 'unknown-command',
      path: 'chunks[1].commands[1].type',
      commandIndex: 2,
      field: 'type',
      suggestion: 'fill-face',
    })
    expect(issue.batchExample).toBeTypeOf('string')
    expect(
      validateEditBatchTransaction(JSON.parse(issue.batchExample as string)),
    ).toEqual([])
  })

  it('explains query projection fields with allowed values, example and reference', () => {
    for (const [query, expectedPath, expectedValues] of [
      [
        { kind: 'parts', fields: ['bogus'] },
        'query.fields[0]',
        ['id', 'name', 'parentGroupId', 'position', 'rotation', 'scale', 'pivot', 'bounds'],
      ],
      [
        { kind: 'faces', fields: ['/Users/example-user/secret-value-xyz'] },
        'query.fields[0]',
        ['id', 'partId', 'baseColor', 'textureId', 'paintable', 'materialId'],
      ],
    ] as const) {
      const issues = validateInspectionQuery(query)
      const explanation = explainInspectionQueryRejection(issues, query.kind)
      expect(explanation).not.toBeNull()
      expect(explanation).toMatchObject({
        path: expectedPath,
        allowedValues: [...expectedValues],
      })
      expect(explanation?.reference).toBe(
        'get_modeling_reference {"topic":"query"}',
      )
      expect(explanation?.guidance).toContain(expectedValues[0])
      expect(explanation?.message).toContain(expectedPath)
      expect(JSON.stringify(explanation)).not.toContain('secret-value-xyz')
      expect(validateInspectionQuery(JSON.parse(explanation?.example ?? '{}'))).toEqual([])
    }

    const unknownKind = explainInspectionQueryRejection(
      validateInspectionQuery({ kind: 'secret-kind' }),
      'secret-kind',
    )
    expect(unknownKind?.path).toBe('query.kind')
    expect(unknownKind?.allowedValues).toContain('summary')
    expect(unknownKind?.reference).toBe('get_modeling_reference {"topic":"query"}')
    expect(JSON.stringify(unknownKind)).not.toContain('secret-kind')
    expect(unknownKind?.guidance.length).toBeLessThanOrEqual(600)
  })
})


describe('edit DSL set-presentation seededParticles (R10 authoring, 3.24)', () => {
  // Permanent pin replacing 3.22's transient probe: the nested
  // exact-path validator mirrors the document domains field-for-field.
  const goodEmitter = {
    id: 'dust-1',
    preset: 'dust' as const,
    enabled: true,
    parentId: null,
    shape: 'sphere' as const,
    radius: 2,
    spawnRate: 24,
    lifetimeSeconds: 6,
    lifetimeJitter: 0.5,
    velocity: { x: 0.02, y: -0.03, z: 0.01 },
    velocityJitter: 0.05,
    drag: 0.05,
    acceleration: { x: 0, y: 0, z: 0 },
    wobbleAmplitude: 0.15,
    wobbleFrequency: 0.7,
    startSize: 0.015,
    endSize: 0.03,
    sizeJitter: 0.6,
    peakAlpha: 0.35,
    alphaFadeIn: 0.2,
    alphaFadeOut: 0.3,
    tint: [196, 188, 168] as const,
    emissiveIntensity: 1,
    softDistance: 0.3,
    nearFadeDistance: 0.4,
    seed: 12345,
    startTimeSeconds: 0,
  }
  const batch = (seededParticles: unknown) => ({
    dslVersion: EDIT_DSL_VERSION,
    baseRevision: 0,
    commands: [{ type: 'set-presentation', seededParticles }],
  })

  it('accepts a valid config and an explicit null clear', () => {
    expect(
      validateEditBatch(
        batch({ enabled: true, maxLiveParticles: 1024, emitters: [goodEmitter] }),
      ),
    ).toEqual([])
    expect(validateEditBatch(batch(null))).toEqual([])
  })

  it('rejects out-of-domain fields at exact nested paths', () => {
    const cases: Array<readonly [string, unknown]> = [
      [
        'commands[0].seededParticles.enabled',
        { enabled: 'yes', emitters: [goodEmitter] },
      ],
      [
        'commands[0].seededParticles.maxLiveParticles',
        { maxLiveParticles: 1025, emitters: [goodEmitter] },
      ],
      [
        'commands[0].seededParticles.levels',
        { levels: 33, emitters: [goodEmitter] },
      ],
      [
        'commands[0].seededParticles.orderedStrength',
        { orderedStrength: 1.5, emitters: [goodEmitter] },
      ],
      ['commands[0].seededParticles.emitters', {}],
      ['commands[0].seededParticles.emitters', { emitters: [] }],
      [
        'commands[0].seededParticles.emitters[0].id',
        { emitters: [{ preset: 'dust' }] },
      ],
      [
        'commands[0].seededParticles.emitters[1].id',
        { emitters: [goodEmitter, { ...goodEmitter }] },
      ],
      [
        'commands[0].seededParticles.emitters[0].preset',
        { emitters: [{ ...goodEmitter, preset: 'smoke' }] },
      ],
      [
        'commands[0].seededParticles.emitters[0].shape',
        { emitters: [{ ...goodEmitter, shape: 'cone' }] },
      ],
      [
        'commands[0].seededParticles.emitters[0].parentId',
        { emitters: [{ ...goodEmitter, parentId: '' }] },
      ],
      [
        'commands[0].seededParticles.emitters[0].spawnRate',
        { emitters: [{ ...goodEmitter, spawnRate: 999 }] },
      ],
      [
        'commands[0].seededParticles.emitters[0].lifetimeSeconds',
        { emitters: [{ ...goodEmitter, lifetimeSeconds: 31 }] },
      ],
      [
        'commands[0].seededParticles.emitters[0].drag',
        { emitters: [{ ...goodEmitter, drag: 21 }] },
      ],
      [
        'commands[0].seededParticles.emitters[0].peakAlpha',
        { emitters: [{ ...goodEmitter, peakAlpha: 1.01 }] },
      ],
      [
        'commands[0].seededParticles.emitters[0].startSize',
        { emitters: [{ ...goodEmitter, startSize: 0 }] },
      ],
      [
        'commands[0].seededParticles.emitters[0].seed',
        { emitters: [{ ...goodEmitter, seed: -1 }] },
      ],
      [
        'commands[0].seededParticles.emitters[0].tint',
        { emitters: [{ ...goodEmitter, tint: [256, 0, 0] }] },
      ],
      [
        'commands[0].seededParticles.emitters[0].velocity',
        { emitters: [{ ...goodEmitter, velocity: { x: 1001, y: 0, z: 0 } }] },
      ],
      [
        'commands[0].seededParticles.emitters[0].halfExtents',
        { emitters: [{ ...goodEmitter, halfExtents: { x: 0, y: 1, z: 1 } }] },
      ],
      [
        'commands[0].seededParticles.emitters[0].rotation',
        { emitters: [{ ...goodEmitter, rotation: { x: 0, y: 0, z: 0, w: 0 } }] },
      ],
      [
        'commands[0].seededParticles.emitters[0]',
        { emitters: [{ ...goodEmitter, unknownField: 1 }] },
      ],
      [
        'commands[0].seededParticles',
        { emitters: [goodEmitter], unknownField: 1 },
      ],
      ['commands[0].seededParticles', 7],
    ]
    for (const [path, seededParticles] of cases) {
      const issues = validateEditBatch(batch(seededParticles))
      expect(
        issues.some((issue) => issue.path === path),
        `${path}: ${JSON.stringify(issues.map((i) => i.path))}`,
      ).toBe(true)
      expect(issues.every((issue) => issue.code === 'invalid-presentation')).toBe(true)
    }
  })
})

describe('edit DSL set-presentation contactAO (R09 authoring, 3.27)', () => {
  // Permanent pin for the declaration + nested exact-path validator.
  const valid = {
    enabled: true,
    screenEnabled: true,
    contactEnabled: true,
    bakeEnabled: false,
    radiusMeters: 0.4,
    contactRadiusMeters: 0.2,
    aoStrength: 0.8,
    ambientStrength: 0.9,
    creviceStrength: 0.7,
    contactStrength: 0.6,
    horizonBias: 0.05,
    contactSoftness: 0.5,
    edgeToleranceMeters: 0.02,
    edgeSlopeAllowance: 4,
    directionCount: 8,
    stepsPerDirection: 4,
    resolutionScale: 0.5,
  }
  const batch = (contactAO: unknown) => ({
    dslVersion: 1 as const,
    baseRevision: 0,
    commands: [{ type: 'set-presentation' as const, contactAO }],
  })

  it('accepts the full record and explicit null clear', () => {
    expect(validateEditBatch(batch(valid))).toEqual([])
    expect(validateEditBatch(batch(null))).toEqual([])
    expect(validateEditBatch(batch({}))).toEqual([])
  })

  it('reports exact paths for every domain violation and unknown key', () => {
    const cases: Array<readonly [string, unknown]> = [
      ['commands[0].contactAO', 7],
      ['commands[0].contactAO.bogusField', { bogusField: 1 }],
      ['commands[0].contactAO.enabled', { enabled: 'yes' }],
      ['commands[0].contactAO.screenEnabled', { screenEnabled: 1 }],
      ['commands[0].contactAO.contactEnabled', { contactEnabled: 1 }],
      ['commands[0].contactAO.bakeEnabled', { bakeEnabled: 1 }],
      ['commands[0].contactAO.radiusMeters', { radiusMeters: 0 }],
      ['commands[0].contactAO.radiusMeters', { radiusMeters: 6 }],
      ['commands[0].contactAO.contactRadiusMeters', { contactRadiusMeters: 3 }],
      ['commands[0].contactAO.contactSoftness', { contactSoftness: 0 }],
      ['commands[0].contactAO.aoStrength', { aoStrength: -0.1 }],
      ['commands[0].contactAO.ambientStrength', { ambientStrength: 2 }],
      ['commands[0].contactAO.creviceStrength', { creviceStrength: 'high' }],
      ['commands[0].contactAO.contactStrength', { contactStrength: -1 }],
      ['commands[0].contactAO.horizonBias', { horizonBias: 1 }],
      ['commands[0].contactAO.edgeToleranceMeters', { edgeToleranceMeters: 3 }],
      ['commands[0].contactAO.edgeSlopeAllowance', { edgeSlopeAllowance: 21 }],
      ['commands[0].contactAO.directionCount', { directionCount: 3 }],
      ['commands[0].contactAO.stepsPerDirection', { stepsPerDirection: 9 }],
      ['commands[0].contactAO.resolutionScale', { resolutionScale: 0.05 }],
    ]
    for (const [path, contactAO] of cases) {
      const issues = validateEditBatch(batch(contactAO))
      expect(
        issues.some((issue) => issue.path === path),
        `${path}: ${JSON.stringify(issues.map((i) => i.path))}`,
      ).toBe(true)
      expect(issues.every((issue) => issue.code === 'invalid-presentation')).toBe(true)
    }
    const unknown = validateEditBatch(batch({ bogusField: 1 }))
    expect(unknown.map((issue) => issue.path)).toContain('commands[0].contactAO.bogusField')
  })
})

describe('save-camera command shape', () => {
  it('accepts replace/remove shapes and leaves camera-track reference checks to planning', () => {
    const base = {
      type: 'save-camera' as const,
      cameraId: 'camera-hero',
      name: 'Hero',
      position: { x: 0, y: 2, z: 10 },
      target: { x: 0, y: 0, z: 0 },
    }
    expect(validateEditBatch({
      dslVersion: EDIT_DSL_VERSION,
      baseRevision: 0,
      commands: [
        { ...base, projection: 'perspective', fovDegrees: 50 },
        { ...base, replace: true, projection: 'orthographic', orthoHeight: 6 },
        { type: 'save-camera', cameraId: 'camera-hero', remove: true },
      ],
    })).toEqual([])
  })
})
