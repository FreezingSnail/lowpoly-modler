import { makeEntry, makeProp, palette as c, qX90, qZ90, type Piece } from './propCatalogAssets'
import type { ProjectDocument } from './document'
import type { PropEntry } from './propCatalogTypes'

function piece(shape: Piece['shape']) {
  return (id: string, name: string, position: Piece['position'], scale: Piece['scale'],
    color: Piece['color'], rotation?: Piece['rotation']): Piece =>
    ({id, name, shape, position, scale, color, rotation})
}
const box = piece('box')
const pad = piece('bevel')
const cyl = piece('cylinder')

// The handle runs along X. Fold the fingertips toward the palm around its 13 cm diameter.
function hand(id: string, name: string, pose: 'grip' | 'support' | 'open'): ProjectDocument {
  const side = pose === 'support' ? -1 : 1
  const pieces: Piece[] = [
    pad('palm','Glove',[0,.31,0],[.39,.36,.14],c.cream),
    pad('plate','Back plate',[0,.34,-.075],[.33,.24,.055],c.blue),
    pad('wrist','Wrist seal',[0,.115,0],[.295,.18,.165],c.navy),
    pad('cuff','Cuff',[0,.055,0],[.33,.11,.195],c.gold),
  ]
  const fingers = ['Index','Middle','Ring','Little']
  fingers.forEach((finger, index) => {
    const x = (1.5-index) * .095 * side
    const length = [.29,.33,.30,.235][index]
    if (pose === 'open') {
      pieces.push(pad('finger-'+index, finger, [x,.45+length/2,0], [.089,length,.11], c.white))
      return
    }
    const reach = pose === 'grip' ? .22 : .155
    pieces.push(
      pad('finger-'+index, finger, [x,.51,.018], [.089,.126,.105], c.cream),
      pad('knuckle-'+index, finger+' knuckle', [x,.558,reach/2], [.089,.088,reach+.055], c.white),
      pad('tip-'+index, finger+' tip', [x,pose==='grip' ? .48 : .56,reach],
        [.089,pose==='grip' ? .20 : .09,.092], c.cream),
    )
  })
  pieces.push(
    pad('thumb','Thumb base',[side*.202,.30,.08],[.118,.20,.145],c.cream),
    pad('thumb-tip','Thumb tip',[side*(pose === 'open' ? .253 : .153),.34,.16],
      [.15,.095,.108],c.white,pose==='open' ? qZ90 : undefined),
  )
  return makeProp(id, name, pieces, pose === 'open' ? {
    name:'Wrist mount',role:'mount',fit:'wrist',spanM:.295,position:[0,0,0],
  } : {
    name:'Grip contact',role:'mount',fit:'grip',spanM:.13,position:[0,.444,.14],
  })
}

const builders: Record<string, () => ProjectDocument> = {
  'right-grip-hand': () => hand('right-grip-hand','Right grip hand','grip'),
  'left-support-hand': () => hand('left-support-hand','Left support hand','support'),
  'open-hand': () => hand('open-hand','Open hand','open'),
  handle: () => makeProp('handle','Handle',[
    cyl('bar','Grip bar',[0,.10,0],[.13,1,.13],c.wood,qZ90),
    cyl('end-left','Left end grip',[-.53,.10,0],[.2,.14,.2],c.darkWood,qZ90),
    cyl('end-right','Right end grip',[.53,.10,0],[.2,.14,.2],c.darkWood,qZ90),
  ], {name:'Grip mount',role:'hitch',fit:'grip',spanM:.13,position:[0,.10,0]}),
  'cart-chassis': () => makeProp('cart-chassis','Cart chassis',[
    box('deck','Deck',[0,.7,0],[1.6,.16,.72],c.blue),
    ...[-1,1].flatMap(sign => [
      box('rail-'+sign,sign>0?'Front rail':'Rear rail',[sign*.75,.85,0],[.12,.3,.72],c.navy),
      box('side-'+sign,sign>0?'Left rail':'Right rail',[0,.85,sign*.31],[1.4,.3,.1],c.navy),
      cyl('axle-'+sign,sign>0?'Front axle':'Rear axle',[sign*.52,.5,0],[.1,1.15,.1],c.metal,qX90),
    ]),
  ], [-1,1].flatMap((xSign) => [-1,1].map((zSign) => ({
    name:`Wheel hitch ${xSign > 0 ? 'front' : 'rear'} ${zSign > 0 ? 'left' : 'right'}`,
    role:'hitch' as const,
    fit:'axle' as const,
    spanM:.1,
    position:[xSign*.52,.5,zSign*.49] as [number,number,number],
    rotation:zSign > 0 ? qX90 : [-Math.SQRT1_2,0,0,Math.SQRT1_2],
  })))),
  axle: () => makeProp('axle','Axle',[
    cyl('shaft','Axle shaft',[0,.1,0],[.1,1.2,.1],c.metal,qX90),
    cyl('cap-left','Left end cap',[0,.1,-.62],[.2,.12,.2],c.gold,qX90),
    cyl('cap-right','Right end cap',[0,.1,.62],[.2,.12,.2],c.gold,qX90),
  ], {name:'Axle hitch',role:'hitch',fit:'axle',spanM:.1,position:[0,.1,.49]}),
  seat: () => makeProp('seat','Seat',[
    pad('cushion','Seat cushion',[0,.55,0],[1,.16,.9],c.red),
    box('underframe','Underframe',[0,.43,0],[.86,.08,.76],c.darkWood),
    ...[-.38,.38].flatMap((x,i) => [-.32,.32].map((z,j) =>
      box('leg-'+i+j,'Seat leg '+(i*2+j+1),[x,.2,z],[.12,.4,.12],c.wood))),
  ]),
  bolt: () => makeProp('bolt','Bolt',[
    cyl('shaft','Bolt shaft',[0,.25,0],[.14,.5,.14],c.metal),
    cyl('head','Bolt head',[0,.55,0],[.3,.15,.3],c.metal),
    cyl('washer','Washer',[0,.44,0],[.23,.08,.23],c.gold),
  ]),
  headlamp: () => makeProp('headlamp','Headlamp',[
    cyl('housing','Lamp housing',[0,.48,0],[.5,.22,.5],c.navy,qX90),
    cyl('lens','Lens',[0,.48,.13],[.38,.14,.38],c.cream,qX90),
    box('bracket','Mounting bracket',[0,.17,-.08],[.14,.34,.14],c.metal),
  ]),
}

export const b3BuiltInProps:PropEntry[]=[
 makeEntry('right-grip-hand','Right grip hand','Hands',['hand','grip','right','finger','pose'],'M26 41V20l7-6h34l6 7v23L61 56v9H34V54L21 42l1-11h9l8 7 11-2v8H37zM36 15v15h9V15m0 15h9V15m0 15h10V15M34 55h27'),
 makeEntry('left-support-hand','Left support hand','Hands',['hand','support','left','palm','pose'],'M25 47q4-17 19-12V20h7v15l5-22h7l2 23 6-18h7l1 22 6-11h6l-3 22q-3 14-18 14H39q-15-2-14-18z'),
 makeEntry('open-hand','Open hand','Hands',['hand','open','palm','fingers'],'M27 46V20h7v22l4-30h7v30l5-35h7v35l6-29h7v31l6-18h7v23q0 17-18 17H43q-16-2-16-16z'),
 makeEntry('handle','Handle','Transport',['bar','grip','cart','hand'],'M15 23h66v12H15zM21 19v20m54-20v20'),
 makeEntry('cart-chassis','Cart chassis','Transport',['cart','frame','chassis','wagon'],'M17 23h62v31H17zM23 17v37m50-37v37M22 59h52'),
 makeEntry('axle','Axle','Transport',['shaft','wheel','cart','metal'],'M12 34h72v7H12zM17 29v17m62-17v17'),
 makeEntry('seat','Seat','Furniture',['chair','cushion','stool','cart'],'M20 21h56v12H20zM28 33l-4 31m48-31 4 31m-47-19h50'),
 makeEntry('bolt','Bolt','Hardware',['fastener','metal','screw','hardware'],'M38 14h20v19H38zM44 33h12v33H44zM35 36h30'),
 makeEntry('headlamp','Headlamp','Transport',['lamp','light','car','vehicle'],'M25 24h46v25H25zM32 29h32v15H32zM42 49v12')
]

export function buildB3Prop(id: string): ProjectDocument {
  return builders[id]()
}
