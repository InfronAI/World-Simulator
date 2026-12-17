import Foundation
import simd

// Intrinsics normalised to the photo that is written to disk. The AR view
// may be cropped and rotated relative to this sensor rectangle.
struct GuideLens {
    let right, up: SIMD3<Float>
    let k: SIMD4<Float>

    func project(_ delta: SIMD3<Float>, forward: SIMD3<Float>) -> SIMD2<Float>? {
        let z = simd_dot(delta, forward)
        guard z > 0.10 else { return nil }
        let x = k.z + k.x * simd_dot(delta, right) / z
        let y = k.w - k.y * simd_dot(delta, up) / z
        return SIMD2(x,y)
    }

    func contains(_ delta: SIMD3<Float>, forward: SIMD3<Float>, margin: Float) -> Bool {
        guard let p = project(delta,forward:forward) else { return false }
        return min(p.x, 1-p.x, p.y, 1-p.y) >= margin
    }
}

// All distances are metres. Bearing increases to the right from world -Z.
// Keeping this independent of ARKit lets a test replay the same camera movement.
struct GuideFrame {
    enum Tracking { case initializing, normal, fast, weak, lost }

    var time: Double
    var position: SIMD3<Float>
    var forward: SIMD3<Float>
    var tracking: Tracking = .normal
    var features: Int = 0
    var light: ImageSignal = .good
    var focus: SIMD3<Float>?
    var floor = false
    var depth = false
    var lens: GuideLens?
    var patchLight: ImageSignal?
    var motionPixels: Float?

    // Approximate angular smear in the saved image. Never drop a moving
    // view on this estimate. Take one more exposure when the phone settles.
    mutating func measureMotion(since previous: GuideFrame?, exposure: Double, focalPixels: Float) {
        guard let previous, tracking == .normal, previous.tracking == .normal,
              exposure > 0, exposure.isFinite, focalPixels > 0, focalPixels.isFinite,
              time > previous.time, time - previous.time < 0.3 else { return }
        let turn = simd_length(forward - previous.forward)
        motionPixels = turn * focalPixels * Float(exposure / (time - previous.time))
    }

    var bearing: Float { atan2(forward.x, -forward.z) * 180 / .pi }
    var pitch: Float { atan2(forward.y, hypot(forward.x, forward.z)) * 180 / .pi }
    var horizontal: SIMD2<Float> { SIMD2(position.x, position.z) }

    static func direction(_ bearing: Float, _ pitch: Float) -> SIMD3<Float> {
        let y = bearing * .pi / 180
        let p = pitch * .pi / 180
        return SIMD3(sin(y) * cos(p), sin(p), -cos(y) * cos(p))
    }

    func looking(at point: SIMD3<Float>) -> GuideFrame {
        var target = self
        let delta = point - position
        if simd_length_squared(delta) > 0.001 { target.forward = simd_normalize(delta) }
        return target
    }
}

enum ImageSignal: Equatable { case good, dark, washedOut, plain }

enum GuideStage: Int, CaseIterable {
    case origin, parallax, sweep, gaps, ready

    var name: String {
        switch self {
        case .origin: "Choose a start"
        case .parallax: "Move sideways"
        case .sweep: "Pan across the room"
        case .gaps: "Fill gaps"
        case .ready: "Ready"
        }
    }
}

enum GuideCue: String, Equatable {
    case initializing, trackingLost, slow, dark, glare, texture, tooClose, tiltDown, tiltUp
    case aim, keepTarget, moveSide, sweepLeft, sweepRight, fillLeft, fillRight
    case downPass, levelPass, upperPass, sidePass, moreViews, align, ready, patchStart, patchHold
    case patchFit, patchPosition, patchGlare, patchDark

    var title: String {
        switch self {
        case .initializing: "Aim at a corner and the floor"
        case .trackingLost: "Return to a previous view"
        case .slow: "Slow down and hold steady"
        case .dark: "Add light"
        case .glare: "Avoid glare"
        case .texture: "Find a detailed surface"
        case .tooClose: "Step back"
        case .tiltDown: "Tilt down slightly"
        case .tiltUp: "Tilt up slightly"
        case .aim: "Hold this angle"
        case .keepTarget: "Aim at the dot"
        case .moveSide: "Move half a step sideways"
        case .sweepLeft: "Pan slowly left"
        case .sweepRight: "Pan slowly right"
        case .fillLeft: "Turn left"
        case .fillRight: "Turn right"
        case .downPass: "Capture the floor and furniture legs"
        case .levelPass: "Frame the furniture"
        case .upperPass: "Include the ceiling edge"
        case .patchStart: "Hold still at the start"
        case .patchHold: "Hold the second view"
        case .patchGlare: "Reduce glare"
        case .patchDark: "Add light near the target"
        case .patchFit: "Include the gap and its edges"
        case .patchPosition: "Move to include the edges"
        case .sidePass: "Keep the angle and sidestep"
        case .moreViews: "Add another view"
        case .align: "Keep moving"
        case .ready: "Enough views captured"
        }
    }

    var detail: String {
        switch self {
        case .initializing: "Move gently while tracking starts"
        case .trackingLost: "Aim at a distinct corner until tracking resumes"
        case .slow: "Capture resumes when the phone is stable"
        case .dark: "Illuminate the floor and furniture"
        case .glare: "Turn away from windows and keep a corner in view"
        case .texture: "Frame a door or shelf instead of a blank wall"
        case .tooClose: "Include the object and its surroundings"
        case .tiltDown: "Include furniture and some floor"
        case .tiltUp: "Keep the floor visible below the furniture"
        case .aim: "Center the dot for automatic capture"
        case .keepTarget: "Keep the same object or corner in view"
        case .moveSide: "Keep aiming at the same spot and step into clear space"
        case .sweepLeft, .sweepRight: "Walk slowly and overlap half of the last view"
        case .fillLeft, .fillRight: "Follow the arrow and watch your step"
        case .downPass: "Keep the floor and furniture legs visible"
        case .levelPass: "Level the camera and include a door or furniture"
        case .upperPass: "Show the ceiling edge above a door or cabinet"
        case .patchStart: "Center the dot and wait for the first frame before moving"
        case .patchHold: "The guide advances after the second view is saved"
        case .patchGlare: "Change the angle slightly and keep the edges visible"
        case .patchDark: "Illuminate the area around the marker"
        case .patchFit: "Follow the dot and keep the edges clear"
        case .patchPosition: "Watch your step and find the fixed landmark in the photo"
        case .sidePass: "Check your footing and move 20 cm into clear space"
        case .moreViews: "Keep facing this direction and take a side view"
        case .align: "Walk a few steps instead of turning in place"
        case .ready: "Return near the start for another view or tap Done"
        }
    }

    var symbol: String {
        switch self {
        case .initializing, .aim, .keepTarget, .patchStart, .patchHold, .patchFit: "viewfinder"
        case .trackingLost: "arrow.counterclockwise"
        case .slow: "hand.raised.fill"
        case .dark, .patchDark: "lightbulb.fill"
        case .glare, .patchGlare: "sun.max.fill"
        case .texture: "square.dashed"
        case .tooClose: "arrow.up.left.and.arrow.down.right"
        case .tiltDown, .downPass: "arrow.down"
        case .tiltUp, .levelPass, .upperPass: "arrow.up"
        case .moveSide, .moreViews, .sidePass: "arrow.left.and.right"
        case .sweepLeft, .fillLeft: "arrow.left"
        case .sweepRight, .fillRight: "arrow.right"
        case .align, .patchPosition: "figure.walk"
        case .ready: "checkmark"
        }
    }

    var caution: Bool {
        switch self {
        case .trackingLost, .slow, .dark, .glare, .texture, .tooClose, .patchGlare, .patchDark: true
        default: false
        }
    }
}

// Group neighbouring headings so successive frames of one wall cannot
// satisfy all the upper or lower checks. Each mask has four 90° sectors.
struct HeightCoverage: Equatable, Codable {
    var lower = 0
    var upper = 0
    static let goal = 3

    static func side(_ direction: Int) -> Int { 1 << (((direction + 1) / 3) % 4) }
    static func filledDirections(_ mask: Int) -> Int {
        (0..<GuideCoverage.directions).reduce(0) { result, i in
            mask & side(i) == 0 ? result : result | (1 << i)
        }
    }
    var lowerCount: Int { lower.nonzeroBitCount }
    var upperCount: Int { upper.nonzeroBitCount }
    var enough: Bool { lowerCount >= Self.goal && upperCount >= Self.goal }
}

// Each of the 12 compass segments represents a camera direction, not a claim
// that all surfaces in that part of the room have been reconstructed.
struct GuideCoverage: Equatable, Codable {
    var seen: Int = 0
    var multiple: Int = 0
    var low: Int = 0
    var level: Int = 0
    var span: Float = 0
    var lateral: Float = 0
    var travel: Float = 0
    var frames: Int = 0
    // Older summaries have no height-pair evidence. Keep their original
    // progress visible and start collecting this only on new captures.
    var heights: HeightCoverage?

    // The importer needs distinct camera positions, regardless of direction.
    // A 25 cm span guarantees at least 17 cm along one horizontal axis.
    var canBuildWalk: Bool { frames >= 10 && span >= 0.25 }
    var walkReady: Bool { frames >= 24 && span >= 0.6 }

    static let directions = 12
    static let step: Float = 360 / Float(directions)
    var count: Int { seen.nonzeroBitCount }
    var pairs: Int { multiple.nonzeroBitCount }
    var lowCount: Int { low.nonzeroBitCount }
    var levelCount: Int { level.nonzeroBitCount }
    var varied: Bool { lateral >= 0.32 && frames >= 4 }
    var hasWalked: Bool { span >= 1.2 && travel >= 2.4 }
    var ready: Bool {
        varied && hasWalked && frames >= 45 && count >= 10 && pairs >= 6 &&
        lowCount >= 3 && levelCount >= 3 && (heights?.enough ?? true)
    }

    var stage: GuideStage {
        if frames == 0 { return .origin }
        if !varied { return .parallax }
        if count < 8 { return .sweep }
        return ready ? .ready : .gaps
    }

    var nextStep: String {
        if frames < 10 { return "We don’t have enough footage 10 frames, Mac We can’t make a map yet. Please continue to slow down." }
        if !varied || !hasWalked { return "The camera is more focused. It’s suggested to take a few more steps lateral and keep the picture overlapping." }
        if count < 10 { return "Not much \(10-count) A direction. Follow the arrow to fill the blanks on the ring." }
        if lowCount < 3 { return "It’s recommended that the floor and furniture feet be retouched from different directions." }
        if levelCount < 3 { return "It’s recommended that we do a flat view of the top of the door, the corner and the furniture." }
        if let heights, heights.lowerCount < HeightCoverage.goal {
            return "A little downhand along the boundary between the floor and the furniture, keeping the view angle and moving half-way across the side."
        }
        if let heights, heights.upperCount < HeightCoverage.goal {
            return "And \(HeightCoverage.goal-heights.upperCount) We need to raise the camera in the area, bring the corner or the door, and we’ll take it again."
        }
        if pairs < 6 { return "It’s recommended that fixed objects be retouched from different positions in the same direction." }
        if frames < 45 { return "Collected \(frames) Frames, suggest a few more passages to keep more overlapping images." }
        return "Direction and range of movement achieved recommended and maps were developed before the ground and gaps were reconciled."
    }
}

enum PatchSide: Equatable {
    case left, right
    var name: String { self == .left ? "Left" : "Right" }
    var symbol: String { self == .left ? "arrow.left" : "arrow.right" }
}

// Angular corrections use the very same ray as the on-screen dot. A
// camera offset is expressed in the photographer's horizontal coordinate
// system, so pitching the phone never turns a height change into a step.
struct CameraGoal: Equatable {
    enum Position: Equatable {
        case hold, aimFirst, findSpace, localize, chooseSide(Float), offset(SIMD3<Float>), walk(Float)
    }
    let turn: Float?
    let tilt: Float
    let pitch: Float
    var position: Position
    var station: Int?

    init(_ eye:GuideFrame, bearing:Float?, pitch:Float, position:Position = .hold) {
        turn=bearing.map { CaptureGuide.wrapped($0-eye.bearing) }
        tilt=pitch-eye.pitch
        self.pitch=pitch
        self.position=position
    }

    init(_ eye:GuideFrame, aiming:SIMD3<Float>) {
        let angle=eye.looking(at:aiming)
        self.init(eye,bearing:angle.bearing,pitch:angle.pitch)
    }

    mutating func locate(_ destination:SIMD3<Float>, eye:GuideFrame, station:Int? = nil) {
        let forward=GuideFrame.direction(eye.bearing,0)
        let right=simd_cross(forward,SIMD3<Float>(0,1,0))
        let delta=destination-eye.position
        position = .offset(SIMD3(simd_dot(delta,right),delta.y,simd_dot(delta,forward)))
        self.station=station
    }

    // Either side is possible until the photographer chooses one. Show
    // lateral displacement only; the phone cannot determine a safe path.
    mutating func lateral(from start:SIMD3<Float>, axis:SIMD3<Float>, goal:Float, eye:GuideFrame) {
        let amount=simd_dot(eye.position-start,axis)
        let remaining=max(0,goal-abs(amount))
        if remaining<0.005 { position = .hold }
        else if abs(amount)<0.035 { position = .chooseSide(remaining) }
        else { locate(eye.position+axis*(amount>0 ? remaining : -remaining),eye:eye) }
    }
}

struct GuideInstruction: Equatable {
    var cue: GuideCue = .initializing
    var coverage = GuideCoverage()
    var relativeHeading: Float = 0
    var targetIndex: Int?
    var target: SIMD3<Float>?
    var aligned = false
    var accepting = false
    var save = false
    var interrupted = false
    var patchText: String?
    var patchProgress: Float?
    var patchSide: PatchSide?
    var framing: PatchFit?
    var goal: CameraGoal?

    var detail: String {
        if let patchText { return patchText }
        switch cue {
        case .moveSide where goal != nil:
            return "Watch the perimeter, turn the camera lightly, follow the green point"
        case .downPass where coverage.lowCount >= 3:
            return "Get a picture of the intersection between the floor and the furniture"
        case .downPass: return "Not much \(max(1,3-coverage.lowCount)) Overlap direction, slowly move along the floor and furniture"
        case .levelPass: return "Not much \(max(1,3-coverage.levelCount)) A flat view, with door frames or furniture on top"
        case .moreViews: return "Not much \(max(1,6-coverage.pairs)) In a direction, keep it moving half way"
        case .align where coverage.hasWalked && coverage.frames < 45:
            return "It’s recommended again \(45-coverage.frames) Frames, walk and shoot. Keep the picture overlapping"
        default: return cue.detail
        }
    }
}

struct CaptureGuide {
    private(set) var coverage = GuideCoverage()
    private var initial: GuideFrame?
    private var previous: GuideFrame?
    private var lastSaved: GuideFrame?
    private var lastStable: Double?
    private var lastWarning: GuideCue?
    private var holdUntil = 0.0
    private var angularSpeed: Float = 0
    private var speed: Float = 0
    private var movingRight: Bool?
    private var firstTarget: SIMD3<Float>?
    private var saved = [GuideFrame]()
    private var bySector = [[SIMD2<Float>]](repeating: [], count: GuideCoverage.directions)
    private var turnTarget: Int?
    private var turnMode: GuideCue?
    private var lastTranslation: Double?
    private var lastTracked: GuideFrame?

    static func wrapped(_ degrees: Float) -> Float {
        degrees - 360 * floor((degrees + 180) / 360)
    }

    static func sector(_ degrees: Float) -> Int {
        let n = Int((wrapped(degrees) / GuideCoverage.step).rounded())
        return (n + GuideCoverage.directions) % GuideCoverage.directions
    }

    private func heading(_ frame: GuideFrame) -> Float {
        Self.wrapped(frame.bearing - (initial?.bearing ?? frame.bearing))
    }

    private func angle(_ a: GuideFrame, _ b: GuideFrame) -> Float {
        acos(max(-1, min(1, simd_dot(a.forward, b.forward)))) * 180 / .pi
    }

    // Only commit coverage after a successful write. Repeated poses and
    // rejected frames cannot fill a segment or complete a check.
    mutating func didSave(_ frame: GuideFrame) {
        if initial == nil {
            initial = frame
            firstTarget = frame.focus ?? (frame.position + 2.2 * frame.forward)
            lastTranslation = frame.time
        }
        if let last = lastSaved {
            let delta = simd_distance(last.horizontal, frame.horizontal)
            coverage.travel += delta
            if delta > 0.045 { lastTranslation = frame.time }
        }
        for sample in saved {
            coverage.span = max(coverage.span, simd_distance(frame.horizontal, sample.horizontal))
            if angle(sample, frame) < 40 {
                let b = sample.bearing * .pi / 180
                let lateral = simd_dot(frame.horizontal - sample.horizontal, SIMD2(cos(b), sin(b)))
                coverage.lateral = max(coverage.lateral, abs(lateral))
            }
        }
        let relative = heading(frame)
        let i = Self.sector(relative)
        let bit = 1 << i
        if movingRight == nil && abs(relative) >= 17 && abs(relative) < 105 {
            movingRight = relative > 0
        }
        coverage.seen |= bit
        if bySector[i].contains(where: { simd_distance($0, frame.horizontal) >= 0.14 }) {
            coverage.multiple |= bit
        }
        bySector[i].append(frame.horizontal)
        if frame.pitch <= -17 { coverage.low |= bit }
        if frame.pitch >= -12 && frame.pitch < 9 { coverage.level |= bit }
        var heights = coverage.heights ?? HeightCoverage()
        let low = frame.pitch <= -17
        let high = (9...21).contains(frame.pitch)
        let side = HeightCoverage.side(i)
        if (low && heights.lower & side == 0) || (high && heights.upper & side == 0) {
            // A tilt, a forward step or another room facing the same way
            // cannot stand in for lateral parallax at the required height.
            let yaw = frame.bearing * .pi / 180
            let right = SIMD2(cos(yaw), sin(yaw))
            let paired = saved.reversed().contains { previous in
                let shift = frame.horizontal - previous.horizontal
                return (low ? previous.pitch <= -17 : (9...21).contains(previous.pitch)) &&
                    Self.sector(heading(previous)) == i && angle(frame, previous) <= 20 &&
                    simd_length(shift) <= 1 && abs(simd_dot(shift, right)) >= 0.14
            }
            if paired {
                if low { heights.lower |= side } else { heights.upper |= side }
            }
        }
        coverage.heights = heights
        saved.append(frame)
        coverage.frames = saved.count
        lastSaved = frame
    }

    private mutating func track(_ f: GuideFrame) -> Bool {
        defer { previous = f }
        if f.tracking == .normal {
            defer { lastTracked = f }
            // A very large discontinuity after a tracking dropout must not
            // artificially satisfy the distance checks or corrupt the scan.
            if let tracked = lastTracked, f.time > tracked.time,
               simd_distance(tracked.position,f.position) > max(1.25,Float(f.time-tracked.time)*2.2) {
                return true
            }
        }
        guard let p = previous, f.time > p.time, f.time - p.time < 0.65,
              f.tracking == .normal, p.tracking == .normal else {
            speed = 0
            angularSpeed = 0
            return false
        }
        let dt = Float(f.time - p.time)
        let step = simd_distance(p.position, f.position)
        let weight = min(1, dt * 5)
        speed += (step / dt - speed) * weight
        angularSpeed += (angle(p, f) / dt - angularSpeed) * weight
        return false
    }

    private func issue(_ f: GuideFrame) -> GuideCue? {
        switch f.tracking {
        case .fast: return .slow
        case .lost: return .trackingLost
        case .initializing, .normal, .weak: break
        }
        if speed > 0.88 || angularSpeed > 52 { return .slow }
        if f.light == .dark { return .dark }
        if f.light == .washedOut { return .glare }
        if f.tracking == .initializing { return .initializing }
        if f.tracking == .weak || (!f.depth && f.features < 12) || (f.light == .plain && f.features < 32) {
            return .texture
        }
        if let point = f.focus, simd_distance(point, f.position) < 0.38 { return .tooClose }
        return nil
    }

    private func newView(_ f: GuideFrame, keyframe: Bool, walk: Bool = false) -> Bool {
        guard let last = lastSaved else { return true }
        if f.time - last.time < 0.22 { return false }
        if keyframe { return true }
        if let prior = last.motionPixels, let current = f.motionPixels,
           prior >= 4, current < 1.5, f.time - last.time <= 1.0,
           simd_distance(last.position, f.position) < 0.08 && angle(last, f) < 8 {
            return true
        }
        if walk {
            // Keep overlapping intermediate poses. The Mac chooses the
            // sharpest exposures from nearly identical viewpoints later.
            return !saved.suffix(12).contains {
                simd_distance($0.position,f.position) < 0.048 && angle($0,f) < 5
            }
        }
        if simd_distance(last.position, f.position) < 0.075 && angle(last, f) < 7.5 { return false }
        // Do not fill storage from rocking the phone back and forth in place.
        return !saved.suffix(48).contains {
            simd_distance($0.position, f.position) < 0.065 && angle($0, f) < 6.5
        }
    }

    private mutating func nextDirection(_ f: GuideFrame, filled: Int, mode: GuideCue) -> Int {
        let relative = heading(f)
        let current = Self.sector(relative)
        if filled & (1 << current) == 0 { turnTarget = current; turnMode = mode; return current }
        if turnMode == mode, let index = turnTarget, filled & (1 << index) == 0,
           abs(Self.wrapped(Float(index) * GuideCoverage.step - relative)) < 75 {
            return index
        }
        let clockwise = movingRight ?? true
        let step = clockwise ? 1 : -1
        let n = GuideCoverage.directions
        for d in 1...n {
            let straight = (current + d * step + n) % n
            let opposite = (current - d * step + n) % n
            for index in [straight, opposite] where filled & (1 << index) == 0 {
                turnTarget = index
                turnMode = mode
                return index
            }
        }
        return current
    }

    private func aimed(_ f: GuideFrame, _ cue: GuideCue, _ target: SIMD3<Float>, index: Int? = nil) -> GuideInstruction {
        let centered = angle(f, f.looking(at: target)) <= 8
        return GuideInstruction(cue: cue, coverage: coverage, relativeHeading: heading(f),
            targetIndex: index, target: target, aligned: centered)
    }

    private func cameraGoal(_ eye:GuideFrame,_ hint:GuideInstruction) -> CameraGoal? {
        guard let target=hint.target, eye.tracking == .normal else { return nil }
        var goal=CameraGoal(eye,aiming:target)
        if let start=initial, coverage.stage == .parallax, hint.cue == .moveSide || hint.cue == .keepTarget {
            let axis=simd_cross(GuideFrame.direction(start.bearing,0),SIMD3<Float>(0,1,0))
            if coverage.lateral < 0.32 {
                goal.lateral(from:start.position,axis:axis,goal:0.32,eye:eye)
            }
        } else if let sector=hint.targetIndex, hint.cue == .sidePass || hint.cue == .moreViews {
            // Pair against a stored view in this exact direction and height band.
            let high=goal.pitch>=9
            let start=saved.first { sample in
                guard Self.sector(heading(sample))==sector,simd_distance(sample.horizontal,eye.horizontal)<1 else { return false }
                if hint.cue == .moreViews { return true }
                return (high ? (9...21).contains(sample.pitch) : sample.pitch <= -17) && angle(sample,eye)<=20
            }
            if let start {
                let axis=simd_cross(GuideFrame.direction(eye.bearing,0),SIMD3<Float>(0,1,0))
                goal.lateral(from:start.position,axis:axis,goal:0.14,eye:eye)
            }
        } else if hint.cue == .align {
            goal.position = .walk(max(0,2.4-coverage.travel,1.2-coverage.span))
        } else if hint.targetIndex != nil && !hint.aligned {
            goal.position = .aimFirst
        }
        return goal
    }

    private mutating func coach(_ f: GuideFrame) -> GuideInstruction {
        let base = initial?.bearing ?? f.bearing
        func directed(_ cue: GuideCue, _ tilt: Float) -> GuideInstruction {
            aimed(f, cue, f.position + GuideFrame.direction(f.bearing, tilt) * 2.3)
        }
        if f.pitch < -52 { return directed(.tiltUp, -25) }
        if f.pitch > 21 { return directed(.tiltDown, -8) }
        if initial == nil {
            if f.pitch > -10 { return directed(.tiltDown, -23) }
            if f.pitch < -40 { return directed(.tiltUp, -23) }
            return directed(.aim, f.pitch)
        }
        if coverage.stage == .parallax, let focus = firstTarget {
            let offset = angle(f, f.looking(at:focus))
            // If the photographer has already walked past the original
            // feature, give them a new landmark instead of asking for a U-turn.
            if offset > 60 || simd_distance(f.position,focus) < 0.40 {
                let next = f.focus ?? f.position + f.forward * 2.2
                firstTarget = next
                return aimed(f, .moveSide, next)
            }
            if offset > 13 {
                return aimed(f, .keepTarget, focus)
            }
            return aimed(f, .moveSide, focus)
        }
        if coverage.ready {
            return GuideInstruction(cue: .ready, coverage: coverage, relativeHeading: heading(f), aligned: true)
        }
        let still = f.time - (lastTranslation ?? f.time) > 1.6
        if !coverage.hasWalked && (still || (coverage.frames > 24 && coverage.count >= 8)) {
            return directed(.align, f.pitch)
        }
        let mode: GuideCue
        let filled: Int
        let tilt: Float
        if coverage.count < 10 {
            mode = coverage.count < 8 ? .sweepRight : .fillRight
            filled = coverage.seen
            tilt = coverage.lowCount < 3 ? (f.floor ? -23 : -29) : -6
        } else if coverage.lowCount < 3 {
            mode = .downPass
            filled = coverage.low
            tilt = f.floor ? -25 : -31
        } else if coverage.levelCount < 3 {
            mode = .levelPass
            filled = coverage.level
            tilt = -3
        } else if let heights = coverage.heights, heights.lowerCount < HeightCoverage.goal {
            mode = .downPass
            filled = HeightCoverage.filledDirections(heights.lower)
            tilt = -29
        } else if let heights = coverage.heights, heights.upperCount < HeightCoverage.goal {
            mode = .upperPass
            filled = HeightCoverage.filledDirections(heights.upper)
            tilt = 15
        } else if coverage.pairs < 6 {
            mode = .moreViews
            filled = coverage.multiple
            tilt = min(0, max(-30, f.pitch))
        } else {
            return directed(.align, f.pitch)
        }
        let index = nextDirection(f, filled: filled, mode: mode)
        let delta = Self.wrapped(Float(index) * GuideCoverage.step - heading(f))
        let goal = f.position + GuideFrame.direction(base + Float(index) * GuideCoverage.step, tilt) * 2
        var cue = mode
        if abs(delta) > 15 {
            if mode == .sweepRight { cue = delta > 0 ? .sweepRight : .sweepLeft }
            else { cue = delta > 0 ? .fillRight : .fillLeft }
        } else if (mode == .upperPass && f.pitch >= 9) ||
                    (mode == .downPass && coverage.lowCount >= 3 && f.pitch <= -17) {
            cue = .sidePass
        } else if mode == .sweepRight || mode == .fillRight {
            if f.pitch - tilt > 11 { cue = .tiltDown }
            else if tilt - f.pitch > 11 { cue = .tiltUp }
            else { cue = .aim }
        }
        return aimed(f, cue, goal, index: index)
    }

    mutating func inspect(_ frame: GuideFrame, patch: Bool = false, patchKeyframe: Bool = false, walk: Bool = false) -> GuideInstruction {
        guard frame.time.isFinite, frame.position.x.isFinite, frame.position.y.isFinite,
              frame.position.z.isFinite, (0.98...1.02).contains(simd_length_squared(frame.forward))
        else { return GuideInstruction(cue:.trackingLost, coverage:coverage) }
        if track(frame) {
            return GuideInstruction(cue: .trackingLost, coverage: coverage,
                relativeHeading: heading(frame), interrupted: coverage.frames > 0)
        }
        if let warning = issue(frame) {
            lastWarning = warning
            holdUntil = frame.time + 0.32
            lastStable = nil
        }
        if frame.time < holdUntil, let warning = lastWarning {
            return GuideInstruction(cue: warning, coverage: coverage, relativeHeading: heading(frame))
        }
        if lastStable == nil { lastStable = frame.time }
        if walk {
            let cue:GuideCue = coverage.walkReady ? .ready : .align
            let stable = frame.time - (lastStable ?? frame.time) >= 0.16
            return GuideInstruction(cue:cue,coverage:coverage,accepting:stable,
                                    save:stable && newView(frame,keyframe:false,walk:true))
        }
        var result = coach(frame)
        if !patch { result.goal = cameraGoal(frame,result) }
        // During a sweep, keep useful intermediate views even when there is
        // a suggestion to raise/lower the camera for the next direction.
        // The normal first pass asks for a downward tilt. A patch can begin
        // on a shelf or wall top and needs those frames for relocalization.
        let tiltOK = patch ? (-52...24).contains(frame.pitch)
            : result.targetIndex != nil || (result.cue != .tiltDown && result.cue != .tiltUp)
        result.accepting = tiltOK && frame.time - (lastStable ?? frame.time) >= 0.16
        result.save = result.accepting && newView(frame, keyframe: patch && patchKeyframe)
        return result
    }
}
