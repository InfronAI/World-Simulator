import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowUpRight, Check, CheckCircle2, Circle, Copy, Download, Terminal } from 'lucide-react'
import { workspaceUrl } from '../routes'
import starter from './data/room-starter.zip?url'
import lesson from './data/lesson.json'

export const chapters = [
  ['setup', 'Setup', 'Set up the 64 frame exercise'],
  ['capture', 'Capture', 'Collect color, depth and camera poses'],
  ['points', 'Projection', 'Project pixels into 3D'],
  ['fusion', 'Fusion', 'Fuse depth maps into a colored mesh'],
  ['measure', 'Scale', 'Check a known distance'],
  ['search', 'Search', 'Label objects for search'],
  ['pose', 'Photo localization', 'Locate a new photograph'],
  ['navigation', 'Navigation', 'Route the rover around furniture'],
  ['verify', 'Verification', 'Verify a scene and reproduce the demo'],
] as const
export type ChapterID = typeof chapters[number][0]
export const number = (i: number) => String(i + 1).padStart(2, '0')
export const sizeMB = (bytes: number) => (bytes / 1024 ** 2).toFixed(2) + ' MiB'

export function DownloadKit() {
  return <a className="g-button g-kit" href={starter} download="room-starter.zip">
    <Download/>Download exercise <span>{(lesson.archiveBytes / 1024 ** 2).toFixed(1)} MiB</span>
  </a>
}

export function WorkLink({ params, children }: { params?: Record<string, string>; children: ReactNode }) {
  return <a className="g-button g-link" href={workspaceUrl(params)} target="_blank" rel="noopener">{children}<ArrowUpRight/></a>
}

export function Code({ text, label, language = 'shell' }: { text: string; label: string; language?: string }) {
  const [state, setState] = useState<'copy' | 'done' | 'select'>('copy')
  const pre = useRef<HTMLPreElement>(null)
  const reset = useRef(0)
  useEffect(() => () => window.clearTimeout(reset.current), [])
  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      setState('done')
    } catch {
      const selection = window.getSelection()
      if (pre.current && selection) selection.selectAllChildren(pre.current)
      setState('select')
    }
    window.clearTimeout(reset.current)
    reset.current = window.setTimeout(() => setState('copy'), 2400)
  }
  return <div className="g-code">
    <div><span>{language === 'shell' && <Terminal/>}{label}</span>
      <button onClick={copy} aria-label={'Copy' + label}>
        {state === 'done' ? <Check/> : <Copy/>}
        <span aria-live="polite">{{ copy: 'Copy', done: 'Copied', select: 'Selected. Copy manually' }[state]}</span>
      </button>
    </div>
    <pre ref={pre}><code>{text}</code></pre>
  </div>
}

export interface Progress {
  completed: ChapterID[]
  toggle: (id: ChapterID) => void
}

export function Chapter({ id, children, progress, check }: {
  id: ChapterID; children: ReactNode; progress: Progress; check: string
}) {
  const i = chapters.findIndex(row => row[0] === id)
  const done = progress.completed.includes(id)
  return <section className="g-chapter" id={id} aria-labelledby={id + '-title'}>
    <h2 id={id + '-title'}><a href={'#' + id} aria-label={'No. ' + (i + 1) + ' steps'}>{number(i)}</a>{chapters[i][2]}</h2>
    {children}
    <div className="g-checkpoint">
      <span><b>Checkpoint</b>{check}</span>
      <button aria-label={chapters[i][1] + 'Done'} aria-pressed={done} onClick={() => progress.toggle(id)}>
        {done ? <CheckCircle2/> : <Circle/>}{done ? 'Complete' : 'Mark complete'}
      </button>
    </div>
  </section>
}
