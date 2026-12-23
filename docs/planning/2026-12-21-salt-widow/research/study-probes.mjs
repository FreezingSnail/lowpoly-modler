// Run with node. Synthetic geometry and CPU ray tests, no scene or renderer.
import { FrontSide, DoubleSide, Mesh, MeshBasicMaterial, PlaneGeometry, Raycaster, Vector3 } from 'three'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
const sheet = new PlaneGeometry(2, 2)
for (const flag of [undefined,true,false]) {
  const mesh = new Mesh(sheet,new MeshBasicMaterial({side:flag ? DoubleSide : FrontSide}))
  const hits = [1,-1].map(z=>new Raycaster(new Vector3(.25,0,z),new Vector3(0,0,-z)).intersectObject(mesh).length>0)
  assert.deepEqual(hits,[true,flag===true])
  console.log('two triangles',flag,hits)
}
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const grain = seed => Uint8Array.from({length:256*64},(_,i)=>{
  const x=i%256,y=i>>8
  return Math.round(128+32*Math.sin(y*1.2+Math.sin(x/32+seed)))
})
const source=grain(7),before=hash(source),copy=source.slice()
let along=0,across=0
for(let plank=0;plank<866;plank++){
  const i=(plank*37)%256+256*(plank%63)
  if(i%256===255)continue
  along+=Math.abs(copy[i+1]-copy[i])
  across+=Math.abs(copy[i+256]-copy[i])
}
copy[0] ^= 1
assert.equal(hash(source),before)
assert.equal(hash(grain(7)),before)
assert.notEqual(hash(copy),before)
assert(across>along)
console.log('grain',before,along,across)
const quads = Array.from({length:60},(_,x)=>[[x,0],[x+1,0],[x+1,1],[x,1]])
const positions=new Set(quads.flat().map(p=>p.join(',')))
assert.equal(positions.size,122)
console.log('split strip',quads.length*4,positions.size,'triangles',quads.length*2)
