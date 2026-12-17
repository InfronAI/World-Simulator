import { useEffect, useRef, useState } from 'react'
import { Camera, LoaderCircle, X } from 'lucide-react'
import type { Viewpoint } from './viewpoints'
import type { WiFiStatus } from './capture'

interface ImageRef {key:string; src:string; turns:number}

export function usePhonePhoto(scene:string|undefined,view:Viewpoint|undefined,
                              wifi:WiFiStatus|undefined,mask:boolean) {
  const [image,setImage]=useState<ImageRef>()
  const [loading,setLoading]=useState(false)
  const [error,setError]=useState('')
  const [visible,setVisible]=useState(true)
  const live=useRef<{controller:AbortController;src?:string}|undefined>(undefined)
  const key=scene && view ? scene+'/'+view.frame : ''
  const photo=key && image?.key===key ? image : undefined
  function dispose() {
    const current=live.current
    live.current=undefined
    current?.controller.abort()
    if(current?.src) URL.revokeObjectURL(current.src)
  }
  function clear() {
    dispose()
    setImage(undefined)
    setLoading(false)
    setError('')
    setVisible(true)
  }
  useEffect(()=>{
    clear()
    return dispose
  },[key])

  async function load() {
    if (!scene || !view) return
    clear()
    const controller=new AbortController()
    live.current={controller}
    setLoading(true)
    try {
      const url='/api/workshop/wifi/photo?scene='+encodeURIComponent(scene)+'&frame='+view.frame
      const r=await fetch(url,{method:'POST',cache:'no-store',signal:controller.signal,headers:{'X-World-Workshop':'1'}})
      if (!r.ok) throw Error((await r.json()).error)
      const turns=Number(r.headers.get('X-World-Turns')??-1)
      const data=await r.blob()
      if(controller.signal.aborted || !live.current) return
      if(![0,1,2,3].includes(turns) || data.type!=='image/jpeg') throw Error('Error in original format.')
      const src=URL.createObjectURL(data)
      live.current.src=src
      const im=new Image()
      im.src=src
      await im.decode()
      if(controller.signal.aborted) return
      const ratio=turns%2 ? im.naturalHeight/im.naturalWidth : im.naturalWidth/im.naturalHeight
      if(Math.abs(ratio-view.aspect)>.004) throw Error('The original picture does not match the current position.')
      setImage({key,src,turns})
    } catch(e) {
      if(!controller.signal.aborted) {
        dispose()
        setError(e instanceof Error ? e.message : 'Could not read the original of the cell phone for now.')
      }
    } finally {
      if(!controller.signal.aborted || !live.current) setLoading(false)
    }
  }
  const controls=key && (wifi?.device?.framePhotos || photo || loading || error) ? <div className="phone-photo">
    {photo || loading?<button onClick={clear}><X/>{photo?'Close Original':'Unread'}</button>:
      <button disabled={wifi?.device?.busy || !!wifi?.transfer} onClick={load}
        title="Only from a pair iPhone Read the current photo and release it after changing the slot"><Camera/>I’m checking the original of the phone</button>}
    {photo && mask && <button aria-pressed={visible} onClick={()=>setVisible(v=>!v)}>
      {visible?'Hide Tags':'Show Tags'}</button>}
    {loading && <small role="status"><LoaderCircle/>Reading first {view?.frame} frames</small>}
    {error && <small role="alert">{error}</small>}
  </div>:null
  return {photo,controls,showMark:!photo || visible}
}
