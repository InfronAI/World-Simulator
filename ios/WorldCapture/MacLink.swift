import Foundation
import Combine
import UIKit

@MainActor
final class MacLink: ObservableObject {
    @Published private(set) var enabled = !UserDefaults.standard.bool(forKey:"wifiLinkOff")
    @Published private(set) var trusted: MacEndpoint?
    @Published private(set) var nearby: [MacEndpoint] = []
    @Published private(set) var connected = false
    @Published private(set) var permissionDenied = false
    @Published private(set) var onWiFi = true
    @Published private(set) var pending: MacEndpoint?
    @Published private(set) var code = ""
    @Published private(set) var approved = false
    @Published private(set) var transfer: MacReply.Request?
    @Published private(set) var progress: Double?
    @Published private(set) var sent: String?
    @Published private(set) var message = ""
    @Published private(set) var needsPairing = false
    @Published private(set) var outbound: String?
    @Published private(set) var plan: PatchPlan?
    @Published private(set) var suggestion: PatchPlan?
    @Published private(set) var starting: PatchSelection?
    @Published private(set) var patchError = ""

    @Published private(set) var canWalk = false
    @Published private(set) var walkReport: WalkState?
    private var watched: String?
    @Published private(set) var project: MacReply.Project?
    var walkReceiver:WalkReceiver? {
        guard connected,canWalk,let pin=trusted?.pin else { return nil }
        return WalkReceiver(pin:pin,project:project?.id)
    }
    func result(for scan:String) -> WalkState? { watched == scan ? walkReport : nil }

    private let store = MacTrustStore()
    private let discovery = MacDiscovery()
    private var target: MacTrust?
    private var client: MacClient?
    private var pairingDeadline = Date.distantPast
    private var loop: Task<Void,Never>?
    private var upload: Task<Void,Never>?
    private weak var recorder: Recorder?
    private var active = false
    private var generation = 0
    private var failures = 0
    private var failureKind = ""
    private var lastReport = ""
    private var reportedAt = Date.distantPast

    // A coarse reason for the USB troubleshooting panel. Never publish an
    // SSID, LAN address, pairing secret, other services or a camera image.
    private var diagnostic: String {
        if !enabled { return "disabled" }
        if !active { return "background" }
        if connected { return "connected" }
        if permissionDenied { return "permission" }
        if !onWiFi { return "noWifi" }
        if pending != nil { return "pairing" }
        if needsPairing { return "rejected" }
        guard let trusted else { return "unpaired" }
        if !trusted.onLocalInterface { return "subnet" }
        if failures > 0 { return failureKind }
        return "connecting"
    }

    private func report() {
        let reason = diagnostic
        let discovered = nearby.contains { $0.pin == trusted?.pin }
        let busy = recorder?.phase == .recording || recorder?.phase == .finishing
        let key = "\(reason)-\(discovered)-\(busy)"
        guard key != lastReport || Date().timeIntervalSince(reportedAt) > 30 else { return }
        let value:[String:Any] = ["state":reason, "found":discovered, "recording":busy,
                                 "updated":Int(Date().timeIntervalSince1970)]
        guard let payload = try? JSONSerialization.data(withJSONObject:value) else { return }
        do {
            try payload.write(to:ScanFiles.docs.appendingPathComponent("wifi-state.json"), options:.atomic)
            lastReport = key
            reportedAt = Date()
        } catch { /* diagnostics must not affect scanning */ }
    }

    var isSending: Bool { transfer != nil || outbound != nil || starting != nil }
    var title: String {
        if !enabled { return "Wi-Fi Connection closed" }
        if transfer != nil { return progress == nil ? "Packing scan" : "Sending to Mac" }
        if connected { return "Passed Wi-Fi Connect Mac" }
        if permissionDenied { return "Local network privileges required" }
        if !onWiFi { return "Please connect Wi-Fi" }
        if pending != nil { return "Waiting for confirmation match" }
        if needsPairing { return "Re pairing, please Mac" }
        if diagnostic == "subnet" { return "Searching Mac New Address" }
        if trusted != nil { return "Connecting pairs Mac" }
        return nearby.isEmpty ? "Looking for the same Wi-Fi of Mac" : "I found a nearby location Mac, Click this pair"
    }

    var subtitle: String {
        if let progress { return "Sent \(Int(progress*100))% · Keep App in the foreground" }
        if transfer != nil { return "Keep App in the foreground" }
        if connected, let trusted { return trusted.title + " · " + trusted.location }
        if permissionDenied { return "Allow in settings“World Capture”Use local network" }
        if !enabled { return "Click this to open and still can pass USB Import" }
        if !onWiFi { return "Please turn the phone and Mac Access to the same local area network" }
        if pending != nil { return "in Mac Workstation Matching" }
        if let trusted { return trusted.title + " · " + trusted.location }
        return "Open it, please Mac Workstation, click here to see the connection details"
    }

    init() {
        discovery.onChange = { [weak self] list in
            guard let self else { return }
            self.nearby = list
            if let current = self.target, let peer = list.first(where:{ $0.pin == current.pin }),
               let moved = current.moved(to:peer), current != moved, self.pending == nil, !self.isSending {
                self.select(moved)
            }
        }
        discovery.onWiFi = { [weak self] online in
            self?.onWiFi = online
            if !online {
                self?.connected = false
                self?.starting = nil
                self?.suggestion = nil
            }
        }
        discovery.onPermission = { [weak self] allowed in self?.permissionDenied = !allowed }
    }

    func activate(_ recorder:Recorder) {
        self.recorder = recorder
        recorder.handleFrame = { [weak self] packet, completion in
            guard let self, self.connected, self.enabled, self.active, let client=self.client,
                  let recorder=self.recorder, !recorder.walking || recorder.receiver?.pin == client.trust.pin else {
                completion(nil);return
            }
            let tick=self.generation
            Task { @MainActor [weak self] in
                let reply = try? await client.live(packet)
                completion(self?.generation == tick ? reply : nil)
            }
        }
        active = true
        guard enabled, loop == nil else { report(); return }
        permissionDenied = false
        if let saved = store.takeUSB() ?? store.read(store.saved) { select(saved) }
        discovery.start()
        report()
        loop = Task { [weak self] in
            while !Task.isCancelled {
                await self?.pulse()
                try? await Task.sleep(for:.seconds(2))
            }
        }
    }

    func suspend() {
        active = false
        loop?.cancel()
        loop = nil
        discovery.stop()
        nearby = []
        stopClient()
        cancelPair()
        report()
    }

    func setEnabled(_ value:Bool) {
        enabled = value
        UserDefaults.standard.set(!value,forKey:"wifiLinkOff")
        if !value { suspend() }
        else if let recorder { activate(recorder) }
    }

    func retry() {
        guard !isSending, let recorder else { return }
        suspend()
        activate(recorder)
    }

    private func stopClient() {
        generation += 1
        canWalk = false
        project = nil
        plan = nil
        suggestion = nil
        starting = nil
        patchError = ""
        upload?.cancel()
        upload = nil
        if transfer != nil && recorder?.phase != .recording { UIApplication.shared.isIdleTimerDisabled = false }
        transfer = nil
        outbound = nil
        progress = nil
        client?.invalidate()
        client = nil
        connected = false
        failures = 0
        failureKind = ""
    }

    private func select(_ trust:MacTrust) {
        stopClient()
        target = trust
        trusted = trust.endpoint
        client = MacClient(trust)
        needsPairing = false
        message = ""
        sent = nil
    }

    func forget() {
        guard !isSending else { return }
        stopClient()
        store.clear()
        target = nil
        trusted = nil
        needsPairing = false
        message = ""
        sent = nil
        cancelPair()
    }

    func pair(_ endpoint:MacEndpoint) {
        guard enabled, !isSending, active, endpoint.onLocalInterface, let candidate = MacTrust.new(endpoint) else { return }
        stopClient()
        pending = endpoint
        client = MacClient(candidate)
        code = candidate.code
        pairingDeadline = Date().addingTimeInterval(90)
        approved = false
        message = ""
    }
    func confirmPair() {
        guard approved, let client, pending == client.trust.endpoint, Date() < pairingDeadline else { return }
        do {
            try store.save(client.trust)
            pending = nil
            approved = false
            code = ""
            select(client.trust)
        } catch { message = "Unable to save pairs, check available space." }
    }
    func cancelPair() {
        guard pending != nil else { return }
        pending = nil
        code = ""
        approved = false
        stopClient()
        if active, let target { select(target) }
    }

    // When multicast is blocked, a known receiver can still be reached by
    // its current IP. This never changes the pinned identity.
    func changeAddress(_ location:String) {
        guard !isSending, let target else { return }
        let fields = location.trimmingCharacters(in:.whitespacesAndNewlines).split(separator:":",omittingEmptySubsequences:false)
        guard fields.count == 1 || fields.count == 2,
              let port = fields.count == 2 ? Int(fields[1]) : target.port else { message = "Enter Mac LAN of the LAN IP and port."; return }
        let peer = MacEndpoint(address:String(fields[0]),port:port,pin:target.pin)
        guard peer.onLocalInterface, let moved = target.moved(to:peer) else { message = "Please check the address. Two devices need to be in the same local area network."; return }
        cancelPair()
        select(moved)
    }

    func send(_ item:ScanSummary) {
        guard connected, !isSending, item.count >= 10 else { return }
        sent = nil
        message = ""
        outbound = item.id
    }

    func requestPatch(_ selection:PatchSelection) {
        guard connected, active, !isSending, plan == nil, let suggestion, suggestion.valid,
              selection.id == suggestion.id, !selection.frames.isEmpty,
              selection.frames == suggestion.tasks.map(\.frame).filter(selection.frames.contains),
              recorder?.phase == .ready else { return }
        patchError = ""
        starting = selection
    }

    private func pulse() async {
        guard active, enabled, let recorder else { return }
        defer { if !Task.isCancelled { report() } }
        if !isSending, let wired = store.takeUSB() {
            cancelPair()
            select(wired)
        }
        if pending != nil && Date() >= pairingDeadline {
            cancelPair()
            message = "The pair is timed out. Please re-select Mac."
        }
        guard onWiFi, let client, !needsPairing || pending != nil else { return }
        let tick = generation
        do {
            if pending != nil {
                let ok = try await client.pair()
                guard tick == generation else { return }
                approved = ok
                message = ""
                return
            }
            let busy = recorder.phase != .ready && recorder.phase != .saved
            let records = Array(recorder.history.prefix(160))
            var summaries = records
            if let outbound, !summaries.contains(where:{$0.id == outbound}),
               let requested = recorder.history.first(where:{$0.id == outbound}) {
                summaries = [requested] + records.prefix(159)
            }
            let selection = starting
            // Bind the explicit upload to the Mac selected when the scan
            // started. Never convert an expired patch into an unrelated room.
            let walk = recorder.receiver?.pin == client.trust.pin ? recorder.walkOrder : nil
            if watched != walk?.scan {
                watched = walk?.scan
                walkReport = nil
            }
            let submit = canWalk && !busy && walkReport == nil && transfer == nil &&
                outbound == nil && walk?.scan != sent && recorder.history.first?.id == walk?.scan
            let info = MacSync(busy:busy,lidar:recorder.lidar,scans:summaries.map(WiFiRecord.init),
                               anchorFrame:suggestion?.anchor?.frame, previewID:suggestion?.id, startPatch:selection,
                               accepted:plan?.id, finished:recorder.finishedPlan?.plan == plan?.id ? recorder.finishedPlan?.run : nil,
                               walk:submit ? walk : nil, watchScan:walk?.scan,projectSeen:project?.id)
            let response = try await client.sync(info)
            guard tick == generation, response.ok == true else { return }
            canWalk = response.canWalk == true
            if project != response.project { project=response.project }
            if let walk, let result = response.walkState, walk.scan == recorder.walkOrder?.scan {
                walkReport = result
            }
            let next = response.plan?.valid == true ? response.plan : nil
            recorder.reconcilePlan(next?.id)
            if plan != next { plan=next }
            let preview = response.preview(reusing:suggestion)
            if suggestion != preview { suggestion = preview }
            if let requested=starting, selection == nil, requested.id != preview?.id {
                starting = nil
                patchError = "Task changed. Check position and try again."
            }
            // Only the tap that initiated this particular heartbeat can open
            // the camera. An unsolicited or stale reply is just a preview.
            if let selection, starting == selection {
                starting = nil
                if selection.matches(next), recorder.phase == .ready, active, onWiFi,
                   UIApplication.shared.applicationState == .active, !isSending, response.request == nil {
                    patchError = ""
                    recorder.start(live:selection.live,plan:next,walk:selection.walk,
                                   receiver:selection.walk ? walkReceiver : nil)
                    return
                }
                patchError = "Task changed. Check position and try again."
            }
            failures = 0
            if !connected {
                connected = true
                message = ""
                // Commit address changes only after the pinned TLS exchange.
                if store.read(store.saved) != client.trust { try? store.save(client.trust) }
            }
            permissionDenied = false
            guard !busy, transfer == nil else { return }
            var order = response.request
            if let id = outbound, order == nil {
                order = try await client.send(id).request
                guard tick == generation else { return }
            }
            outbound = nil
            if let order {
                guard UUID(uuidString:order.id) != nil,
                      let item = summaries.first(where:{ $0.id == order.scan && $0.count >= 10 }) else {
                    await client.fail(order)
                    return
                }
                startUpload(item, order, client, generation:tick)
            } else if let photo=response.photo, UUID(uuidString:photo.id) != nil, UUID(uuidString:photo.scan) != nil {
                let item=summaries.first { $0.id == photo.scan }
                let packet=await Task.detached(priority:.utility) { FramePhoto.read(photo,item) }.value
                guard tick == generation, !Task.isCancelled, transfer == nil,
                      recorder.phase == .ready || recorder.phase == .saved else { return }
                try await client.photo(packet)
            }
        } catch {
            guard tick == generation, !Task.isCancelled else { return }
            if starting != nil {
                starting = nil
                patchError = "Could not confirm the rescaning. Please check Mac Retry after connecting."
            }
            if pending != nil {
                message = (error as? MacClientError) == .busy ? "Mac Processing another pair." : "Could not close temporary folder s Mac Workstation activated."
                return
            }
            if (error as? MacClientError) == .busy {
                outbound = nil
                message = "Please be here first Mac Handle existing transmissions."
            } else if (error as? MacClientError) == .unpaired {
                connected = false
                needsPairing = true
                outbound = nil
                message = "Mac Unidentified. Re pairing please."
            } else {
                failures += 1
                switch (error as? URLError)?.code {
                case .notConnectedToInternet: failureKind = "network"
                case .timedOut: failureKind = "timeout"
                case .cannotConnectToHost, .networkConnectionLost: failureKind = "unreachable"
                case .serverCertificateUntrusted, .secureConnectionFailed, .userCancelledAuthentication:
                    failureKind = "certificate"
                default: failureKind = "unavailable"
                }
                if failures >= 2 {
                    connected = false
                    outbound = nil
                    message = "Please confirm Mac The desk is open. Two devices are in the same room Wi-Fi."
                }
            }
        }
    }

    private func startUpload(_ item:ScanSummary, _ order:MacReply.Request, _ client:MacClient, generation tick:Int) {
        transfer = order
        message = ""
        sent = nil
        UIApplication.shared.isIdleTimerDisabled = true
        upload = Task { [weak self] in
            defer {
                if let self, self.generation == tick {
                    self.transfer = nil
                    self.upload = nil
                    self.progress = nil
                    if self.recorder?.phase != .recording { UIApplication.shared.isIdleTimerDisabled = false }
                }
            }
            do {
                let file = try await Self.pack(item)
                defer { try? FileManager.default.removeItem(at:file) }
                try Task.checkCancellation()
                guard let self, self.generation == tick else { return }
                self.progress = 0
                try await client.upload(file,order:order) { [weak self] fraction in
                    Task { @MainActor in
                        guard self?.generation == tick, self?.transfer == order else { return }
                        self?.progress = fraction
                    }
                }
                guard self.generation == tick else { return }
                self.sent = item.id
                self.message = "Sent to Mac, Please see at the desk."
            } catch {
                guard let self, self.generation == tick else { return }
                self.message = "Uncompleted transmission. Please hold App On the foreground and try again."
                await client.fail(order)
            }
        }
    }

    nonisolated static func pack(_ item:ScanSummary) async throws -> URL {
        try await withCheckedThrowingContinuation { continuation in
            ScanFiles.writer.async {
                continuation.resume(with:Result { try ScanFiles.archive(item) })
            }
        }
    }
}
