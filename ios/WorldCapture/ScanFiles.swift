import ARKit
import CoreImage
import Foundation

struct CaptureFrame: Codable {
    let rgb: String
    var rgbSize: [Int]?
    var depth: String?
    var depthSize: [Int]?
    let timestamp: Double
    let intrinsics: [Float]
    let cameraToWorld: [[Float]]
    let sparse: [[Float]]
}

struct Surface: Codable {
    let kind: String
    let normal: [Float]
    let boundary: [[Float]]

    init(_ plane: ARPlaneAnchor) {
        switch plane.classification {
        case .floor: kind = "floor"
        case .wall: kind = "wall"
        case .ceiling: kind = "ceiling"
        case .table: kind = "table"
        case .seat: kind = "seat"
        case .door: kind = "door"
        case .window: kind = "window"
        default: kind = plane.alignment == .horizontal ? "horizontal" : "vertical"
        }
        let n = plane.transform.columns.1
        normal = [n.x, n.y, n.z]
        boundary = plane.geometry.boundaryVertices.map { pt in
            let p = plane.transform * SIMD4<Float>(pt, 1)
            return [p.x, p.y, p.z]
        }
    }
}

struct Scan: Codable {
    var format = "world-capture-1"
    let id: String
    let created: String
    var name: String
    let method: String
    var frames: [CaptureFrame] = []
    var planes: [Surface] = []
    var pathLength: Float = 0
    var guidance: GuideCoverage?
    var captureMode: String?

    init(lidar: Bool) {
        let date = Date()
        let fmt = DateFormatter()
        fmt.dateFormat = "MM-dd HH:mm"
        name = "Room " + fmt.string(from: date)
        created = ISO8601DateFormatter().string(from: date)
        id = UUID().uuidString.lowercased()
        method = lidar ? "lidar" : "motion"
    }
}

struct ScanSummary: Codable, Identifiable {
    let id: String
    let name: String
    let created: String
    let method: String
    let count: Int
    let distance: Float
    let hasFloor: Bool
    let guidance: GuideCoverage?
    init(_ scan: Scan) {
        id = scan.id
        name = scan.name
        created = scan.created
        method = scan.method
        count = scan.frames.count
        distance = scan.pathLength
        hasFloor = scan.planes.contains { $0.kind == "floor" }
        guidance = scan.guidance
    }
}

enum ScanFiles {
    static let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
    static let folder = docs.appendingPathComponent("Scans", isDirectory: true)
    static let previews = docs.appendingPathComponent("Index", isDirectory: true)
    static let writer = DispatchQueue(label: "worldcapture.image.writer", qos: .userInitiated)
    static let context = CIContext(options: [.cacheIntermediates: false])
    static let maxFrames = 360
    static let maxWidth = 1536
    static let maxJPEGBytes = 1536 * 1024

    static func directory(_ scan: Scan) -> URL {
        folder.appendingPathComponent(scan.id, isDirectory: true)
    }

    static func prepare(_ scan: Scan) throws {
        let root = directory(scan)
        for dir in [root.appendingPathComponent("rgb"), previews] {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        }
        if scan.method == "lidar" {
            try FileManager.default.createDirectory(at: root.appendingPathComponent("depth"), withIntermediateDirectories: true)
        }
        var hidden = folder
        var options = URLResourceValues()
        options.isExcludedFromBackup = true
        try? hidden.setResourceValues(options)
    }

    static func list() -> [ScanSummary] {
        let files = (try? FileManager.default.contentsOfDirectory(at: previews, includingPropertiesForKeys: nil)) ?? []
        return files.compactMap { url -> ScanSummary? in
            guard url.pathExtension == "json", let data = try? Data(contentsOf: url) else { return nil }
            guard let record = try? JSONDecoder().decode(ScanSummary.self, from: data),
                  UUID(uuidString: record.id) != nil,
                  url.deletingPathExtension().lastPathComponent == record.id else { return nil }
            return record
        }.sorted { $0.created > $1.created }
    }

    static func open(_ record: ScanSummary) throws -> Scan {
        guard UUID(uuidString: record.id) != nil else { throw CocoaError(.fileReadCorruptFile) }
        let manifest = folder.appendingPathComponent(record.id).appendingPathComponent("scan.json")
        let value = try JSONDecoder().decode(Scan.self, from: Data(contentsOf: manifest))
        guard value.id == record.id && value.format == "world-capture-1" else { throw CocoaError(.fileReadCorruptFile) }
        return value
    }

    static func rename(_ record: ScanSummary, _ name: String) throws {
        var value = try open(record)
        value.name = String(name.trimmingCharacters(in: .whitespacesAndNewlines).prefix(40))
        guard !value.name.isEmpty else { throw CocoaError(.fileWriteInvalidFileName) }
        try commit(value)
    }

    static func archive(_ record: ScanSummary) throws -> URL {
        let root = directory(try open(record))
        let target = FileManager.default.temporaryDirectory
            .appendingPathComponent("WorldCapture-" + UUID().uuidString + ".zip")
        var coordination: NSError?
        var result: Result<URL, Error>?
        // The coordinated ZIP only exists during the accessor block.
        NSFileCoordinator().coordinate(readingItemAt: root, options: .forUploading, error: &coordination) { zip in
            result = Result {
                try FileManager.default.copyItem(at: zip, to: target)
                return target
            }
        }
        if let coordination { throw coordination }
        guard let result else { throw CocoaError(.fileReadUnknown) }
        return try result.get()
    }

    static func remove(_ record: ScanSummary) throws {
        guard UUID(uuidString: record.id) != nil else { throw CocoaError(.fileReadCorruptFile) }
        let files = FileManager.default
        let path = folder.appendingPathComponent(record.id, isDirectory: true)
        if files.fileExists(atPath: path.path) { try files.removeItem(at: path) }
        try files.removeItem(at: previews.appendingPathComponent(record.id + ".json"))
    }

    static func commit(_ scan: Scan) throws {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes, .sortedKeys]
        try encoder.encode(scan).write(to: directory(scan).appendingPathComponent("scan.json"), options: .atomic)
        // Publish a short index only after the final image and the full manifest exist.
        try encoder.encode(ScanSummary(scan)).write(to: previews.appendingPathComponent(scan.id + ".json"), options: .atomic)
    }

    static func deviceInfo() {
        let device: [String: Any] = [
            "schema": 1, "worldTracking": ARWorldTrackingConfiguration.isSupported,
            "sceneDepth": ARWorldTrackingConfiguration.supportsFrameSemantics(.sceneDepth),
            "captureGuide": true,
            "wifiLink": true,
            "version": Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? ""
        ]
        try? FileManager.default.createDirectory(at: previews, withIntermediateDirectories: true)
        try? JSONSerialization.data(withJSONObject: device).write(to: docs.appendingPathComponent("capabilities.json"), options: .atomic)
    }

    // ARKit supplies a native, unrotated image. Keep the same convention for
    // intrinsics, depth, and pose. The importer can then rotate all three together.
    static func save(frame: ARFrame, to root: URL, index: Int) throws -> CaptureFrame {
        try writeFrame(image: CIImage(cvPixelBuffer: frame.capturedImage),
                       intrinsics: frame.camera.intrinsics, transform: frame.camera.transform,
                       timestamp: frame.timestamp, points: frame.rawFeaturePoints?.points ?? [],
                       depth: frame.sceneDepth?.depthMap, to: root, index: index)
    }

    // The simulator can exercise the on-device image and geometry serializer
    // on known inputs without constructing a fake ARSession or opening a camera.
    static func writeFrame(image: CIImage, intrinsics k: simd_float3x3, transform: simd_float4x4,
                           timestamp: TimeInterval, points: [SIMD3<Float>], depth: CVPixelBuffer?,
                           to root: URL, index: Int) throws -> CaptureFrame {
        let stem = String(format: "%04d", index)
        let width = min(maxWidth, Int(image.extent.width))
        let height = Int((CGFloat(width) * image.extent.height / image.extent.width).rounded())
        let sx = Float(width) / Float(image.extent.width)
        let sy = Float(height) / Float(image.extent.height)
        let scaled = image.transformed(by: CGAffineTransform(scaleX: CGFloat(sx), y: CGFloat(sy)))
            .cropped(to: CGRect(x: 0, y: 0, width: width, height: height))
        let rgb = "rgb/\(stem).jpg"
        let srgb = CGColorSpace(name: CGColorSpace.sRGB)!
        // Keep detail in ordinary light, but keep noisy frames within the same
        // byte budget as a Wi-Fi original-photo request. Never upscale or crop.
        let quality = CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String)
        var encoded: Data?
        for value in [0.94, 0.87, 0.76, 0.60] {
            if let bytes = context.jpegRepresentation(of: scaled, colorSpace: srgb, options: [quality: value]),
               bytes.count <= maxJPEGBytes {
                encoded = bytes
                break
            }
        }
        guard let encoded else { throw CocoaError(.fileWriteUnknown) }
        try encoded.write(to: root.appendingPathComponent(rgb), options: .atomic)
        var pose = transform
        // ARKit camera axes to OpenCV camera axes. World is still gravity aligned.
        pose.columns.1 = -pose.columns.1
        pose.columns.2 = -pose.columns.2
        let matrix = (0..<4).map { row in (0..<4).map { col in pose[col][row] } }
        var sparse: [[Float]] = []
        for i in stride(from: 0, to: points.count, by: max(1, (points.count + 239) / 240)) {
            let p = points[i]
            if p.x.isFinite && p.y.isFinite && p.z.isFinite { sparse.append([p.x,p.y,p.z]) }
        }
        var record = CaptureFrame(rgb: rgb, rgbSize: [width, height], timestamp: timestamp,
            intrinsics: [k[0][0] * sx, k[1][1] * sy, k[2][0] * sx, k[2][1] * sy],
            cameraToWorld: matrix, sparse: sparse)
        if let buffer = depth, CVPixelBufferGetPixelFormatType(buffer) == kCVPixelFormatType_DepthFloat32,
           CVPixelBufferLockBaseAddress(buffer, .readOnly) == kCVReturnSuccess {
            defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
            if let base = CVPixelBufferGetBaseAddress(buffer) {
                let w = CVPixelBufferGetWidth(buffer), h = CVPixelBufferGetHeight(buffer)
                var bytes = Data(capacity: w * h * 2)
                for y in 0..<h {
                    let row = base.advanced(by: y * CVPixelBufferGetBytesPerRow(buffer)).assumingMemoryBound(to: Float.self)
                    for x in 0..<w {
                        let m = row[x]
                        let v: UInt16 = m.isFinite && m > 0.15 && m < 5.5 ? UInt16((1000 * m).rounded()) : 0
                        bytes.append(UInt8(v & 255))
                        bytes.append(UInt8(v >> 8))
                    }
                }
                let path = "depth/\(stem).u16"
                try bytes.write(to: root.appendingPathComponent(path), options: .atomic)
                record.depth = path
                record.depthSize = [w, h]
            }
        }
        return record
    }
}
