/** Exercise actual iOS URLSession and Bonjour against a temporary receiver.
 * Uses only the public example and a separate identity. No real iPhone,
 * application library, or user's pairing settings participate. */
import { build } from 'vite'
import { randomBytes, createHash } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { unzipSync } from 'fflate'
import { setTimeout as pause } from 'node:timers/promises'
import assert from 'node:assert/strict'

const {output} = await build({configFile:false,ssr:{noExternal:['fflate']},logLevel:'error',build:{
  ssr:'server/wifi.ts',write:false,copyPublicDir:false
}})
const api = await import('data:text/javascript;base64,' + Buffer.from(output[0].code).toString('base64'))
const devices = JSON.parse(execFileSync('xcrun',['simctl','list','devices','available','-j'])).devices
const phones = Object.entries(devices).filter(([k])=>k.includes('SimRuntime.iOS-')).flatMap(([,v])=>v)
  .filter(d=>d.deviceTypeIdentifier.includes('iPhone') && (!process.argv[2] || process.argv[2] === d.name))
const phone = phones.find(d=>d.state==='Booted') ?? phones.find(d=>d.name.endsWith(' Pro')) ?? phones[0]
if(!phone) throw Error('Use Xcode Install Available iOS Simulator.')
const temp = await mkdtemp(join(tmpdir(),'world-wifi-test-'))
const wifi = new api.WiFiLink(join(temp,'identity'),{port:0})
const sha = value=>createHash('sha256').update(value).digest('hex')
let child, pull, finished
try {
  await wifi.start()
  if(!wifi.endpoint || !wifi.status.advertised) throw Error('Please take this one first Mac Connect to local area network.')
  const secret = randomBytes(32).toString('hex')
  const code = api.pairingCode(wifi.endpoint.pin,sha(secret))
  const zip = resolve('release/Scan-Practice/scan.zip')
  const data = await readFile(zip)
  const expected = sha(data)
  const manifest = Object.values(unzipSync(data,{filter: entry=>entry.name.endsWith('scan.json')}))[0]
  const id = JSON.parse(Buffer.from(manifest)).id
  const example=JSON.parse(Buffer.from(manifest))
  const frame=example.frames[0].rgb
  const dir=join(temp,'rgb')
  await (await import('node:fs/promises')).mkdir(dir)
  await writeFile(join(temp,frame),Object.values(unzipSync(data,{filter:e=>e.name.endsWith(frame)}))[0])
  await copyFile(zip, join(temp,'scan.zip'))
  await writeFile(join(temp,'scan.json'),manifest)
  await writeFile(join(temp,'peer.json'),JSON.stringify({...wifi.endpoint,token:secret}),{mode:0o600})
  console.log('Temporary receiving port ready · ' + phone.name)
  child = spawn('xcodebuild',['-quiet','-project','ios/WorldCapture.xcodeproj','-scheme','WorldCapture',
    '-configuration','Debug','-derivedDataPath','.cache/phone/sim','-destination',
    'platform=iOS Simulator,id='+phone.udid,'-only-testing:WorldCaptureTests/WiFiTests',
    '-parallel-testing-enabled','NO','CODE_SIGNING_ALLOWED=NO','test'],
    {env:{...process.env,TEST_RUNNER_WORLD_WIFI_FIXTURE:temp},stdio:['ignore','pipe','pipe']})
  let status
  finished = new Promise((ok,fail)=>{
    child.on('error',fail)
    child.on('close',v=>{status=v;ok(v)})
  })
  for (const stream of [child.stdout,child.stderr]) stream.on('data', chunk=>{
    const lines=chunk.toString().split('\n').filter(line=>/error:|failed|XCTAssert|Test Case|Error Domain=|^Testing/.test(line))
    for (const line of lines) console.log(line.replace(/[0-9a-f-]{20,}/gi,'...').slice(0,250))
  })
  const check = async file=>{
    try { assert.equal(sha(await readFile(file.path)),expected) }
    finally { await file.remove() }
  }
  let verified=0
  const deadline=Date.now()+240_000
  while (Date.now()<deadline) {
    const {pairing,device,transfer} = wifi.status
    if (pairing && pairing.code===code) {
      await wifi.confirm(pairing.id,true)
      console.log('Interim pairing reconciled')
    }
    if (device && !pull && device.scans[0]?.id===id) {
      pull=wifi.take(id,()=>{}).then(check)
      await pull
      verified++
      console.log('Mac Request Scanning Package · SHA-256 Unanimous')
    }
    if (verified===1 && transfer?.state==='ready') {
      await check(await wifi.take(id,()=>{}))
      verified++
      console.log('The phone’s on its own · SHA-256 Unanimous')
    }
    if (status!==undefined && (verified===2 || !wifi.status.transfer)) break
    await pause(100)
  }
  assert.equal(status,0,'iOS Network test failed')
  assert.equal(wifi.live.info?.samples,1,'No real-time cloud')
  console.log('iPhone Real-time thumbnail and dot cloud upload through')
  assert.equal(verified,2,'No complete scan package received twice')
  console.log('Pass Bonjour Autodiscover, pair, certificate verification, reconnect and two-way start transfer tests.')
} finally {
  wifi.close()
  if(child && child.exitCode===null && !child.signalCode) child.kill('SIGTERM')
  if(finished) await finished
  if(phone.state==='Shutdown') {
    try { execFileSync('xcrun',['simctl','shutdown',phone.udid],{stdio:'ignore'}) } catch { /* boot failed */ }
  }
  await rm(temp,{recursive:true,force:true})
}
