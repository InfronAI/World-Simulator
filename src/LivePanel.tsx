import { useEffect, useRef, useState } from 'react'
import { ArrowRight, Box, Camera, CircleCheck, Radio, RotateCcw, Send, Wifi, X } from 'lucide-react'
import { activeJob, type LiveCloud, type PatchStop, type ReviewView, type ScanJob, type WiFiStatus } from './capture'
import { pct } from './survey'
import type { Vec3 } from './scene'
import './live.css'

export function usePatchDraft() {
  const [order,setOrder]=useState<PatchStop[]>()
  const [excluded,exclude]=useState<number[]>([])
  const [keep,setKeep]=useState(false)
  return {order,setOrder,excluded,exclude,keep,setKeep}
}

interface PatchProps {
  wifi:WiFiStatus
  scene:string
  joint:boolean
  working:boolean
  targets:Pick<ReviewView,'frame'>[]
  point?:Vec3
  replay?:(stop:PatchStop,index:number)=>void
  draft?:ReturnType<typeof usePatchDraft>
  returning?:boolean
  refresh:()=>Promise<void>
  live:()=>void
}

function StationList({order,replay}:{order:PatchStop[];replay?:PatchProps['replay']}) {
  return <div className="station-list">
    <strong>Suggested by-doing order</strong>
    {order.map(stop=><div key={stop.frame}>
      <b>No. {stop.frame} frames</b>
      {stop.pair?.length===2 ? <>
        <span>{stop.pair.map((n,i)=>replay && stop.previews?.[i]?<button className="flat" key={n} onClick={()=>replay(stop,i)}
          aria-label={'From '+n+' Frame Position Previews the direction of the clip'}><Camera/>{n}</button>:<span key={n}>{n}</span>)}</span>
        <small>Horizontal convention {stop.lateralCm} cm</small>
      </>:<small>{stop.pair?'No suitable double slot found, field angle selected':'View by original reference'}</small>}
    </div>)}
    <p>{order.some(s=>s.pair?.length) ? (replay?'Click camera number to preview the image from the last position to the gap.':'Camera number corresponds to last shot.')+'Look around before you move.':
      'Lack of sufficient space or peripheral information. Please take a fixed reference and take a picture from two angles.'}</p>
  </div>
}

export function PatchButton({wifi,scene,joint,working,targets,refresh,live,point,replay,draft,returning}:PatchProps) {
  const [error, setError]=useState('')
  const [busy, setBusy]=useState(false)
  const [checking,setChecking]=useState(false)
  const local=usePatchDraft()
  const {order,setOrder,keep,setKeep,excluded,exclude}=draft??local
  const container=useRef<HTMLDivElement>(null)
  useEffect(()=>{
    if(!returning) return
    // The parent dialog opens in an effect after its children mount.
    const frame=requestAnimationFrame(()=>container.current?.scrollIntoView({block:'center'}))
    return ()=>cancelAnimationFrame(frame)
  },[returning])
  const selected=targets.map(t=>t.frame).filter(n=>!excluded.includes(n))
  const {device,plan}=wifi
  const pending=!!plan && plan.scene===scene
  async function check() {
    setChecking(true)
    setError('')
    try {
      const r=await fetch('/api/workshop/wifi/check-plan?scene='+scene,{method:'POST',headers:{'X-World-Workshop':'1'}})
      const data=await r.json()
      if (!r.ok) throw Error(data.error)
      setOrder(data.order)
    } catch(e) { setError(e instanceof Error?e.message:'Check the local scene.') }
    finally { setChecking(false) }
  }
  async function send() {
    setError('')
    setBusy(true)
    try {
      const path=plan?'cancel-plan?id='+plan.id:
        'plan?scene='+scene+'&frames='+selected.join(',')+(point?'&point='+encodeURIComponent(point.join(',')):'')+(joint && keep?'&keep=1':'')
      const r=await fetch('/api/workshop/wifi/'+path,{method:'POST',headers:{'X-World-Workshop':'1'}})
      if (!r.ok) throw Error((await r.json()).error)
      await refresh()
    } catch(e) { setError(e instanceof Error?e.message:'Check the cell phone connection, please.') }
    finally { setBusy(false) }
  }
  return <div className="patch-order" ref={container}>
    {!point && !plan && (order ? <StationList order={order} replay={replay}/> :
      <button className="secondary" disabled={checking || working || busy} onClick={check}>
        <Camera/>{checking?'Checking position and masking…':'Check the camera'}
      </button>)}
    {plan ? <>
      <div className="row split">
        <strong>{pending ? plan.accepted?'iPhone Received '+plan.count+' It’s a little bit of a retweet job':'Waiting for cell phones to receive…':'Another scene to be dealt with'}</strong>
        <button className="flat" disabled={busy || device?.busy} onClick={send}><X/>Withdrawal</button>
      </div>
      {pending && !!plan.precise && <p>{plan.precise} It’s got a point-by-point outline.Lighten up the cell phone. Look at the white circle and the orange area.</p>}
      {pending && !!plan.framed && <p>{plan.framed} Quality of screening supported. Follow the cell phone around the corner, both angles will be shot at the gap and the edge.</p>}
      {pending && plan.order && <StationList order={plan.order} replay={replay}/>}
      {pending && <button className="secondary" onClick={live}><Radio/>View Real-Time Graphics</button>}
    </> : !device ? <p>Same one Wi-Fi Open“World Capture”, We can send these seats to the pairs iPhone.</p> :
      !device.guidance ? <p>The current version of the mobile phone {device.version}.Install“World Capture”0.2.21 You’ll receive the retweets.</p> :
      <>
        {!point && device.suggestedScene===scene && !!device.suggested &&
          <p>iPhone I’ve received the scene {device.suggested} Acquisition. You can check directly on the front page of your phone, or you can specify a slot from here.</p>}
        {targets.length>1 && <div className="patch-picks" role="group" aria-label="Select the slot to send">
          {(order??targets).map(({frame})=><label key={frame} className="patch-keep">
            <input type="checkbox" checked={selected.includes(frame)}
              onChange={e=>exclude(e.target.checked?excluded.filter(n=>n!==frame):[...excluded,frame])}/>
            No. {frame} frames
          </label>)}
        </div>}
        {joint ? <label className="patch-keep"><input type="checkbox" checked={keep} onChange={e=>setKeep(e.target.checked)}/>
          Save a reduced colour and depth map for the next round of joint reconstruction (That’s all Mac)</label>
          : <p>No depth material is retained in the base chart and the original portion of the surface is added for this time.</p>}
        <button className="primary" disabled={!selected.length || busy || checking || working || device.busy || !!wifi.transfer} onClick={send}>
          <Send/>{busy?(point?'Sending review slot…':'Checking the edge of the gap and sending it…'):working?'Please wait for the map to be finished':!selected.length?'Please check the slot first':point?'Send review slot to iPhone':'Send Retrieval Tasks to iPhone'}
        </button>
      </>}
    {error && <p role="alert">{error}</p>}
  </div>
}

// Orbit a few thousand live feature points without starting another WebGL context.
function Cloud({data}:{data:LiveCloud}) {
  const ref=useRef<HTMLCanvasElement>(null)
  const [yaw, turn]=useState(-.6)
  const [pitch, tilt]=useState(.7)
  const [zoom, scale]=useState(1)
  useEffect(()=>{
    const canvas=ref.current
    const ctx=canvas?.getContext('2d')
    if (!canvas || !ctx) return
    function draw(){
      if (!canvas || !ctx) return
      const w=canvas.clientWidth,h=canvas.clientHeight
      if (!w || !h) return
      const dpr=Math.min(2,devicePixelRatio)
      canvas.width=w*dpr;canvas.height=h*dpr
      ctx.scale(dpr,dpr)
      const low:Vec3=[Infinity,Infinity,Infinity],high:Vec3=[-Infinity,-Infinity,-Infinity]
      const all=[...data.track,...data.positions]
      if (!all.length) return
      for (const p of all) for (let i=0;i<3;i++){
        low[i]=Math.min(low[i],p[i]);high[i]=Math.max(high[i],p[i])
      }
      const mid=low.map((n,i)=>(n+high[i])/2)
      const span=Math.max(...high.map((n,i)=>n-low[i]),2)
      const size=.8*Math.min(w,h)*zoom/span
      const cos=Math.cos(yaw),sin=Math.sin(yaw),up=Math.sin(pitch),forward=Math.cos(pitch)
      function project(p:Vec3):[number,number]{
        const x=p[0]-mid[0],y=p[1]-mid[1],z=p[2]-mid[2]
        return [w*.5+size*(x*cos-z*sin),h*.5+size*((z*cos+x*sin)*up-y*forward)]
      }
      const floor=low[1]
      ctx.beginPath()
      const n=Math.ceil(span)
      for (let i=-n;i<=n;i++){
        ctx.moveTo(...project([mid[0]+i*.5,floor,mid[2]-n/2]))
        ctx.lineTo(...project([mid[0]+i*.5,floor,mid[2]+n/2]))
        ctx.moveTo(...project([mid[0]-n/2,floor,mid[2]+i*.5]))
        ctx.lineTo(...project([mid[0]+n/2,floor,mid[2]+i*.5]))
      }
      ctx.strokeStyle='#304047';ctx.lineWidth=.6;ctx.stroke()
      for (const p of data.positions) {
        const [x,y]=project(p)
        ctx.fillStyle=p[1]>mid[1]+.42?'#86c4ffaa':p[1]<mid[1]-.42?'#43caacbb':'#92f8dbcc'
        ctx.fillRect(x-1,y-1,2.2,2.2)
      }
      ctx.beginPath()
      for (const p of data.track) ctx.lineTo(...project(p))
      ctx.lineWidth=2;ctx.strokeStyle='#ffb869';ctx.stroke()
      const eye=data.track.at(-1)!
      const start=project(eye)
      ctx.beginPath();ctx.moveTo(...start)
      ctx.lineTo(...project(eye.map((x,i)=>x+.5*data.heading[i]) as Vec3))
      ctx.strokeStyle='#fff';ctx.stroke()
      ctx.beginPath();ctx.arc(...start,4,0,Math.PI*2);ctx.fillStyle='#fff';ctx.fill()
    }
    const resize=new ResizeObserver(draw)
    resize.observe(canvas)
    draw()
    return ()=>resize.disconnect()
  },[data,yaw,pitch,zoom])
  return <div className="live-cloud"><canvas ref={ref} aria-label="Real-time feature and orange trajectories"
    onPointerDown={e=>e.currentTarget.setPointerCapture(e.pointerId)}
    onPointerMove={e=>{if (e.currentTarget.hasPointerCapture(e.pointerId)){
      turn(a=>a+e.movementX*.01);tilt(a=>Math.min(1.56,Math.max(.02,a+e.movementY*.01)))
    }}} onWheel={e=>scale(z=>Math.min(4,Math.max(.5,z*Math.exp(-e.deltaY*.001))))}/>
    <span>Drag to orbit · Scroll to zoom</span>
    <button className="icon" title="Reposition real-time perspective" onClick={()=>{turn(-.6);tilt(.7);scale(1)}}><RotateCcw/></button>
  </div>
}

function PatchProgress({job}:{job:ScanJob}) {
  const q=job.quality?.surface
  const c=q?.comparison
  const gaps=c?.targets.filter(t=>t.gapRays)
  const running=activeJob(job)
  return <div className="live-result" role="status">
    {running ? <>
      <div className="row split"><strong>{job.patch==='scan'?'1 / 2 Receive and recreate the rescan':'2 / 2 Integration and Recomposure'}</strong><b>{job.percent}%</b></div>
      <progress value={job.percent} max={100}/><p>{job.text}</p>
    </> : job.state==='done' ? <>
      <strong><CircleCheck/> {job.quality?.extension?.joint?'Joint reconstruction completed':'Retrieval integration completed'}</strong>
      <p>{c?'Original '+c.count+' The view of a position from '+pct(c.before.viewCoverage)+' Change to '+pct(c.after.viewCoverage)+'.':''}
        {q?'All '+job.quality!.registered+' Organisation, '+q.weakViews+' Not enough 80%.':''}</p>
      {!!gaps?.length && <p>Original shortfall recovery ratio {gaps.map(t=>'No. '+t.frame+' frames '+pct(t.recoveredRays!/t.gapRays!)).join(' · ')}</p>}
      <button className="primary" onClick={()=>location.assign('?scene='+job.id+'&quality=1')}>Open integration result<ArrowRight/></button>
    </> : <><strong>{job.state==='cancelled'?'Retrieval process cancelled':'Retrieval not completed'}</strong><p>{job.text}</p></>}
  </div>
}

export function LivePanel({wifi,job,capture}:{wifi?:WiFiStatus;job?:ScanJob|null;capture:()=>void}) {
  const [cloud,setCloud]=useState<LiveCloud|null>(null)
  const [interrupted,setInterrupted]=useState(false)
  const [time,now]=useState(Date.now)
  useEffect(()=>{
    const abort=new AbortController()
    let timer=0
    async function poll(){
      try {
        const r=await fetch('/api/workshop/live',{cache:'no-store',signal:abort.signal})
        if (!r.ok) throw Error()
        const next:LiveCloud|null=await r.json()
        if (abort.signal.aborted) return
        setCloud(old=>old?.id===next?.id && old?.updated===next?.updated && old?.aligned===next?.aligned?old:next)
        setInterrupted(false)
      } catch { if (!abort.signal.aborted) setInterrupted(true) }
      if (!abort.signal.aborted) {
        now(Date.now())
        timer=window.setTimeout(poll,820)
      }
    }
    void poll()
    return ()=>{abort.abort();clearTimeout(timer)}
  },[])
  const age=cloud?Math.max(0,Math.round((time-cloud.updated)/1000)):0
  const online=wifi?.device
  const result=job?.patch && !wifi?.plan &&
    (!cloud || cloud.updated<=job.started) && (!online?.busy || activeJob(job)) ? job : undefined
  return <section className="live-panel">
    {result ? <PatchProgress job={result}/> : <>
    <div className="row split"><div className="live-state">
      <Radio/> {interrupted?'Waiting for connections to be restored':cloud?age>4?'Waiting for the next frame':'Receiving':online?'iPhone It’s connected Mac':'Waiting iPhone'}
    </div><small>{cloud ? (age?age+' Update in seconds':'Just updated') : online?'World Capture '+online.version:'Same Wi-Fi'}</small></div>
    {cloud ? <>
      <div className="live-grid">
        <Cloud data={cloud}/>
        <div className="live-camera"><img alt="The latest thumbnail on the cell phone"
          src={'data:image/jpeg;base64,'+cloud.jpeg} style={{transform:'rotate('+cloud.turns*90+'deg)'}}/>
          <span>No. {cloud.index} frames</span>
        </div>
      </div>
      <div className="live-numbers">
        <div><b>{cloud.samples.toLocaleString()}</b>Feature Points</div>
        <div><b>{cloud.received}</b>Preview Frame</div>
        <div><b>{cloud.upper} / 4</b>Change the top of the wall</div>
        <div><b>{cloud.lower} / 4</b>Ground change</div>
      </div>
      <div className="live-sectors">{cloud.sectors.map((n,i)=>
        <div key={i} title={i*30+'° · '+n+' Synchronising folder'} data-seen={n>0}/>)}</div>
      <div className="live-note">{wifi?.plan && <strong>{cloud.aligned?'Positioned original room':'Matching, please film the furniture in the old room'}</strong>}
        <p>{cloud.tips[0] || 'Full preview direction. Check reconstruction results after saving.'}</p></div>
      <p>The orange line is a trajectories, the white line is towards the camera.Directional statistics by preview chart received. The cloud is thin, so you can’t review the view gap until you’ve made a good picture.</p>
    </> : <div className="live-empty">
      <Box/>
      <h3>{wifi?.plan?'Ready '+wifi.plan.count+' A catch-up target':online?.suggested?'It’s on the phone '+online.suggested+' To be completed':'I’m gonna shoot you, I’ll look at the clouds'}</h3>
      <p>{online && !online.guidance?'Please update“World Capture”to 0.2.21.':wifi?.plan?'On the phone“Start rescan”, After the shoot“Completed and integrated”.':
        online?.suggested?'It’s on the phone“Live guidance”, points“Start rescan”.Clean up the furniture in the original map, locate it, then clear the interior and inside.':'Free scans will be automatically transmitted when the camera is finished. To view the cloud in real time, select the exact guide and turn it on on the cell phone“Mac Live mapping”.'}
        Watch your step while you’re shooting. Hold on App in the foreground.</p>
      <button className="secondary" onClick={capture}><Wifi/>Check Connections<ArrowRight/></button>
    </div>}
    </>}
    <div className="live-bottom"><small>{result?'Save the scene and the rescan results separately':'Temporary preview stopped updating 30 Clear in seconds'}</small>
      <button className="flat" onClick={capture}><CircleCheck/>Capture and reconstruct</button></div>
  </section>
}
