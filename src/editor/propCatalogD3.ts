import { makeEntry, makeProp, palette as c, type Piece } from './propCatalogAssets'
import type { ProjectDocument } from './document'
import type { PropEntry } from './propCatalogTypes'
const box=(id:string,name:string,p:[number,number,number],s:[number,number,number],color:Piece['color']):Piece=>({id,name,shape:'box',position:p,scale:s,color})
const cyl=(id:string,name:string,p:[number,number,number],s:[number,number,number],color:Piece['color']):Piece=>({id,name,shape:'cylinder',position:p,scale:s,color})
const tube=(id:string,name:string,p:[number,number,number],s:[number,number,number],color:Piece['color']):Piece=>({id,name,shape:'tube',position:p,scale:s,color})
const sphere=(id:string,name:string,p:[number,number,number],s:[number,number,number],color:Piece['color']):Piece=>({id,name,shape:'sphere',position:p,scale:s,color})
const builders:Record<string,()=>ProjectDocument>={
  helmet:()=>makeProp('helmet','Helmet',[sphere('shell','Helmet shell',[0,.72,0],[.9,.72,.85],c.navy),box('visor','Visor',[0,.64,.38],[.82,.22,.15],c.glass),box('rim','Lower rim',[0,.34,.02],[.94,.1,.82],c.metal),box('crest','Crest ridge',[0,1.22,0],[.16,.14,.7],c.gold)]),
  boot:()=>makeProp('boot','Boot',[box('sole','Sole',[.12,.1,.08],[.95,.16,.42],c.black),box('toe','Toe',[.34,.3,.08],[.53,.32,.44],c.wood),box('ankle','Ankle upper',[-.16,.4,0],[.42,.65,.38],c.wood),box('tongue','Tongue',[-.02,.55,.2],[.18,.3,.08],c.cream),...[-.25,-.08,.09].map((y,i)=>cyl(`lace-${i}`,`Lace eyelet ${i+1}`,[.02,y+.46,.25],[.055,.055,.035],c.gold))]),
  backpack:()=>makeProp('backpack','Backpack',[box('body','Pack body',[0,.65,0],[.75,.95,.38],c.green),box('lid','Top flap',[0,1.17,.04],[.82,.18,.43],c.wood),box('pocket','Front pocket',[0,.48,.24],[.5,.38,.12],c.cream),box('strap-left','Left strap',[-.26,.7,.23],[.09,.85,.1],c.darkWood),box('strap-right','Right strap',[.26,.7,.23],[.09,.85,.1],c.darkWood),cyl('buckle','Buckle',[0,.48,.32],[.13,.1,.05],c.gold)]),
  torso:()=>makeProp('torso','Torso',[box('body','Torso block',[0,.72,0],[.85,1.1,.45],c.blue),box('collar','Collar',[0,1.32,.03],[.38,.16,.4],c.cream),box('belt','Utility belt',[0,.28,.02],[.9,.15,.5],c.darkWood),box('buckle','Belt buckle',[0,.28,.29],[.18,.13,.05],c.gold),box('shoulder-left','Left shoulder',[-.52,1.1,0],[.27,.35,.4],c.blue),box('shoulder-right','Right shoulder',[.52,1.1,0],[.27,.35,.4],c.blue)]),
  forearm:()=>makeProp('forearm','Forearm',[cyl('sleeve','Sleeve',[0,.65,0],[.42,.86,.42],c.blue),box('cuff','Cuff',[0,.22,0],[.48,.16,.48],c.cream),box('guard','Arm guard',[0,.72,.22],[.3,.44,.08],c.metal),cyl('wrist','Wrist joint',[0,.12,0],[.28,.16,.28],c.wood)]),
  fist:()=>makeProp('fist','Fist',[box('palm','Palm',[0,.52,0],[.48,.48,.42],c.wood),...[-.15,0,.15].map((x,i)=>box(`knuckle-${i}`,`Knuckle ${i+1}`,[x,.76,.04],[.14,.18,.38],c.lightWood)),box('thumb','Thumb',[.28,.5,.04],[.2,.3,.23],c.wood),cyl('wrist','Wrist cuff',[0,.18,0],[.34,.2,.34],c.blue)]),
  gear:()=>makeProp('gear','Gear',[cyl('core','Gear hub',[0,.5,0],[.72,.18,.72],c.gold),cyl('bore','Bore sleeve',[0,.5,.01],[.26,.2,.26],c.black),...Array.from({length:8},(_,i)=>{const a=i*Math.PI/4;return box(`tooth-${i}`,`Gear tooth ${i+1}`,[Math.cos(a)*.43,.5,Math.sin(a)*.43],[.24,.18,.2],c.gold)})]),
  'pipe-elbow':()=>makeProp('pipe-elbow','Pipe elbow',[tube('bend','Elbow bend',[0,.52,0],[.65,.65,.65],c.metal),cyl('inlet','Inlet collar',[0,.52,.53],[.28,.16,.28],c.gold),cyl('outlet','Outlet collar',[.53,.52,0],[.28,.16,.28],c.gold)]),
  vent:()=>makeProp('vent','Vent',[box('frame','Vent frame',[0,.5,0],[1,.84,.16],c.navy),...[-.28,-.14,0,.14,.28].map((y,i)=>box(`slat-${i}`,`Vent slat ${i+1}`,[0,.5+y,.12],[.82,.07,.1],c.metal)),box('rim','Outer rim',[0,.5,.1],[1.05,.06,.18],c.gold)]),
  thruster:()=>makeProp('thruster','Thruster',[cyl('body','Thruster casing',[0,.55,0],[.7,.9,.7],c.navy),tube('nozzle','Exhaust nozzle',[0,.22,0],[.58,.38,.58],c.metal),cyl('core','Glow core',[0,.14,0],[.3,.12,.3],c.orange),...[-.38,.38].map((x,i)=>box(`fin-${i}`,`Stabilizer fin ${i+1}`,[x,.62,0],[.12,.58,.48],c.red))]),
  hinge:()=>makeProp('hinge','Hinge',[box('leaf-left','Left hinge leaf',[-.28,.5,0],[.52,.7,.1],c.metal),box('leaf-right','Right hinge leaf',[.28,.5,0],[.52,.7,.1],c.metal),cyl('pin','Hinge pin',[0,.5,.02],[.14,.9,.14],c.gold),...[-.28,.28].flatMap((x,i)=>[.28,.72].map((y,j)=>cyl(`screw-${i}-${j}`,`Screw ${i+1}-${j+1}`,[x,y,.08],[.07,.06,.06],c.black)))]),
  'control-lever':()=>makeProp('control-lever','Control lever',[box('base','Lever base',[0,.12,0],[.55,.24,.55],c.navy),cyl('stem','Lever stem',[0,.57,0],[.12,.8,.12],c.metal),sphere('grip','Lever grip',[0,1.02,0],[.22,.2,.22],c.red),box('slot','Gate slot',[0,.26,.3],[.08,.18,.04],c.black)]),
  rock:()=>makeProp('rock','Rock',[sphere('main','Main stone',[0,.42,0],[.9,.7,.72],c.wood),sphere('facet-left','Left facet',[-.42,.36,.12],[.46,.48,.5],c.darkWood),sphere('facet-top','Top facet',[.1,.72,-.1],[.52,.42,.52],c.lightWood)]),
  tree:()=>makeProp('tree','Low-poly tree',[cyl('trunk','Trunk',[0,.48,0],[.22,.9,.22],c.wood),cyl('lower-crown','Lower crown',[0,1.02,0],[1.05,.9,1.05],c.green),cyl('upper-crown','Upper crown',[0,1.58,0],[.72,.8,.72],c.green),sphere('top','Tree crown top',[0,2.02,0],[.4,.42,.4],c.green)]),
  barrel:()=>makeProp('barrel','Barrel',[cyl('body','Barrel body',[0,.55,0],[.8,1.1,.8],c.wood),cyl('top','Top lid',[0,1.1,0],[.84,.1,.84],c.darkWood),...[-.2,.2].map((y,i)=>tube(`hoop-${i}`,`Metal hoop ${i+1}`,[0,.55+y,0],[.84,.12,.84],c.metal))]),
  'fence-segment':()=>makeProp('fence-segment','Fence segment',[box('rail-top','Top rail',[0,.92,0],[1.8,.14,.14],c.wood),box('rail-bottom','Bottom rail',[0,.34,0],[1.8,.14,.14],c.darkWood),...[-.65,-.22,.22,.65].map((x,i)=>box(`picket-${i}`,`Picket ${i+1}`,[x,.62,0],[.13,.98,.13],c.wood)),...[-.65,.65].map((x,i)=>cyl(`cap-${i}`,`Post cap ${i+1}`,[x,1.18,0],[.2,.12,.2],c.gold))]),
}
const entries: [string,string,string,string[],string][]=[
 ['helmet','Helmet','Character',['head','armor','sci-fi','hat'],'M20 45a28 24 0 0 1 56 0v12H20zM26 39h44v10H26zM38 20h20v5H38z'],
 ['boot','Boot','Character',['shoe','foot','armor','leg'],'M25 20h24v31h22v12H20V48zM23 58h51v7H23z'],
 ['backpack','Backpack','Character',['pack','bag','gear','strap'],'M29 17h38v42H29zM23 24v34m50-34v34M35 38h26v15H35zM29 17h38v9H29z'],
 ['torso','Torso','Character',['body','chest','armor','character'],'M34 15h28l17 12-8 17-3 22H28l-3-22-8-17zM29 47h38v8H29z'],
 ['forearm','Forearm','Character',['arm','sleeve','guard','limb'],'M36 17h24v36H36zM32 51h32v12H32zM37 28h22v14H37z'],
 ['fist','Fist','Character',['hand','knuckles','grip','punch'],'M26 36h44v24H26zM30 23h9v16h-9zM41 18h9v21h-9zM52 21h9v18h-9zM61 32h9v12h-9z'],
 ['gear','Gear','Mechanical',['cog','wheel','machine','teeth'],'M39 12h18v10l9 4 8-5 10 15-8 6v10l8 6-10 15-8-5-9 4v10H39V72l-9-4-8 5-10-15 8-6V42l-8-6 10-15 8 5 9-4zM39 38a9 9 0 1 0 18 0a9 9 0 1 0-18 0'],
 ['pipe-elbow','Pipe elbow','Mechanical',['pipe','elbow','plumbing','industrial'],'M21 48a20 20 0 0 1 40 0v12H49V48a8 8 0 0 0-16 0v10H21zM59 48h17v12H59zM16 43h20v18H16z'],
 ['vent','Vent','Mechanical',['grille','air','panel','slats'],'M19 17h58v46H19zM25 25h46v5H25zM25 35h46v5H25zM25 45h46v5H25zM25 55h46v5H25z'],
 ['thruster','Thruster','Mechanical',['rocket','engine','nozzle','sci-fi'],'M35 12h26v38H35zM29 45h38v18H29zM39 63h18v8H39zM20 31l15 7v17L20 62zM76 31l-15 7v17l15 7z'],
 ['hinge','Hinge','Mechanical',['joint','door','pivot','hardware'],'M18 18h25v44H18zM53 18h25v44H53zM44 14h12v52H44zM25 25h7v7h-7zM64 49h7v7h-7z'],
 ['control-lever','Control lever','Mechanical',['handle','switch','stick','machine'],'M27 55h42v12H27zM44 29h8v28h-8zM38 16h20v16H38z'],
 ['rock','Rock','Environment',['stone','boulder','terrain','nature'],'M17 50l8-20 15-8 12 5 12-11 16 18 3 22H22zM30 45l12-13 10 7 15-11'],
 ['tree','Low-poly tree','Environment',['pine','forest','nature','plant'],'M43 46h10v21H43zM48 10 22 40h15l-18 16h58L63 40h14z'],
 ['barrel','Barrel','Environment',['drum','wood','container','industrial'],'M25 17h46l-4 48H29zM24 27h48v7H24zM25 52h46v7H25zM29 17h38v6H29z'],
 ['fence-segment','Fence segment','Environment',['fence','picket','wood','barrier'],'M17 29h62v8H17zM17 52h62v8H17zM21 12h8v50h-8zM42 12h8v50h-8zM63 12h8v50h-8z'],
]
export const d3BuiltInProps:PropEntry[]=entries.map(([id,name,category,tags,silhouette])=>makeEntry(id,name,category,tags,silhouette))
export function buildD3Prop(id:string):ProjectDocument {
  if (!d3BuiltInProps.some((entry) => entry.id === id) || !builders[id]) {
    throw new Error(`Unknown built-in prop: ${id}`)
  }
  return builders[id]()
}
