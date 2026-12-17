import ARKit
import AVFoundation
import UIKit
import Combine

final class Recorder: NSObject, ObservableObject, ARSessionDelegate {
    enum Phase { case ready, requesting, recording, finishing, saved }
    @Published var phase = Phase.ready
    @Published var notice = ""
    @Published private(set) var instruction = GuideInstruction()
    @Published private(set) var dot: CGPoint?
    @Published private(set) var patch: PatchGuide?
    @Published private(set) var walking = false
    private(set) var walkPlan: PatchPlan?
    @Published private(set) var seenAreas = Set<Int>()
    private var walkTracker: WalkPatchTracker?
    private(set) var receiver: WalkReceiver?
    private(set) var walkOrder: WalkOrder?
    @Published var useStations = true {
        didSet { patch?.useStations=useStations }
    }
    @Published private(set) var patchArea: PatchProjection?
    @Published private(set) var patchConfirmation: String?
    private var confirmedUntil = 0.0
    @Published private(set) var coverageMap = CoverageMap()
    @Published private(set) var transmitting = false
    @Published private(set) var liveStatus = ""
    @Published private(set) var liveHint = ""
    private(set) var finishedPlan: (plan:String, run:String)?
    private var field = SurfaceCoverage()
    private var lastLive = -10.0
    private var sendingFrame = false
    var handleFrame: ((LiveFrame, @escaping (MacReply?)->Void) -> Void)?
    @Published var reviewing = false {
        didSet { if reviewing { feedback.stopVoice(); coverageMap=CoverageMap() } }
    }
    @Published var voiceEnabled = UserDefaults.standard.bool(forKey: "voiceGuide") {
        didSet {
            UserDefaults.standard.set(voiceEnabled, forKey: "voiceGuide")
            if !voiceEnabled { feedback.stopVoice() }
        }
    }
    @Published var frames = 0
    @Published var hasFloor = false
    @Published var distance: Float = 0
    @Published var history = ScanFiles.list()
    @Published var showSettings = false
    let available = ARWorldTrackingConfiguration.isSupported
    let lidar = ARWorldTrackingConfiguration.supportsFrameSemantics(.sceneDepth)
    let session = ARSession()
    private var scan: Scan?
    weak var preview: ARSCNView?
    private var guide = CaptureGuide()
    private let feedback = GuideFeedback()
    private var lastPose: simd_float4x4?
    private var lastExposure: GuideFrame?
    private var lastUpdate: TimeInterval = 0
    private var writing = false
    private var finishing = false
    private var pendingMessage = ""
    private var surfaces: [Surface] = []

    override init() {
        super.init()
        session.delegateQueue = .main
        session.delegate = self
        ScanFiles.deviceInfo()
    }

    func start(live:Bool = false, plan:PatchPlan? = nil, walk:Bool = false, receiver:WalkReceiver? = nil) {
        guard available, phase == .ready else { return }
        if let plan, !plan.valid { notice = "Task expired. Please re-select"; return }
        walking = walk
        walkPlan = walk ? plan : nil
        self.receiver = walk ? receiver : nil
        walkOrder = nil
        patch = walk ? nil : plan.map(PatchGuide.init)
        seenAreas.removeAll()
        walkTracker = live && receiver != nil ? walkPlan.map(WalkPatchTracker.init) : nil
        useStations=true
        patchArea = nil
        patchConfirmation = nil
        confirmedUntil = 0
        finishedPlan = nil
        transmitting = walk ? live && plan != nil && receiver != nil : live || patch != nil
        liveStatus = transmitting ? "Connect Mac Preview" : ""
        liveHint = ""
        coverageMap = CoverageMap()
        field = SurfaceCoverage()
        lastExposure = nil
        lastLive = -10
        sendingFrame = false
        phase = .requesting
        notice = ""
        showSettings = false
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized: begin()
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video) { [weak self] allowed in
                DispatchQueue.main.async {
                    if allowed { self?.begin() } else { self?.denied() }
                }
            }
        default: denied()
        }
    }

    private func denied() {
        phase = .ready
        notice = "You need camera access to start recording. Please allow access to cameras in settings."
        showSettings = true
    }

    private func begin() {
        var run = Scan(lidar: lidar)
        if walking { run.captureMode = "walk" }
        do { try ScanFiles.prepare(run) }
        catch { phase = .ready; notice = "Could not close temporary folder s."; return }
        scan = run
        frames = 0
        hasFloor = false
        distance = 0
        lastUpdate = 0
        guide = CaptureGuide()
        instruction = GuideInstruction()
        feedback.reset()
        reviewing = false
        dot = nil
        lastPose = nil
        surfaces = []
        pendingMessage = ""
        finishing = false
        phase = .recording
        let config = ARWorldTrackingConfiguration()
        config.worldAlignment = .gravity
        config.planeDetection = [.horizontal, .vertical]
        if lidar { config.frameSemantics.insert(.sceneDepth) }
        UIApplication.shared.isIdleTimerDisabled = true
        session.run(config, options: [.removeExistingAnchors, .resetTracking])
    }

    // Use exactly the camera pose that supplied the hint, and the actual
    // interface orientation (including rotation lock) and viewport crop.
    private func project(_ target: SIMD3<Float>?, frame: GuideFrame, camera: ARCamera) -> CGPoint? {
        guard let target, let preview, let scene = preview.window?.windowScene,
              preview.bounds.width > 0, preview.bounds.height > 0 else { return nil }
        if simd_dot(frame.forward, target - frame.position) < 0.1 {
            let delta = CaptureGuide.wrapped(frame.looking(at: target).bearing - frame.bearing)
            return CGPoint(x: delta < 0 ? -0.5 : 1.5, y: 0.5)
        }
        let pixel = camera.projectPoint(target, orientation: scene.effectiveGeometry.interfaceOrientation,
                                        viewportSize: preview.bounds.size)
        guard pixel.x.isFinite, pixel.y.isFinite else { return nil }
        return CGPoint(x: pixel.x / preview.bounds.width, y: pixel.y / preview.bounds.height)
    }

    func session(_ session: ARSession, didUpdate frame: ARFrame) {
        guard phase == .recording, !reviewing, let run = scan, frame.timestamp - lastUpdate >= 0.095 else { return }
        lastUpdate = frame.timestamp
        let planes = frame.anchors.compactMap { $0 as? ARPlaneAnchor }
        if !hasFloor && planes.contains(where: { $0.classification == .floor }) { hasFloor = true }
        var display: CGAffineTransform?
        if let preview, let scene = preview.window?.windowScene,
           preview.bounds.width>0, preview.bounds.height>0 {
            display = frame.displayTransform(for:scene.effectiveGeometry.interfaceOrientation,viewportSize:preview.bounds.size)
        }
        let (sample,projection) = GuideSensors.sample(frame,hasFloor:hasFloor,patch:patch,display:display)
        var reading = sample
        let scale = min(1, Float(ScanFiles.maxWidth) / Float(frame.camera.imageResolution.width))
        reading.measureMotion(since: lastExposure, exposure: frame.camera.exposureDuration,
                              focalPixels: frame.camera.intrinsics[0][0] * scale)
        let observation = reading
        lastExposure = observation
        if patchConfirmation != nil && frame.timestamp >= confirmedUntil { patchConfirmation = nil }
        if let patch, patch.alignment != nil, patch.validAlignment(observation.time) == nil {
            self.patch?.alignment = nil
            liveStatus = "Waiting Mac Reposition"
        }
        let normal = guide.inspect(observation, patch:patch != nil,
                                   patchKeyframe:!walking && patch?.needsKeyframe(observation) == true, walk:walking)
        let decision = patch?.coach(observation,normal) ?? normal
        if patch != nil {
            patchArea = decision.framing != nil ? projection : nil
        }
        if decision.interrupted {
            finish("Followed a jump. Previous images are kept.It’s recommended that another scan be conducted.")
            return
        }
        let samples=GuideSensors.surfaces(frame,planes:planes,view:observation)
        if let samples, let display, let size=preview?.bounds.size, size.height>0 {
            var map=field.render(samples,display:display,aspect:size.width/size.height)
            map.gaps=walkTracker?.projections(observation,display:display)?.filter { !samples.occludes($0) }
            coverageMap=map
        } else { coverageMap=CoverageMap() }
        instruction = decision
        dot = project(decision.target, frame: observation, camera: frame.camera)
        if walking {
            feedback.walk(decision,at:observation.time,voice:voiceEnabled)
        } else {
            feedback.update(decision, at: frame.timestamp, voice: voiceEnabled, patchIndex: patch?.index, patchDone:patch?.done == true)
        }
        guard decision.save, !writing else { return }
        let pose = frame.camera.transform
        let step = lastPose.map { simd_distance(pose.columns.3, $0.columns.3) } ?? 0
        surfaces = planes.map(Surface.init)
        let path = ScanFiles.directory(run)
        let count = frames
        let increment = step
        writing = true
        ScanFiles.writer.async { [weak self] in
            let result = Result { try ScanFiles.save(frame: frame, to: path, index: count) }
            DispatchQueue.main.async {
                guard let self else { return }
                self.writing = false
                switch result {
                case .success(let record):
                    self.scan?.frames.append(record)
                    self.lastPose = pose
                    self.guide.didSave(observation)
                    if let samples { self.field.saved(samples) }
                    self.instruction.coverage = self.guide.coverage
                    self.frames += 1
                    let previous = self.patch?.index
                    self.patch?.saved(observation)
                    if self.walkTracker != nil {
                        self.walkTracker?.saved(observation)
                        self.updateSeenAreas()
                    }
                    if let previous, let next = self.patch, next.index != previous {
                        self.useStations=true
                        self.patchArea = nil
                        self.dot = nil
                        self.instruction.framing = nil
                        self.instruction.goal = nil
                        self.confirmedUntil = observation.time+2.1
                        self.patchConfirmation = next.done ? "We’re done \(next.index) locations" : "No. \(previous+1) I’ve got a picture. I’m ready for the next one"
                    }
                    if self.transmitting {
                        self.stream(record,run:run,at:observation.time)
                    }
                    self.distance += increment
                case .failure:
                    self.finish("Failed to write to image. Check the remaining space on your cell phone.")
                }
                if self.phase == .finishing { self.commit() }
                else if self.frames >= ScanFiles.maxFrames { self.finish("We’ve reached this time 360 Frames saved automatically.") }
            }
        }
    }

    private func stream(_ record:CaptureFrame, run:Scan, at time:TimeInterval) {
        guard time-lastLive >= 0.62, !sendingFrame, handleFrame != nil else { return }
        lastLive=time
        sendingFrame=true
        let id=run.id, count=frames, path=ScanFiles.directory(run), ticket=walkPlan?.id ?? patch?.plan.id
        let heights=guide.coverage.heights ?? HeightCoverage()
        DispatchQueue.global(qos:.utility).async { [weak self] in
            let packet = LiveFrame.make(id:id,index:count,plan:ticket,root:path,frame:record,heights:heights)
            DispatchQueue.main.async {
                guard let self, self.scan?.id==id else { return }
                guard self.transmitting, let packet, let send=self.handleFrame, self.phase == .recording else { self.sendingFrame=false;return }
                send(packet) { [weak self] reply in
                    guard let self, self.scan?.id==id, self.transmitting else { return }
                    self.sendingFrame=false
                    if let value=reply?.alignment, let estimate=AlignmentEstimate(value,time:time) {
                        if self.walking {
                            self.walkTracker?.located(estimate)
                            self.updateSeenAreas()
                        } else { self.patch?.alignment=estimate }
                    }
                    if self.walking { return }
                    self.liveHint = ""
                    if let samples=reply?.samples {
                        let matched = self.patch?.validAlignment(time) != nil
                        self.liveStatus = "Mac · "+String(samples)+" points" + (matched ? " · Located" : "")
                        if self.patch == nil, let hint=reply?.hint {
                            self.liveHint=String(hint.prefix(28))
                        }
                    } else { self.liveStatus="Preview aborted · This is still recording" }
                }
            }
        }
    }

    private func updateSeenAreas() {
        guard let seen=walkTracker?.seen, seen != seenAreas else { return }
        seenAreas=seen
    }

    func acknowledgePlan(_ id:String) {
        if finishedPlan?.plan == id { finishedPlan = nil }
    }

    func reconcilePlan(_ id:String?) {
        // Pin the local reference photos even if the Mac cancels or
        // expires the ticket. No live previews or automatic upload follow.
        if let walkPlan, walkPlan.id != id, phase == .recording || phase == .requesting || phase == .finishing {
            transmitting=false
            walkTracker=nil
            coverageMap.gaps=nil
            receiver=nil
        }
        guard let patch, patch.plan.id != id else { return }
        if phase == .recording || phase == .requesting {
            self.patch=nil
            patchArea=nil
            patchConfirmation=nil
            dot=nil
            transmitting=false
            liveHint=""
            liveStatus="Retrieval is over · Only on this one"
        }
        acknowledgePlan(patch.plan.id)
    }

    func finish(_ reason: String = "") {
        guard phase == .recording else { return }
        phase = .finishing
        reviewing = false
        feedback.reset()
        session.pause()
        UIApplication.shared.isIdleTimerDisabled = false
        pendingMessage = reason
        if !writing { commit() }
    }

    private func commit() {
        guard !finishing, var value = scan else { return }
        guard !value.frames.isEmpty else {
            notice = pendingMessage.isEmpty ? "No valid footage recorded for this time. Please retry after the lighting is on." : pendingMessage
            scan = nil
            phase = .ready
            return
        }
        finishing = true
        value.planes = surfaces
        value.pathLength = distance
        value.guidance = guide.coverage
        let record = value
        ScanFiles.writer.async { [weak self] in
            let result = Result { try ScanFiles.commit(record) }
            DispatchQueue.main.async {
                guard let self else { return }
                self.finishing = false
                switch result {
                case .success:
                    if !self.walking, let plan=self.patch?.plan, record.frames.count >= 10 {
                        self.finishedPlan=(plan.id,record.id)
                    }
                    if self.walking, self.receiver != nil, record.guidance?.canBuildWalk == true,
                       self.walkPlan?.valid != false,
                       self.pendingMessage.isEmpty || record.frames.count >= ScanFiles.maxFrames {
                        self.walkOrder = WalkOrder(scan:record.id,plan:self.walkPlan?.id,project:self.receiver?.project)
                    }
                    self.history = ScanFiles.list()
                    self.notice = self.pendingMessage
                    self.scan = nil
                    self.phase = .saved
                case .failure:
                    self.notice = "Failed to save list, free space and try again."
                }
            }
        }
    }

    func retrySave() {
        notice = ""
        commit()
    }

    func sessionWasInterrupted(_ session: ARSession) { finish("Scan’s down. Recording stopped.") }
    func session(_ session: ARSession, didFailWithError error: Error) { finish(error.localizedDescription) }
}
