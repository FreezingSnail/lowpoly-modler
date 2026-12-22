import type { ProceduralNode } from '../../src/scripting/proceduralModel'
export const crateModel = {
  modelKey:'crate',instanceKey:'crate-demo',generatorVersion:'1',
  nodes:[
    {kind:'group',key:'root',name:'Crate',transform:{position:[0,0,0]}},
    {kind:'mesh',key:'body',name:'Crate body',parent:'root',transform:{position:[0,0.5,0]},
      vertices:[[-0.5,-0.5,-0.5],[0.5,-0.5,-0.5],[0.5,0.5,-0.5],[-0.5,0.5,-0.5],[-0.5,-0.5,0.5],[0.5,-0.5,0.5],[0.5,0.5,0.5],[-0.5,0.5,0.5]],
      faces:[{loop:[0,3,2,1],color:[112,76,48,255]},{loop:[4,5,6,7],color:[146,103,66,255]},
        {loop:[0,1,5,4],color:[126,83,52,255]},{loop:[1,2,6,5],color:[137,91,57,255]},
        {loop:[2,3,7,6],color:[126,83,52,255]},{loop:[3,0,4,7],color:[137,91,57,255]}]},
  ] satisfies ProceduralNode[]
}
