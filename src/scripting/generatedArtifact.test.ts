import { describe, expect, it } from 'vitest'
import { decodeGeneratedArtifact } from './desktopSceneClient'

const b64=(bytes:Uint8Array)=>btoa(String.fromCharCode(...bytes))
async function deflate(input:Uint8Array){return new Uint8Array(await new Response(new Blob([new Uint8Array(input).buffer as ArrayBuffer]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer())}
async function digest(bytes:Uint8Array){return [...new Uint8Array(await crypto.subtle.digest('SHA-256',new Uint8Array(bytes).buffer as ArrayBuffer))].map(x=>x.toString(16).padStart(2,'0')).join('')}
const pkg={format:'modler-generated-v1',modelKey:'crate',instanceKey:'crate-1',generatorVersion:'1',logicalIds:{root:'gen-crate-1-root'},rootId:'gen-crate-1-root',chunks:[{commands:[{type:'create-group',groupId:'gen-crate-1-root',name:'Crate'}]}]}

describe('generated artifact validation',()=>{
  it('inflates bounded package bytes, verifies digest and derives a durable marker',async()=>{
    const bytes=await deflate(new TextEncoder().encode(JSON.stringify(pkg)))
    const decoded=await decodeGeneratedArtifact({mode:'apply',operation:'create',generation:'project#1.0.session.0',baseRevision:0,artifactId:'a'.repeat(32),digest:await digest(bytes),compressedBytes:b64(bytes)})
    expect(decoded.artifact).toEqual(pkg)
    expect(decoded.marker).toMatchObject({modelKey:'crate',instanceKey:'crate-1',packageFingerprint:await digest(bytes)})
  })
  it('rejects mismatched digests and extraneous request fields',async()=>{
    const bytes=await deflate(new TextEncoder().encode(JSON.stringify(pkg)))
    const base={mode:'apply',operation:'create',generation:'project#1.0.session.0',baseRevision:0,artifactId:'a'.repeat(32),digest:'0'.repeat(64),compressedBytes:b64(bytes)}
    await expect(decodeGeneratedArtifact(base)).rejects.toThrow(/digest/)
    await expect(decodeGeneratedArtifact({...base,extra:true})).rejects.toThrow(/fields/)
  })
})
