// Run from the repository with node example/heliograph/build.mjs [output-directory].
import {build} from 'vite';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {dirname,resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {GLTFExporter} from 'three/addons/exporters/GLTFExporter.js';
import {createModel,triangles} from './model.js';

const root=dirname(fileURLToPath(import.meta.url));
const out=resolve(process.argv[2]??join(root,'../../dist/heliograph'));
await mkdir(out,{recursive:true});
const bundle=await build({root,configFile:false,logLevel:'warn',build:{
  write:false, lib:{entry:join(root,'viewer.js'),formats:['iife'],name:'Heliograph'},
  minify:'esbuild'
}});
const js=[bundle].flat()[0].output[0].code;
const html=await readFile(join(root,'index.html'),'utf8');
const license=await readFile(join(root,'../../node_modules/three/LICENSE'),'utf8');
await writeFile(join(out,'heliograph.html'),html.replace(/<script type="module".*<\/script>/,
  ()=>'<!-- '+license+' -->\n<script>'+js.replaceAll('</script','<\\/script')+'</script>'));

// GLTFExporter only needs this browser API to convert the binary blobs.
globalThis.FileReader??=class {
  async readAsArrayBuffer(blob){
    this.result=await blob.arrayBuffer();
    this.onloadend();
  }
};
const {model,clip}=createModel();
const bytes=await new GLTFExporter().parseAsync(model,{binary:true,animations:[clip]});
await writeFile(join(out,'heliograph.glb'),new Uint8Array(bytes));
console.log(triangles(model),'model triangles,',bytes.byteLength,'GLB bytes');
