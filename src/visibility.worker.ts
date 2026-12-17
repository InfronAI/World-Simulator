import { hiddenFaces, type VisibilityInput } from './visibility'

self.onmessage = (event: MessageEvent<VisibilityInput>) => {
  let sent=performance.now()
  const mask=hiddenFaces(event.data,frame=>{
    const now=performance.now()
    if (now-sent<300) return
    self.postMessage(Math.floor(100*frame/event.data.views.length))
    sent=now
  })
  self.postMessage(mask,{transfer:[mask.buffer]})
}
