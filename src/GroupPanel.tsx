import { useState } from 'react'
import { Check, Focus, Merge } from 'lucide-react'
import type { Landmark } from './scene'
import { category,envelope } from './grouping'
import './groups.css'

interface Props {
  groups:Landmark[][]
  confirm:(ids:string[],reference:string,name:string)=>void
}

const m=(n:number)=>n.toFixed(2)+' m'
function Photo({item}:{item:Landmark}) {
  const box=item.imageBox
  return <div className="group-frame">
    {item.frame?<div className="source-frame">
      <img src={item.frame} alt={item.name+'Take pictures'} onLoad={e=>{
        const img=e.currentTarget
        img.parentElement?.style.setProperty('--frame-aspect',String(img.naturalWidth/img.naturalHeight))
      }}/>
      {box && <b className="image-box" style={{left:box[0]*100+'%',top:box[1]*100+'%',
        width:(box[2]-box[0])*100+'%',height:(box[3]-box[1])*100+'%'}}/>}
    </div>:<span>No photos taken</span>}
  </div>
}

function Review({items,confirm}:{items:Landmark[];confirm:Props['confirm']}) {
  const [selected,set]=useState([items[0].id])
  const [reference,choose]=useState(items[0])
  const [preview,inspect]=useState(items[0])
  const [title,name]=useState(category(items[0]))
  const [error,report]=useState('')
  const group=items.filter(o=>selected.includes(o.id))
  const bound=group.length>1?envelope(group):null
  function toggle(id:string) {
    if(id===reference.id) return
    set(selected.includes(id)?selected.filter(x=>x!==id):[...selected,id])
  }
  return <>
    <div className="group-grid">
      <div>
        <Photo item={preview}/>
        <div className="group-reference">
          <small>{preview.name}</small>
          {preview.id===reference.id ? <small>Keep this photo and numbering</small> :
            <button className="flat" disabled={!selected.includes(preview.id)} onClick={()=>choose(preview)}>
              <Check/>{selected.includes(preview.id)?'Set as Reference':'Check before setting as reference'}
            </button>}
        </div>
      </div>
      <div className="group-items scroll">
        {items.map(o=>{
          const checked=selected.includes(o.id),source=o.id===reference.id
          const distance=Math.hypot(reference.center[0]-o.center[0],reference.center[2]-o.center[2])
          return <div key={o.id} data-picked={checked}>
            <label>
              <input type="checkbox" checked={checked} disabled={source} onChange={()=>toggle(o.id)}/>
              <span>{o.frame && <img src={o.frame} alt=""/>}</span>
              <div><strong>{o.name}</strong><small>{source?'References':'Distance '+m(distance)}</small></div>
            </label>
            <button aria-pressed={o.id===preview.id} title={'View'+o.name+'Photos'} aria-label={'View'+o.name+'Photos'}
              onClick={()=>inspect(o)}><Focus/></button>
          </div>
        })}
      </div>
    </div>
    <div className="group-form">
      <label>Merged Name<input className="room-input" value={title} maxLength={48} onChange={e=>name(e.target.value)}/></label>
      <div>Merge Scope · X × Z × Y
        <strong>{bound?[bound.size[0],bound.size[2],bound.size[1]].map(n=>n.toFixed(2)).join(' × ')+' m':'Pick another sign'}</strong>
      </div>
    </div>
    {error && <p role="alert">{error}</p>}
    <button className="primary wide" disabled={!bound || !title.trim()} onClick={()=>{
      try {confirm(selected,reference.id,title)} catch(e) {report(e instanceof Error?e.message:'Please choose again.')}
    }}><Merge/>Merge Selected {selected.length} labels</button>
    <small>Merge labels and retrieve aliases only. The original grid and range of access remain unchanged and can be“History and export”Undo.</small>
  </>
}

export function GroupPanel({groups,confirm}:Props) {
  const [index,select]=useState(0)
  const items=groups[index]
  return <div className="group-panel">
    <p>Click the right view frame to compare a photograph and tick the label belonging to the same object. Keep photos and numbers of references when merging.</p>
    {groups.length>1 && <select aria-label="Select Candidate Group" className="room-input" value={index} onChange={e=>select(+e.target.value)}>
      {groups.map((list,i)=><option key={i} value={i}>{list[0].name} Wait {list.length} labels</option>)}
    </select>}
    {items && <Review key={items[0].id} items={items} confirm={confirm}/>}
  </div>
}
