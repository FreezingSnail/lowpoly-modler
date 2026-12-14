import * as T from 'three';
import {OrbitControls} from 'three/addons/controls/OrbitControls.js';
import {createModel,triangles} from './model.js';
import {space,lightDisc} from './space.js';

const renderer=new T.WebGLRenderer({antialias:true});
renderer.setPixelRatio(Math.min(devicePixelRatio,2));
document.body.prepend(renderer.domElement);
renderer.domElement.setAttribute('aria-label','Orbital mass driver. Drag to orbit and scroll to zoom.');
const scene=new T.Scene();
const camera=new T.PerspectiveCamera(34,1,.08,110);
camera.position.set(-7.9,5.1,9.6);
camera.lookAt(0,0,0);
const controls=new OrbitControls(camera, renderer.domElement);
controls.enableDamping=true;
controls.minDistance=4.6;
controls.maxDistance=21;
controls.enablePan=false;
const {model,clip}=createModel();
scene.add(model);
const planet=space(scene,camera);
scene.add(new T.HemisphereLight(0xb2ceff,0x897bb8,1.04));
function sun(x,y,z,color,strength){
  const lamp=new T.DirectionalLight(color,strength);
  lamp.position.set(x,y,z);
  scene.add(lamp);
}
sun(-5,8,3,0xfff3dc,2.64);
sun(4,2,-4,0x73bbff,3.75);
sun(-2,-1,-5,0xff8747,1.05);
const glow=lightDisc(2.6,0x0adfff,.78);
glow.position.z=2.75;
model.add(glow);
const bounce=new T.PointLight(0x08ceff,3.4,2);
bounce.position.z=2.97;
scene.add(bounce);
const mixer=new T.AnimationMixer(model);
mixer.clipAction(clip).play();
const initialTime=Number(new URLSearchParams(location.search).get('t'));
mixer.setTime(Number.isFinite(initialTime)?initialTime:0);
const play=document.querySelector('#play');
let running=!matchMedia('(prefers-reduced-motion: reduce)').matches&&!location.search.includes('t=');
function playback(active){
  running=active;
  play.setAttribute('aria-label',running?'Pause animation':'Play animation');
}
playback(running);
play.onclick=()=>playback(!running);
document.querySelector('#home').onclick=()=>controls.reset();
addEventListener('keydown',e=>{
  if(e.code==='Space' && e.target.tagName!=='BUTTON'){e.preventDefault();playback(!running)}
  if(e.code==='KeyR')controls.reset();
});
const planetHome=planet.position.clone();
const homeRotation=camera.quaternion.clone();
function resize(){
  const aspect=innerWidth/innerHeight;
  const portrait=Math.max(0,Math.min(1,(1.41-aspect)/.56));
  planet.position.copy(planetHome).add(new T.Vector3(-3*portrait,4*portrait,0).applyQuaternion(homeRotation));
  camera.aspect=aspect;
  camera.fov=2*Math.atan(.305/Math.min(aspect,1))*180/Math.PI;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth,innerHeight);
}
resize();
addEventListener('resize',resize);
let last=performance.now();
renderer.setAnimationLoop(now=>{
  if(running)mixer.update(Math.min((now-last)/1000,.1));
  last=now;
  controls.update();
  renderer.render(scene,camera);
});
console.info('Model and environment triangles',triangles(model),triangles(planet));
