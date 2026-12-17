import XCTest
import CoreVideo
import simd
@testable import WorldCapture

final class GuideTests: XCTestCase {
    private func frame(_ time: Double, x: Float = 0, z: Float = 0,
                       yaw: Float = 0, pitch: Float = -23) -> GuideFrame {
        GuideFrame(time: time, position: SIMD3(x, 1.35, z),
                   forward: GuideFrame.direction(yaw, pitch), features: 65)
    }

    private func step(_ guide: inout CaptureGuide, _ f: GuideFrame) -> GuideInstruction {
        let hint = guide.inspect(f)
        if hint.save { guide.didSave(f) }
        return hint
    }

    func testSettlingAfterPanAddsOnlyOneSharpView() {
        for walk in [false, true] {
            var guide = CaptureGuide()
            let start = frame(0)
            _ = guide.inspect(start, walk:walk)
            var moving = frame(0.21, yaw:5)
            moving.measureMotion(since:start, exposure:0.016, focalPixels:1200)
            XCTAssertTrue(guide.inspect(moving, walk:walk).save)
            guide.didSave(moving)
            var clear = frame(0.45, yaw:5)
            clear.measureMotion(since:moving, exposure:0.016, focalPixels:1200)
            XCTAssertTrue(guide.inspect(clear, walk:walk).save)
            guide.didSave(clear)
            clear.time = 0.73
            XCTAssertFalse(guide.inspect(clear, walk:walk).save)
            clear.light = .dark
            clear.time = 0.98
            XCTAssertFalse(guide.inspect(clear, walk:walk).save)
        }
    }

    func testWalkAcceptsOtherAnglesAndRequiresTranslationWithoutTargets() {
        for pitch:Float in [-61,0,34] {
            var guide=CaptureGuide()
            for i in 0...115 {
                let exposure=frame(Double(i)*0.11,x:Float(i)*0.021,pitch:pitch)
                let hint=guide.inspect(exposure,walk:true)
                XCTAssertNil(hint.goal)
                XCTAssertNil(hint.target)
                XCTAssertTrue(hint.cue == .align || hint.cue == .ready)
                if hint.save { guide.didSave(exposure) }
            }
            XCTAssertTrue(guide.coverage.walkReady)
            XCTAssertTrue(guide.coverage.canBuildWalk)
            XCTAssertFalse(guide.coverage.ready)
        }
        var guide=CaptureGuide()
        for i in 0...120 {
            let pose=frame(Double(i)*0.1,yaw:Float(i)*1.8)
            if guide.inspect(pose,walk:true).save { guide.didSave(pose) }
        }
        XCTAssertGreaterThan(guide.coverage.frames,10)
        XCTAssertFalse(guide.coverage.canBuildWalk)
        var dark=frame(12.2,yaw:216)
        dark.light = .dark
        XCTAssertFalse(guide.inspect(dark,walk:true).save)
        dark.time=12.35
        dark.tracking = .lost
        XCTAssertEqual(guide.inspect(dark,walk:true).cue,.trackingLost)
    }

    func testWalkOrderAndFeedback() throws {
        let room = WalkOrder(scan:"one",plan:nil)
        let patch = WalkOrder(scan:"two",plan:"original")
        let enc=JSONEncoder()
        let info = MacSync(busy:false,lidar:false,scans:[],walk:room,watchScan:room.scan)
        let body=try XCTUnwrap(JSONSerialization.jsonObject(with:enc.encode(info)) as? [String:Any])
        XCTAssertEqual(body["walk"] as? [String:String],["scan":"one"])
        XCTAssertEqual(try JSONSerialization.jsonObject(with:enc.encode(patch)) as? [String:String],
                       ["scan":"two","plan":"original"])
        let scoped=WalkOrder(scan:"one",plan:nil,project:"room")
        XCTAssertEqual(try JSONSerialization.jsonObject(with:enc.encode(scoped)) as? [String:String],
                       ["scan":"one","project":"room"])
        let switched=WalkState(stage:"projectChanged",percent:0,used:nil,recovered:nil,missing:nil)
        XCTAssertTrue(switched.summary(patch:false).contains("Stay on the phone"))
        let done=WalkState(stage:"done",percent:100,used:72,recovered:7,missing:10)
        XCTAssertTrue(done.summary(patch:true).contains("70%"))
        XCTAssertFalse(done.summary(patch:false).contains("Restore"))
    }

    func testHealthyFramesNeedStabilityAndSuccessfulStorage() {
        var guide = CaptureGuide()
        XCTAssertFalse(guide.inspect(frame(0)).accepting)
        XCTAssertFalse(guide.inspect(frame(0.1)).save)
        XCTAssertTrue(guide.inspect(frame(0.2)).save)
        XCTAssertEqual(guide.coverage, GuideCoverage())
        guide.didSave(frame(0.2))
        XCTAssertEqual(guide.coverage.stage, .parallax)
        for i in 3...60 {
            let f = frame(Double(i)/10, x: i.isMultiple(of: 2) ? 0.01 : 0)
            let hint = step(&guide, f)
            XCTAssertEqual(hint.cue, .moveSide)
            XCTAssertFalse(hint.save)
        }
        XCTAssertEqual(guide.coverage.frames, 1)
        XCTAssertFalse(guide.coverage.varied)
    }

    func testWarningsSuspendAndThenRecoverAutomatically() {
        let conditions: [(GuideCue, (inout GuideFrame) -> Void)] = [
            (.initializing, { $0.tracking = .initializing }),
            (.trackingLost, { $0.tracking = .lost }),
            (.slow, { $0.tracking = .fast }),
            (.texture, { $0.tracking = .weak }),
            (.dark, { $0.light = .dark }),
            (.glare, { $0.light = .washedOut }),
            (.texture, { $0.features = 3 }),
            (.texture, { $0.light = .plain; $0.features = 18 }),
            (.tooClose, { $0.focus = $0.position + 0.24 * $0.forward }),
        ]
        for (cue, apply) in conditions {
            var guide = CaptureGuide()
            var sample = frame(1)
            apply(&sample)
            let hint = guide.inspect(sample)
            XCTAssertEqual(hint.cue, cue)
            XCTAssertFalse(hint.accepting)
            XCTAssertNil(hint.target)
            XCTAssertFalse(guide.inspect(frame(1.2)).save)
            XCTAssertFalse(guide.inspect(frame(1.4)).save)
            XCTAssertTrue(guide.inspect(frame(1.6)).save, cue.rawValue)
            XCTAssertEqual(guide.coverage.frames, 0)
        }
        var lidar = frame(1)
        lidar.depth = true
        lidar.features = 0
        var guide = CaptureGuide()
        XCTAssertEqual(guide.inspect(lidar).cue, .aim)
    }

    func testTiltAndAnchorGuidance() throws {
        for (pitch, cue) in [(Float(0), GuideCue.tiltDown), (-65, .tiltUp)] {
            var guide = CaptureGuide()
            _ = guide.inspect(frame(0, pitch: pitch))
            let hint = guide.inspect(frame(0.3, pitch: pitch))
            XCTAssertEqual(hint.cue, cue)
            XCTAssertFalse(hint.save)
            let target = try XCTUnwrap(hint.target)
            XCTAssertEqual(frame(0).looking(at: target).pitch, -23, accuracy: 3)
        }
        var guide = CaptureGuide()
        var start = frame(0)
        start.focus = start.position + start.forward * 1.3
        guide.didSave(start)
        let off = guide.inspect(frame(0.2, x: 0.2, yaw: 22))
        XCTAssertEqual(off.cue, .keepTarget)
        XCTAssertEqual(off.target, start.focus)
        XCTAssertFalse(off.aligned)
    }

    func testSpeedAndRelocalization() {
        var guide = CaptureGuide()
        _ = guide.inspect(frame(1))
        XCTAssertEqual(guide.inspect(frame(1.1, x: 0.33)).cue, .slow)
        var spin = CaptureGuide()
        _ = spin.inspect(frame(1))
        XCTAssertEqual(spin.inspect(frame(1.1, yaw: 23)).cue, .slow)
        var jump = CaptureGuide()
        let first = frame(0)
        _ = jump.inspect(first)
        jump.didSave(first)
        let interrupted = jump.inspect(frame(0.1, x: 1.4))
        XCTAssertTrue(interrupted.interrupted)
        XCTAssertFalse(interrupted.save)
        XCTAssertEqual(jump.coverage.count, 1)
    }

    func testCrossingNorthAndOppositeDirection() {
        XCTAssertEqual(CaptureGuide.sector(359), 0)
        XCTAssertEqual(CaptureGuide.sector(-31), 11)
        XCTAssertEqual(CaptureGuide.sector(180), 6)
        XCTAssertEqual(CaptureGuide.wrapped(-337), 23, accuracy: 0.01)
        for sign: Float in [1,-1] {
            var guide = CaptureGuide()
            let start = 175 * sign
            for i in 0...4 {
                guide.didSave(frame(Double(i), x: 0.1 * Float(i), yaw: start))
            }
            guide.didSave(frame(5, x: 0.5, yaw: start + sign * 20))
            let hint = guide.inspect(frame(6, x: 0.6, yaw: start + sign * 24))
            XCTAssertEqual(hint.relativeHeading, sign * 24, accuracy: 0.01)
            XCTAssertEqual(hint.targetIndex, sign > 0 ? 2 : 10)
            XCTAssertEqual(hint.cue, sign > 0 ? .sweepRight : .sweepLeft)
        }
    }

    func testSpinningInPlaceNeverCompletesAnAreaScan() {
        var guide = CaptureGuide()
        for i in 0...300 {
            _ = step(&guide, frame(Double(i)/10, yaw: Float(i) * 1.4))
        }
        XCTAssertFalse(guide.coverage.ready)
        XCTAssertEqual(guide.coverage.pairs, 0)
        XCTAssertEqual(guide.coverage.stage, .parallax)
        XCTAssertEqual(guide.coverage.span, 0)
    }

    func testTwoRoomWalksReachAllStagesWithoutDepth() {
        for sign: Float in [1, -1] {
            var guide = CaptureGuide()
            var stages = Set<GuideStage>()
            for i in 0...18 {
                let f = frame(Double(i)/10, x: sign * Float(i)*0.03)
                stages.insert(step(&guide, f).coverage.stage)
            }
            for i in 1...250 {
                let yaw = sign * Float(i) * 1.5
                let a = yaw * .pi/180
                // Sweep from the floor to the wall top in each quarter turn.
                let pitch: Float = -6 - 23 * cos(4 * a)
                let f = frame(Double(i+18)/10, x: sign * 0.54 + sin(a)*1.4, z: (1-cos(a))*1.4,
                              yaw: yaw, pitch: pitch)
                let hint = step(&guide, f)
                XCTAssertFalse(hint.interrupted)
                stages.insert(hint.coverage.stage)
            }
            XCTAssertEqual(stages, Set(GuideStage.allCases))
            XCTAssertEqual(guide.coverage.count, 12)
            XCTAssertTrue(guide.coverage.ready)
            XCTAssertGreaterThanOrEqual(guide.coverage.lowCount, 3)
            XCTAssertGreaterThanOrEqual(guide.coverage.levelCount, 3)
            XCTAssertGreaterThanOrEqual(guide.coverage.pairs, 6)
            XCTAssertEqual(guide.coverage.heights?.upperCount, 4)
            XCTAssertEqual(guide.coverage.heights?.lowerCount, 4)
            XCTAssertLessThan(guide.coverage.frames, 120)
        }
    }

    func testOnlyCentralVisibleClustersSetTheAimPoint() {
        let k = simd_float3x3(columns: (SIMD3(500,0,0), SIMD3(0,500,0), SIMD3(320,240,1)))
        let points: [SIMD3<Float>] = [
            SIMD3(0,0,1), SIMD3(0,0,-8), SIMD3(2,0,-1), SIMD3(.nan,0,-1),
            SIMD3(0,0,-0.2), SIMD3(0.05,0,-2), SIMD3(0,0,-2.05), SIMD3(-0.1,0,-2.1)
        ]
        let result = GuideSensors.visible(points, pose: matrix_identity_float4x4, intrinsics:k,
                                          size: CGSize(width:640, height:480))
        XCTAssertEqual(result.count, 4)
        XCTAssertEqual(result.focus, points[6])
        let isolated = GuideSensors.visible(Array(points.prefix(5)), pose:matrix_identity_float4x4,
                                             intrinsics:k, size:CGSize(width:640, height:480))
        XCTAssertNil(isolated.focus)
    }

    func testLumaSamplingHandlesPaddedRowsAndVideoRange() throws {
        func sample(_ left: UInt8, _ right: UInt8, _ format: OSType = kCVPixelFormatType_OneComponent8) throws -> ImageSignal {
            var buffer: CVPixelBuffer?
            let status = CVPixelBufferCreate(kCFAllocatorDefault,82,64,format,
                 [kCVPixelBufferBytesPerRowAlignmentKey:128] as CFDictionary, &buffer)
            XCTAssertEqual(status, kCVReturnSuccess)
            let b = try XCTUnwrap(buffer)
            XCTAssertEqual(CVPixelBufferLockBaseAddress(b, []), kCVReturnSuccess)
            let planar = CVPixelBufferIsPlanar(b)
            let stride = planar ? CVPixelBufferGetBytesPerRowOfPlane(b, 0) : CVPixelBufferGetBytesPerRow(b)
            let p = try XCTUnwrap(planar ? CVPixelBufferGetBaseAddressOfPlane(b,0) : CVPixelBufferGetBaseAddress(b))
            for y in 0..<64 {
                memset(p.advanced(by:y*stride),Int32(left),41)
                memset(p.advanced(by:y*stride+41),Int32(right),41)
            }
            CVPixelBufferUnlockBaseAddress(b, [])
            return GuideSensors.lighting(b)
        }
        XCTAssertEqual(try sample(0,10), .dark)
        XCTAssertEqual(try sample(252,254), .washedOut)
        XCTAssertEqual(try sample(110,114), .plain)
        XCTAssertEqual(try sample(63,200), .good)
        XCTAssertEqual(try sample(234,235,kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange), .washedOut)
        XCTAssertEqual(try sample(125,80,kCVPixelFormatType_420YpCbCr8BiPlanarFullRange), .good)
    }

    func testVoiceSuppressesFlickerRepeatsAndObsoleteCues() {
        var voice = SpokenCueGate()
        XCTAssertNil(voice.next(.sweepLeft, time:1))
        XCTAssertNil(voice.next(.sweepRight, time:1.4))
        let message = voice.next(.sweepRight, time:2.1)
        XCTAssertTrue(message?.contains("Right") == true)
        XCTAssertNil(voice.next(.sweepRight, time:7.4))
        XCTAssertNil(voice.next(.dark, time:7.6))
        XCTAssertNotNil(voice.next(.dark, time:8))
        XCTAssertNil(voice.next(.ready, time:8.2))
        XCTAssertNotNil(voice.next(.ready, time:9.2))
    }

    func testDecodesLegacyScansWithNoGuideData() throws {
        let scan = Scan(lidar:false)
        let json = try JSONEncoder().encode(scan)
        XCTAssertNil(try JSONDecoder().decode(Scan.self, from:json).guidance)
        let index = try JSONEncoder().encode(ScanSummary(scan))
        XCTAssertNil(try JSONDecoder().decode(ScanSummary.self, from:index).guidance)
        let legacy = Data(#"{"seen":1023,"multiple":63,"low":7,"level":56,"span":2.4,"travel":5,"lateral":0.6,"frames":76}"#.utf8)
        let old = try JSONDecoder().decode(GuideCoverage.self, from:legacy)
        XCTAssertNil(old.heights)
        XCTAssertTrue(old.ready)
    }

    func testHeightChecksRequireNearbyLateralViewsAtTheSameTilt() throws {
        var guide = CaptureGuide()
        guide.didSave(frame(0, pitch:15))
        guide.didSave(frame(1, z:-0.26, pitch:15))
        guide.didSave(frame(2, x:0.2, pitch:-29))
        guide.didSave(frame(3, x:1.8, pitch:15))
        XCTAssertEqual(guide.coverage.heights, HeightCoverage())
        XCTAssertEqual(guide.coverage.levelCount, 0)
        guide.didSave(frame(4, x:0.2, pitch:15))
        guide.didSave(frame(5, x:0.4, pitch:-29))
        XCTAssertEqual(guide.coverage.heights?.upperCount, 1)
        XCTAssertEqual(guide.coverage.heights?.lowerCount, 1)
        let data = try JSONEncoder().encode(guide.coverage)
        XCTAssertEqual(try JSONDecoder().decode(GuideCoverage.self,from:data),guide.coverage)
        XCTAssertEqual(HeightCoverage.side(11),HeightCoverage.side(0))
        XCTAssertEqual(HeightCoverage.filledDirections(1), (1 << 11) | 3)
        XCTAssertEqual(HeightCoverage.filledDirections(15),4095)
    }

    func testFullCompassAndLotsOfFloorStillNeedASecondHeight() throws {
        var guide = CaptureGuide()
        for i in 0..<12 {
            let yaw = Float(i)*30
            let angle = yaw * .pi/180
            for j in 0..<6 {
                let side = Float(j)*0.1
                guide.didSave(frame(Double(i*6+j),x:sin(angle)+side*cos(angle),z:1-cos(angle)+side*sin(angle),
                                    yaw:yaw,pitch:j < 3 ? -27 : -4))
            }
        }
        XCTAssertEqual(guide.coverage.count,12)
        XCTAssertEqual(guide.coverage.heights?.lowerCount,4)
        XCTAssertFalse(guide.coverage.ready)
        let aiming = guide.inspect(frame(75,yaw:0,pitch:-4))
        XCTAssertEqual(aiming.cue,.upperPass)
        XCTAssertTrue(aiming.coverage.nextStep.contains("Tilt up"))
        XCTAssertEqual(guide.inspect(frame(77,yaw:0,pitch:15)).cue,.sidePass)
        for i in 0..<3 {
            let yaw = Float(i)*90
            let angle = yaw * .pi/180
            guide.didSave(frame(Double(78+i*2),yaw:yaw,pitch:15))
            guide.didSave(frame(Double(79+i*2),x:0.2*cos(angle),z:0.2*sin(angle),yaw:yaw,pitch:15))
        }
        XCTAssertTrue(guide.coverage.ready)
    }

    func testFollowingTheSuggestedTargetIsEnoughToFinish() {
        // No preset pan sequence. The simulated photographer only follows
        // the requested dot, holds during setup, then walks a safe curve.
        for sign: Float in [1, -1] {
            var guide = CaptureGuide()
            var yaw: Float = 154 * sign, pitch: Float = 8
            var distance: Float = 0
            var last = GuideInstruction()
            for i in 0..<700 {
                let theta = distance/1.4
                let x = sign * 1.4 * sin(theta), z = 1.4 * (1-cos(theta))
                let sample = frame(Double(i)/10, x:x,z:z,yaw:yaw,pitch:pitch)
                last = step(&guide,sample)
                if last.cue == .ready { break }
                if let dot = last.target {
                    let target = sample.looking(at:dot)
                    yaw += min(2,max(-2,CaptureGuide.wrapped(target.bearing-yaw)))
                    pitch += min(1.7,max(-1.7,target.pitch-pitch))
                }
                switch last.cue {
                case .moveSide, .sweepLeft, .sweepRight, .fillLeft, .fillRight, .align,
                     .moreViews, .levelPass, .downPass, .upperPass, .sidePass: distance += 0.035
                default: break
                }
            }
            XCTAssertEqual(last.cue,.ready,"Stalled at \(last.cue) with \(last.coverage)")
            XCTAssertLessThan(guide.coverage.frames, 180)
        }
    }

    func testChangedLandmarkAndStationaryMissingPitch() throws {
        var guide = CaptureGuide()
        guide.didSave(frame(0))
        let away = frame(0.2,yaw:137)
        let next = guide.inspect(away)
        XCTAssertEqual(next.cue, .moveSide)
        let point = try XCTUnwrap(next.target)
        XCTAssertEqual(away.looking(at:point).bearing, 137, accuracy:0.1)
        var second = CaptureGuide()
        for i in 0..<12 {
            for j in 0..<5 {
                let x = Float(i)*0.35 + Float(j)*0.08
                second.didSave(frame(Double(i*5+j), x:x, yaw:Float(i)*30))
            }
        }
        XCTAssertTrue(second.coverage.hasWalked)
        XCTAssertEqual(second.inspect(frame(72,x:4,yaw:330)).cue, .levelPass)
        XCTAssertFalse(second.coverage.ready)
    }

    func testRecoveringFromLostTrackingCannotFakeAPositionChange() {
        var guide = CaptureGuide()
        _ = step(&guide,frame(0))
        _ = step(&guide,frame(0.2))
        var lost = frame(0.3)
        lost.tracking = .lost
        XCTAssertEqual(step(&guide,lost).cue,.trackingLost)
        let jump = step(&guide,frame(0.5,x:2.5))
        XCTAssertTrue(jump.interrupted)
        XCTAssertEqual(guide.coverage.frames,1)
        XCTAssertEqual(guide.coverage.span,0)
        let invalid = step(&guide,frame(1,yaw:.nan))
        XCTAssertFalse(invalid.accepting)
        XCTAssertEqual(invalid.cue,.trackingLost)
    }

    func testEachRecommendationIsRequiredBeforeAutomaticApproval() {
        let enough = GuideCoverage(seen:1023, multiple:63, low:7, level:56, span:1.2,
                                   lateral:0.32, travel:2.4, frames:45, heights:HeightCoverage(lower:7, upper:7))
        XCTAssertTrue(enough.ready)
        let omissions: [(inout GuideCoverage) -> Void] = [
            { $0.seen = 511 }, { $0.multiple = 31 }, { $0.low = 3 }, { $0.level = 24 },
            { $0.span = 1.19 }, { $0.lateral = 0.31 }, { $0.travel = 2.39 }, { $0.frames = 44 },
            { $0.heights?.upper = 3 }, { $0.heights?.lower = 3 }
        ]
        for omit in omissions {
            var missing = enough
            omit(&missing)
            XCTAssertFalse(missing.ready)
            XCTAssertNotEqual(missing.nextStep,enough.nextStep)
        }
        XCTAssertTrue(GuideCoverage(frames:9).nextStep.contains("10 frames"))
    }

    func testNoFloorEncouragesLowerAimWithoutBlockingCapture() throws {
        var guide = CaptureGuide()
        for i in 0...5 {
            guide.didSave(frame(Double(i),x:Float(i)*0.1))
        }
        var f = frame(5.1,x:0.52)
        let lowered = try XCTUnwrap(guide.inspect(f).target)
        f.floor = true
        f.time += 0.3
        let next = guide.inspect(f)
        let normal = try XCTUnwrap(next.target)
        XCTAssertLessThan(f.looking(at:lowered).pitch, f.looking(at:normal).pitch)
        XCTAssertTrue(next.accepting)
    }

    func testRepeatedSideToSideMotionDoesNotInflateProgress() {
        var guide = CaptureGuide()
        for i in 0...450 {
            _ = step(&guide,frame(Double(i)/10, x:0.14 * sin(Float(i)*0.2)))
        }
        XCTAssertLessThan(guide.coverage.frames, 6)
        XCTAssertEqual(guide.coverage.count,1)
        XCTAssertFalse(guide.coverage.varied)
        XCTAssertFalse(guide.coverage.ready)
    }

    func testPatchCanStartOnUpperFurnitureWithoutBypassingQualityChecks() {
        var guide=CaptureGuide()
        XCTAssertFalse(guide.inspect(frame(0,pitch:19),patch:true).save)
        XCTAssertTrue(guide.inspect(frame(0.2,pitch:19),patch:true).save)
        XCTAssertFalse(guide.inspect(frame(0.3,pitch:26),patch:true).save)
        var dark=frame(0.6,pitch:19)
        dark.features=0
        XCTAssertFalse(guide.inspect(dark,patch:true).save)
    }

    func testReferenceGapUsesOnlyTheConnectedRegionAndChecksCoverage() throws {
        let item = PatchTarget(frame:1,source:nil,shot:1,aim:"level",coverage:571.0/576,
                               target:[0.01,0.01],position:[0,0,0],direction:[0,0,-1])
        XCTAssertTrue(item.gapCells.isEmpty)
        var trial = item
        var tiles = Array(repeating:UInt8(81),count:576)
        for i in [0,1,24,23,575] { tiles[i] = 65 }
        trial.tiles = String(decoding:tiles,as:UTF8.self)
        let decoded = try JSONDecoder().decode(PatchTarget.self,from:JSONEncoder().encode(trial))
        XCTAssertTrue(decoded.valid)
        XCTAssertEqual(Set(decoded.gapCells),Set([0,1,24]))
        for wrong in ["A",String(repeating:"R",count:576),String(repeating:"Q",count:576)] {
            trial.tiles = wrong
            XCTAssertFalse(trial.valid)
            XCTAssertTrue(trial.gapCells.isEmpty)
        }
    }

    func testPreciseGapKeepsSeparateOpeningsInOneTile() throws {
        // Samples at x=0,1 and x=3 in the same 4 × 4 tile. The last
        // sample in row zero must not connect to the first in row one.
        var item = PatchTarget(frame:1,source:nil,shot:1,aim:"level",coverage:9211.0/9216,
                               target:[0.005,0.005],position:[0,0,0],direction:[0,0,-1])
        var tiles = Array(repeating:UInt8(81),count:576)
        tiles[0] = 77
        tiles[23] = 80
        item.tiles = String(decoding:tiles,as:UTF8.self)
        let mask = "d" + String(repeating:"0",count:22) + "18" + String(repeating:"0",count:2279)
        item.missingMask = mask
        let decoded = try JSONDecoder().decode(PatchTarget.self,from:JSONEncoder().encode(item))
        XCTAssertTrue(decoded.valid)
        XCTAssertEqual(decoded.gapSide,96)
        XCTAssertEqual(Set(decoded.gapCells),Set([0,1,96]))
        for wrong in [String(mask.dropLast()),"g"+String(mask.dropFirst()),"f"+String(mask.dropFirst()),
                      "7"+String(mask.dropFirst())] {
            item.missingMask = wrong
            XCTAssertFalse(item.valid)
            XCTAssertTrue(item.gapCells.isEmpty)
        }
        for target: [Float] in [[1,1],[]] {
            let invalid = PatchTarget(frame:1,source:nil,shot:1,aim:"level",coverage:item.coverage,
                                      target:target,position:[0,0,0],direction:[0,0,-1],
                                      tiles:item.tiles,missingMask:mask)
            XCTAssertFalse(invalid.valid)
            XCTAssertTrue(invalid.gapCells.isEmpty)
        }
    }

    func testRefinementHintsAreOptionalAndUseLocalText() throws {
        var item = try XCTUnwrap(patch().current)
        let fallback = item.detail
        XCTAssertNil(item.cue)
        for (code, keyword) in [("near","Pull away"),("glare","Light"),("layers","Front and rear"),("overlap","Overlap")] {
            item.cue = code
            let decoded = try JSONDecoder().decode(PatchTarget.self, from: JSONEncoder().encode(item))
            XCTAssertTrue(decoded.detail.contains(keyword))
            if code == "near" { XCTAssertEqual(decoded.title,"Near edge") }
            XCTAssertTrue(decoded.valid)
        }
        item.cue = "unknown"
        XCTAssertEqual(item.detail, fallback)
        let low=PatchTarget(frame:2,source:nil,shot:2,aim:"down",coverage:0.58,
                            target:[0.8,0.6],position:[0,1,0],direction:[0,-0.6,-0.8])
        XCTAssertEqual(low.title,"Tilt down")
        XCTAssertFalse(low.detail.contains("Floor"))
    }

    func testPatchRequiresReliableAlignmentAndLateralMotion() throws {
        let target = PatchTarget(frame:44,source:nil,shot:1,aim:"up",coverage:0.43,
                          target:[0.5,0.18],position:[0,0,0],direction:[0,0.6,-0.8])
        let plan=PatchPlan(id:UUID().uuidString,scene:UUID().uuidString,title:"Room",
                      expires:Date().timeIntervalSince1970*1000+30000,tasks:[target])
        XCTAssertTrue(plan.valid)
        var guide=PatchGuide(plan:plan)
        let view=GuideFrame(time:1,position:.zero,forward:GuideFrame.direction(0,20))
        let instruction=GuideInstruction(cue:.sweepRight,accepting:true,save:true)
        XCTAssertNil(guide.coach(view,instruction).target)
        XCTAssertEqual(guide.coach(view,GuideInstruction(cue:.slow)).cue,.slow)
        guide.saved(view)
        XCTAssertFalse(guide.done)
        guide.alignment=AlignmentEstimate([0,0,0,0],time:0)
        XCTAssertEqual(guide.coach(view,instruction).cue,.patchStart)
        var later=view
        later.time=17
        XCTAssertNil(guide.coach(later,instruction).target)
        guide.saved(view)
        var other=view
        other.time=2
        other.position=view.forward*0.3
        guide.saved(other)
        XCTAssertFalse(guide.done)
        other.position=SIMD3(0.25,0,0)
        guide.saved(other)
        XCTAssertTrue(guide.done)
        XCTAssertNil(AlignmentEstimate([.nan,0,0,0],time:0))
    }

    private func patch() -> PatchGuide {
        let item = PatchTarget(frame:7,source:nil,shot:7,aim:"level",coverage:0.6,
                               target:[0.5,0.5],position:[0,1.35,0],direction:[0,0,-1])
        var patch = PatchGuide(plan:PatchPlan(id:UUID().uuidString,scene:UUID().uuidString,title:"Room",
                            expires:Date().timeIntervalSince1970*1000+60000,tasks:[item]))
        patch.alignment=AlignmentEstimate([0,0,0,0],time:0)
        return patch
    }

    func testPatchOnlyCountsHorizontalMotionAndWrittenImages() {
        var patch = patch()
        let normal = GuideInstruction(cue:.aim, accepting:true)
        let first = frame(1,pitch:0)
        XCTAssertTrue(patch.needsKeyframe(first))
        XCTAssertNil(patch.coach(first,normal).patchProgress)
        patch.saved(first)
        var forward = frame(1.5,z:-0.23,pitch:0)
        forward.position.y += 0.30
        patch.saved(forward)
        XCTAssertEqual(patch.coach(forward,normal).patchProgress,0)
        let half = frame(2,x:-0.08,pitch:0)
        XCTAssertEqual(patch.coach(half,normal).patchProgress,0.5)
        XCTAssertTrue(patch.coach(half,normal).detail.contains("8 cm"))
        XCTAssertFalse(patch.needsKeyframe(half))
        let last = frame(2.5,x:-0.165,pitch:0)
        XCTAssertEqual(patch.coach(last,normal).cue,.patchHold)
        XCTAssertTrue(patch.needsKeyframe(last))
        XCTAssertFalse(patch.done)
        patch.saved(last)
        XCTAssertTrue(patch.done)
        XCTAssertFalse(patch.needsKeyframe(last))
        XCTAssertFalse(patch.ready(frames:17))
        XCTAssertTrue(patch.ready(frames:18))
    }

    func testPatchEndpointsObeyQualityAndCaptureInterval() {
        var guide = CaptureGuide()
        var patch = patch()
        func observe(_ f: GuideFrame) -> GuideInstruction {
            guide.inspect(f, patch:true, patchKeyframe:patch.needsKeyframe(f))
        }
        XCTAssertFalse(observe(frame(0,pitch:0)).save)
        let first = frame(0.3,pitch:0)
        XCTAssertTrue(observe(first).save)
        guide.didSave(first)
        patch.saved(first)
        let next = frame(1.0,x:0.149,pitch:0)
        XCTAssertTrue(observe(next).save)
        guide.didSave(next)
        patch.saved(next)
        XCTAssertFalse(observe(frame(1.1,x:0.162,pitch:0)).save)
        var last = frame(1.4,x:0.162,pitch:0)
        XCTAssertTrue(observe(last).save)
        last.time=1.8
        last.light = .dark
        XCTAssertFalse(observe(last).save)
        XCTAssertNil(patch.coach(last, GuideInstruction(cue:.dark)).patchProgress)
    }

    func testPatchRechecksPoseAfterTimeoutAndRealignment() {
        var patch = patch()
        let normal = GuideInstruction(cue:.aim)
        patch.saved(frame(10,pitch:0))
        let other = frame(16,x:0.21,pitch:0)
        XCTAssertNil(patch.coach(other,normal).patchProgress)
        patch.alignment = AlignmentEstimate([0,0,0,0],time:15.5)
        XCTAssertEqual(patch.coach(other,normal).cue,.patchStart)
        patch.saved(other)
        XCTAssertFalse(patch.done)
        patch.alignment = AlignmentEstimate([Float.pi/2,0,0,0],time:16.1)
        let rotated = frame(17,x:0.21,z:0.2,yaw:-90,pitch:0)
        XCTAssertEqual(patch.coach(rotated,normal).cue,.patchStart)
        patch.saved(rotated)
        XCTAssertFalse(patch.done)
        XCTAssertEqual(patch.coach(frame(26,z:0.45,yaw:-90,pitch:0),normal).cue,.patchStart)
    }

    private func framedTarget() -> PatchTarget {
        var packed = [UInt8](repeating:0,count:1152)
        var tiles = [UInt8](repeating:81,count:576)
        for y in 36..<60 {
            for x in 32..<64 {
                packed[y*12+x/8] |= 128 >> (x%8)
                tiles[y/4*24+x/4] -= 1
            }
        }
        let rim: [SIMD3<Float>] = (0..<16).map { i in
            let a = Float(i)*Float.pi/8
            return SIMD3(0.24*cos(a),0.18*sin(a),-1)
        }
        return PatchTarget(frame:1,source:nil,shot:1,aim:"level",coverage:1-768.0/9216,
            target:[0.5,0.5],position:[0,1.35,0],direction:[0,0,-1],
            tiles:String(decoding:tiles,as:UTF8.self),
            missingMask:packed.map { String(format:"%02x",$0) }.joined(),
            framing:PatchFraming(rim:rim,forward:SIMD3(0,0,-1),up:SIMD3(0,1,0),
                                 lens:SIMD4(1,1,0.5,0.5),near:0.6,far:2.0))
    }

    private func framedGuide(stations: [PatchStation]? = nil) -> PatchGuide {
        var target = framedTarget()
        target.framing?.stations = stations
        var guide=PatchGuide(plan:PatchPlan(id:UUID().uuidString,scene:UUID().uuidString,title:"Room",
            expires:Date().timeIntervalSince1970*1000+30000,tasks:[target]))
        guide.alignment=AlignmentEstimate([0,0,0,0],time:0)
        return guide
    }

    private func exposure(_ time:Double, x:Float=0, z:Float=0, yaw:Float=0) -> GuideFrame {
        var f=frame(time,x:x,z:z,yaw:yaw,pitch:0)
        let up=SIMD3<Float>(0,1,0)
        f.lens=GuideLens(right:simd_cross(f.forward,up),up:up,k:SIMD4(1,1,0.5,0.5))
        return f
    }

    func testPassivePatchPreviewNeedsMatchingSelection() throws {
        let a=PatchStation(frame:1,offset:.zero), b=PatchStation(frame:2,offset:SIMD3(0.23,0,0))
        let task=try XCTUnwrap(framedGuide(stations:[a,b]).current)
        var extra = task
        extra.framing?.stations = []
        let data = try JSONEncoder().encode(extra)
        var copy = try XCTUnwrap(JSONSerialization.jsonObject(with:data) as? [String:Any])
        copy["frame"] = 2
        extra = try JSONDecoder().decode(PatchTarget.self,from:JSONSerialization.data(withJSONObject:copy))
        let plan=PatchPlan(id:UUID().uuidString,scene:UUID().uuidString,title:"Example",expires:Date().timeIntervalSince1970*1000+30000,tasks:[task,extra])
        XCTAssertEqual(task.lateralCM,23)
        XCTAssertEqual(plan.recommended,[1])
        XCTAssertEqual(MacReply(previewID:plan.id,suggestion:plan).preview(reusing:nil),plan)
        XCTAssertEqual(MacReply(previewID:plan.id).preview(reusing:plan),plan)
        XCTAssertNil(MacReply().preview(reusing:plan))
        XCTAssertNil(MacReply(previewID:"stale").preview(reusing:plan))
        XCTAssertNil(MacReply(plan:plan,previewID:plan.id).preview(reusing:plan))
        XCTAssertTrue(PatchSelection(id:plan.id,frames:[1,2]).matches(plan))
        XCTAssertFalse(PatchSelection(id:plan.id,frames:[2]).matches(plan))
        XCTAssertFalse(PatchSelection(id:"old",frames:[1,2]).matches(plan))
    }

    func testAnglesAndOffsetsUseGravityAndShortestTurn() throws {
        for sign:Float in [-1,1] {
            let eye=frame(1,yaw:sign*178,pitch:-12)
            let target=eye.position+GuideFrame.direction(-sign*175,16)
            var goal=CameraGoal(eye,aiming:target)
            XCTAssertEqual(try XCTUnwrap(goal.turn),sign*7,accuracy:0.001)
            XCTAssertEqual(goal.tilt,28,accuracy:0.001)
            let other=frame(1,yaw:90*sign,pitch:-40)
            goal.locate(other.position+SIMD3(1,0.21,0.3),eye:other)
            guard case .offset(let v)=goal.position else { return XCTFail("missing station") }
            XCTAssertEqual(v.x,sign*0.3,accuracy:0.001)
            XCTAssertEqual(v.y,0.21,accuracy:0.001)
            XCTAssertEqual(v.z,sign,accuracy:0.001)
        }
    }

    func testNormalScanGuidesPitchAndLetsPhotographerChooseEitherSide() throws {
        var guide=CaptureGuide()
        let initial=guide.inspect(frame(0,pitch:0))
        XCTAssertEqual(try XCTUnwrap(initial.goal).tilt,-23,accuracy:0.01)
        guide.didSave(frame(0.3))
        let goal=try XCTUnwrap(guide.inspect(frame(1)).goal)
        XCTAssertEqual(goal.position,.chooseSide(0.32))
        for sign:Float in [-1,1] {
            let next=try XCTUnwrap(guide.inspect(frame(2,x:sign*0.13)).goal)
            guard case .offset(let v)=next.position else { return XCTFail("missing lateral target") }
            XCTAssertEqual(v.x,sign*0.19,accuracy:0.001)
            XCTAssertEqual(v.z,0,accuracy:0.001)
        }
        var lost=frame(3)
        lost.tracking = .lost
        XCTAssertNil(guide.inspect(lost).goal)
    }

    func testFreePatchRecordsWithoutLocationOrPreview() throws {
        let plan=framedGuide().plan
        let noPreview=PatchSelection(id:plan.id,frames:[1],walk:true)
        XCTAssertFalse(noPreview.live)
        XCTAssertTrue(PatchSelection(id:plan.id,frames:[1],walk:true,sceneGuide:true).live)
        var guide=CaptureGuide()
        var tracker=WalkPatchTracker(plan:plan)
        for i in 0...20 {
            let f=exposure(Double(i)/2,x:Float(i)*0.06,yaw:105)
            let action=guide.inspect(f,walk:true)
            XCTAssertNil(action.goal)
            XCTAssertNil(action.target)
            if action.save {
                guide.didSave(f)
                tracker.saved(f)
            }
        }
        XCTAssertTrue(guide.coverage.canBuildWalk)
        XCTAssertTrue(tracker.seen.isEmpty)
    }

    func testFreePatchLateMatchCanMarkSeveralPinnedPhotosTogether() throws {
        let a=framedTarget()
        let b=PatchTarget(frame:7,source:nil,shot:7,aim:a.aim,coverage:a.coverage,target:a.target,
            position:[0.03,1.35,0],direction:a.direction,tiles:a.tiles,missingMask:a.missingMask,framing:a.framing)
        let plan=PatchPlan(id:UUID().uuidString,scene:UUID().uuidString,title:"Room",
            expires:Date().timeIntervalSince1970*1000+30000,tasks:[b,a])
        var tracker=WalkPatchTracker(plan:plan)
        tracker.saved(exposure(1,x:-0.08,yaw:6))
        tracker.saved(exposure(2,x:0.08,yaw:-6))
        XCTAssertTrue(tracker.seen.isEmpty)
        tracker.located(try XCTUnwrap(AlignmentEstimate([0,0,0,0],time:3)))
        XCTAssertEqual(tracker.seen,[7,1])
        tracker.saved(exposure(30,x:3,yaw:90))
        tracker.located(try XCTUnwrap(AlignmentEstimate([0,0,0,0],time:30)))
        XCTAssertEqual(tracker.seen,[7,1])
    }

    func testFreePatchChecksParallaxAndQualityBeforeMarking() throws {
        var tracker=WalkPatchTracker(plan:framedGuide().plan)
        tracker.located(try XCTUnwrap(AlignmentEstimate([0,0,0,0],time:0)))
        tracker.saved(exposure(1))
        tracker.saved(exposure(2,yaw:8))
        tracker.saved(exposure(3,x:0.04))
        tracker.saved(exposure(4,x:0.18,yaw:120))
        var bad=exposure(5,x:0.18)
        bad.light = .dark
        tracker.saved(bad)
        bad=exposure(6,x:0.18)
        bad.tracking = .lost
        tracker.saved(bad)
        bad=exposure(7,x:0.18)
        bad.lens=nil
        tracker.saved(bad)
        tracker.saved(exposure(2,x:0.18))
        XCTAssertTrue(tracker.seen.isEmpty)
        var raised=exposure(8)
        raised.position.y += 0.16
        tracker.saved(raised)
        XCTAssertEqual(tracker.seen,[1])
    }

    func testFreePatchDoesNotMixStaleAndFreshCoordinates() throws {
        var tracker=WalkPatchTracker(plan:framedGuide().plan)
        tracker.saved(exposure(0))
        tracker.saved(exposure(17,x:0.16))
        tracker.located(try XCTUnwrap(AlignmentEstimate([0,0,0,0],time:17)))
        XCTAssertTrue(tracker.seen.isEmpty)
        tracker.saved(exposure(33))
        tracker.saved(exposure(34,x:0.16))
        tracker.located(try XCTUnwrap(AlignmentEstimate([0,0,0,0],time:16)))
        XCTAssertTrue(tracker.seen.isEmpty)
        tracker.located(try XCTUnwrap(AlignmentEstimate([0,0,0,0],time:35)))
        XCTAssertEqual(tracker.seen,[1])
    }

    func testPatchGoalUsesOnlyPitchBeforeMatchAndReturnsToAnchorAfterExpiry() throws {
        let a=PatchStation(frame:12,offset:.zero,aim:GuideFrame.direction(25,-12))
        let b=PatchStation(frame:13,offset:SIMD3(0.23,0,0))
        var plan=framedGuide(stations:[a,b]).plan
        plan.anchor=PatchAnchor(frame:7,source:UUID().uuidString,shot:7,pitch:-10)
        XCTAssertTrue(plan.valid)
        var guide=PatchGuide(plan:plan)
        let normal=GuideInstruction(cue:.aim)
        let cold=try XCTUnwrap(guide.coach(exposure(0),normal).goal)
        XCTAssertNil(cold.turn)
        XCTAssertEqual(cold.position,.localize)
        XCTAssertEqual(cold.tilt,-10)
        guide.alignment=AlignmentEstimate([0,0,0,0],time:1)
        let far=try XCTUnwrap(guide.coach(exposure(2,x:-1.7),normal).goal)
        XCTAssertEqual(far.station,12)
        XCTAssertEqual(try XCTUnwrap(far.turn),25,accuracy:0.01)
        XCTAssertEqual(far.pitch,-12,accuracy:0.01)
        guard case .offset(let offset)=far.position else { return XCTFail("station missing") }
        XCTAssertEqual(offset.x,1.7,accuracy:0.001)
        guide.saved(exposure(3))
        let side=try XCTUnwrap(guide.coach(exposure(4,x:0.06),normal).goal)
        guard case .offset(let shift)=side.position else { return XCTFail("second angle missing") }
        XCTAssertEqual(side.station,13)
        XCTAssertEqual(shift.x,0.10,accuracy:0.001)
        let expired=try XCTUnwrap(guide.coach(exposure(17),normal).goal)
        XCTAssertEqual(expired.position,.localize)
        XCTAssertNil(expired.turn)
        var bad=a
        bad.aim=SIMD3(2,0,0)
        XCTAssertFalse(framedGuide(stations:[bad,b]).plan.valid)
    }

    func testGuidedPairRejectsDistantOrOffAngleStartsAndAllowsManualChoice() throws {
        let a=PatchStation(frame:12,offset:.zero,aim:SIMD3(0,0,-1))
        let b=PatchStation(frame:13,offset:SIMD3(0.23,0,0),aim:GuideFrame.direction(-12,0))
        var guide=framedGuide(stations:[a,b])
        let away=exposure(1,z:0.4)
        XCTAssertEqual(guide.coach(away,GuideInstruction(cue:.aim)).cue,.patchPosition)
        XCTAssertFalse(guide.needsKeyframe(away))
        guide.saved(away)
        XCTAssertFalse(guide.needsKeyframe(exposure(1.2,yaw:7)))
        XCTAssertTrue(guide.needsKeyframe(exposure(1.3,yaw:3)))
        XCTAssertEqual(guide.coach(exposure(1.4),GuideInstruction(cue:.aim)).cue,.patchStart)
        guide.saved(exposure(1.5))
        XCTAssertEqual(guide.coach(exposure(1.6),GuideInstruction(cue:.aim)).cue,.sidePass)
        guide.useStations=false
        XCTAssertTrue(guide.needsKeyframe(away))
        guide.saved(away)
        XCTAssertNil(guide.coach(exposure(2,z:0.4),GuideInstruction(cue:.aim)).patchSide)
        guide.useStations=true
        XCTAssertFalse(guide.needsKeyframe(away))
    }

    func testProjectedGapFollowsOrientationCropAndAlignment() throws {
        var guide = framedGuide()
        let cam = exposure(1)
        let area = try XCTUnwrap(guide.projection(cam,display:.identity))
        XCTAssertEqual(area.center,CGPoint(x:0.5,y:0.5))
        XCTAssertEqual(area.paths.count,1)
        XCTAssertEqual(area.paths[0].count,2*(32+24))
        let rect = area.paths[0].reduce(CGRect.null) { $0.union(CGRect(origin:$1,size:.zero)) }
        XCTAssertEqual(rect.width,1.0/3.0,accuracy:0.0001)
        XCTAssertEqual(rect.height,0.25,accuracy:0.0001)
        let portrait = CGAffineTransform(a:0,b:1,c:-1.4,d:0,tx:1.2,ty:0)
        let shifted = try XCTUnwrap(guide.projection(exposure(1,x:0.06),display:portrait))
        XCTAssertEqual(shifted.center.x,0.5,accuracy:0.0001)
        XCTAssertLessThan(shifted.center.y,0.45)
        XCTAssertNil(guide.projection(exposure(17),display:.identity))
        XCTAssertNil(guide.projection(exposure(1,yaw:180),display:.identity))
        XCTAssertNil(guide.projection(exposure(1,z:-0.45),display:.identity))
        var lost=cam
        lost.tracking = .lost
        XCTAssertNil(guide.projection(lost,display:.identity))
        guide.alignment=nil
        XCTAssertNil(guide.projection(cam,display:.identity))
    }

    func testSpotExposureDoesNotCountClippedEndpoints() throws {
        var guide=framedGuide()
        var cam=exposure(1)
        let region=try XCTUnwrap(guide.projection(cam,display:.identity))
        cam.patchLight = region.light(width:400,height:300) { x,y in
            abs(x-200)<=16 && abs(y-150)<=16 ? 255 : 120
        }
        XCTAssertEqual(cam.patchLight,.washedOut)
        let caution=guide.coach(cam,GuideInstruction(cue:.aim,accepting:true,save:true))
        XCTAssertEqual(caution.cue,.patchGlare)
        XCTAssertFalse(caution.save)
        XCTAssertFalse(guide.needsKeyframe(cam))
        guide.saved(cam)
        var next=exposure(2,x:0.19)
        XCTAssertEqual(guide.coach(next,GuideInstruction(cue:.aim)).cue,.patchStart)
        guide.saved(next)
        next=exposure(3)
        next.patchLight=region.light(width:400,height:300) { _,_ in 8 }
        XCTAssertEqual(guide.coach(next,GuideInstruction(cue:.aim)).cue,.patchDark)
        guide.saved(next)
        XCTAssertFalse(guide.done)
        let other=try XCTUnwrap(guide.projection(exposure(3,x:0.19),display:.identity))
        XCTAssertEqual(other.light(width:400,height:300) { x,_ in x<100 ? 255 : 120 },.good)
        next.patchLight = .good
        guide.saved(next)
        XCTAssertTrue(guide.done)
        XCTAssertNil(guide.projection(next,display:.identity))
    }

    func testPatchCalibrationMustMatchTheMarkAndMask() throws {
        var task=framedTarget()
        let decoded = try JSONDecoder().decode(PatchTarget.self,from:JSONEncoder().encode(task))
        XCTAssertEqual(decoded,task)
        XCTAssertTrue(decoded.valid)
        XCTAssertEqual(decoded.gapCells.count,768)
        task.missingMask=nil
        XCTAssertFalse(task.valid)
        task=framedTarget()
        let original=try XCTUnwrap(task.framing)
        for wrong in [
            PatchFraming(rim:[],forward:original.forward,up:original.up,lens:original.lens,near:0.5,far:2),
            PatchFraming(rim:original.rim,forward:original.forward,up:original.forward,lens:original.lens,near:0.5,far:2),
            PatchFraming(rim:original.rim,forward:original.forward,up:original.up,lens:original.lens,near:2,far:0.5),
            PatchFraming(rim:original.rim,forward:original.forward,up:original.up,lens:SIMD4(1,1,0.2,0.5),near:0.5,far:2)] {
            task.framing=wrong
            XCTAssertFalse(task.valid)
        }
    }

    func testPatchFollowsTheSubjectAndRejectsLostNearEdge() throws {
        var guide=framedGuide()
        let normal=GuideInstruction(cue:.aim)
        let first=exposure(1)
        let native=try XCTUnwrap(guide.coach(first,normal).framing)
        XCTAssertEqual(native.gapPercent,100)
        XCTAssertEqual(native.rimPercent,100)
        XCTAssertEqual(native.gapCount,768)
        XCTAssertEqual(native.gap.count,12)
        XCTAssertFalse(guide.needsKeyframe(frame(1,pitch:0))) // no sensor intrinsics
        XCTAssertEqual(guide.coach(exposure(1,z:-0.45),normal).cue,.patchPosition)
        guide.saved(first)
        let lost=exposure(2,x:0.41)
        let drift=guide.coach(lost,normal)
        XCTAssertFalse(drift.aligned)
        XCTAssertFalse(try XCTUnwrap(drift.framing).mark)
        XCTAssertLessThan(try XCTUnwrap(drift.framing).gapPercent,70)
        XCTAssertFalse(guide.needsKeyframe(lost))
        guide.saved(lost)
        XCTAssertFalse(guide.done)
        let shift=exposure(3,x:0.19)
        let dot=try XCTUnwrap(guide.coach(shift,normal).target)
        XCTAssertLessThan(dot.x,shift.position.x)
        let second=exposure(3,x:0.19,yaw:shift.looking(at:dot).bearing)
        XCTAssertTrue(guide.needsKeyframe(second))
        XCTAssertEqual(guide.coach(second,normal).cue,.patchHold)
        XCTAssertFalse(guide.done)
        guide.saved(second)
        XCTAssertTrue(guide.done)
    }

    func testPatchRejectsDifferentPartsOfTheSameHole() {
        let first=PatchFit(mark:true,gap:[0x00ff_ffff],rim:0x0ff,gapCount:32,rimCount:16)
        let other=PatchFit(mark:true,gap:[0xffff_ff00],rim:0x0ff,gapCount:32,rimCount:16)
        let edge=PatchFit(mark:true,gap:first.gap,rim:0xff00,gapCount:32,rimCount:16)
        XCTAssertTrue(first.fits && other.fits && edge.fits)
        XCTAssertFalse(first.overlaps(other))
        XCTAssertFalse(first.overlaps(edge))
        XCTAssertTrue(first.overlaps(first))
    }

    func testStationValidationAndCloseRangeFallback() throws {
        let a = PatchStation(frame:1,offset:.zero), b = PatchStation(frame:2,offset:SIMD3(0.2,0,0))
        let pair = framedGuide(stations:[a,b]).plan
        let copy = try JSONDecoder().decode(PatchPlan.self,from:JSONEncoder().encode(pair))
        XCTAssertEqual(pair,copy)
        XCTAssertTrue(copy.valid)
        XCTAssertTrue(framedGuide(stations:[]).plan.valid)
        for bad in [[a],[a,a],[a,b,a],[a,PatchStation(frame:0,offset:b.offset)],
                    [a,PatchStation(frame:2,offset:SIMD3(0,0.2,0))],
                    [a,PatchStation(frame:2,offset:SIMD3(0.2,0,0.5))],
                    [a,PatchStation(frame:2,offset:SIMD3(0.1,0,0))]] {
            XCTAssertFalse(framedGuide(stations:bad).plan.valid)
        }
        let near = framedGuide(stations:[]).coach(exposure(1,z:-0.45),GuideInstruction(cue:.aim))
        XCTAssertEqual(near.cue,.patchPosition)
        XCTAssertTrue(near.detail.contains("cm"))
        XCTAssertNil(near.patchSide)
        var close = exposure(1)
        close.focus = close.position + 0.16 * close.forward
        let warning = framedGuide().coach(close,GuideInstruction(cue:.tooClose))
        XCTAssertEqual(warning.cue,.tooClose)
        XCTAssertTrue(warning.detail.contains("30 cm"))
        XCTAssertFalse(warning.save)
    }

    func testStationDirectionUsesSavedStartAndCurrentAlignment() throws {
        let pair=[PatchStation(frame:1,offset:SIMD3(-0.1,0,0)),PatchStation(frame:2,offset:SIMD3(0.1,0,0))]
        let normal=GuideInstruction(cue:.aim)
        for sign:Float in [-1,1] {
            var guide=framedGuide(stations:pair)
            let match=try XCTUnwrap(AlignmentEstimate([.pi/2,0.4,0.3,-0.2],time:0))
            guide.alignment=match
            func sample(_ t:Double, _ x:Float) -> GuideFrame {
                var f=exposure(t,x:x,yaw:-90)
                f.position=match.rotation.act(f.position)+match.translation
                return f
            }
            let first=sample(1,0.1*sign)
            XCTAssertEqual(guide.coach(first,normal).cue,.patchStart)
            XCTAssertNil(guide.coach(first,normal).patchSide)
            guide.saved(first)
            let direction:PatchSide = sign>0 ? .left : .right
            XCTAssertEqual(guide.coach(first,normal).patchSide,direction)
            XCTAssertEqual(guide.coach(sample(2,-0.02*sign),normal).patchSide,direction)
            XCTAssertNil(guide.coach(sample(2,0.14*sign),normal).patchSide)
            XCTAssertNil(guide.coach(sample(2,0),GuideInstruction(cue:.dark)).patchSide)
            XCTAssertNil(guide.coach(sample(12,0),normal).patchSide)
            XCTAssertNil(guide.coach(sample(16,0),normal).patchSide)
            let last=sample(3,-0.1*sign)
            XCTAssertNil(guide.coach(last,normal).patchSide)
            XCTAssertFalse(guide.done)
            guide.saved(last)
            XCTAssertTrue(guide.done)
        }
        var other=framedGuide(stations:pair)
        let first=exposure(1,z:0.3)
        XCTAssertTrue(other.coach(exposure(1,z:0.3,yaw:45),normal).detail.contains("Reference slot"))
        other.saved(first)
        XCTAssertNil(other.coach(first,normal).patchSide)
        XCTAssertTrue(other.coach(exposure(2,x:2),normal).detail.contains("Left"))
        XCTAssertTrue(other.coach(exposure(2,x:2,yaw:180),normal).detail.contains("Right"))
        XCTAssertFalse(other.coach(exposure(17,x:2),normal).detail.contains("Left"))
    }

    func testSpokenStationDirectionMustBeStable() {
        var gate=SpokenCueGate()
        XCTAssertNil(gate.next(.sidePass,time:0,side:.left))
        XCTAssertNil(gate.next(.sidePass,time:0.55,side:.right))
        XCTAssertNil(gate.next(.sidePass,time:0.7,side:.right))
        XCTAssertTrue(gate.next(.sidePass,time:1.25,side:.right)?.contains("Right") == true)
    }

    func testPatchReprojectsSavedPhotoOnAlignmentChange() {
        var guide=framedGuide()
        guide.saved(exposure(1))
        guide.alignment=AlignmentEstimate([0,0.45,0,0],time:1.5)
        let moved=exposure(2,x:0.45)
        XCTAssertEqual(guide.coach(moved,GuideInstruction(cue:.aim)).cue,.patchStart)
        guide.saved(moved)
        XCTAssertFalse(guide.done)
        guide.alignment=AlignmentEstimate([0,0.46,0,0],time:2.5)
        guide.saved(exposure(3,x:0.64,yaw:-10))
        XCTAssertTrue(guide.done)
    }

    func testGuideLensRespectsRotatedSensorPrincipalPointAndFocalLength() {
        let delta=SIMD3<Float>(0.3,0.1,-1), axis=SIMD3<Float>(0,0,-1)
        let lens=GuideLens(right:SIMD3(0,1,0),up:SIMD3(-1,0,0),k:SIMD4(1,1.5,0.5,0.55))
        XCTAssertFalse(lens.contains(delta,forward:axis,margin:0.03))
        XCTAssertTrue(lens.contains(delta*2+axis,forward:axis,margin:0.03))
        XCTAssertFalse(lens.contains(-delta,forward:axis,margin:0.03))
    }

    func testSurfaceColoursRequireSavedViewsAndSurviveCameraMotion() throws {
        var field=SurfaceCoverage()
        let point=SIMD3<Float>(0,1.35,-1)
        func sample(_ eye:GuideFrame) throws -> SurfaceSamples {
            var grid=try XCTUnwrap(SurfaceSamples(eye))
            grid.landmark(point)
            return grid
        }
        func colours(_ grid:SurfaceSamples) -> [SurfaceState] {
            field.render(grid,display:.identity,aspect:1).cells
        }
        let center=try sample(exposure(0))
        XCTAssertEqual(colours(center).filter{$0 == .needsPass}.count,1)
        field.saved(center)
        field.saved(try sample(exposure(1,yaw:12)))
        field.saved(try sample(exposure(2,z:0.3)))
        let side=try sample(exposure(3,x:0.2))
        XCTAssertFalse(colours(side).contains(.scanned)) // Seen on screen, not written.
        field.saved(side)
        XCTAssertEqual(colours(center).filter{$0 == .scanned}.count,1)
        XCTAssertNotEqual(colours(center).firstIndex(of:.scanned),colours(side).firstIndex(of:.scanned))
        var obscured=center
        obscured.landmark(SIMD3(0,1.35,-0.55))
        XCTAssertFalse(colours(obscured).contains(.scanned))
        XCTAssertEqual(colours(center).firstIndex(of:.scanned),18*48+24)
        field=SurfaceCoverage()
        XCTAssertFalse(colours(center).contains(.scanned))
    }

    func testPlaneOcclusionClippingAndUnknownRegions() throws {
        var map=try XCTUnwrap(SurfaceSamples(exposure(0)))
        map.landmark(SIMD3(0,1.35,1))
        map.landmark(SIMD3(15,1.35,-1))
        map.landmark(SIMD3(.nan,0,0))
        map.depth(.infinity,x:24,y:18)
        map.depth(0.05,x:24,y:18)
        XCTAssertTrue(map.points.allSatisfy { $0.w==0 })
        let a=SIMD3<Float>(-1,0.35,-2), b=SIMD3<Float>(1,0.35,-2), c=SIMD3<Float>(-1,2.35,-2)
        map.triangle(a,b,c)
        XCTAssertEqual(map.points[30*48+4].w,2,accuracy:0.001)
        XCTAssertEqual(map.points[3*48+40].w,0)
        map.depth(0.9,x:4,y:30)
        map.triangle(c,b,a)
        XCTAssertEqual(map.points[30*48+4].w,0.9,accuracy:0.001)
        var floor=try XCTUnwrap(SurfaceSamples(exposure(1)))
        floor.triangle(SIMD3(-2,1,-2),SIMD3(2,1,-2),SIMD3(0,1,1))
        XCTAssertTrue(floor.points.prefix(18*48).allSatisfy { $0.w==0 })
        XCTAssertTrue(floor.points.suffix(12*48).contains { $0.w>0 })
        var lost=exposure(2)
        lost.tracking = .lost
        XCTAssertNil(SurfaceSamples(lost))
        lost=exposure(3)
        lost.light = .dark
        XCTAssertNil(SurfaceSamples(lost))
    }

    func testCoverageHintsRespectDisplayRotationAndCrop() throws {
        var field=SurfaceCoverage()
        func leftBand(_ t:Double) throws -> SurfaceSamples {
            var grid=try XCTUnwrap(SurfaceSamples(exposure(t)))
            for y in 5..<31 {
                for x in 2..<12 { grid.depth(2,x:x,y:y) }
            }
            return grid
        }
        let first=try leftBand(0)
        XCTAssertEqual(field.render(first,display:.identity,aspect:1).tip,.none)
        XCTAssertEqual(field.render(try leftBand(1),display:.identity,aspect:1).tip,.left)
        let rotate=CGAffineTransform(a:0,b:1,c:-1,d:0,tx:1,ty:0)
        _=field.render(try leftBand(2),display:rotate,aspect:1)
        XCTAssertEqual(field.render(try leftBand(3),display:rotate,aspect:1).tip,.upper)
        let crop=CGAffineTransform(a:2,b:0,c:0,d:1,tx:-0.5,ty:0)
        let cropped=field.render(try leftBand(4),display:crop,aspect:1)
        XCTAssertTrue(cropped.cells.allSatisfy { $0 == .unknown })
        XCTAssertEqual(cropped.tip,.none)
    }

    func testWalkProjectionNeedsRecentMatchAndPreservesOriginalGap() throws {
        var tracker=WalkPatchTracker(plan:framedGuide().plan)
        XCTAssertNil(tracker.projections(exposure(0),display:.identity))
        tracker.located(try XCTUnwrap(AlignmentEstimate([0,0,0,0],time:1)))
        let first=try XCTUnwrap(tracker.projections(exposure(1),display:.identity)?.first)
        XCTAssertEqual(first.center.x,0.5,accuracy:0.001)
        var grid=try XCTUnwrap(SurfaceSamples(exposure(1)))
        XCTAssertFalse(grid.occludes(first))
        for x in 23...25 {
            for y in 17...19 { grid.depth(0.3,x:x,y:y) }
        }
        XCTAssertTrue(grid.occludes(first))
        tracker.saved(exposure(1))
        tracker.saved(exposure(2,x:0.16))
        XCTAssertEqual(tracker.seen,[1])
        let later=try XCTUnwrap(tracker.projections(exposure(3),display:.identity)?.first)
        XCTAssertEqual(first.paths,later.paths)
        XCTAssertTrue(try XCTUnwrap(tracker.projections(exposure(4,yaw:180),display:.identity)).isEmpty)
        XCTAssertNil(tracker.projections(exposure(17),display:.identity))
        var lost=exposure(5)
        lost.tracking = .lost
        XCTAssertNil(tracker.projections(lost,display:.identity))
    }
}
