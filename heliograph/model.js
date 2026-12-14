import * as T from 'three';

const tau = Math.PI * 2;
const black = 0x101727, deep = 0x1c293e, blue = 0x344961, steel = 0x67849a;
const mist = 0xb5c9ce, white = 0xeee9da, copper = 0xf16b28, gold = 0xffb849;
const cyan = 0x36dbff, ice = 0xc2fcff;
const radial = (a,r,z) => [r*Math.cos(a),r*Math.sin(a),z];

// Sweep an ordered radial / axial profile. Each strip has its own finish.
// The arrays are batched by material so all the small plates share a draw call.
function assembly(parent, name) {
  const group = new T.Group();
  group.name = name;
  parent.add(group);
  const batches = new Map();
  function triangle(a,b,c,tint) {
    const glow = [cyan,ice,gold].includes(tint);
    if (!batches.has(glow)) batches.set(glow, {points:[], colors:[]});
    const {points, colors} = batches.get(glow);
    points.push(...a,...b,...c);
    const col = new T.Color(tint);
    for (let n=0;n<3;n++) colors.push(col.r,col.g,col.b);
  }
  function sweep(profile, palette, n, start=0, span=tau, closed=false) {
    const row = a => profile.map(([r,z])=>radial(a,r,z));
    let a = row(start);
    const first = a;
    for (let i=0;i<n;i++) {
      const b = row(start + span*(i+1)/n);
      for (let j=0;j<palette.length;j++) {
        const k=(j+1)%profile.length, tint=palette[j];
        if (tint == null) continue;
        if (profile[j][0]) triangle(a[j],b[j],b[k],tint);
        if (profile[k][0]) triangle(a[j],b[k],a[k],tint);
      }
      a=b;
    }
    if (closed && span < tau) {
      for(let j=1;j<profile.length-1;j++) {
        triangle(first[0],first[j],first[j+1],palette[0]);
        triangle(a[0],a[j+1],a[j],palette[0]);
      }
    }
  }
  // Oriented boxes with radial, tangential and longitudinal dimensions.
  function panel(angle,r,z,h,w,len,tint,embedded=true) {
    const co=Math.cos(angle), si=Math.sin(angle);
    const p=Array.from({length:8},(_,i)=>{
      const u=r+(i&1?h:-h)/2, v=(i&2?w:-w)/2;
      return [co*u-si*v,si*u+co*v,z+(i&4?len:-len)/2];
    });
    for(const [a,b,c,d] of [[0,2,3,1],[4,5,7,6],[0,1,5,4],[2,6,7,3],[0,4,6,2],[1,3,7,5]]){
      if(embedded && b===4 && a===0)continue;
      triangle(p[a],p[b],p[c],tint);
      triangle(p[a],p[c],p[d],tint);
    }
  }
  function finish(){
    for (const [lit,{points,colors}] of batches) {
      const g=new T.BufferGeometry();
      g.setAttribute('position',new T.Float32BufferAttribute(points,3));
      g.setAttribute('color',new T.Float32BufferAttribute(colors,3));
      g.computeVertexNormals();
      const m=lit ? new T.MeshBasicMaterial({vertexColors:true})
        : new T.MeshStandardMaterial({vertexColors:true, metalness:.29, roughness:.61});
      const mesh=new T.Mesh(g,m);
      mesh.name=name+(lit?'_light':'_shell');
      group.add(mesh);
    }
    return group;
  }
  return {sweep,panel,finish};
}

function chassis(root) {
  const {sweep,panel,finish}=assembly(root,'Meridian');
  const n=16;
  // Recessed front well, chamfered envelope, stepped stern.
  sweep([[0,-3.12],[.61,-3.12],[.67,-3.08],[.68,-2.96],[.94,-2.88],
    [1.04,-2.7],[1.04,-2.27],[.89,-2.2],[.89,1.72],[1.06,1.86],
    [1.06,2.19],[.99,2.25],[.99,2.35],[1.07,2.39],[1.07,2.63],
    [1,2.71],[.84,2.71],[.76,2.63],[.76,2.32],[.69,2.25],[.69,2.14],
    [.56,2.14],[.51,2.06],[.51,1.97],[0,1.97]],
    [black,cyan,steel,deep,steel,blue,black,deep,steel,blue,black,cyan,deep,
      steel,mist,deep,steel,black,cyan,deep,blue,ice,deep,cyan],n);
  sweep([[0,1.99],[.29,1.99],[.32,2.05],[.25,2.1],[0,2.1]],
    [blue,deep,ice,ice],12);
  for(const z of [-1.94,-.24,1.39]){
    sweep([[.87,z-.1],[1.04,z-.1],[1.04,z+.1],[.87,z+.1]],[black,steel,blue],12);
  }
  for(let i=0;i<12;i++){
    const a=i*tau/12;
    const c=[white,blue,steel,mist,copper,blue][i%6];
    // Two rows of shell tiles, narrow shadow lines and exposed spines.
    panel(a,.934,-1.085,.145,.445,1.37,c);
    panel(a,.931,.58,.14,.435,1.25,i%3===0?mist:blue);
    panel(a+.256,1.017,-.26,.085,.07,3.43,i%2?steel:deep);
    panel(a,1.016,2.525,.119,.461,.22,i%3===0?copper:white);
    if(i%2){
      panel(a,1.063,.57,.13,.28,1.04,black);
      for(let j=0;j<3;j++)panel(a,1.143,.29+j*.25,.065,.246,.084,j===0?cyan:steel);
      panel(a,1.075,-.99,.15,.22,1.16,deep);
      panel(a,1.16,-1.4,.045,.17,.21,copper);
    } else {
      panel(a,1.09,-2.54,.157,.32,.4,black);
      panel(a,1.19,-2.55,.06,.19,.28,steel);
      panel(a,1.07,.28,.14,.25,.42,i===4?copper:white);
      panel(a,1.146,.28,.028,.16,.18,blue);
      panel(a,1.03,-1.28,.08,.25,.095,cyan);
      // Flush service stripes use only two triangles each.
      for(let j=0;j<3;j++){
        const z=-.76+.077*j;
        sweep([[1.02,z],[1.02,z+.042]],[j===2?copper:deep],1,a-.145,.29);
      }
    }
  }
  finish();
}

function halo(root, id, radius, z, thickness, steps, extent, phase, turns) {
  const {sweep,panel,finish}=assembly(root,'Orbit_'+id);
  const r=radius,h=thickness, angle=extent*tau;
  const section=[[r-h,-h*.62],[r-h*.57,-h],[r+h*.58,-h],[r+h,-h*.5],
    [r+h,h*.54],[r+h*.59,h],[r-h*.6,h],[r-h,h*.58]];
  sweep(section,[steel,deep,steel,blue,mist,blue,steel,deep],steps,0,angle,true);
  // Thin, inset luminous runner and broad interrupted ivory jackets.
  sweep([[r+.31*h,h*1.018],[r-.31*h,h*1.018]],[cyan],steps,0,angle);
  for(let j=0;j<steps;j++){
    if(j%5===2 || j%5===3)continue;
    const a=angle*(j+.045)/steps;
    const finish=j===0||j===steps-1?copper:(j%5===4?steel:white);
    sweep([[r+h*1.08,-h*.48],[r+h*1.08,h*.68],[r+h*.64,h*1.12],
      [r-h*.62,h*1.12],[r-h*1.06,h*.62],[r-h*1.06,-h*.48]],
      [finish,finish,finish,mist,blue,null],1,a,.91*angle/steps,true);
  }
  for(const a of [0,angle]){
    panel(a,r,0,2.38*h,.19,2.32*h,black,false);
    panel(a,r,0,2.15*h,.215,h*.63,cyan,false);
    panel(a,r,1.24*h,h*1.6,.165,h*.24,gold,false);
  }
  const group=finish();
  group.position.z=z;
  group.rotation.z=phase;
  const times=[],values=[];
  for(let i=0;i<=24;i++){
    times.push(i/2);
    const theta=phase+turns*tau*i/24;
    values.push(0,0,Math.sin(theta/2),Math.cos(theta/2));
  }
  return new T.QuaternionKeyframeTrack(group.name+'.quaternion',times,values);
}

export function createModel() {
  const model=new T.Group();
  model.name='Heliograph';
  chassis(model);
  const tracks=[
    halo(model,'A',1.87,1.5,.135,14,.69,1.08,3),
    halo(model,'B',2.64,-.32,.198,19,.755,2.35,-2),
    halo(model,'C',2.07,-2.02,.15,14,.72,-.25,4)
  ];
  const clip=new T.AnimationClip('Orbital motion',12,tracks);
  return {model,clip};
}

export function triangles(root){
  let count=0;
  root.traverse(o=>{
    if(o.isMesh)count+=(o.geometry.index?.count??o.geometry.attributes.position.count)/3;
  });
  return count;
}
