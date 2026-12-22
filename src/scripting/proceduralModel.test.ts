import { describe, expect, it } from 'vitest'
import { compileProceduralModel } from './proceduralModel'

const crate = () => [
  { kind:'mesh' as const, key:'shell', name:'Crate shell', parent:'root', vertices:[[-1,-1,-1],[1,-1,-1],[1,1,-1],[-1,1,-1],[-1,-1,1],[1,-1,1],[1,1,1],[-1,1,1]] as [number,number,number][], faces:[{loop:[0,3,2,1],color:[112,76,48,255] as [number,number,number,number]},{loop:[4,5,6,7],color:[146,103,66,255] as [number,number,number,number]}], transform:{position:[0,1,0] as [number,number,number]} },
  { kind:'group' as const, key:'root', name:'Crate', transform:{position:[2,0,0] as [number,number,number]} },
]

describe('procedural native command compiler', () => {
  it('orders parents before children and is repeatable independent of declaration order', () => {
    const a = compileProceduralModel({modelKey:'crate',instanceKey:'crate-1',generatorVersion:'1',nodes:crate()})
    const b = compileProceduralModel({modelKey:'crate',instanceKey:'crate-1',generatorVersion:'1',nodes:crate().reverse()})
    expect(a).toEqual(b)
    expect(a.chunks[0].commands.map(c=>c.type)).toEqual(['create-group','add-mesh'])
    expect(a.logicalIds.shell).toBe('gen-crate-1-shell')
    expect(a.chunks[0].commands[1]).toMatchObject({position:{x:0,y:1,z:0},parentGroupId:a.rootId})
  })
  it('rejects invalid and colliding keys and overlong derived mesh ids', () => {
    expect(() => compileProceduralModel({modelKey:'crate',instanceKey:'crate-1',generatorVersion:'1',nodes:[...crate(),crate()[0]]})).toThrow(/duplicate logical key/)
    expect(() => compileProceduralModel({modelKey:'crate',instanceKey:'crate-1',generatorVersion:'1',nodes:[{kind:'group',key:'bad key',name:'bad'}]})).toThrow(/invalid logical key/)
    expect(() => compileProceduralModel({modelKey:'crate',instanceKey:'instance',generatorVersion:'1',nodes:[{kind:'group',key:'a'.repeat(120),name:'x'}]})).toThrow(/derived native id exceeds/)
  })
  it('splits native commands on the existing 64-command boundary', () => {
    const nodes = [{kind:'group' as const,key:'root',name:'root'}, ...Array.from({length:64},(_,i)=>({kind:'mesh' as const,key:`m${i}`,name:`m${i}`,parent:'root',vertices:[[0,0,0],[1,0,0],[0,1,0]] as [number,number,number][],faces:[{loop:[0,1,2]}]}))]
    const pkg = compileProceduralModel({modelKey:'many',instanceKey:'i',generatorVersion:'1',nodes})
    expect(pkg.chunks.map(c=>c.commands.length)).toEqual([64,1])
  })
})

it('emits pivots after children and refuses a detached mesh', () => {
  const [shell, root] = crate()
  const model = { modelKey:'crate', instanceKey:'x', generatorVersion:'1' }
  const result = compileProceduralModel({ ...model, nodes:[shell, { ...root, kind:'group', pivot:[2,3,4] }] })
  expect(result.chunks[0].commands.at(-1)).toEqual({
    type:'set-group-pivot', groupId:result.rootId, pivot:{x:2,y:3,z:4}
  })
  if (shell.kind === 'mesh') {
    expect(() => compileProceduralModel({ ...model, nodes:[root, {...shell, parent:''}] })).toThrow(/parent/)
  }
})
