import { readFileSync } from 'node:fs'

// Keep the offline workbench and the relocation benchmark on the same scan.
export function demoFiles() {
  const scene = 'public/scenes/sunroom/'
  const manifest = JSON.parse(readFileSync(scene + 'scene.json', 'utf8'))
  const paths = ['scene.json', 'room.glb', 'features.bin', 'LICENSE.txt',
    ...manifest.objects.map(o => o.frame), ...manifest.queries.map(q => q.image)]
  return Object.fromEntries(paths.map(path => [path, readFileSync(scene + path)]))
}
