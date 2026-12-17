import Foundation
import ImageIO
import Security

struct WiFiRecord: Encodable {
    let id: String, name: String, created: String, method: String
    let count: Int
    let distance: Float
    let hasFloor: Bool
    let directions: Int?, multiViewDirections: Int?
    let lowerSides: Int?, upperSides: Int?

    init(_ item: ScanSummary) {
        id = item.id
        name = item.name.components(separatedBy:.controlCharacters).joined(separator:" ")
        created = item.created
        method = item.method
        count = item.count
        distance = item.distance
        hasFloor = item.hasFloor
        directions = item.guidance?.count
        multiViewDirections = item.guidance?.pairs
        lowerSides = item.guidance?.heights?.lowerCount
        upperSides = item.guidance?.heights?.upperCount
    }
}

struct PatchSelection: Encodable, Equatable {
    let id: String
    let frames: [Int]
    var walk = false
    var sceneGuide = false
    var live: Bool { !walk || sceneGuide }

    // Only the phone decides whether to send live localization frames.
    private enum CodingKeys: String, CodingKey { case id, frames, walk }

    func matches(_ plan:PatchPlan?) -> Bool {
        guard let plan, plan.valid else { return false }
        return id == plan.id && frames == plan.tasks.map(\.frame)
    }
}

// A saved free scan never infers its destination from the latest scene.
struct WalkReceiver {
    let pin: String
    let project: String?
}

struct WalkOrder: Encodable, Equatable {
    let scan: String
    let plan: String?
    var project: String? = nil
}

struct WalkState: Decodable, Equatable {
    let stage: String
    let percent: Int
    let used, recovered, missing: Int?

    func summary(patch:Bool) -> String {
        let progress = min(100,max(0,percent))
        switch stage {
        case "projectChanged": return "Mac Changed Items.Leave the original on the phone. Please Mac Manual import after selecting the original item."
        case "receiving": return "Keep App At the foreground, it’s being transmitted Mac"
        case "building": return "Mac Selecting films and drawings · \(progress)%"
        case "merging": return "Mac Aligning and reworking · \(progress)%"
        case "done":
            if patch, let recovered, let missing, missing > 0 {
                let ratio=Int((100*Double(recovered)/Double(missing)).rounded())
                return "Merged · The original gap is restored \(min(100,max(0,ratio)))%"
            }
            return patch ? "I’m in. Please Mac Look for the results" : "Map completed. Deposited Mac Scene Library"
        default: return "This process is not completed. The original film is retained.Yes Mac View Reasons"
        }
    }
}

struct MacSync: Encodable {
    var version = Bundle.main.object(forInfoDictionaryKey:"CFBundleShortVersionString") as? String ?? "0"
    let busy: Bool
    let lidar: Bool
    let scans: [WiFiRecord]
    var guidance = true
    var preciseGaps = true
    var patchFraming = true
    var patchStations = true
    var framePhotos = true
    var patchSuggestions = true
    var poseGuide = true
    var anchorFrame: Int?
    var previewID: String?
    var startPatch: PatchSelection?
    var accepted: String?
    var finished: String?
    var walk: WalkOrder?
    var watchScan: String?
    var projectSeen: String?
}

struct MacReply: Decodable {
    struct Project: Decodable, Equatable { let id, name: String }
    var project: Project?
    struct Request: Decodable, Equatable { let id: String, scan: String }
    struct PhotoOrder: Decodable, Equatable {
        let id, scan: String
        let shot, count: Int
    }
    var accepted: Bool?
    var ok: Bool?
    var request: Request?
    var photo: PhotoOrder?
    var received: String?
    var canWalk: Bool?
    var walkState: WalkState?
    var plan: PatchPlan?
    var previewID: String?
    var suggestion: PatchPlan?

    func preview(reusing old:PatchPlan?) -> PatchPlan? {
        guard plan == nil, let previewID else { return nil }
        let value = suggestion ?? old
        guard let value, value.id == previewID, value.valid else { return nil }
        return value
    }
    var alignment: [Float]?
    var samples: Int?
    var hint: String?
}

// The phone chooses the filename from its own scan and index. The original
// JPEG stays in sensor orientation. Only the browser rotates it for display.
struct FramePhoto: Encodable {
    let id, scan: String
    let shot, count: Int
    var jpeg: Data?
    var width, height, turns: Int?
    var k: [Float]?

    static func read(_ order: MacReply.PhotoOrder, _ item: ScanSummary?) -> FramePhoto {
        var packet=FramePhoto(id:order.id,scan:order.scan,shot:order.shot,count:order.count)
        guard let item, UUID(uuidString:order.id) != nil, item.id == order.scan, item.count == order.count,
              (1...360).contains(order.shot), let scan=try? ScanFiles.open(item),
              scan.frames.count == order.count, scan.frames.indices.contains(order.shot-1) else { return packet }
        let frame=scan.frames[order.shot-1]
        guard frame.rgb == String(format:"rgb/%04d.jpg",order.shot-1), frame.intrinsics.count == 4,
              frame.intrinsics.allSatisfy(\.isFinite), frame.cameraToWorld.count == 4,
              frame.cameraToWorld[1].count == 4 else { return packet }
        let url=ScanFiles.directory(scan).appendingPathComponent(frame.rgb)
        guard let bytes=try? Data(contentsOf:url,options:.mappedIfSafe), bytes.count <= ScanFiles.maxJPEGBytes,
              let source=CGImageSourceCreateWithData(bytes as CFData,nil),
              let meta=CGImageSourceCopyPropertiesAtIndex(source,0,nil) as? [CFString:Any],
              let w=meta[kCGImagePropertyPixelWidth] as? Int, let h=meta[kCGImagePropertyPixelHeight] as? Int
        else { return packet }
        let row=frame.cameraToWorld[1]
        let scores=[-row[1],-row[0],row[1],row[0]]
        packet.turns=scores.firstIndex(of:scores.max()!)
        packet.jpeg=bytes
        packet.width=w
        packet.height=h
        packet.k=frame.intrinsics
        return packet
    }
}

enum MacClientError: Error { case noWiFi, unpaired, busy, invalidMessage, failed }

// Bonjour supplies an address, never authority to receive the scan index.
// Anchor the exact leaf certificate to the previously confirmed fingerprint.
private final class PinnedReceiver: NSObject, URLSessionDelegate, URLSessionTaskDelegate, @unchecked Sendable {
    let endpoint: MacEndpoint
    init(_ endpoint:MacEndpoint) { self.endpoint = endpoint }

    func urlSession(_ session:URLSession, didReceive challenge:URLAuthenticationChallenge,
                    completionHandler:@escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        let space = challenge.protectionSpace
        guard space.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              space.host == endpoint.address, space.port == endpoint.port,
              let trust = space.serverTrust,
              let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate], let leaf = chain.first,
              MacEndpoint.hash(SecCertificateCopyData(leaf) as Data) == endpoint.pin else {
            completionHandler(.cancelAuthenticationChallenge,nil)
            return
        }
        completionHandler(.useCredential,URLCredential(trust:trust))
    }

    func urlSession(_ session:URLSession, task:URLSessionTask,
                    willPerformHTTPRedirection response:HTTPURLResponse, newRequest request:URLRequest,
                    completionHandler:@escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

private final class UploadProgress: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    let update: @Sendable (Double) -> Void
    init(_ update:@escaping @Sendable (Double) -> Void) { self.update = update }
    func urlSession(_ session:URLSession, task:URLSessionTask, didSendBodyData bytesSent:Int64,
                    totalBytesSent sent:Int64, totalBytesExpectedToSend total:Int64) {
        if total > 0 { update(min(1,Double(sent)/Double(total))) }
    }
    func urlSession(_ session:URLSession, task:URLSessionTask,
                    willPerformHTTPRedirection response:HTTPURLResponse, newRequest request:URLRequest,
                    completionHandler:@escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

final class MacClient {
    let trust: MacTrust
    private let session: URLSession

    init(_ trust:MacTrust) {
        self.trust = trust
        let options = URLSessionConfiguration.ephemeral
        options.urlCache = nil
        options.urlCredentialStorage = nil
        options.httpCookieStorage = nil
        options.httpShouldSetCookies = false
        options.connectionProxyDictionary = [:]
        options.allowsCellularAccess = false
        options.waitsForConnectivity = false
        options.timeoutIntervalForRequest = 6
        options.timeoutIntervalForResource = 15*60
        options.requestCachePolicy = .reloadIgnoringLocalCacheData
        session = URLSession(configuration:options, delegate:PinnedReceiver(trust.endpoint), delegateQueue:nil)
    }

    func invalidate() { session.invalidateAndCancel() }
    deinit { invalidate() }

    private func request(_ path:String) throws -> URLRequest {
        guard trust.valid, trust.endpoint.onLocalInterface,
              let url = URL(string:"https://\(trust.endpoint.location)/v1/\(path)") else { throw MacClientError.noWiFi }
        var req = URLRequest(url:url, timeoutInterval:path == "archive" ? 60 : 5)
        req.httpMethod = "POST"
        req.setValue("1",forHTTPHeaderField:"X-World-Link")
        if path != "pair" { req.setValue(trust.token,forHTTPHeaderField:"X-World-Phone") }
        return req
    }

    private func checked(_ result:(Data,URLResponse)) throws -> MacReply {
        // Up to four 96 × 96 one-bit masks encoded in hex alongside the legacy tiles.
        guard let response = result.1 as? HTTPURLResponse, result.0.count <= 32768 else { throw MacClientError.invalidMessage }
        switch response.statusCode {
        case 200: return try JSONDecoder().decode(MacReply.self,from:result.0)
        case 401: throw MacClientError.unpaired
        case 409: throw MacClientError.busy
        default: throw MacClientError.failed
        }
    }

    private func post<T:Encodable>(_ path:String, _ value:T) async throws -> MacReply {
        var req = try request(path)
        req.setValue("application/json",forHTTPHeaderField:"Content-Type")
        req.httpBody = try JSONEncoder().encode(value)
        return try checked(await session.data(for:req))
    }
    func pair() async throws -> Bool { try await post("pair", ["digest":trust.digest]).accepted == true }
    func sync(_ value:MacSync) async throws -> MacReply { try await post("sync",value) }
    func live(_ value:LiveFrame) async throws -> MacReply { try await post("live",value) }
    func photo(_ value:FramePhoto) async throws { _ = try await post("photo",value) }
    func send(_ id:String) async throws -> MacReply { try await post("send",["scan":id]) }
    func fail(_ order:MacReply.Request) async { _ = try? await post("failed",["id":order.id]) }

    func upload(_ file:URL, order:MacReply.Request, progress:@escaping @Sendable (Double) -> Void) async throws {
        guard UUID(uuidString:order.scan) != nil, UUID(uuidString:order.id) != nil else { throw MacClientError.invalidMessage }
        var req = try request("archive")
        req.setValue("application/zip",forHTTPHeaderField:"Content-Type")
        req.setValue(order.id,forHTTPHeaderField:"X-World-Order")
        req.setValue(order.scan,forHTTPHeaderField:"X-World-Scan")
        let result = try checked(await session.upload(for:req,fromFile:file,delegate:UploadProgress(progress)))
        guard result.ok == true, result.received == order.id else { throw MacClientError.invalidMessage }
    }
}
