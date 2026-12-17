import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { zipSync, strToU8 } from 'fflate'
import { distance, loadArchive, loadFolder, search, type SceneData } from '../src/scene'
import { checkQuality, reviewTargets, type Quality } from '../src/capture'
import { effectiveRoom, exportProject, originalProject } from '../src/project'

const demo: SceneData = JSON.parse(readFileSync('public/scenes/sunroom/scene.json', 'utf8'))

describe('room annotations and distances', () => {
  it('resolves aliases, compound keywords and repeated objects', () => {
    expect(search(demo.objects, '  ＳｏＦＡ ')).toHaveLength(3)
    expect(search(demo.objects, 'window sofa').map(o => o.name)).toEqual(['Armchair 02'])
    expect(search(demo.objects, 'chair dining')).toHaveLength(6)
    expect(search(demo.objects, 'instrument')[0].name).toBe('Acoustic guitar')
    expect(search(demo.objects, 'fire extinguisher')).toEqual([])
    expect(search(demo.objects, '')).toHaveLength(19)
  })
  it('measures Euclidean distances in all three axes', () => {
    expect(distance([-1, 0, 2], [1, 1, 4])).toBeCloseTo(3)
    expect(distance([3, 4, 5], [3, 4, 5])).toBe(0)
  })
})

const small: SceneData = {
  ...demo, objects: [demo.objects[0]], queries: [demo.queries[0]],
  features: { ...demo.features, counts: [1] },
}
function entries(data = small) {
  return {
    'room/scene.json': strToU8(JSON.stringify(data)),
    'room/room.glb': new Uint8Array([1, 2, 3, 4]),
    'room/features.bin': new Uint8Array(44),
    ['room/' + small.objects[0].frame]: new Uint8Array([5, 6, 7]),
    ['room/' + small.queries[0].image]: new Uint8Array([8, 9]),
  }
}
function archive(data = entries()) {
  return new File([new Uint8Array(zipSync(data))], 'room.zip')
}

describe('phone coverage and optional surface preview', () => {
  const capture: Quality = {
    input: 'arkit', method: 'motion', used: 8, registered: 10, extracted: 10, sensorFrames: 0,
    medianValidFraction: .68, objects: 1, features: 1, voxel: .025, floor: 'arkit',
    start: [1, 1.4, 0], origin: [0, 0, 0],
    surface: { viewCoverage: .91, weakViews: 2, planes: 4, previewTriangles: 12,
      review: [{ frame: 10, coverage: .72, target: [.31, .85], aim: 'down', position: [1, 1.4, .5],
        forward: [0, 0, -1], up: [0, 1, 0], aspect: .75, verticalFov: 65 }] },
  }
  const data = entries({ ...small, capture })
  const preview = new Uint8Array([8, 1, 3, 4, 5])
  it('keeps the reversible colour layer across export and rejects invalid metadata or mismatched buffers',async()=>{
    const balance={corrected:2,vertices:3,observations:13,offsets:Array(10).fill(.5)}
    const sectors: [number,number,number][]=Array.from({length:36},()=>[0,0,0])
    sectors[0]=[83866,92160,10]
    const withLayer={...capture,surface:{...capture.surface!,sectors,balance}}
    const values=Uint8Array.of(0,0,0,0,111,15,17,220,36,58,77,255)
    const input={...entries({...small,capture:withLayer}),'room/support.bin':Uint8Array.of(1,2,2)}
    const room=await loadArchive(archive({...input,'room/balance.bin':values}))
    const copy=await loadArchive(await exportProject(room,originalProject(room)))
    expect(copy.balance).toEqual(values)
    expect(copy.capture?.surface?.balance).toEqual(balance)
    copy.dispose()
    room.dispose()
    const rim=new Uint8Array(12+3*8)
    for(let i=0;i<3;i++) rim.set([0,0,i,0,230,220,210,250],12+8*i)
    const stats={vertices:1,covered:1,samples:3}
    const meta={...withLayer,surface:{...withLayer.surface,balance:{...balance,rim:stats}}}
    const sampleFiles={...entries({...small,capture:meta}),'room/support.bin':Uint8Array.of(1,2,2),'room/balance.bin':values}
    const saved=await loadArchive(archive({...sampleFiles,'room/rim.bin':rim}))
    const restored=await loadArchive(await exportProject(saved,originalProject(saved)))
    expect(restored.rim).toEqual(rim)
    expect(restored.capture?.surface?.balance?.rim).toEqual(stats)
    restored.dispose()
    saved.dispose()
    await expect(loadArchive(archive(sampleFiles))).rejects.toThrow(/Surface color/)
    await expect(loadArchive(archive({...sampleFiles,'room/rim.bin':new Uint8Array(rim.length)}))).rejects.toThrow(/Surface color/)
    for(const change of [{covered:0},{vertices:66000},{samples:400001},{covered:2},{samples:1}]){
      const record={...balance,rim:{...stats,...change}}
      expect(checkQuality({...meta,surface:{...meta.surface,balance:record}})).toBe(false)
    }
    for (const bad of [values.slice(0,8),new Uint8Array(12)])
      await expect(loadArchive(archive({...input,'room/balance.bin':bad}))).rejects.toThrow(/Color correction/)
    await expect(loadArchive(archive(input))).rejects.toThrow(/Color correction/)
    for (const change of [{offsets:[]},{offsets:Array(10).fill(Infinity)},{offsets:Array(10).fill(2)},
                          {vertices:1},{corrected:0},{observations:9},{observations:31}])
      expect(checkQuality({...capture,surface:{...withLayer.surface,balance:{...balance,...change}}})).toBe(false)
  })
  it('preserves preview bytes separately across calibration and ZIP export', async () => {
    const room = await loadArchive(archive({ ...data, 'room/preview.glb': preview }))
    expect(room.previewUrl).toMatch(/^blob:/)
    const scaled = effectiveRoom(room, room.objects, 2)
    expect(scaled.capture!.surface!.review![0].position).toEqual([2, 2.8, 1])
    expect(scaled.capture!.surface!.review![0].forward).toEqual([0, 0, -1])
    const copy = await loadArchive(await exportProject(room, originalProject(room)))
    expect(copy.capture).toEqual(capture)
    expect(new Uint8Array(await (await fetch(copy.previewUrl!)).arrayBuffer())).toEqual(preview)
    expect(new Uint8Array(await (await fetch(copy.meshUrl)).arrayBuffer())).toEqual(data['room/room.glb'])
    expect((copy.indexSource as Blob).size).toBe(44)
    copy.dispose()
    room.dispose()
    await expect(fetch(room.previewUrl!)).rejects.toThrow()
    await expect(fetch(copy.previewUrl!)).rejects.toThrow()
  })
  it('can still open the observed scene if the optional preview is missing', async () => {
    const room = await loadArchive(archive(data))
    expect(room.previewUrl).toBeUndefined()
    expect(room.capture?.surface?.review).toHaveLength(1)
    room.dispose()
    const old = await loadArchive(archive({ ...entries(), 'room/preview.glb': preview }))
    expect(old.previewUrl).toBeUndefined()
    old.dispose()
  })
  it('keeps optional localized gaps separate from low coverage counts, including after calibration',async()=>{
    const local = {...capture.surface!.review![0], coverage:.875, gapFraction:.125, tiles:('Q'.repeat(21)+'AAA').repeat(24)}
    const surface = {...capture.surface!,weakViews:0,review:[],localReview:[local]}
    const updated = {...capture,surface}
    expect(checkQuality(updated)).toBe(true)
    expect(reviewTargets(surface)).toEqual([local])
    expect(checkQuality({...updated,surface:{...surface,weakViews:1}})).toBe(false)
    for(const gapFraction of [.001,.13,NaN]){
      expect(checkQuality({...updated,surface:{...surface,localReview:[{...local,gapFraction}]}})).toBe(false)
    }
    const room=await loadArchive(archive(entries()))
    const scaled=effectiveRoom({...room,capture:updated},room.objects,2)
    expect(reviewTargets(scaled.capture!.surface)[0].position).toEqual([2,2.8,1])
    room.dispose()
  })
  it('validates camera indices, directions, screen coordinates and coverage', () => {
    expect(checkQuality(capture)).toBe(true)
    const s = capture.surface!
    const r = s.review![0]
    for (const values of [{ frame: 0 }, { frame: 11 }, { coverage: 1.1 }, { target: [0, -.01] },
      { up: [0, 0, 1] }, { forward: [0, 0, 0] }, { aspect: 0 }, { verticalFov: 180 },
      { aim: 'invalid' }, { position: [1, 1, NaN] }]) {
      expect(checkQuality({ ...capture, surface: { ...s, review: [{ ...r, ...values }] } })).toBe(false)
    }
    for (const values of [{ viewCoverage: -.01 }, { weakViews: 11 }, { planes: .5 }, { previewTriangles: -1 },
      { review: [r, r, r] }]) {
      expect(checkQuality({ ...capture, surface: { ...s, ...values } })).toBe(false)
    }
  })
})

describe('offline room import', () => {
  it('resolves nested paths in folders and ZIP files, and releases blob URLs', async () => {
    const files = Object.entries(entries()).map(([name, bytes]) => {
      const f = new File([new Uint8Array(bytes)], name.split('/').pop()!)
      return Object.defineProperty(f, 'webkitRelativePath', {value: 'outer/' + name})
    })
    for (const room of [await loadFolder(files), await loadArchive(archive())]) {
      expect(room.name).toBe(demo.name)
      expect(room.meshUrl.startsWith('blob:')).toBe(true)
      expect((await new Response(room.indexSource).arrayBuffer()).byteLength).toBe(44)
      expect((await (await fetch(room.queries[0].image)).arrayBuffer()).byteLength).toBe(2)
      expect((await (await fetch(room.objects[0].frame)).arrayBuffer()).byteLength).toBe(3)
      room.dispose()
      await expect(fetch(room.meshUrl)).rejects.toThrow()
    }
  })
  it('rejects damaged archives, incomplete indices and nonlocal image paths', async () => {
    await expect(loadArchive(new File(['invalid'], 'broken.zip'))).rejects.toThrow(/decompress/)
    await expect(loadFolder([])).rejects.toThrow(/scene.json/)
    const incomplete = entries()
    incomplete['room/features.bin'] = new Uint8Array(10)
    await expect(loadArchive(archive(incomplete))).rejects.toThrow(/feature file/)
    const corrupt = entries({ ...small, objects: [{ ...small.objects[0], frame: 'https://example.invalid/x.jpg' }] })
    await expect(loadArchive(archive(corrupt))).rejects.toThrow(/Missing file/)
  })
  it('rejects malformed geometry metadata and invalid calibration', async () => {
    const scene = { ...small, features: { ...small.features, focal: 0 } }
    await expect(loadArchive(archive(entries(scene)))).rejects.toThrow(/scene metadata/)
    const wrong = entries({ ...small, objects: [{ ...small.objects[0], size: [1, -1, 0] }] })
    await expect(loadArchive(archive(wrong))).rejects.toThrow(/annotation/)
  })
})
