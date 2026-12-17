import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { scanId, type SceneRecord } from '../src/capture.ts'
import { UserError } from './files.ts'

type Catalog = {
  version: 1
  active: string
  items: {id:string;name:string}[]
  members: Record<string,string>
}

// A small, atomic Mac-local index. Moving a scan must never rewrite its
// archive, camera references, workspace timeline or retained fusion inputs.
export class RoomProjects {
  private file:string
  private data:Catalog={version:1, active:'default',items:[{id:'default',name:'Default project'}],members:{}}
  constructor(private dir:string) {
    this.file=join(dir,'room-projects.json')
    if (!existsSync(this.file)) return
    const value:Catalog=JSON.parse(readFileSync(this.file,'utf8'))
    const ids=new Set(value.items.map(p=>p.id))
    if (value.version!==1 || !ids.has('default') || !ids.has(value.active) || ids.size!==value.items.length ||
      value.items.some(p=>!p.name?.trim() || (p.id!=='default' && !scanId.test(p.id))) ||
      Object.entries(value.members).some(([scene,id])=>!scanId.test(scene) || !ids.has(id))) {
      throw new UserError('This program is not indexed. The original scene is still alive.')
    }
    this.data=value
  }

  get current(){ return this.data.items.find(p=>p.id===this.active)! }
  get active(){ return this.data.active }
  belongs(id:string){ return (this.data.members[id] ?? 'default')===this.active }
  require(id:string){
    if(!this.belongs(id)) throw new UserError('The scene belongs to another project. Please switch the project first.',409)
  }
  describe(scenes:SceneRecord[]) {
    const {items,members,active}=this.data
    const projects=items.map(project=>{
      const group=scenes.filter(s=>(members[s.id]??'default')===project.id)
      const latest=group[0]
      const head=group.find(s=>s.id===latest?.patchBase) ?? latest
      return {...project,count:group.length,head:head?.id,updated:latest?.created}
    })
    return {projects,activeProject:active,scenes:scenes.filter(s=>this.belongs(s.id))}
  }

  private write(value:Catalog) {
    mkdirSync(this.dir,{recursive:true,mode:0o700})
    const tmp=this.file+'.'+randomUUID()+'.tmp'
    try {
      writeFileSync(tmp,JSON.stringify(value),{mode:0o600})
      renameSync(tmp,this.file)
      this.data=value
    } finally { rmSync(tmp,{force:true}) }
  }
  name(name:string,id?:string) {
    const norm=(s:string)=>s.trim().normalize('NFKC').toLowerCase()
    if(!name.trim() || name.length>48 || /[\x00-\x1f]/.test(name)) throw new UserError('Enter 1 to 48 Item name for a character.')
    if(this.data.items.some(p=>p.id!==id && norm(p.name)===norm(name))) throw new UserError('Project name already exists.',409)
    const items=this.data.items.slice()
    if(id) {
      this.check(id)
      items[items.findIndex(p=>p.id===id)]={id,name}
    } else {
      id=randomUUID()
      items.unshift({id,name})
    }
    this.write({...this.data,items,active:id})
    return id
  }
  private check(id:string) {
    if (!this.data.items.some(p=>p.id===id)) throw new UserError('Could not close temporary folder s.',404)
  }
  select(id:string) {
    this.check(id)
    if (id!==this.active) this.write({...this.data,active:id})
  }
  assign(scene:string,id=this.active) {
    this.check(id)
    if(!scanId.test(scene)) throw new UserError('Scene numbering invalid.')
    if((this.data.members[scene]??'default')===id) return
    const members={...this.data.members}
    if(id==='default') delete members[scene]
    else members[scene]=id
    this.write({...this.data,members})
  }
}
