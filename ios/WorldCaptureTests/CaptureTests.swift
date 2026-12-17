import XCTest
import CoreImage
import simd
@testable import WorldCapture

final class CaptureTests: XCTestCase {
    func testScaledIntrinsicsDepthRowStrideAndCameraAxes() throws {
        let scan = Scan(lidar: true)
        try ScanFiles.prepare(scan)
        defer { try? FileManager.default.removeItem(at: ScanFiles.directory(scan)) }
        let image = CIImage(color: CIColor(red: 0.2, green: 0.6, blue: 0.7))
            .cropped(to: CGRect(x: 0, y: 0, width: 2048, height: 1536))
        let k = simd_float3x3(columns: (SIMD3(1900,0,0), SIMD3(0,1880,0), SIMD3(1030,762,1)))
        var pose = matrix_identity_float4x4
        pose.columns.3 = SIMD4(-0.4, 1.35, 0.25, 1)
        var output: CVPixelBuffer?
        let status = CVPixelBufferCreate(kCFAllocatorDefault, 3, 2, kCVPixelFormatType_DepthFloat32,
            [kCVPixelBufferBytesPerRowAlignmentKey: 64] as CFDictionary, &output)
        XCTAssertEqual(status, kCVReturnSuccess)
        let depth = try XCTUnwrap(output)
        let values: [[Float]] = [[1.25, .nan, .infinity], [0.05, 2.014, 6.0]]
        XCTAssertEqual(CVPixelBufferLockBaseAddress(depth, []), kCVReturnSuccess)
        let memory = try XCTUnwrap(CVPixelBufferGetBaseAddress(depth))
        let rowBytes = CVPixelBufferGetBytesPerRow(depth)
        XCTAssertGreaterThan(rowBytes, 3 * MemoryLayout<Float>.size)
        for y in 0..<2 {
            let row = memory.advanced(by: y * rowBytes).assumingMemoryBound(to: Float.self)
            for x in 0..<3 { row[x] = values[y][x] }
        }
        CVPixelBufferUnlockBaseAddress(depth, [])
        let root = ScanFiles.directory(scan)
        let frame = try ScanFiles.writeFrame(image: image, intrinsics: k, transform: pose, timestamp: 2,
            points: [SIMD3(1,2,3), SIMD3(.nan,0,1)], depth: depth, to: root, index: 3)
        XCTAssertEqual(frame.intrinsics, [1425,1410,772.5,571.5])
        XCTAssertEqual(frame.cameraToWorld, [[1,0,0,-0.4],[0,-1,0,1.35],[0,0,-1,0.25],[0,0,0,1]])
        XCTAssertEqual(frame.sparse, [[1,2,3]])
        XCTAssertEqual(frame.depthSize, [3,2])
        let bytes = try Data(contentsOf: root.appendingPathComponent(XCTUnwrap(frame.depth)))
        XCTAssertEqual(Array(bytes), [0xe2,0x04,0,0,0,0,0,0,0xde,0x07,0,0])
        let saved = try XCTUnwrap(CIImage(contentsOf: root.appendingPathComponent(frame.rgb)))
        XCTAssertEqual(saved.extent.size, CGSize(width: 1536, height: 1152))
        XCTAssertEqual(frame.rgbSize, [1536,1152])
        XCTAssertLessThanOrEqual(try Data(contentsOf: root.appendingPathComponent(frame.rgb)).count,
                                 ScanFiles.maxJPEGBytes)
    }

    #if targetEnvironment(simulator)
    func testExportPublicCaptureForMac() throws {
        struct Input: Decodable {
            let rgb: String
            let intrinsics: [Float]
            let camera: [[Float]]
        }
        guard let path = ProcessInfo.processInfo.environment["WORLD_CAPTURE_FIXTURE"] else {
            throw XCTSkip("Run npm run test:iphone to supply the public RGB sample.")
        }
        let fixture = URL(fileURLWithPath: path, isDirectory: true)
        let data = try Data(contentsOf: fixture.appendingPathComponent("input.json"))
        let views = try JSONDecoder().decode([Input].self, from: data)
        XCTAssertEqual(views.count, 64)
        var scan = Scan(lidar: false)
        scan.name = "ARKitScenes · Collection Format Authentication"
        var guide = CaptureGuide()
        var previous: SIMD3<Float>?
        try ScanFiles.prepare(scan)
        defer { try? ScanFiles.remove(ScanSummary(scan)) }
        for (i, view) in views.enumerated() {
            let f = try autoreleasepool { () throws -> CaptureFrame in
                let image = try XCTUnwrap(CIImage(contentsOf: fixture.appendingPathComponent(view.rgb)))
                let x = view.intrinsics
                let k = simd_float3x3(columns: (SIMD3(x[0],0,0), SIMD3(0,x[1],0), SIMD3(x[2],x[3],1)))
                var pose = matrix_identity_float4x4
                for row in 0..<4 {
                    for col in 0..<4 { pose[col][row] = view.camera[row][col] }
                }
                return try ScanFiles.writeFrame(image: image, intrinsics: k, transform: pose,
                    timestamp: Double(i) / 3, points: [], depth: nil, to: ScanFiles.directory(scan), index: i)
            }
            scan.frames.append(f)
            // Replay the known, already selected poses for progress accounting.
            // No tracking or observed feature quality is inferred from them.
            let m = view.camera
            let position = SIMD3(m[0][3], m[1][3], m[2][3])
            if let previous { scan.pathLength += simd_distance(previous,position) }
            previous = position
            guide.didSave(GuideFrame(time:f.timestamp, position:position,
                                     forward: -SIMD3(m[0][2],m[1][2],m[2][2])))
        }
        scan.guidance = guide.coverage
        XCTAssertEqual(guide.coverage.count,12)
        XCTAssertEqual(guide.coverage.pairs,11)
        XCTAssertEqual(guide.coverage.heights?.lowerCount,3)
        XCTAssertEqual(guide.coverage.heights?.upperCount,0)
        XCTAssertFalse(guide.coverage.ready)
        XCTAssertEqual(guide.coverage.travel, 22.748, accuracy:0.01)
        XCTAssertGreaterThanOrEqual(scan.pathLength,guide.coverage.travel)
        try ScanFiles.commit(scan)
        let archive = try ScanFiles.archive(ScanSummary(scan))
        defer { try? FileManager.default.removeItem(at: archive) }
        let attachment = XCTAttachment(data: try Data(contentsOf: archive), uniformTypeIdentifier: "public.zip-archive")
        attachment.name = "WorldCapture-example.zip"
        attachment.lifetime = .keepAlways
        add(attachment)
    }
    #endif

    func testCameraIsOffOnLaunch() {
        let recorder = Recorder()
        XCTAssertEqual(recorder.phase, .ready)
        XCTAssertNil(recorder.session.currentFrame)
        XCTAssertEqual(recorder.frames, 0)
    }

    func testOriginalPhotoKeepsExactBytesAndCorrectsAllFourOrientations() throws {
        var scan=Scan(lidar:false)
        try ScanFiles.prepare(scan)
        defer { try? ScanFiles.remove(ScanSummary(scan)) }
        let root=ScanFiles.directory(scan)
        let images=try (0..<4).map { i -> Data in
            let rgb=String(format:"rgb/%04d.jpg",i)
            let color=UIGraphicsImageRenderer(size:CGSize(width:256,height:192)).image { context in
                UIColor(white:CGFloat(i)*0.2,alpha:1).setFill()
                context.fill(CGRect(x:0,y:0,width:256,height:192))
            }
            let data=try XCTUnwrap(color.jpegData(compressionQuality:0.88))
            try data.write(to:root.appendingPathComponent(rgb))
            let axes:[[Float]]=[[0,-1],[-1,0],[0,1],[1,0]]
            let x=axes[i][0], y=axes[i][1]
            scan.frames.append(CaptureFrame(rgb:rgb,timestamp:Double(i),intrinsics:[220,210,135,95],
                cameraToWorld:[[-y,x,0,0],[x,y,0,1],[0,0,-1,0],[0,0,0,1]],sparse:[]))
            return data
        }
        try ScanFiles.commit(scan)
        let item=ScanSummary(scan)
        func read(_ shot:Int, count:Int=4, id:String?=nil) -> FramePhoto {
            FramePhoto.read(.init(id:UUID().uuidString,scan:id ?? item.id,shot:shot,count:count),item)
        }
        for i in 0..<4 {
            let packet=read(i+1)
            XCTAssertEqual(packet.jpeg,images[i])
            XCTAssertEqual(packet.turns,i)
            XCTAssertEqual(packet.k,scan.frames[i].intrinsics)
            XCTAssertEqual(packet.width,packet.height.map { $0*4/3 })
        }
        XCTAssertNil(read(0).jpeg)
        XCTAssertNil(read(5).jpeg)
        XCTAssertNil(read(1,count:3).jpeg)
        XCTAssertNil(read(2,id:UUID().uuidString).jpeg)
        scan.frames.swapAt(0,1)
        try ScanFiles.commit(scan)
        XCTAssertNil(read(1).jpeg)
    }

    func testManifestIndexRenameArchiveAndRemoval() throws {
        var scan = Scan(lidar: false)
        scan.pathLength = 1.25
        scan.guidance = GuideCoverage(seen: 1, low: 1, frames: 1)
        let summary = ScanSummary(scan)
        try ScanFiles.prepare(scan)
        defer { try? ScanFiles.remove(summary) }
        XCTAssertFalse(ScanFiles.list().contains { $0.id == scan.id })
        let rgb = "rgb/0000.jpg"
        let color = UIGraphicsImageRenderer(size: CGSize(width: 256, height: 192)).image { context in
            UIColor.systemMint.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 256, height: 192))
        }
        let data = try XCTUnwrap(color.jpegData(compressionQuality: 0.85))
        try data.write(to: ScanFiles.directory(scan).appendingPathComponent(rgb))
        scan.frames = [CaptureFrame(rgb: rgb, timestamp: 1.2, intrinsics: [210,210,128,96],
            cameraToWorld: [[1,0,0,0],[0,-1,0,1.4],[0,0,-1,0],[0,0,0,1]], sparse: [[0,0,-2]])]
        try ScanFiles.commit(scan)
        let item = try XCTUnwrap(ScanFiles.list().first { $0.id == scan.id })
        XCTAssertEqual(item.count, 1)
        XCTAssertEqual(item.distance, 1.25)
        XCTAssertEqual(item.method, "motion")
        XCTAssertEqual(item.guidance, scan.guidance)
        let copy = try ScanFiles.open(item)
        XCTAssertEqual(copy.frames.first?.rgb, rgb)
        XCTAssertEqual(copy.frames.first?.cameraToWorld[1][3], 1.4)
        XCTAssertThrowsError(try ScanFiles.rename(item, "  "))
        try ScanFiles.rename(item, "  The living room by the window  ")
        XCTAssertEqual(try ScanFiles.open(item).name, "The living room by the window")
        XCTAssertEqual(try ScanFiles.open(item).guidance, scan.guidance)
        XCTAssertEqual(ScanFiles.list().first { $0.id == scan.id }?.name, "The living room by the window")
        let archive = try ScanFiles.archive(item)
        defer { try? FileManager.default.removeItem(at: archive) }
        let payload = try Data(contentsOf: archive)
        XCTAssertEqual(payload.prefix(4), Data([0x50,0x4b,3,4]))
        XCTAssertNotNil(payload.range(of: Data("scan.json".utf8)))
        XCTAssertNotNil(payload.range(of: Data(rgb.utf8)))
        try ScanFiles.remove(item)
        XCTAssertFalse(ScanFiles.list().contains { $0.id == scan.id })
        XCTAssertFalse(FileManager.default.fileExists(atPath: ScanFiles.directory(scan).path))
    }
}
