import Foundation
import Network
import CryptoKit
import Security
import Darwin

struct MacEndpoint: Hashable, Identifiable {
    let address: String
    let port: Int
    let pin: String

    var id: String { pin }
    var title: String { "World Simulator " + pin.prefix(4).uppercased() }
    var location: String { "\(address):\(port)" }

    static func isKey(_ value: String) -> Bool {
        value.utf8.count == 64 && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }
    private static func ipv4(_ address:String) -> [UInt8]? {
        let fields = address.split(separator:".", omittingEmptySubsequences:false)
        let parts = fields.compactMap { UInt8($0) }
        guard fields.count == 4, parts.count == 4,
              parts.map(String.init).joined(separator:".") == address else { return nil }
        return parts
    }

    static func privateAddress(_ address:String) -> Bool {
        guard let o = ipv4(address) else { return false }
        return o[0] == 10 || (o[0] == 192 && o[1] == 168) || (o[0] == 172 && (16...31).contains(o[1]))
    }

    var valid: Bool { Self.privateAddress(address) && (1024...65535).contains(port) && Self.isKey(pin) }

    // A stale address from another Wi-Fi network must not be contacted over
    // a cellular or VPN route. Never enumerate hosts on the subnet.
    var onLocalInterface: Bool {
        guard valid else { return false }
        var original: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&original) == 0, let head = original else { return false }
        defer { freeifaddrs(head) }
        var current: UnsafeMutablePointer<ifaddrs>? = head
        let ip = inet_addr(address)
        while let link = current?.pointee {
            current = link.ifa_next
            guard let source = link.ifa_addr, let netmask = link.ifa_netmask,
                  source.pointee.sa_family == UInt8(AF_INET), String(cString:link.ifa_name).hasPrefix("en") else { continue }
            let local = UnsafeRawPointer(source).assumingMemoryBound(to:sockaddr_in.self).pointee.sin_addr.s_addr
            let mask = UnsafeRawPointer(netmask).assumingMemoryBound(to:sockaddr_in.self).pointee.sin_addr.s_addr
            if mask != 0 && (ip & mask) == (local & mask) { return true }
        }
        return false
    }

    init(address:String, port:Int, pin:String) {
        self.address = address
        self.port = port
        self.pin = pin
    }

    init?(record: [String:String]) {
        guard record["v"] == "1", let ip = record["ip"], let port = Int(record["port"] ?? ""),
              let pin = record["pin"] else { return nil }
        self.init(address:ip,port:port,pin:pin)
        if !valid { return nil }
    }

    static func hash(_ data: Data) -> String {
        SHA256.hash(data:data).map { String(format:"%02x",$0) }.joined()
    }
}

struct MacTrust: Codable, Equatable {
    var address: String
    var port: Int
    var pin: String
    var token: String

    var endpoint: MacEndpoint { MacEndpoint(address:address, port:port, pin:pin) }
    var valid: Bool { endpoint.valid && MacEndpoint.isKey(token) }
    var digest: String { MacEndpoint.hash(Data(token.utf8)) }
    var code: String {
        let hash = MacEndpoint.hash(Data("worldscan-v1:\(pin):\(digest)".utf8))
        return String(format:"%06u", (UInt32(hash.prefix(8), radix:16) ?? 0) % 1_000_000)
    }

    init(_ endpoint:MacEndpoint, token:String) {
        self.address = endpoint.address
        self.port = endpoint.port
        self.pin = endpoint.pin
        self.token = token
    }

    static func new(_ endpoint: MacEndpoint) -> MacTrust? {
        var bytes = [UInt8](repeating:0,count:32)
        let status = bytes.withUnsafeMutableBytes { buffer in
            SecRandomCopyBytes(kSecRandomDefault,buffer.count,buffer.baseAddress!)
        }
        guard status == errSecSuccess else { return nil }
        return MacTrust(endpoint, token:bytes.map { String(format:"%02x",$0) }.joined())
    }

    func moved(to next:MacEndpoint) -> MacTrust? {
        guard next.valid, next.pin == pin else { return nil }
        return MacTrust(next,token:token)
    }
}

// Library is private to this app. Only the paired USB installer may write
// the one-time handoff. Never add credentials to Documents, index or archives.
struct MacTrustStore {
    let library: URL
    init(library:URL = FileManager.default.urls(for:.libraryDirectory,in:.userDomainMask)[0]) {
        self.library = library
    }
    var handoff: URL { library.appendingPathComponent("WorldCapturePair.json") }
    var saved: URL { library.appendingPathComponent("Application Support/WorldCapture/receiver.json") }

    func read(_ url:URL) -> MacTrust? {
        guard let data = try? Data(contentsOf:url), data.count < 2048,
              let trust = try? JSONDecoder().decode(MacTrust.self,from:data), trust.valid else { return nil }
        return trust
    }
    func save(_ trust:MacTrust) throws {
        guard trust.valid else { throw CocoaError(.fileWriteInvalidFileName) }
        var dir = saved.deletingLastPathComponent()
        try FileManager.default.createDirectory(at:dir, withIntermediateDirectories:true)
        var options = URLResourceValues()
        options.isExcludedFromBackup = true
        try dir.setResourceValues(options)
        try JSONEncoder().encode(trust).write(to:saved,options:[.atomic,.completeFileProtection])
    }
    func takeUSB() -> MacTrust? {
        guard FileManager.default.fileExists(atPath:handoff.path), let trust = read(handoff) else { return nil }
        do {
            try save(trust)
            try FileManager.default.removeItem(at:handoff)
            return trust
        } catch { return nil }
    }
    func clear() {
        for file in [saved,handoff] { try? FileManager.default.removeItem(at:file) }
    }
}

final class MacDiscovery {
    private var browser: NWBrowser?
    private var monitor: NWPathMonitor?
    var onChange: (([MacEndpoint]) -> Void)?
    var onPermission: ((Bool) -> Void)?
    var onWiFi: ((Bool) -> Void)?

    func start() {
        guard browser == nil else { return }
        let parameters = NWParameters.tcp
        #if !targetEnvironment(simulator)
        parameters.requiredInterfaceType = .wifi
        #endif
        parameters.includePeerToPeer = false
        let scan = NWBrowser(for:.bonjourWithTXTRecord(type:"_worldscan._tcp",domain:"local."),using:parameters)
        browser = scan
        scan.browseResultsChangedHandler = { [weak self,weak scan] results, _ in
            guard let self, let scan, self.browser === scan else { return }
            var found: [String:MacEndpoint] = [:]
            for result in results {
                guard case .bonjour(let txt) = result.metadata, let endpoint = MacEndpoint(record:txt.dictionary),
                      endpoint.onLocalInterface else { continue }
                found[endpoint.pin] = endpoint
            }
            self.onChange?(found.values.sorted { $0.title < $1.title })
        }
        scan.stateUpdateHandler = { [weak self,weak scan] state in
            guard let self, let scan, self.browser === scan else { return }
            switch state {
            case .waiting(.dns(let code)), .failed(.dns(let code)):
                if code == -65570 { self.onPermission?(false) } // kDNSServiceErr_PolicyDenied
            case .ready: self.onPermission?(true)
            default: break
            }
        }
        scan.start(queue:.main)
        #if targetEnvironment(simulator)
        let paths = NWPathMonitor()
        #else
        let paths = NWPathMonitor(requiredInterfaceType:.wifi)
        #endif
        monitor = paths
        paths.pathUpdateHandler = { [weak self,weak paths] path in
            guard let self, let paths, self.monitor === paths else { return }
            self.onWiFi?(path.status == .satisfied)
        }
        paths.start(queue:.main)
    }

    func stop() {
        browser?.cancel()
        browser = nil
        monitor?.cancel()
        monitor = nil
    }
}
