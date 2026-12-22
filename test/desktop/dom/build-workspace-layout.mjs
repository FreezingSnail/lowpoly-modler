/** Numeric-only Build workspace layout probe for lowpoly-modler-ydco.1.
 * Runs the app in headless Chrome through CDP. It writes no screenshots or
 * scene data; measurements are printed to stdout.
 */
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
let cdp
async function connect(chrome) {
  const pending = new Map()
  let id = 0, sessionId, buffer = ''
  function fail(error) {
    for (const request of pending.values()) request.reject(error)
    pending.clear()
  }
  chrome.on('exit', (code, signal) => fail(new Error('Chrome exited ' + (signal ?? code))))
  chrome.stdio[3].on('error', fail)
  chrome.stdio[4].setEncoding('utf8').on('data', chunk => {
    buffer += chunk
    const messages = buffer.split('\0')
    buffer = messages.pop()
    for (const message of messages) {
      const response = JSON.parse(message)
      const request = pending.get(response.id)
      if (!request) continue
      pending.delete(response.id)
      if (response.error) request.reject(new Error(response.error.message))
      else request.resolve(response.result)
    }
  })
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    pending.set(++id, {resolve, reject})
    chrome.stdio[3].write(JSON.stringify({id, method, params, sessionId}) + '\0')
  })
  const {targetId} = await send('Target.createTarget', {url: 'about:blank'})
  sessionId = (await send('Target.attachToTarget', {targetId, flatten: true})).sessionId
  return {send}
}
async function evaluate(expression) { const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.text); return r.result.value }
const measure = `(() => {
  const box = (s) => { const e = document.querySelector(s); if (!e) return null; const r=e.getBoundingClientRect(); return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height} }
  const toolbar = document.querySelector('.toolbar')
  const controls = [...(toolbar?.querySelectorAll('button,summary,select,input') ?? [])].filter(e => e.getClientRects().length).map(e => {const r=e.getBoundingClientRect();return {label:e.getAttribute('aria-label')||e.textContent.trim().slice(0,32),left:r.left,right:r.right,top:r.top,bottom:r.bottom}})
  const stage=box('[data-workspace-stage]'), rail=box('[data-workspace-panel="leftTools"]'), inspector=box('[data-workspace-panel="inspector"]')
  const shell=document.querySelector('[data-workspace-shell]')
  return {viewport:{width:innerWidth,height:innerHeight},workspace:document.querySelector('.app')?.dataset.workspace,stage,rail,inspector,stageWindowArea:stage?+(stage.width*stage.height/(innerWidth*innerHeight)).toFixed(4):null,railWidth:Number(shell?.dataset.leftToolsWidth),inspectorWidth:Number(shell?.dataset.inspectorWidth),toolbar:box('.toolbar'),toolbarClipped:controls.filter(c=>c.left < -1 || c.right > innerWidth+1 || c.top < -1 || c.bottom > innerHeight+1),visibleToolbarLabels:controls.map(c=>c.label),pageScrollWidth:document.documentElement.scrollWidth}
})()`
async function main() {
  if (!existsSync(CHROME)) throw new Error(`Chrome not found: ${CHROME}`)
  if (!existsSync(path.join(ROOT,'dist','index.html'))) throw new Error('dist/index.html missing; run npm run build -- --base=./ first')
  const profile = mkdtempSync(path.join(tmpdir(), "modler-layout-"))
  const chrome = spawn(CHROME, ['--headless=new','--allow-file-access-from-files','--enable-unsafe-swiftshader','--use-angle=swiftshader','--remote-debugging-pipe',`--user-data-dir=${profile}`,'--no-first-run','about:blank'], { stdio:['ignore','ignore','inherit','pipe','pipe'] })
  try {
    cdp=await connect(chrome); await cdp.send('Page.enable'); await cdp.send('Runtime.enable'); await cdp.send('Emulation.setDeviceMetricsOverride',{width:1280,height:800,deviceScaleFactor:1,mobile:false}); await cdp.send('Page.navigate',{url:new URL('dist/index.html',`file://${ROOT}/`).href})
    for(let i=0;i<400;i++){if(await evaluate(`!!document.querySelector('[data-workspace-stage]')`))break;await sleep(50)} await sleep(800)
    const results=[]
    for(const [width,height] of [[1024,700],[1280,800],[1440,900]]) { await cdp.send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false}); await sleep(180); const m=await evaluate(measure); results.push(m) }
    const failures=[]
    for(const m of results){
      const label=`${m.viewport.width}x${m.viewport.height}`
      if (!m.stage || m.stageWindowArea < (m.viewport.width === 1024 ? 0.5 : 0.6)) failures.push(label + ': insufficient stage area')
      if(m.workspace!=='model') failures.push(`${label}: expected Build/Model workspace, got ${m.workspace}`)
      if(m.railWidth!==64) failures.push(`${label}: labeled Build rail should be 64px, got ${m.railWidth}`)
      if(m.inspectorWidth!==280) failures.push(`${label}: inspector should be 280px, got ${m.inspectorWidth}`)
      if(m.toolbarClipped.length) failures.push(`${label}: toolbar controls clipped: ${JSON.stringify(m.toolbarClipped)}`)
      if(m.pageScrollWidth>m.viewport.width+1) failures.push(`${label}: page has horizontal overflow (${m.pageScrollWidth}px)`)
      for(const label of ['Add','Save','Undo','Redo']) if(!m.visibleToolbarLabels.some(x=>x===label || x.startsWith(label+' '))) failures.push(`${m.viewport.width}x${m.viewport.height}: missing visible ${label} action`)
    }
    const laptop=results.find(m=>m.viewport.width===1280)
    if(!laptop?.stage || laptop.stageWindowArea<0.6) failures.push(`1280x800: usable stage is ${((laptop?.stageWindowArea??0)*100).toFixed(1)}% of window, below 60%`)
    console.log(JSON.stringify({probe:'lowpoly-modler-ydco.1',ok:failures.length===0,failures,measurements:results},null,2))
    if(failures.length) process.exitCode=1
  } finally {
    if (chrome.exitCode === null && !chrome.signalCode) {
      const stopped = new Promise(resolve => chrome.once('exit', resolve))
      chrome.kill('SIGTERM')
      await stopped
    }
    rmSync(profile, {recursive:true, force:true, maxRetries:3})
  }
}
main().catch((e)=>{console.error(e);process.exitCode=1})
