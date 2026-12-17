import Foundation
import CoreGraphics
import simd

// An inexpensive z-buffer in camera image coordinates. Each sample retains
// its world position so the colour follows the surface, not a screen pixel.
// This is a viewfinder estimate, independent of networking and reconstruction.
struct SurfaceSamples {
    static let columns=48, rows=36
    static let count=columns*rows
    private static let near:Float=0.18
    private static let far:Float=5.5
    let view: GuideFrame
    private(set) var points=[SIMD4<Float>](repeating:.zero,count:count)
    private let lens: GuideLens

    init?(_ view: GuideFrame) {
        guard view.tracking == .normal, let lens=view.lens,
              lens.k.x>0, lens.k.y>0, view.light != .dark, view.light != .washedOut else { return nil }
        self.view=view
        self.lens=lens
    }

    private func camera(_ point:SIMD3<Float>) -> SIMD3<Float> {
        let d=point-view.position
        return SIMD3(simd_dot(d,lens.right),-simd_dot(d,lens.up),simd_dot(d,view.forward))
    }
    private func pixel(_ p:SIMD3<Float>) -> SIMD2<Float> {
        SIMD2((lens.k.z+lens.k.x*p.x/p.z)*Float(Self.columns),
              (lens.k.w+lens.k.y*p.y/p.z)*Float(Self.rows))
    }
    private func ray(x:Int,y:Int) -> SIMD3<Float> {
        let u=(Float(x)+0.5)/Float(Self.columns)
        let v=(Float(y)+0.5)/Float(Self.rows)
        return view.forward + lens.right*((u-lens.k.z)/lens.k.x) - lens.up*((v-lens.k.w)/lens.k.y)
    }

    // ARKit's sparse map can contain landmarks outside this view, behind
    // the phone or occluded by a closer feature. Keep only the front sample.
    mutating func landmark(_ point:SIMD3<Float>) {
        let p=camera(point)
        guard (Self.near...Self.far).contains(p.z) else { return }
        let uv=pixel(p)
        guard uv.x>=0, uv.y>=0, uv.x<Float(Self.columns), uv.y<Float(Self.rows) else { return }
        let i=Int(uv.y)*Self.columns+Int(uv.x)
        if points[i].w==0 || p.z<points[i].w { points[i]=SIMD4(point,p.z) }
    }

    mutating func depth(_ z:Float, x:Int, y:Int) {
        guard (Self.near...Self.far).contains(z), (0..<Self.columns).contains(x),
              (0..<Self.rows).contains(y) else { return }
        let i=y*Self.columns+x
        if points[i].w==0 || z<points[i].w {
            points[i]=SIMD4(view.position+ray(x:x,y:y)*z,z)
        }
    }

    // A nearby foreground object can hide the old gap. Suppress the
    // estimate when there is consistent evidence closer than either bound.
    func occludes(_ gap:PatchProjection) -> Bool {
        let uv=gap.probes[1]
        let x=Int(uv.x*Float(Self.columns)), y=Int(uv.y*Float(Self.rows))
        var closer=0
        for row in (y-1)...(y+1) where (0..<Self.rows).contains(row) {
            for col in (x-1)...(x+1) where (0..<Self.columns).contains(col) {
                let z=points[row*Self.columns+col].w
                if z>0 && z+0.14<gap.nearDepth { closer+=1 }
            }
        }
        return closer>=4
    }

    // Use the actual detected triangles. In particular, don't colour the
    // bounding rectangle of a table or extrapolate across an entire wall.
    mutating func triangle(_ a:SIMD3<Float>,_ b:SIMD3<Float>,_ c:SIMD3<Float>) {
        let a=camera(a), b=camera(b), c=camera(c)
        let low=min(a.z,b.z,c.z)
        guard low<=Self.far, max(a.z,b.z,c.z)>=Self.near else { return }
        if low>=Self.near {
            raster(a,b,c)
            return
        }
        // Clip floors and side walls which extend behind the camera.
        var last=c
        var polygon=[SIMD3<Float>]()
        for next in [a,b,c] {
            if (last.z<Self.near) != (next.z<Self.near) {
                let t=(Self.near-last.z)/(next.z-last.z)
                polygon.append(last+t*(next-last))
            }
            if next.z>=Self.near { polygon.append(next) }
            last=next
        }
        if polygon.count>=3 { raster(polygon[0],polygon[1],polygon[2]) }
        if polygon.count==4 { raster(polygon[0],polygon[2],polygon[3]) }
    }

    private mutating func raster(_ a:SIMD3<Float>,_ b:SIMD3<Float>,_ c:SIMD3<Float>) {
        let u=pixel(a), v=pixel(b), w=pixel(c)
        let ab=v-u, ac=w-u
        let det=ab.x*ac.y-ab.y*ac.x
        guard det.isFinite, abs(det)>0.001 else { return }
        let x0=max(0,min(u.x,v.x,w.x)), x1=min(Float(Self.columns-1),max(u.x,v.x,w.x))
        let y0=max(0,min(u.y,v.y,w.y)), y1=min(Float(Self.rows-1),max(u.y,v.y,w.y))
        guard x0<Float(Self.columns),y0<Float(Self.rows),x1>=0,y1>=0 else { return }
        for y in Int(y0)...Int(y1) {
            for x in Int(x0)...Int(x1) {
                let d=SIMD2(Float(x)+0.5,Float(y)+0.5)-u
                let s=(d.x*ac.y-d.y*ac.x)/det, t=(ab.x*d.y-ab.y*d.x)/det
                if s >= -0.0001 && t >= -0.0001 && s+t <= 1.0001 {
                    depth(1/((1-s-t)/a.z+s/b.z+t/c.z),x:x,y:y)
                }
            }
        }
    }
}

enum SurfaceState: UInt8 { case unknown, needsPass, scanned }
enum CoverageTip: Equatable {
    case none, pass, left, right, upper, lower, covered
    var text:String? {
        switch self {
        case .none: nil
        case .pass: "Take your time. Bring the orange area"
        case .left: "Sweep past the orange area on the left"
        case .right: "Sweep through the orange area on the right"
        case .upper: "And sweep through the orange area above"
        case .lower: "And sweep the orange area down"
        case .covered: "It’s been cleaned. Keep cleaning the side"
        }
    }
}

struct CoverageMap {
    var cells: [SurfaceState] = []
    var display: CGAffineTransform = .identity
    var aspect: CGFloat = 0
    var tip: CoverageTip = .none
    // nil = room not located. Empty = located, no previous gap visible.
    var gaps: [PatchProjection]?
    var located: Bool { gaps != nil }
}

struct SurfaceCoverage {
    private struct Observation {
        let first: SIMD3<Float>
        var confirmed = false
    }
    private var cells: [SIMD3<Int32>:Observation]=[:]
    private var pending = CoverageTip.none
    private var lastTip = CoverageTip.none
    private var since: Double=0
    private static let limit=48000

    private func key(_ p:SIMD4<Float>) -> SIMD3<Int32>? {
        guard p.w>0, abs(p.x)<1000, abs(p.y)<1000, abs(p.z)<1000 else { return nil }
        return SIMD3<Int32>((SIMD3(p.x,p.y,p.z)*8).rounded(.toNearestOrAwayFromZero))
    }

    // Called only after a successful image write. Repeated rotations and
    // moving straight along the sightline cannot turn an observation green.
    mutating func saved(_ samples:SurfaceSamples) {
        let eye=samples.view.position
        for p in samples.points {
            guard let id=key(p) else { continue }
            if let prior=cells[id] {
                if prior.confirmed { continue }
                let line=SIMD3(p.x,p.y,p.z)-eye
                let baseline=eye-prior.first
                if simd_length_squared(simd_cross(baseline,line)) >= 0.12*0.12*simd_length_squared(line),
                   simd_dot(line,line+baseline)>0 {
                    cells[id]?.confirmed=true
                }
            } else if cells.count<Self.limit { cells[id]=Observation(first:eye) }
        }
    }

    // Hysteresis affects the short text only. The overlay uses the current
    // frame's pose and interface rotation, without lag from an old viewport.
    mutating func render(_ samples:SurfaceSamples, display:CGAffineTransform, aspect:CGFloat) -> CoverageMap {
        let width=SurfaceSamples.columns, height=SurfaceSamples.rows
        var states=[SurfaceState](repeating:.unknown,count:SurfaceSamples.count)
        var good=0, need=0, visible=0
        var center=CGPoint.zero
        for i in states.indices {
            let point=CGPoint(x:(CGFloat(i%width)+0.5)/CGFloat(width),
                              y:(CGFloat(i/width)+0.5)/CGFloat(height)).applying(display)
            guard (0...1).contains(point.x), (0...1).contains(point.y) else { continue }
            let central=(0.14...0.86).contains(point.y)
            if central { visible+=1 }
            guard let id=key(samples.points[i]) else { continue }
            let covered=cells[id]?.confirmed == true
            states[i]=covered ? .scanned : .needsPass
            if central {
                if covered { good+=1 }
                else {
                    need+=1
                    center.x+=point.x
                    center.y+=point.y
                }
            }
        }
        var tip=CoverageTip.none
        if good+need>=max(20,visible/14) {
            if good*100 >= visible*52 && need*6<good { tip = .covered }
            else if need>=max(15,visible/28) {
                let x=center.x/CGFloat(need)-0.5, y=center.y/CGFloat(need)-0.5
                if abs(x)>0.16 && abs(x)>=abs(y) { tip=x<0 ? .left:.right }
                else if abs(y)>0.14 { tip=y<0 ? .upper:.lower }
                else { tip = .pass }
            }
        }
        let now=samples.view.time
        if tip != pending { pending=tip; since=now }
        if now-since>0.72 || tip == .none { lastTip=tip }
        return CoverageMap(cells:states,display:display,aspect:aspect,tip:lastTip)
    }
}
