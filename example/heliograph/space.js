import * as T from 'three';

function randomSource(seed) {
  return ()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/4294967296);
}

function texture(w,h,paint) {
  const canvas=document.createElement('canvas');
  canvas.width=w;
  canvas.height=h;
  paint(canvas.getContext('2d'),w,h);
  const map=new T.CanvasTexture(canvas);
  map.colorSpace=T.SRGBColorSpace;
  return map;
}

// A faint dust lane behind the stars, built once at load time.
function sky(){
  const random=randomSource(908);
  const table=Float32Array.from({length:65536},random);
  function noise(x,y){
    const i=Math.floor(x),j=Math.floor(y);
    let u=x-i,v=y-j;
    u=u*u*(3-2*u);
    v=v*v*(3-2*v);
    const n=(a,b)=>table[(a&255)+((b&255)<<8)];
    return (n(i,j)*(1-u)+n(i+1,j)*u)*(1-v)+(n(i,j+1)*(1-u)+n(i+1,j+1)*u)*v;
  }
  return texture(1024,768,(ctx,w,h)=>{
    const im=ctx.createImageData(w,h);
    for(let i=0;i<w*h;i++){
      const x=(i%w)/w,y=Math.floor(i/w)/h;
      let f=0;
      for(let j=1;j<128;j*=2)f+=(noise(x*j*5,y*j*7)-.5)/Math.pow(j,.58);
      const d=(y-.83+.73*x+.28*f);
      const cloud=Math.exp(-d*d*16)*(.52+f*.6);
      const violet=Math.exp(-6*((x-.79)**2+(y-.2)**2));
      im.data.set([3+cloud*(9+violet*40)+violet*8,6+cloud*24+violet*4,
        16+cloud*57+violet*24,255],i*4);
    }
    ctx.putImageData(im,0,0);
  });
}

export function lightDisc(size, color, opacity){
  const map=texture(128,128,(ctx)=>{
    const g=ctx.createRadialGradient(64,64,0,64,64,64);
    g.addColorStop(0,'#fff');g.addColorStop(.23,'#ffffff85');
    g.addColorStop(.55,'#ffffff25');g.addColorStop(1,'#ffffff00');
    ctx.fillStyle=g;ctx.fillRect(0,0,128,128);
  });
  const sprite=new T.Sprite(new T.SpriteMaterial({map,color,opacity,depthWrite:false,
    blending:T.AdditiveBlending,transparent:true}));
  sprite.scale.setScalar(size);
  return sprite;
}

export function space(scene,camera){
  const rng=randomSource(1701);
  scene.background=sky();
  const position=[],colors=[];
  for(let i=0;i<5000;i++){
    const a=rng()*Math.PI*2,y=rng()*2-1,r=Math.sqrt(1-y*y);
    const c=new T.Color([0xc6dcff,0xffdfbd,0xaaaaff,0xffffff][i%4]);
    c.multiplyScalar(.12+.87*rng()**4);
    colors.push(c.r,c.g,c.b);
    const d=24+rng()*49;
    position.push(d*r*Math.sin(a),y*d,d*r*Math.cos(a));
  }
  const field=new T.BufferGeometry();
  field.setAttribute('position',new T.Float32BufferAttribute(position,3));
  field.setAttribute('color',new T.Float32BufferAttribute(colors,3));
  scene.add(new T.Points(field,new T.PointsMaterial({size:.072,vertexColors:true})));
  const planet=new T.Group();
  planet.name='Vesper';
  // Set the distant body in world space so it moves with real parallax.
  planet.position.copy(camera.position).add(new T.Vector3(8.25,4.45,-29).applyQuaternion(camera.quaternion));
  planet.rotation.z=-.34;
  const bands=texture(512,256,(ctx,w,h)=>{
    for(let y=0;y<h;y++){
      const c=.46+.12*Math.sin(y*.17)+.07*Math.sin(y*.7)+.24*Math.cos(y*.048)+rng()*.055;
      ctx.fillStyle=new T.Color(0x413776).lerp(new T.Color(0xc3a6ed),c).getStyle();
      ctx.fillRect(0,y,w,1);
    }
  });
  const gas=new T.Mesh(new T.SphereGeometry(1.62,14,9),
    new T.MeshStandardMaterial({map:bands,roughness:1}));
  planet.add(gas);
  const ringTex=texture(256,256,(ctx,w,h)=>{
    for(let i=0;i<128;i++){
      const alpha=(i>111&&i<116)||i===105?0:.42+rng()*.56;
      ctx.strokeStyle='rgba(223,194,248,'+alpha+')';
      ctx.beginPath();ctx.arc(w/2,h/2,i,0,2*Math.PI);ctx.stroke();
    }
  });
  const belt=new T.Mesh(new T.RingGeometry(1.98,2.92,32),
    new T.MeshBasicMaterial({map:ringTex,side:T.DoubleSide,transparent:true,opacity:.78,depthWrite:false}));
  belt.rotation.x=Math.PI*.44;
  planet.add(belt);
  const moon=new T.Mesh(new T.IcosahedronGeometry(.31),new T.MeshStandardMaterial({color:0xe3c3a7}));
  moon.position.set(-2.4,-2.35,0);
  planet.add(moon);
  const haze=lightDisc(6.5,0x7747ff,.36);
  haze.position.copy(camera.getWorldDirection(new T.Vector3())).multiplyScalar(1.75);
  planet.add(haze);
  scene.add(planet);
  return planet;
}
