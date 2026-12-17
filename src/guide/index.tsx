import { createRoot } from 'react-dom/client'
import { useEffect, useState } from 'react'
import { ArrowDown, ArrowUp, ArrowUpRight, BookOpen, Check, ChevronDown, Printer, Scan } from 'lucide-react'
import { loadDemo, type Room } from '../scene'
import { workspaceUrl } from '../routes'
import type { Grid } from '../navigation'
import { Chapters } from './Chapters'
import { Comparison } from './Comparison'
import { chapters, DownloadKit, number, type ChapterID, type Progress } from './parts'
import '../style.css'
import './guide.css'

document.documentElement.classList.add('guide-view')
document.title = 'Build a 3D World · World Simulator'
const key = 'world-simulator:guide:v1'
const sections = ['overview', ...chapters.map(row => row[0])]

function readProgress() {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
    return chapters.map(([id]) => id).filter(id => Array.isArray(ids) && ids.includes(id))
  } catch { return [] }
}

function useProgress(): Progress {
  const [completed, setCompleted] = useState<ChapterID[]>(readProgress)
  useEffect(() => {
    function sync(e: StorageEvent) { if (e.key === key) setCompleted(readProgress()) }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [])
  function toggle(id: ChapterID) {
    const next = completed.includes(id) ? completed.filter(item => item !== id) : [...completed, id]
    try { localStorage.setItem(key, JSON.stringify(next)) } catch { /* Private browsing can restrict storage. */ }
    setCompleted(next)
  }
  return { completed, toggle }
}

function Contents({ completed }: { completed: ChapterID[] }) {
  const [active, setActive] = useState('overview')
  useEffect(() => {
    const anchors = sections.map(id => document.getElementById(id)!)
    function update() {
      const y = Math.min(210, Math.max(145, window.innerHeight * .26))
      const last = anchors.filter(anchor => anchor.getBoundingClientRect().top <= y).at(-1)
      const bottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 3
      setActive(bottom ? 'verify' : last?.id ?? 'overview')
    }
    function jump() {
      const id = location.hash.slice(1)
      if (sections.includes(id) || id === 'phone-guide') document.getElementById(id)?.scrollIntoView()
      update()
    }
    const frame = requestAnimationFrame(jump)
    window.addEventListener('scroll', update, { passive: true })
    window.addEventListener('resize', update)
    const observer = new ResizeObserver(update)
    observer.observe(document.querySelector('.g-article')!)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
      observer.disconnect()
    }
  }, [])
  return <div className="g-side" role="navigation" aria-label="Steps">
    <div className="g-toc">
      <div className="g-toc-title">Contents</div>
      <a href="#overview" aria-current={active === 'overview' ? 'location' : undefined}><BookOpen/>Overview</a>
      {chapters.map(([id, label], i) => <a key={id} href={'#' + id} aria-current={active === id ? 'location' : undefined}>
        <span>{number(i)}</span>{label}{completed.includes(id) && <Check aria-label="Complete"/>}
      </a>)}
    </div>
    <label className="g-jump">
      <select value={active} onChange={e => {
        const id = e.target.value
        if (location.hash === '#' + id) document.getElementById(id)?.scrollIntoView()
        else location.hash = id
        setActive(id)
      }} aria-label="Go to Build Step">
        <option value="overview">Overview</option>
        {chapters.map(([id, label], i) => <option key={id} value={id}>{number(i)} {label}{completed.includes(id) ? ' ✓' : ''}</option>)}
      </select>
      <ChevronDown/>
    </label>
    <div className="g-progress">
      <div><span>Learning Progress</span><b>{completed.length} / {chapters.length}</b></div>
      <progress aria-label="Learning Progress" value={completed.length} max={chapters.length}/>
    </div>
  </div>
}

function Guide() {
  const [room, setRoom] = useState<Room | null>(null)
  const [grid, setGrid] = useState<Grid | null>(null)
  const [failed, setFailed] = useState(false)
  const progress = useProgress()
  useEffect(() => {
    let current: Room | undefined
    let alive = true
    loadDemo().then(data => {
      if (!alive) return data.dispose()
      current = data
      setRoom(data)
    }).catch(() => { if (alive) setFailed(true) })
    const opened = new Set<HTMLDetailsElement>()
    function before() {
      for (const d of document.querySelectorAll<HTMLDetailsElement>('details:not([open])')) {
        opened.add(d)
        d.open = true
      }
    }
    function after() {
      opened.forEach(d => { d.open = false })
      opened.clear()
    }
    window.addEventListener('beforeprint', before)
    window.addEventListener('afterprint', after)
    return () => {
      alive = false
      current?.dispose()
      window.removeEventListener('beforeprint', before)
      window.removeEventListener('afterprint', after)
    }
  }, [])

  return <div className="g-guide">
    <div className="g-header" role="banner">
      <div className="g-head-inner">
        <a className="g-brand" href="#overview">
          <img src={document.querySelector<HTMLLinkElement>('link[rel=icon]')?.href} alt=""/>
          <span>World Simulator</span><em>Build guide</em>
        </a>
        <div className="g-header-actions">
          <button className="g-print" onClick={() => window.print()} aria-label="Print Guide or Save As PDF" title="Print or Save As PDF">
            <Printer/><span>Print guide</span>
          </button>
          <a className="g-button g-work" href={workspaceUrl()} target="_blank" rel="noopener">Open workspace<ArrowUpRight/></a>
        </div>
      </div>
    </div>

    <div className="g-layout">
      <Contents completed={progress.completed}/>
      <article className="g-article" aria-label="Build a 3D World">
        <div id="overview" className="g-overview">
          <h1>Build a <span>3D World</span></h1>
          <p>Follow 9 steps to turn a room scan into a searchable 3D scene with measurements, photo localization and navigation.</p>
          {failed ? <div className="g-note" role="alert">Example scenario loaded failed, but can still download practice packs and read steps.<button onClick={() => location.reload()}>Reload</button></div>
            : <Comparison room={room} onGrid={setGrid}/>}
          <div className="g-actions g-start">
            <a className="g-button g-primary" href={'#' + (chapters.find(([id]) => !progress.completed.includes(id))?.[0] ?? 'verify')}>
              {progress.completed.length === 0 ? 'Start' : progress.completed.length === chapters.length ? 'Review results' : 'Continue'}<ArrowDown/>
            </a>
            <DownloadKit/>
            <a className="g-own" href="#capture"><Scan/>Scan your room</a>
          </div>
          <div className="g-paper-index">
            <h3>Steps</h3>
            {chapters.map(([id, label, title], i) => <a key={id} href={'#' + id}>
              <b>{number(i)}</b><span>{label}</span><span>{title}</span>
            </a>)}
            <p>Download the 64-frame exercise to inspect pixel depth and plan routes. Compare your result with the 1,327-frame scene.</p>
          </div>
        </div>
        <Chapters room={room} grid={grid} progress={progress}/>
        <div className="g-end">
          <p>Example data from <a href="https://github.com/apple-aiml-research/ARKitScenes/blob/main/DATA.md" target="_blank" rel="noreferrer">Apple ARKitScenes</a> · 468267
            {room?.licenseUrl && <> <a href={room.licenseUrl} target="_blank" rel="noreferrer">Data license</a></>}</p>
          <a href="#overview">Back to top<ArrowUp/></a>
        </div>
      </article>
    </div>
  </div>
}

createRoot(document.getElementById('root')!).render(<Guide/>)
