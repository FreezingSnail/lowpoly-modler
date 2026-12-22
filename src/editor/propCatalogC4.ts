import { makeEntry, makeProp, palette as c, type Piece } from './propCatalogAssets'
import type { ProjectDocument } from './document'
import type { PropEntry } from './propCatalogTypes'
const box=(id:string,name:string,p:[number,number,number],s:[number,number,number],color:Piece['color']):Piece=>({id,name,shape:'box',position:p,scale:s,color})
const cyl=(id:string,name:string,p:[number,number,number],s:[number,number,number],color:Piece['color']):Piece=>({id,name,shape:'cylinder',position:p,scale:s,color})
const builders:Record<string,()=>ProjectDocument>={
  'radio-case':()=>makeProp('radio-case','Radio case',[box('shell','Radio shell',[0,.55,0],[1.15,.85,.28],c.navy),box('face','Front face',[0,.55,.16],[1.04,.72,.05],c.cream),box('display','Display window',[.18,.72,.2],[.54,.23,.03],c.glass),box('grille','Speaker panel',[-.3,.42,.2],[.35,.34,.03],c.black),box('foot-left','Left foot',[-.42,.1,0],[.18,.2,.32],c.black),box('foot-right','Right foot',[.42,.1,0],[.18,.2,.32],c.black)]),
  'tuning-knob':()=>makeProp('tuning-knob','Tuning knob',[cyl('base','Knob base',[0,.15,0],[.5,.3,.5],c.black),cyl('dial','Dial',[0,.35,0],[.38,.16,.38],c.gold),box('index','Index mark',[0,.45,.12],[.04,.06,.1],c.white)]),
  antenna:()=>makeProp('antenna','Antenna',[cyl('mount','Antenna mount',[0,.12,0],[.24,.24,.24],c.metal),cyl('lower','Lower mast',[0,.55,0],[.07,.7,.07],c.metal),cyl('upper','Upper mast',[0,1.05,0],[.035,.36,.035],c.cream),cyl('tip','Tip bead',[0,1.26,0],[.1,.1,.1],c.gold)]),
  'speaker-grille':()=>makeProp('speaker-grille','Speaker grille',[box('frame','Grille frame',[0,.5,0],[.9,.9,.12],c.navy),...[-.28,-.14,0,.14,.28].flatMap((x,i)=>[-.28,-.14,0,.14,.28].map((y,j)=>cyl(`hole-${i}-${j}`,`Speaker perforation ${i+1}-${j+1}`,[x,.5+y,.08],[.07,.025,.07],c.black))) ]),
  'push-button':()=>makeProp('push-button','Push button',[cyl('mount','Button mount',[0,.12,0],[.35,.24,.35],c.black),cyl('cap','Button cap',[0,.3,0],[.26,.16,.26],c.red),box('indicator','Indicator line',[0,.38,.1],[.05,.03,.1],c.cream)]),
  dial:()=>makeProp('dial','Dial',[cyl('plate','Dial plate',[0,.08,0],[.72,.16,.72],c.cream),cyl('ring','Outer ring',[0,.18,0],[.66,.08,.66],c.gold),box('needle','Pointer',[0,.23,.18],[.06,.05,.28],c.red),cyl('pivot','Pivot',[0,.24,0],[.14,.08,.14],c.black)]),
  'shop-wall':()=>makeProp('shop-wall','Shop wall',[box('wall','Wall panel',[0,.7,0],[2,.3,.12],c.cream),box('base','Base trim',[0,.2,.08],[2,.12,.08],c.darkWood),box('cornice','Cornice',[0,1.2,.08],[2.12,.12,.12],c.red),box('left-pier','Left pier',[-.88,.7,.06],[.16,.9,.12],c.wood),box('right-pier','Right pier',[.88,.7,.06],[.16,.9,.12],c.wood)]),
  window:()=>makeProp('window','Window',[box('sill','Window sill',[0,.12,0],[1.25,.12,.16],c.wood),box('top','Window header',[0,.94,0],[1.25,.12,.16],c.wood),box('left','Left frame',[-.56,.53,0],[.12,.72,.16],c.wood),box('right','Right frame',[.56,.53,0],[.12,.72,.16],c.wood),box('glass','Window glass',[0,.53,-.02],[1,.68,.04],c.glass),box('mullion','Crossbar',[0,.53,.08],[1,.06,.06],c.white)]),
  door:()=>makeProp('door','Door',[box('leaf','Door leaf',[0,.65,0],[.9,1.25,.12],c.wood),box('upper-panel','Upper panel',[0,.89,.08],[.62,.46,.04],c.darkWood),box('lower-panel','Lower panel',[0,.34,.08],[.62,.42,.04],c.darkWood),cyl('handle','Door handle',[.28,.65,.12],[.1,.12,.1],c.gold)]),
  awning:()=>makeProp('awning','Awning',[box('canopy','Canopy',[0,.72,0],[1.4,.18,.72],c.red),...[-.48,-.16,.16,.48].map((x,i)=>box(`stripe-${i}`,`Cream stripe ${i+1}`,[x,.82,0],[.12,.06,.74],c.cream)),box('valance','Scalloped valance',[0,.56,.34],[1.4,.18,.12],c.cream),box('left-arm','Left support',[-.58,.42,-.25],[.07,.55,.07],c.metal),box('right-arm','Right support',[.58,.42,-.25],[.07,.55,.07],c.metal)]),
  'hanging-sign':()=>makeProp('hanging-sign','Hanging sign',[box('board','Sign board',[0,.46,0],[.85,.62,.12],c.navy),box('face','Sign face',[0,.46,.08],[.7,.48,.03],c.cream),cyl('arm','Wall arm',[0,.92,-.25],[.08,.72,.08],c.metal),cyl('chain-left','Left chain',[-.25,.73,-.02],[.035,.34,.035],c.metal),cyl('chain-right','Right chain',[.25,.73,-.02],[.035,.34,.035],c.metal)]),
  planter:()=>makeProp('planter','Planter',[box('pot','Planter box',[0,.26,0],[.8,.46,.55],c.wood),...[-.22,0,.22].map((x,i)=>cyl(`stem-${i}`,`Plant stem ${i+1}`,[x,.72,0],[.08,.62,.08],c.green)),cyl('leaf-left','Left leaf',[-.18,.86,.02],[.24,.18,.16],c.green),cyl('leaf-right','Right leaf',[.18,.94,.02],[.24,.18,.16],c.green)]),
}
const entries: [string,string,string,string[],string][]=[
 ['radio-case','Radio case','Electronics',['radio','case','body','receiver'],'M20 18h56v40H20zM27 25h34v11H27zM29 42h17v10H29zM67 29a5 5 0 1 0 0 10a5 5 0 1 0 0-10'],
 ['tuning-knob','Tuning knob','Electronics',['radio','dial','control','rotary'],'M31 54a18 18 0 1 0 34 0a18 18 0 1 0-34 0M39 50h18v8H39z'],
 ['antenna','Antenna','Electronics',['radio','mast','signal','telescopic'],'M44 57h8v7h-8zM47 17h2v40h-2zM46 10h4v7h-4z'],
 ['speaker-grille','Speaker grille','Electronics',['radio','speaker','perforated','panel'],'M24 18h48v44H24zM34 28a3 3 0 1 0 0 6a3 3 0 1 0 0-6M48 28a3 3 0 1 0 0 6a3 3 0 1 0 0-6M62 28a3 3 0 1 0 0 6a3 3 0 1 0 0-6M34 45a3 3 0 1 0 0 6a3 3 0 1 0 0-6M48 45a3 3 0 1 0 0 6a3 3 0 1 0 0-6M62 45a3 3 0 1 0 0 6a3 3 0 1 0 0-6'],
 ['push-button','Push button','Electronics',['radio','button','switch','control'],'M34 50h28v12H34zM39 32h18v20H39z'],
 ['dial','Dial','Electronics',['radio','meter','control','pointer'],'M23 24h50v38H23zM47 43h3v14h-3zM38 45h12v3H38z'],
 ['shop-wall','Shop wall','Storefront',['building','shop','wall','facade'],'M16 20h64v44H16zM24 28h20v25H24zM52 28h20v25H52zM16 57h64v7H16z'],
 ['window','Window','Storefront',['glass','shop','frame','opening'],'M20 17h56v46H20zM28 25h40v30H28zM47 25v30m-19-15h40'],
 ['door','Door','Storefront',['shop','entry','wood','handle'],'M27 14h42v52H27zM34 21h28v18H34zM34 44h28v15H34zM57 42h4v4h-4z'],
 ['awning','Awning','Storefront',['shop','canopy','striped','shade'],'M14 22h68v18H14zM14 40h68v9H14zM25 22v18m22-18v18m22-18v18'],
 ['hanging-sign','Hanging sign','Storefront',['shop','sign','street','store'],'M26 34h44v26H26zM20 25h56v5H20zM30 30v4m36-4v4'],
 ['planter','Planter','Storefront',['shop','plant','flower','pot'],'M22 43h52v21H22zM34 43V24m14 19V16m14 27V25M28 22l12 6m20-4 12 6'],
]
export const c4BuiltInProps:PropEntry[]=entries.map(([id,name,category,tags,silhouette])=>makeEntry(id,name,category,tags,silhouette))
export function buildC4Prop(id:string):ProjectDocument {
  if (!c4BuiltInProps.some((entry) => entry.id === id) || !builders[id]) {
    throw new Error(`Unknown built-in prop: ${id}`)
  }
  return builders[id]()
}
