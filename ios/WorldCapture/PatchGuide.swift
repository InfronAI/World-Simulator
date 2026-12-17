import Foundation
import CoreGraphics
import simd
#if canImport(UIKit)
import UIKit
import ImageIO
#endif

// Bit positions identify the same rays and rim samples at both ends of a
// side step. A pair must keep the same part of the opening in both photos.
struct PatchFit: Equatable {
    let mark: Bool
    let gap: [UInt64]
    let rim: UInt64
    let gapCount, rimCount: Int
    var gapPercent: Int { gap.reduce(0) { $0 + $1.nonzeroBitCount } * 100 / gapCount }
    var rimPercent: Int { rim.nonzeroBitCount * 100 / rimCount }
    var fits: Bool { mark && gapPercent >= 70 && rimPercent >= 50 }

    func overlaps(_ other: PatchFit) -> Bool {
        guard fits, other.fits, gapCount == other.gapCount, rimCount == other.rimCount,
              (rim & other.rim).nonzeroBitCount * 100 >= 40 * rimCount else { return false }
        let shared = zip(gap,other.gap).reduce(0) { $0 + ($1.0 & $1.1).nonzeroBitCount }
        return shared * 100 >= 60 * gapCount
    }
}

struct PatchStation: Codable, Equatable {
    let frame: Int
    let offset: SIMD3<Float>
    var aim: SIMD3<Float>? = nil
}

struct PatchFraming: Codable, Equatable {
    let rim: [SIMD3<Float>]
    let forward, up: SIMD3<Float>
    let lens: SIMD4<Float>
    let near, far: Float
    var stations: [PatchStation]? = nil

    func plausiblePair(_ ray: SIMD3<Float>) -> Bool {
        guard let stations, !stations.isEmpty else { return true }
        guard stations.count == 2, stations[0].frame != stations[1].frame,
              stations.allSatisfy({ station in
                  (1...4320).contains(station.frame) && simd_length(station.offset) <= 1.321 &&
                  (station.aim.map { abs(simd_length($0)-1)<0.003 } ?? true)
              })
        else { return false }
        let delta = stations[1].offset - stations[0].offset
        let axis = SIMD3(ray.x,0,ray.z)
        guard simd_length_squared(axis) > 0.009 else { return false }
        let level = simd_normalize(axis)
        let side = simd_cross(level,SIMD3(0,1,0))
        return abs(delta.y) <= 0.121 && abs(simd_dot(delta,level)) <= 0.121 &&
            (0.179...0.361).contains(abs(simd_dot(delta,side)))
    }

    var valid: Bool {
        (12...24).contains(rim.count) &&
        (0.119...6.501).contains(near) && (near...6.501).contains(far) &&
        rim.allSatisfy { (0.119...6.501).contains(simd_length($0)) } &&
        abs(simd_length(forward)-1) <= 0.003 && abs(simd_length(up)-1) <= 0.003 &&
        abs(simd_dot(forward,up)) <= 0.003 &&
        (0.05...10).contains(lens.x) && (0.05...10).contains(lens.y) &&
        (0...1).contains(lens.z) && (0...1).contains(lens.w)
    }

    func direction(_ x: Float, _ y: Float) -> SIMD3<Float> {
        let dx = (x-lens.z)/lens.x, dy = (y-lens.w)/lens.y
        return simd_normalize(forward + simd_cross(forward,up)*dx - up*dy)
    }
}

struct PatchTarget: Codable, Equatable, Identifiable {
    let frame: Int
    let source: String?
    let shot: Int
    let aim: String
    let coverage: Float
    let target, position, direction: [Float]
    var cue: String? = nil
    var tiles: String? = nil
    var missingMask: String? = nil
    var framing: PatchFraming? = nil
    var id: Int { frame }

    var valid: Bool {
        guard validFields, missingMask == nil || missingPixels() != nil else { return false }
        guard let framing else { return true }
        return missingMask != nil && framing.valid && framing.plausiblePair(SIMD3<Float>(direction)) &&
            simd_distance(framing.direction(target[0],target[1]),SIMD3<Float>(direction)) < 0.003
    }

    private var validFields: Bool {
        if let tiles {
            guard tiles.utf8.count == 576, tiles.utf8.allSatisfy({ (65...81).contains($0) }) else { return false }
            let hits = tiles.utf8.reduce(0) { $0 + Int($1) - 65 }
            guard abs(Float(hits)/9216-coverage) < 0.000051 else { return false }
        }
        return frame > 0 && (1...360).contains(shot) && ["up","down","level"].contains(aim) &&
        (0...1).contains(coverage) && target.count == 2 && target.allSatisfy { (0...1).contains($0) }
        && position.count == 3 && position.allSatisfy { abs($0) <= 100 }
        && direction.count == 3 && abs(direction.reduce(Float.zero){ $0 + $1*$1 } - 1) < 0.01
    }

    var gapSide: Int { missingMask == nil ? 24 : 96 }

    private var reticle: Int {
        let side = gapSide
        return min(side-1,Int(target[0]*Float(side))) + side*min(side-1,Int(target[1]*Float(side)))
    }

    // The high bit is the leftmost sample. Verify every tile against the old
    // coverage map to catch flipped, truncated or stale reference masks.
    private func missingPixels() -> [Bool]? {
        guard let missingMask, missingMask.utf8.count == 2304, let tiles else { return nil }
        var hits = Array(repeating: UInt8(81), count: 576)
        var pixels = [Bool]()
        pixels.reserveCapacity(9216)
        for byte in missingMask.utf8 {
            let nibble: UInt8
            switch byte {
            case 48...57: nibble = byte-48
            case 97...102: nibble = byte-87
            default: return nil
            }
            let tile = pixels.count/384*24 + (pixels.count%96)/4
            hits[tile] -= UInt8(nibble.nonzeroBitCount)
            for bit: UInt8 in [8,4,2,1] { pixels.append(nibble & bit != 0) }
        }
        guard hits.elementsEqual(tiles.utf8), pixels[reticle] else { return nil }
        return pixels
    }

    // Follow only the four-connected opening that contains the reticle.
    var gapCells: [Int] {
        guard let tiles, validFields else { return [] }
        let side = gapSide, start = reticle
        var missing: [Bool]
        if missingMask != nil {
            guard let pixels = missingPixels() else { return [] }
            missing = pixels
        } else {
            missing = tiles.utf8.map { $0 < 79 }
        }
        guard missing[start] else { return [] }
        missing[start] = false
        var queue = [start]
        var index = 0
        while index < queue.count {
            let i = queue[index]
            index += 1
            for j in [i-side,i+side,i-1,i+1] where missing.indices.contains(j) &&
                abs(j%side-i%side) <= 1 && missing[j] {
                missing[j] = false
                queue.append(j)
            }
        }
        return queue
    }

    var title: String {
        if cue == "near" { return "Near edge" }
        return aim == "up" ? "View Up" : aim == "down" ? "Tilt down" : "View View"
    }
    var action: String {
        switch cue {
        case "near": return "Pull away the camera"
        case "glare": return "We’re going to have to change angles to avoid the light"
        case "layers": return "Clear the edges from the side of the slope"
        case "overlap": return "Take a fixed reference"
        default: return title
        }
    }

    var lateralCM: Int? {
        guard let pair = framing?.stations, pair.count == 2, direction.count == 3 else { return nil }
        let side = simd_cross(SIMD3<Float>(direction), SIMD3(0,1,0))
        guard simd_length_squared(side) > 0.009 else { return nil }
        let span = simd_dot(pair[1].offset-pair[0].offset,simd_normalize(side))
        guard span.isFinite, abs(span)<1 else { return nil }
        return Int((abs(span)*100).rounded())
    }

    var stationNote: String? {
        guard let pair = framing?.stations else { return nil }
        guard pair.count == 2 else { return "No double slot found. Please select the angle" }
        return "Reference slot · No. \(pair[0].frame), \(pair[1].frame) frames"
    }
    var detail: String {
        switch cue {
        case "near": return "Pull away from the nearest surface and bring the edges on both sides"
        case "glare": return "Avoid direct light and bring the clear edges around"
        case "layers": return "View from the slant and separate the edges of the two layers"
        case "overlap": return "Keep fixed reference and overlap when moving across"
        default: break
        }
        return aim == "up" ? "Take the door box or the top of the cabinet and lift the camera slowly" :
        aim == "down" ? "Take a little downwards and bring a clear edge to the mark" : "Take fixed furniture or a clear corner"
    }

    #if canImport(UIKit)
    // Reference photos stay on the device. Use the same gravity-aware orientation as the importer.
    func reference(history: [ScanSummary], enlarged: Bool = false) -> UIImage? {
        guard valid, let source else { return nil }
        return ReferenceShot(source:source,shot:shot).image(history:history,enlarged:enlarged)
    }
    #endif
}

struct ReferenceShot: Equatable {
    let source:String
    let shot:Int

    #if canImport(UIKit)
    func image(history:[ScanSummary],enlarged:Bool) -> UIImage? {
        guard let summary = history.first(where: { $0.id == source }),
              let scan = try? ScanFiles.open(summary), scan.frames.indices.contains(shot-1) else { return nil }
        let frame = scan.frames[shot-1]
        guard frame.rgb == String(format:"rgb/%04d.jpg", shot-1),
              frame.cameraToWorld.count == 4, frame.cameraToWorld[1].count == 4 else { return nil }
        let url = ScanFiles.directory(scan).appendingPathComponent(frame.rgb)
        let row = frame.cameraToWorld[1]
        let rotations = [-row[1],-row[0],row[1],row[0]]
        let options: [CFString:Any] = [kCGImageSourceCreateThumbnailFromImageAlways:true,
                                      kCGImageSourceThumbnailMaxPixelSize:enlarged ? 1024 : 300]
        guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
              let image = CGImageSourceCreateThumbnailAtIndex(src, 0, options as CFDictionary),
              let i = rotations.firstIndex(of:rotations.max()!) else { return nil }
        return UIImage(cgImage:image, scale:1, orientation:[.up,.right,.down,.left][i])
    }
    #endif
}

struct PatchAnchor: Codable, Equatable {
    let frame:Int
    let source:String
    let shot:Int
    let pitch:Float
    var valid:Bool {
        (1...4320).contains(frame) && UUID(uuidString:source) != nil && (1...360).contains(shot) && abs(pitch)<=25
    }
    var reference:ReferenceShot { ReferenceShot(source:source,shot:shot) }
}

struct PatchPlan: Codable, Equatable, Identifiable {
    let id, scene, title: String
    let expires: Double
    let tasks: [PatchTarget]
    var anchor: PatchAnchor? = nil
    var recommended: Set<Int> {
        let pair = tasks.filter { $0.lateralCM != nil }
        return Set((pair.isEmpty ? tasks : pair).map(\.frame))
    }
    var valid: Bool {
        anchor?.valid != false && UUID(uuidString:id) != nil && UUID(uuidString:scene) != nil &&
        expires > Date().timeIntervalSince1970*1000 && (1...4).contains(tasks.count) &&
        Set(tasks.map(\.id)).count == tasks.count && tasks.allSatisfy(\.valid)
    }
}

#if canImport(UIKit)
struct LiveFrame: Encodable {
    let id: String
    let index: Int
    let plan: String?
    let pose: [[Float]]
    let k: [Float]
    let points: [[Float]]
    let jpeg: Data
    let upper, lower: Int

    static func make(id:String, index:Int, plan:String?, root:URL, frame:CaptureFrame,
                     heights:HeightCoverage) -> LiveFrame? {
        guard let image = CIImage(contentsOf:root.appendingPathComponent(frame.rgb)),
              let srgb = CGColorSpace(name:CGColorSpace.sRGB), image.extent.width > 0 else { return nil }
        let factor = min(512 / max(image.extent.width,image.extent.height),1)
        let scaled = image.transformed(by:CGAffineTransform(scaleX:factor,y:factor))
        let option = CIImageRepresentationOption(rawValue:kCGImageDestinationLossyCompressionQuality as String)
        guard let data = ScanFiles.context.jpegRepresentation(of:scaled, colorSpace:srgb,options:[option:0.8]),
              data.count <= 164000 else { return nil }
        return LiveFrame(id:id, index:index, plan:plan, pose:frame.cameraToWorld,
            k:frame.intrinsics.map{$0*Float(factor)}, points:frame.sparse, jpeg:data,
            upper:heights.upperCount, lower:heights.lowerCount)
    }
}

#endif

struct AlignmentEstimate {
    let rotation: simd_quatf
    let translation: SIMD3<Float>
    let at: TimeInterval
    init?(_ value:[Float], time:TimeInterval) {
        guard value.count == 4, value.allSatisfy({ abs($0)<100 }) else { return nil }
        rotation = simd_quatf(angle:value[0],axis:SIMD3(0,1,0))
        translation = SIMD3(value[1],value[2],value[3])
        at = time
    }
    func desired(_ target:PatchTarget, from frame:GuideFrame) -> (direction:SIMD3<Float>, distance:Float) {
        let origin = rotation.act(SIMD3<Float>(target.position)) + translation
        let ray = rotation.act(SIMD3<Float>(target.direction))
        // Missing pixels have no reliable depth. Aim in the measured direction
        // close to the original camera, never at an invented 3D hit.
        let desired = GuideFrame(time:0, position:.zero, forward:ray)
        let pitch = min(20,max(-38,desired.pitch))
        return (GuideFrame.direction(desired.bearing,pitch), simd_distance(frame.position,origin))
    }
}

// Combine adjacent cells into closed contours once per plan. Edges run
// clockwise in the source image, with independent loops for interior holes.
private func contours(_ cells:[Int], _ ref:PatchFraming) -> [[SIMD3<Float>]] {
    let gap = Set(cells)
    var edges: [Int:[Int]] = [:]
    for i in cells {
        let x = i%96, v = i + i/96
        if !gap.contains(i-96) { edges[v,default:[]].append(v+1) }
        if x==95 || !gap.contains(i+1) { edges[v+1,default:[]].append(v+98) }
        if !gap.contains(i+96) { edges[v+98,default:[]].append(v+97) }
        if x==0 || !gap.contains(i-1) { edges[v+97,default:[]].append(v) }
    }
    var paths: [[SIMD3<Float>]] = []
    while let start = edges.keys.first {
        var current = start
        var loop: [SIMD3<Float>] = []
        repeat {
            guard let next = edges[current]?.popLast() else { return [] }
            if edges[current]?.isEmpty == true { edges[current] = nil }
            loop.append(ref.direction(Float(current%97)/96,Float(current/97)/96))
            current = next
        } while current != start
        paths.append(loop)
    }
    return paths
}

struct PatchProjection {
    let frame: Int
    let nearDepth: Float
    let paths: [[CGPoint]]
    let center: CGPoint
    let probes: [SIMD2<Float>]

    // The radius is relative to the short side of the raw image. Only
    // warn when all three plausible depths agree about the exposure.
    func light(width:Int, height:Int, luma:(Int,Int)->Int) -> ImageSignal? {
        guard width>0, height>0, probes.count == 3 else { return nil }
        let step = Float(min(width,height))*0.01
        var readings: [ImageSignal] = []
        for p in probes {
            guard min(p.x,1-p.x,p.y,1-p.y) >= 0.07 else { return nil }
            var high=0, low=0, n=0
            for j in -6...6 {
                for i in -6...6 where i*i+j*j <= 36 {
                    let x = min(width-1,max(0,Int(p.x*Float(width)+Float(i)*step)))
                    let y = min(height-1,max(0,Int(p.y*Float(height)+Float(j)*step)))
                    let value = luma(x,y)
                    if value > 247 { high+=1 }
                    if value < 22 { low+=1 }
                    n+=1
                }
            }
            readings.append(high*10 >= n*3 ? .washedOut : low*10 >= n*6 ? .dark : .good)
        }
        return readings.allSatisfy { $0 == readings[0] } ? readings[0] : .good
    }
}

struct PatchGuide {
    let plan: PatchPlan
    private let directions: [[SIMD3<Float>]]
    private let boundaries: [[[SIMD3<Float>]]]
    var alignment: AlignmentEstimate? {
        didSet {
            // A reacquired pose must not complete a pair started before a tracking gap.
            guard let item = current, let old = oldValue, let fresh = alignment,
                  (0...15).contains(fresh.at-old.at) else { samples.removeAll(); return }
            // Recheck past endpoints once per new alignment, not on every
            // camera tick. Discard any that have fallen outside the photo.
            samples = samples.compactMap { sample in
                guard fresh.at - sample.frame.time <= 8 else { return nil }
                let previous = inspect(sample.frame,item,fresh)
                if useStations && hasReferencePair &&
                   !stations(item,fresh).contains(where:{ simd_distance(sample.frame.position,$0)<=Self.stationRadius }) {
                    return nil
                }
                return previous.aligned ? (sample.frame,previous.fit) : nil
            }
        }
    }
    static let lateralGoal: Float = 0.16
    static let stationRadius: Float = 0.14
    var useStations = true {
        didSet { if useStations != oldValue { samples.removeAll() } }
    }
    var hasReferencePair: Bool {
        guard let pair=current?.framing?.stations else { return false }
        return pair.count == 2 && pair.allSatisfy { $0.aim != nil }
    }
    static let suggestedFrames = 18
    func ready(frames: Int) -> Bool { done && frames >= Self.suggestedFrames }
    private(set) var index = 0
    private var samples: [(frame:GuideFrame, fit:PatchFit?)] = []
    var current: PatchTarget? { plan.tasks.indices.contains(index) ? plan.tasks[index] : nil }
    var done: Bool { current == nil }
    init(plan: PatchPlan) {
        self.plan=plan
        let gaps = plan.tasks.map(\.gapCells)
        boundaries = zip(plan.tasks,gaps).map { item, cells in
            guard let ref=item.framing else { return [] }
            return contours(cells,ref)
        }
        directions = zip(plan.tasks,gaps).map { target, cells -> [SIMD3<Float>] in
            guard let framing = target.framing else { return [] }
            return cells.map { i in
                framing.direction((Float(i%96)+0.5)/96,(Float(i/96)+0.5)/96)
            }
        }
    }

    func validAlignment(_ time:TimeInterval) -> AlignmentEstimate? {
        guard let alignment, (0...15).contains(time-alignment.at) else { return nil }
        return alignment
    }

    // Project only a display estimate at the midpoint in inverse depth.
    // The save decision still uses both bounds and the observed rim in inspect().
    func projection(_ frame:GuideFrame, display:CGAffineTransform) -> PatchProjection? {
        guard let item=current, let match=validAlignment(frame.time) else { return nil }
        return Self.project(item,boundary:boundaries[index],frame:frame,display:display,match:match)
    }

    fileprivate static func project(_ item:PatchTarget, boundary:[[SIMD3<Float>]], frame:GuideFrame,
                                    display:CGAffineTransform, match:AlignmentEstimate) -> PatchProjection? {
        guard frame.tracking == .normal, let ref=item.framing,
              let lens=frame.lens, !boundary.isEmpty else { return nil }
        let inverse=match.rotation.inverse
        let origin=SIMD3<Float>(item.position)-inverse.act(frame.position-match.translation)
        let ray=SIMD3<Float>(item.direction)
        let near=origin+ref.near*ray
        guard simd_length(origin)<=1.4, simd_length(near)>=0.32, simd_dot(near,ray)>0.1 else { return nil }
        func project(_ delta:SIMD3<Float>) -> SIMD2<Float>? {
            lens.project(match.rotation.act(delta),forward:frame.forward)
        }
        func point(_ p:SIMD2<Float>) -> CGPoint {
            CGPoint(x:CGFloat(p.x),y:CGFloat(p.y)).applying(display)
        }
        let depth = 2*ref.near*ref.far/(ref.near+ref.far)
        let probes = [ref.near,depth,ref.far].compactMap { project(origin+ray*$0) }
        guard probes.count == 3 else { return nil }
        let center = point(probes[1])
        guard (0...1).contains(center.x), (0...1).contains(center.y) else { return nil }
        var paths: [[CGPoint]] = []
        for loop in boundary {
            var projected: [CGPoint] = []
            for direction in loop {
                guard let uv = project(origin+depth*direction) else { return nil }
                let p=point(uv)
                guard (-3...4).contains(p.x), (-3...4).contains(p.y) else { return nil }
                projected.append(p)
            }
            paths.append(projected)
        }
        let depthBound=min(simd_dot(match.rotation.act(near),frame.forward),
                           simd_dot(match.rotation.act(origin+ref.far*ray),frame.forward))
        return PatchProjection(frame:item.frame,nearDepth:depthBound,paths:paths,center:center,probes:probes)
    }

    private struct Reading {
        let aim: SIMD3<Float>
        let distance: Float
        var aligned: Bool
        var needsStation = false
        var needsSpace = false
        var fit: PatchFit?
        var span: Float?
        var start: SIMD3<Float>?
        var complete: Bool { (span ?? 0) >= PatchGuide.lateralGoal }
    }

    private func inspect(_ frame: GuideFrame, _ item: PatchTarget, _ match: AlignmentEstimate) -> Reading {
        guard let reference = item.framing else {
            let (aim,distance) = match.desired(item,from:frame)
            return Reading(aim:aim,distance:distance,aligned:distance <= 1.4 && simd_dot(aim,frame.forward) > 0.978)
        }
        // Work in the original scene axes. No world-space point is known
        // inside the hole. Test both ends of the rim's depth interval.
        let inverse = match.rotation.inverse
        let origin = SIMD3<Float>(item.position) - inverse.act(frame.position - match.translation)
        let distance = simd_length(origin)
        let ray = SIMD3<Float>(item.direction)
        let close = origin + ray * reference.near
        let far = origin + ray * reference.far
        let forward = inverse.act(frame.forward)
        let rays = directions[index]
        guard let sensor = frame.lens, !rays.isEmpty, distance <= 1.4,
              simd_dot(close,ray) > 0.10, simd_length(close) >= 0.32 else {
            return Reading(aim:match.rotation.act(ray), distance:distance, aligned:false, needsSpace:true)
        }
        let lens = GuideLens(right:inverse.act(sensor.right), up:inverse.act(sensor.up), k:sensor.k)
        func visible(_ delta: SIMD3<Float>, _ margin: Float) -> Bool {
            lens.contains(delta,forward:forward,margin:margin)
        }
        func unit(_ v: SIMD3<Float>) -> SIMD3<Float> { v / max(0.01,simd_length(v)) }
        var gap = [UInt64](repeating:0,count:(rays.count+63)/64), rim: UInt64 = 0
        var center = SIMD3<Float>.zero, edge = SIMD3<Float>.zero
        for (i,direction) in rays.enumerated() {
            let a = origin + direction * reference.near
            let b = origin + direction * reference.far
            if visible(a,0.03) && visible(b,0.03) { gap[i/64] |= 1 << (i%64) }
            center += unit(a) + unit(b)
        }
        for (i,offset) in reference.rim.enumerated() {
            let p = origin + offset
            if visible(p,0.03) { rim |= 1 << i }
            edge += unit(p)
        }
        let fit = PatchFit(mark:visible(close,0.07) && visible(far,0.07),gap:gap,rim:rim,
                           gapCount:rays.count,rimCount:reference.rim.count)
        // Follow the opening as it moves across the photo. Bias towards the
        // mark but leave room for its boundary, even on an off-centre target.
        let axis = unit(unit(close) + unit(far) + unit(center) + unit(edge))
        let view = GuideFrame(time:0,position:.zero,forward:match.rotation.act(axis))
        let aim = GuideFrame.direction(view.bearing,min(20,max(-47,view.pitch)))
        let room = simd_dot(axis,ray) >= 0.5
        let exposed = frame.patchLight != .washedOut && frame.patchLight != .dark
        let angleLimit:Float = hasReferencePair ? cos(5 * Float.pi / 180) : 0.978
        let aligned = exposed && room && fit.fits && simd_dot(aim,frame.forward) >= angleLimit &&
            (-52...24).contains(frame.pitch)
        return Reading(aim:aim,distance:distance,aligned:aligned,needsSpace:!room,fit:fit)
    }

    // Reproject both saved photos under the latest Mac alignment. Keep a
    // fixed horizontal axis even though the aiming dot follows the subject.
    private func reading(_ frame: GuideFrame) -> Reading? {
        guard let item = current, let match = validAlignment(frame.time) else { return nil }
        var result = inspect(frame,item,match)
        // Require a real starting position for guided pairs. On the second
        // shot use the measured baseline, so we can pass the midpoint.
        if useStations && hasReferencePair && !samples.contains(where:{ (0...8).contains(frame.time-$0.frame.time) }) {
            if !stations(item,match).contains(where:{ simd_distance(frame.position,$0)<=Self.stationRadius }) {
                result.aligned=false
                result.needsStation=true
                return result
            }
        }
        guard result.aligned else { return result }
        let ray = match.rotation.act(SIMD3<Float>(item.direction))
        var side = simd_cross(ray,SIMD3<Float>(0,1,0))
        if simd_length_squared(side) < 0.01 { side = simd_cross(result.aim,SIMD3<Float>(0,1,0)) }
        side = simd_normalize(side)
        for saved in samples where (0...8).contains(frame.time - saved.frame.time) {
            let delta = frame.position - saved.frame.position
            guard simd_length(delta) <= 1 else { continue }
            if let a = result.fit, let b = saved.fit, !a.overlaps(b) { continue }
            let span = abs(simd_dot(delta, side))
            if span > (result.span ?? -1) {
                result.span = span
                result.start = saved.frame.position
            }
        }
        return result
    }

    // Let the two endpoints through the duplicate-view filter even if the
    // previous regular sample was taken a few millimetres before the goal.
    func needsKeyframe(_ frame: GuideFrame) -> Bool {
        guard let result = reading(frame), result.aligned else { return false }
        return result.span == nil || result.complete
    }

    private func stations(_ item: PatchTarget, _ match: AlignmentEstimate) -> [SIMD3<Float>] {
        guard useStations else { return [] }
        return (item.framing?.stations ?? []).map {
            match.rotation.act(SIMD3<Float>(item.position) + $0.offset) + match.translation
        }
    }

    // The stored positions are camera centres, not feet or a trajectory.
    // Describe the nearest one relative to the current heading, never a route.
    private func positionHint(_ frame: GuideFrame, _ item: PatchTarget) -> String? {
        guard let match = validAlignment(frame.time) else { return nil }
        let offsets = stations(item,match).map { $0 - frame.position }
        guard let d = offsets.min(by: { simd_length_squared($0) < simd_length_squared($1) }) else { return nil }
        let level = GuideFrame.direction(frame.bearing,0)
        let right = simd_cross(level,SIMD3<Float>(0,1,0))
        let distance = hypot(d.x,d.z)
        if distance < 0.18 {
            guard abs(d.y) >= 0.15 else { return nil }
            let cm = Int((abs(d.y)*20).rounded())*5
            return "Reference position ratio lens\(d.y > 0 ? "Height" : "Low")about \(cm) Centimetres, adjust cellular height"
        }
        let index = Int((atan2(simd_dot(d,right),simd_dot(d,level))*4 / .pi).rounded())
        let name = ["Straight ahead","Front Right","Right","Right Behind","Back","Back Left","Left","Front Left"][(index+8)%8]
        let span = distance >= 1 ? String(format:"%.1f m",distance) : "\(Int((distance*20).rounded())*5) cm"
        return "The reference slot is\(name)about \(span), Look around first"
    }

    private func clearanceHint(_ frame: GuideFrame, _ item: PatchTarget) -> String? {
        guard let match = validAlignment(frame.time), let ref = item.framing else { return nil }
        let near = SIMD3<Float>(item.position) + SIMD3<Float>(item.direction) * ref.near
        let distance = simd_distance(match.rotation.act(near) + match.translation,frame.position)
        guard distance < 0.32 else { return nil }
        let cm = Int(ceil((0.40-distance)*20))*5
        return "We’ll be back on the horizon \(cm) Centimeters, look around first"
    }

    // Bind the direction to the saved photo, so passing the midpoint does
    // not reverse the arrow. Suppress it away from the pair, or if the
    // photographer has already chosen the other side.
    private func suggestedSide(_ frame: GuideFrame, _ item: PatchTarget, _ result: Reading) -> PatchSide? {
        guard let start = result.start, let match = validAlignment(frame.time) else { return nil }
        let points = stations(item,match)
        guard points.count == 2 else { return nil }
        let first = simd_distance_squared(points[0],start) <= simd_distance_squared(points[1],start) ? 0 : 1
        let delta = points[1-first] - start
        let ray = match.rotation.act(SIMD3<Float>(item.direction))
        let side = simd_normalize(simd_cross(ray,SIMD3<Float>(0,1,0)))
        let right = simd_cross(GuideFrame.direction(frame.bearing,0),SIMD3<Float>(0,1,0))
        let sign: Float = simd_dot(delta,side) < 0 ? -1 : 1
        guard simd_distance(start,points[first]) <= Self.stationRadius,
              simd_dot(delta,side)*sign >= Self.lateralGoal,
              simd_dot(frame.position-start,side)*sign >= -0.035,
              simd_dot(right,side) > 0.7,
              simd_dot(right,delta)*sign >= 0.60*simd_length(delta) else { return nil }
        return sign < 0 ? .left : .right
    }

    private func cameraGoal(_ frame:GuideFrame, _ hint:GuideInstruction) -> CameraGoal? {
        guard frame.tracking == .normal, let item=current else { return nil }
        guard let match=validAlignment(frame.time) else {
            guard let anchor=plan.anchor, hint.cue == .texture else { return nil }
            // Gravity transfers between scans. The old heading and camera
            // centre are unknown until the room match has been confirmed.
            return CameraGoal(frame,bearing:nil,pitch:anchor.pitch,position:.localize)
        }
        guard !hint.cue.caution, hint.cue != .initializing else { return nil }
        let pair=stations(item,match)
        let first=samples.first { (0...8).contains(frame.time-$0.frame.time) }?.frame.position
        let from=first ?? frame.position
        let nearest=pair.indices.min { simd_distance_squared(pair[$0],from)<simd_distance_squared(pair[$1],from) }
        let station=nearest.flatMap { item.framing?.stations?[$0] }
        let fallback=station?.aim.map { match.rotation.act($0) } ?? match.desired(item,from:frame).direction
        var goal=CameraGoal(frame,aiming:hint.target ?? frame.position+fallback)
        if hint.cue == .patchHold || hint.cue == .patchStart { return goal }
        if let start=first {
            // Continue on the side chosen at the first saved exposure. Stop
            // at the minimum shared baseline, even if the old pair was wider.
            if let progress=hint.patchProgress, let side=hint.patchSide, let nearest {
                let other=1-nearest
                let ray=match.rotation.act(SIMD3<Float>(item.direction))
                let axis=simd_normalize(simd_cross(ray,SIMD3<Float>(0,1,0)))
                let distance=max(0,1-progress)*Self.lateralGoal
                let delta=pair[other]-frame.position
                let along=simd_dot(delta,axis)*(side == .right ? 1 : -1)
                if along>0.005 {
                    goal.locate(frame.position+delta*min(1,distance/along),eye:frame,station:item.framing?.stations?[other].frame)
                }
            } else if hint.cue == .sidePass {
                let ray=match.rotation.act(SIMD3<Float>(item.direction))
                let right=simd_cross(ray,SIMD3<Float>(0,1,0))
                if simd_length_squared(right)>0.01 {
                    goal.lateral(from:start,axis:simd_normalize(right),goal:Self.lateralGoal,eye:frame)
                }
            } else { goal.position = hint.target == nil ? .findSpace : .aimFirst }
            return goal
        }
        if let nearest {
            goal.locate(pair[nearest],eye:frame,station:station?.frame)
        } else {
            let original=match.rotation.act(SIMD3<Float>(item.position))+match.translation
            if simd_distance(original,frame.position)>1.4 {
                goal.locate(original,eye:frame,station:item.frame)
            } else { goal.position = hint.target == nil ? .findSpace : .aimFirst }
        }
        return goal
    }

    func coach(_ frame:GuideFrame, _ original:GuideInstruction) -> GuideInstruction {
        var hint=instruction(frame,original)
        hint.goal=cameraGoal(frame,hint)
        return hint
    }

    private func instruction(_ frame:GuideFrame, _ original:GuideInstruction) -> GuideInstruction {
        var hint = original
        if hint.cue == .tooClose, let focus=frame.focus {
            let range=simd_distance(focus,frame.position)
            if range < 0.38 {
                let cm=Int(ceil((0.45-range)*20))*5
                hint.patchText="We’ll be back on the horizon \(cm) Centimeters, look around first"
            }
        }
        if hint.cue.caution || hint.cue == .initializing { return hint }
        hint.target = nil
        hint.targetIndex = nil
        hint.aligned = false
        if frame.pitch > 24 { hint.cue = .tiltDown; return hint }
        if frame.pitch < -52 { hint.cue = .tiltUp; return hint }
        guard let item = current else {
            hint.cue = ready(frames: hint.coverage.frames) ? .ready : .align
            hint.patchText = ready(frames: hint.coverage.frames) ? "Wait Mac Check the remaining gaps after integration" :
                "Again \(Self.suggestedFrames - hint.coverage.frames) Frames, with original furniture or door frames"
            return hint
        }
        guard let result = reading(frame) else {
            hint.cue = .texture
            hint.patchText = plan.anchor == nil ? "Matching room, please move slowly, take a picture of the furniture" :
                "Viewing by positioning reference map, same set of furniture, slowly moving across"
            return hint
        }
        if result.needsStation {
            hint.cue = .patchPosition
            hint.patchText = "Orange dot is the reference slot. Look around first, you can’t get near the lower left corner of the hour."
            return hint
        }
        if result.distance > 1.4 {
            hint.cue = .patchPosition
            hint.patchText = positionHint(frame,item) ??
                String(format:"Distance from the reference machine %.1f Mi, get the view back on the reference",result.distance)
            return hint
        }
        hint.framing = result.fit
        if result.needsSpace {
            hint.cue = .patchPosition
            hint.patchText = positionHint(frame,item) ?? clearanceHint(frame,item) ??
                "Watch your step, pull away from the nearest surface, and keep the edges of the reference map"
            return hint
        }
        if result.fit?.mark == true && (frame.patchLight == .dark || frame.patchLight == .washedOut) {
            hint.cue = frame.patchLight == .dark ? .patchDark : .patchGlare
            hint.accepting = false
            hint.save = false
            return hint
        }
        hint.target = frame.position + 2 * result.aim
        hint.aligned = result.aligned
        guard hint.aligned else {
            if let fit = result.fit, !fit.fits, simd_dot(result.aim,frame.forward) > 0.978 {
                hint.cue = .patchFit
                hint.patchText = positionHint(frame,item) ??
                    (fit.mark ? "Pull a little distance to get more edges in the mirror" : "Reposition position to the reference map to allow the full lens near the white circle")
            } else {
                hint.cue = .keepTarget
                let started = samples.contains { (0...8).contains(frame.time - $0.frame.time) }
                hint.patchText = started ? item.detail : (positionHint(frame,item) ?? item.detail)
            }
            return hint
        }
        guard let span = result.span else {
            hint.cue = .patchStart
            return hint
        }
        hint.patchProgress = min(1, span / Self.lateralGoal)
        if result.complete {
            hint.cue = .patchHold
        } else {
            hint.cue = .sidePass
            hint.patchSide = suggestedSide(frame,item,result)
            let cm = max(1, Int(((Self.lateralGoal - span) * 100).rounded()))
            hint.patchText = "We’re still late \(cm) Centimeters, follow the dot. Watch your step"
        }
        return hint
    }

    // Only the asynchronous writer may advance a capture target.
    mutating func saved(_ frame:GuideFrame) {
        guard let result = reading(frame) else { samples.removeAll(); return }
        guard result.aligned else { return }
        samples.removeAll { frame.time-$0.frame.time>8 }
        if result.complete {
            index += 1
            samples.removeAll()
        } else if !useStations || !hasReferencePair || samples.isEmpty {
            samples.append((frame,result.fit))
        }
    }
}

// In a free sweep a frame can show multiple openings. The reference strip
// follows plan order for the whole recording. This tracker only adds badges,
// and never chooses a camera angle, a next target, or whether to save.
struct WalkPatchTracker {
    private struct Target {
        let frame: Int
        let position, axis: SIMD3<Float>
        let near, far: Float
        let rays, rim: [SIMD3<Float>]
        let item: PatchTarget
        let boundary: [[SIMD3<Float>]]

        init?(_ item:PatchTarget) {
            guard let ref=item.framing, item.missingMask != nil else { return nil }
            let cells=item.gapCells.sorted()
            guard !cells.isEmpty else { return nil }
            self.item=item
            boundary=contours(cells,ref)
            frame=item.frame
            position=SIMD3<Float>(item.position)
            axis=SIMD3<Float>(item.direction)
            near=ref.near
            far=ref.far
            rim=ref.rim
            // The Mac checks the full gap. Limit on-device work to one
            // bit mask per saved view, evenly sampling the original mask.
            let count=min(cells.count,64)
            rays=(0..<count).map { j in
                let i=cells[(2*j+1)*cells.count/(2*count)]
                return ref.direction((Float(i%96)+0.5)/96,(Float(i/96)+0.5)/96)
            }
        }

        struct Exposure {
            let eye: SIMD3<Float>
            let area, edge: UInt64
        }
        func exposure(_ pose:GuideFrame) -> Exposure? {
            guard let lens=pose.lens else { return nil }
            let delta=position-pose.position
            func visible(_ direction:SIMD3<Float>) -> Bool {
                lens.contains(direction,forward:pose.forward,margin:0.03)
            }
            // Both plausible depths must be in front of the camera.
            guard simd_length(delta)<=1.4, simd_dot(delta,axis)+near>0.1,
                  visible(delta+axis*near),visible(delta+axis*far) else { return nil }
            var edge:UInt64=0, area:UInt64=0
            for (i,p) in rim.enumerated() where visible(delta+p) { edge |= 1<<i }
            guard 3*edge.nonzeroBitCount>=rim.count else { return nil }
            for (i,ray) in rays.enumerated() where visible(delta+ray*near) && visible(delta+ray*far) {
                area |= 1<<i
            }
            guard 2*area.nonzeroBitCount>=rays.count else { return nil }
            return Exposure(eye:pose.position,area:area,edge:edge)
        }
        func paired(_ a:Exposure, _ b:Exposure) -> Bool {
            // Rotation in place or pointing at opposite sides of a gap
            // is insufficient. A diagonal or vertical pass can also work.
            let offset=b.eye-a.eye
            return simd_length(simd_cross(offset,axis)) >= 0.12 &&
                2*(a.area & b.area).nonzeroBitCount>=rays.count &&
                3*(a.edge & b.edge).nonzeroBitCount>=rim.count
        }
    }

    private let targets: [Target]
    private var recent: [GuideFrame]=[]
    private var alignment: AlignmentEstimate?
    private(set) var seen = Set<Int>()

    init(plan:PatchPlan) { targets=plan.tasks.compactMap(Target.init) }

    // nil means there is no fresh room match. With a match, outline
    // every visible reference. Never replace or reorder the pinned photos.
    func projections(_ view:GuideFrame, display:CGAffineTransform) -> [PatchProjection]? {
        guard view.tracking == .normal, let match=alignment,
              (0...15).contains(view.time-match.at) else { return nil }
        return targets.compactMap { target in
            guard let region=PatchGuide.project(target.item,boundary:target.boundary,frame:view,
                                                display:display,match:match) else { return nil }
            // The original gap has no measured depth. Hide ambiguous outlines
            // when the two plausible depths project too far apart.
            let a=region.probes[0], b=region.probes[2]
            let shift=CGSize(width:CGFloat(a.x-b.x),height:CGFloat(a.y-b.y)).applying(display)
            guard hypot(shift.width,shift.height)<0.32 else { return nil }
            return region
        }
    }

    // Only called after the JPEG and pose are on disk. No camera buffers
    // or photos are retained while waiting for the Mac's first match.
    mutating func saved(_ frame:GuideFrame) {
        guard seen.count<targets.count, frame.tracking == .normal, frame.lens != nil,
              frame.light != .dark, frame.light != .washedOut,
              frame.time > (recent.last?.time ?? -.infinity) else { return }
        recent.removeAll { frame.time-$0.time>15 }
        recent.append(frame)
        if recent.count>64 { recent.removeFirst() }
        if let match=alignment,(0...15).contains(frame.time-match.at) {
            check(match,latestOnly:true)
        }
    }

    mutating func located(_ match:AlignmentEstimate) {
        guard match.at >= (alignment?.at ?? -.infinity),
              (recent.last?.time ?? match.at)-match.at<=15 else { return }
        alignment=match
        recent.removeAll { match.at-$0.time>15 }
        check(match,latestOnly:false)
    }

    private mutating func check(_ match:AlignmentEstimate, latestOnly:Bool) {
        guard recent.count>=2, seen.count<targets.count else { return }
        // Transform all observations with one estimate. Never combine
        // projections calculated in different versions of the alignment.
        let inverse=match.rotation.inverse
        let views=recent.map { frame -> GuideFrame in
            var f=frame
            f.position=inverse.act(f.position-match.translation)
            f.forward=inverse.act(f.forward)
            if let lens=f.lens {
                f.lens=GuideLens(right:inverse.act(lens.right),up:inverse.act(lens.up),k:lens.k)
            }
            return f
        }
        for target in targets where !seen.contains(target.frame) {
            if latestOnly {
                guard let last=target.exposure(views[views.count-1]) else { continue }
                for view in views.dropLast().reversed() {
                    if let earlier=target.exposure(view),target.paired(earlier,last) {
                        seen.insert(target.frame)
                        break
                    }
                }
            } else {
                var shots=[Target.Exposure]()
                for view in views {
                    guard let shot=target.exposure(view) else { continue }
                    if shots.contains(where:{ target.paired($0,shot) }) {
                        seen.insert(target.frame)
                        break
                    }
                    shots.append(shot)
                }
            }
        }
    }
}
