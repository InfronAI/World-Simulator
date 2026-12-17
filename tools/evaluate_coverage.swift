// Offline replay of iPhone scan.json camera poses and sparse landmarks.
// No photos, final plane boundaries, remote localization or room IDs needed.
// These records have a subset of live landmarks and no time-varying plane
// mesh, so the counts describe detection, not reconstruction completeness.
import Foundation
import simd

private struct Recording:Decodable {
    struct Shot:Decodable {
        let timestamp:Double
        let cameraToWorld:[[Float]]
        let intrinsics:[Float]
        let rgbSize:[Int]?
        let sparse:[[Float]]

        func camera() throws -> GuideFrame {
            let m=cameraToWorld, k=intrinsics
            let size = rgbSize ?? [1024,768]
            guard size.count == 2, size.allSatisfy({(120...3000).contains($0)}) else { throw CocoaError(.fileReadCorruptFile) }
            let w=Float(size[0]), h=Float(size[1])
            guard m.count==4, m.allSatisfy({$0.count==4}), k.count==4,
                  abs(k[2]/w-0.5)<0.06, abs(k[3]/h-0.5)<0.06,
                  sparse.allSatisfy({$0.count==3}) else { throw CocoaError(.fileReadCorruptFile) }
            func column(_ i:Int) -> SIMD3<Float> { SIMD3(m[0][i],m[1][i],m[2][i]) }
            let lens=GuideLens(right:column(0),up:-column(1),
                k:SIMD4(k[0]/w,k[1]/h,(k[2]+0.5)/w,(k[3]+0.5)/h))
            return GuideFrame(time:timestamp,position:column(3),forward:column(2),lens:lens)
        }
    }
    let frames:[Shot]
}

@main struct EvaluateCoverage {
    static func main() throws {
        for path in CommandLine.arguments.dropFirst() {
            let input=try Data(contentsOf:URL(fileURLWithPath:path))
            let shots=try JSONDecoder().decode(Recording.self,from:input).frames
            guard let first=shots.first else { throw CocoaError(.fileReadCorruptFile) }
            let origin=try first.camera().position
            var field=SurfaceCoverage(), stationary=SurfaceCoverage()
            var green=0, orange=0, spin=0, times=[Double]()
            for shot in shots {
                var eye=try shot.camera()
                let start=ProcessInfo.processInfo.systemUptime
                guard var view=SurfaceSamples(eye) else { throw CocoaError(.fileReadCorruptFile) }
                for point in shot.sparse { view.landmark(SIMD3(point)) }
                let update=field.render(view,display:.identity,aspect:4/3)
                field.saved(view)
                times.append((ProcessInfo.processInfo.systemUptime-start)*1000)
                if update.cells.contains(.scanned) { green+=1 }
                if update.cells.contains(.needsPass) { orange+=1 }
                eye.position=origin
                guard var rotated=SurfaceSamples(eye) else { throw CocoaError(.fileReadCorruptFile) }
                for point in shot.sparse { rotated.landmark(SIMD3(point)) }
                if stationary.render(rotated,display:.identity,aspect:4/3).cells.contains(.scanned) { spin+=1 }
                stationary.saved(rotated)
            }
            let p95=times.sorted()[Int(Double(times.count-1)*0.95)]
            let report:[String:Any]=["frames":shots.count,"hasConfirmed":green,"hasWeak":orange,
                "stationaryConfirmed":spin,"macComputeP95ms":(p95*1000).rounded()/1000]
            print(String(decoding:try JSONSerialization.data(withJSONObject:report,options:[.sortedKeys]),as:UTF8.self))
        }
    }
}
