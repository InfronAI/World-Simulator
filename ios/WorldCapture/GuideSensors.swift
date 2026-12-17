import ARKit
import CoreVideo
import Foundation
import simd

enum GuideSensors {
    // Sparse, read-only luma samples. No additional camera capture, depth
    // sensor, inference service or microphone is needed by the guidance.
    static func lighting(_ pixelBuffer: CVPixelBuffer) -> ImageSignal {
        measure(pixelBuffer,projection:nil).global
    }

    private static func measure(_ pixelBuffer: CVPixelBuffer, projection:PatchProjection?) ->
        (global:ImageSignal, local:ImageSignal?) {
        let format = CVPixelBufferGetPixelFormatType(pixelBuffer)
        guard format == kCVPixelFormatType_420YpCbCr8BiPlanarFullRange ||
              format == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange ||
              format == kCVPixelFormatType_OneComponent8 else { return (.good,nil) }
        guard CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly) == kCVReturnSuccess else { return (.good,nil) }
        defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }
        let planar = CVPixelBufferIsPlanar(pixelBuffer)
        let width = planar ? CVPixelBufferGetWidthOfPlane(pixelBuffer,0) : CVPixelBufferGetWidth(pixelBuffer)
        let height = planar ? CVPixelBufferGetHeightOfPlane(pixelBuffer,0) : CVPixelBufferGetHeight(pixelBuffer)
        let stride = planar ? CVPixelBufferGetBytesPerRowOfPlane(pixelBuffer,0) : CVPixelBufferGetBytesPerRow(pixelBuffer)
        guard let base = planar ? CVPixelBufferGetBaseAddressOfPlane(pixelBuffer,0) : CVPixelBufferGetBaseAddress(pixelBuffer)
        else { return (.good,nil) }
        let pixels = base.assumingMemoryBound(to: UInt8.self)
        let videoRange = format == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        func luma(_ x:Int, _ y:Int) -> Int {
            let raw = Int(pixels[y * stride + x])
            return videoRange ? max(0,min(255,(raw - 16)*255/219)) : raw
        }
        let local = projection?.light(width:width,height:height,luma:luma)
        var sum = 0, squares = 0, shadows = 0, bright = 0
        for row in 0..<30 {
            let y = (row*2+1) * height / 60
            for col in 0..<40 {
                let x = (col*2+1) * width / 80
                let value = luma(x,y)
                sum += value
                squares += value * value
                if value < 22 { shadows += 1 }
                if value > 247 { bright += 1 }
            }
        }
        let mean = Float(sum) / 1200
        if mean < 29 || shadows > 880 { return (.dark,local) }
        if mean > 239 || bright > 890 { return (.washedOut,local) }
        if Float(squares)/1200 - mean*mean < 90 { return (.plain,local) }
        return (.good,local)
    }

    // Choose an observed point near the optical axis for the first side-step.
    // ARKit's cloud can include points behind the camera or outside its image.
    static func visible(_ points: [SIMD3<Float>], pose: simd_float4x4, intrinsics k: simd_float3x3,
                        size: CGSize) -> (count: Int, focus: SIMD3<Float>?) {
        let worldToCamera = simd_inverse(pose)
        var count = 0
        var candidates: [(error: Float, depth: Float, point: SIMD3<Float>)] = []
        let w = Float(size.width)
        let h = Float(size.height)
        for p in points {
            let v = worldToCamera * SIMD4(p,1)
            let z = -v.z
            guard z >= 0.12, z <= 7 else { continue }
            let u = (k[0][0]*v.x/z + k[2][0]) / w
            let y = (-k[1][1]*v.y/z + k[2][1]) / h
            guard u > 0.03, u < 0.97, y > 0.03, y < 0.97 else { continue }
            count += 1
            let radius = hypot(v.x, v.y) / z
            if radius < 0.16 && z < 4.5 { candidates.append((radius,z,p)) }
        }
        // Ignore isolated near-plane noise. Choose a representative point
        // from the cluster closest to the centre of the image.
        if candidates.count >= 3 {
            let ordered = candidates.sorted { $0.depth < $1.depth }
            let middle = ordered[ordered.count / 2]
            let cluster = candidates.filter { abs($0.depth - middle.depth) < max(0.15, middle.depth * 0.25) }
            if cluster.count >= 2 { return (count, cluster.min(by: { $0.error < $1.error })?.point) }
        }
        return (count,nil)
    }

    // Reuse the very same AR frame that supplies the preview and the JPEG.
    // Do not retain it while the disk write or a network match is pending.
    static func surfaces(_ frame:ARFrame, planes:[ARPlaneAnchor], view:GuideFrame) -> SurfaceSamples? {
        guard var grid=SurfaceSamples(view) else { return nil }
        if let data=frame.sceneDepth { depth(data,into:&grid) }
        if let points=frame.rawFeaturePoints?.points {
            for i in stride(from:0,to:points.count,by:max(1,(points.count+1499)/1500)) {
                grid.landmark(points[i])
            }
        }
        // On devices without dense depth the detected plane mesh also
        // supplies samples between landmarks. Leave openings unpainted.
        if frame.sceneDepth == nil {
            for plane in planes where plane.classification != .window && plane.classification != .door {
                let transform=plane.transform, geometry=plane.geometry
                let vertices=geometry.vertices.map { v in
                    let p=transform*SIMD4(v,1)
                    return SIMD3(p.x,p.y,p.z)
                }
                let indices=geometry.triangleIndices
                for i in stride(from:0,to:indices.count-2,by:3) {
                    let a=Int(indices[i]), b=Int(indices[i+1]), c=Int(indices[i+2])
                    guard min(a,b,c)>=0, max(a,b,c)<vertices.count else { continue }
                    grid.triangle(vertices[a],vertices[b],vertices[c])
                }
            }
        }
        return grid
    }

    private static func depth(_ data:ARDepthData, into grid:inout SurfaceSamples) {
        let buffer=data.depthMap
        guard let confidence=data.confidenceMap,
              CVPixelBufferGetPixelFormatType(buffer)==kCVPixelFormatType_DepthFloat32,
              CVPixelBufferGetPixelFormatType(confidence)==kCVPixelFormatType_OneComponent8,
              CVPixelBufferLockBaseAddress(buffer,.readOnly)==kCVReturnSuccess else { return }
        defer { CVPixelBufferUnlockBaseAddress(buffer,.readOnly) }
        guard CVPixelBufferLockBaseAddress(confidence,.readOnly)==kCVReturnSuccess else { return }
        defer { CVPixelBufferUnlockBaseAddress(confidence,.readOnly) }
        let w=CVPixelBufferGetWidth(buffer), h=CVPixelBufferGetHeight(buffer)
        guard w>0, h>0, CVPixelBufferGetWidth(confidence)==w, CVPixelBufferGetHeight(confidence)==h,
              let depths=CVPixelBufferGetBaseAddress(buffer)?.assumingMemoryBound(to:Float.self),
              let levels=CVPixelBufferGetBaseAddress(confidence)?.assumingMemoryBound(to:UInt8.self) else { return }
        let row=CVPixelBufferGetBytesPerRow(buffer)/MemoryLayout<Float>.stride
        let levelRow=CVPixelBufferGetBytesPerRow(confidence)
        for y in 0..<SurfaceSamples.rows {
            let j=(y*2+1)*h/(2*SurfaceSamples.rows)
            for x in 0..<SurfaceSamples.columns {
                let i=(x*2+1)*w/(2*SurfaceSamples.columns)
                if levels[j*levelRow+i]>=ARConfidenceLevel.medium.rawValue {
                    grid.depth(depths[j*row+i],x:x,y:y)
                }
            }
        }
    }

    static func sample(_ frame: ARFrame, hasFloor: Bool, patch:PatchGuide?, display:CGAffineTransform?) ->
        (GuideFrame,PatchProjection?) {
        let camera = frame.camera
        let transform = camera.transform
        let p = transform.columns.3
        let f = -transform.columns.2
        let state: GuideFrame.Tracking
        switch camera.trackingState {
        case .normal: state = .normal
        case .limited(.insufficientFeatures): state = .weak
        case .limited(.excessiveMotion): state = .fast
        case .limited(.relocalizing): state = .lost
        default: state = .initializing
        }
        let points = visible(frame.rawFeaturePoints?.points ?? [], pose: transform,
                             intrinsics: camera.intrinsics, size: camera.imageResolution)
        let k = camera.intrinsics
        let w = Float(camera.imageResolution.width), h = Float(camera.imageResolution.height)
        let r = transform.columns.0, u = transform.columns.1
        let lens = GuideLens(right: SIMD3(r.x,r.y,r.z), up: SIMD3(u.x,u.y,u.z),
                             k: SIMD4(k[0][0]/w,k[1][1]/h,(k[2][0]+0.5)/w,(k[2][1]+0.5)/h))
        var observation = GuideFrame(time: frame.timestamp, position: SIMD3(p.x,p.y,p.z),
                          forward: SIMD3(f.x,f.y,f.z), tracking: state, features: points.count,
                          focus: points.focus, floor: hasFloor, depth: frame.sceneDepth != nil, lens: lens)
        let projection = display.flatMap { patch?.projection(observation,display:$0) }
        let reading = measure(frame.capturedImage,projection:projection)
        observation.light = reading.global
        observation.patchLight = reading.local
        return (observation,projection)
    }
}
