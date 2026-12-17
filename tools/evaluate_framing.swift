import Foundation
import simd

private struct Input: Decodable {
    let plan: PatchPlan
    let cameras: [[Float]]
    let walk: [[Float]]?
}

private func camera(_ row: [Float]) -> GuideFrame {
    let forward = SIMD3<Float>(row[3...5]), up = SIMD3<Float>(row[6...8])
    let k = SIMD4(row[9]/row[14],row[10]/row[13],(row[11]+0.5)/row[14],(row[12]+0.5)/row[13])
    return GuideFrame(time:1,position:SIMD3<Float>(row[0...2]),forward:forward,
                      lens:GuideLens(right:simd_cross(forward,up),up:up,k:k))
}

// Independently project the entire connected region using the survey
// camera rather than the intrinsics embedded in the phone task.
private func directions(_ task: PatchTarget, _ pose: GuideFrame) -> [SIMD3<Float>] {
    let lens = pose.lens!, k = lens.k
    return task.gapCells.map { index in
        let x = ((Float(index%96)+0.5)/96-k.z)/k.x
        let y = ((Float(index/96)+0.5)/96-k.w)/k.y
        return simd_normalize(pose.forward + lens.right*x - lens.up*y)
    }
}

private func dense(_ task: PatchTarget, _ rays: [SIMD3<Float>], _ frames: [GuideFrame]) -> Int {
    let ref = task.framing!
    let count = rays.filter { ray in
        frames.allSatisfy { pose in
            let lens = pose.lens!
            return [ref.near,ref.far].allSatisfy { depth in
                let v = SIMD3<Float>(task.position) + depth*ray - pose.position
                let z = simd_dot(v,pose.forward)
                let x = lens.k.z + lens.k.x*simd_dot(v,lens.right)/z
                let y = lens.k.w - lens.k.y*simd_dot(v,lens.up)/z
                return z>0.1 && min(x,1-x,y,1-y) >= 0.03
            }
        }
    }
    return count.count*100/rays.count
}

// Preserve sensor format and focal length but hold the device upright.
// These are simulated orientations, separate from untouched input poses.
private func turn(_ frame: GuideFrame, towards aim: SIMD3<Float>) -> GuideFrame {
    let right = simd_normalize(simd_cross(aim,SIMD3<Float>(0,1,0)))
    var f = frame
    f.forward = aim
    f.lens = GuideLens(right:right,up:simd_cross(right,aim),k:frame.lens!.k)
    return f
}

// Return to recorded positions in both orders. Only the orientation is
// simulated. Use the original survey positions and lenses independently of
// the packet, then check the actual Swift cues and write confirmations.
private func checkPair(_ plan:PatchPlan, _ shots:[GuideFrame], _ rays:[SIMD3<Float>]) -> [String:Any]? {
    let task = plan.tasks[0]
    guard let pair = task.framing?.stations else { return nil }
    guard pair.count == 2 else { return ["frames":[]] }
    let axis = simd_normalize(simd_cross(SIMD3<Float>(task.direction),SIMD3<Float>(0,1,0)))
    let hint = GuideInstruction(cue:.aim)
    var correct=0, completed=0, minimum=100
    var span:Float=0
    for index in [0,1] {
        var guide=PatchGuide(plan:plan)
        guide.alignment=AlignmentEstimate([0,0,0,0],time:0)
        var frames=[GuideFrame]()
        for station in [pair[index],pair[1-index]] {
            guard shots.indices.contains(station.frame-1) else { break }
            let actual=shots[station.frame-1]
            let delta=actual.position-SIMD3<Float>(task.position)
            guard simd_distance(delta,station.offset)<0.0001 else { break }
            var f=turn(actual,towards:GuideFrame.direction(actual.bearing,0))
            f.time=Double(frames.count+1)
            guard let dot=guide.coach(f,hint).target else { break }
            f=turn(f,towards:simd_normalize(dot-f.position))
            guard guide.needsKeyframe(f) else { break }
            if let start=frames.first {
                let d=simd_dot(f.position-start.position,axis)
                span=abs(d)
                let side:PatchSide = d>0 ? .right : .left
                if guide.coach(start,hint).patchSide == side { correct+=1 }
            }
            frames.append(f)
            guide.saved(f)
        }
        if guide.done {
            completed+=1
            minimum=min(minimum,dense(task,rays,frames))
        }
    }
    var result:[String:Any]=["frames":pair.map(\.frame),"trials":2,"completed":completed,
                             "correctDirections":correct,"lateralCm":Int((span*100).rounded())]
    if completed>0 { result["minimumSharedPercent"]=minimum }
    return result
}

private func replay(_ input: Input, _ task: PatchTarget, _ shots: [GuideFrame]) -> [String:Any] {
    let ref = shots[task.frame-1], rays = directions(task,ref)
    let plan = PatchPlan(id:input.plan.id,scene:input.plan.scene,title:"",expires:input.plan.expires,tasks:[task])
    let identity = AlignmentEstimate([0,0,0,0],time:0)!
    var guide = PatchGuide(plan:plan)
    guide.alignment = identity
    let normal = GuideInstruction(cue:.aim)
    var old = 0, new = 0, oldMisses = 0, newMisses = 0, minNew = 100
    for frame in shots where (-52...24).contains(frame.pitch) {
        let original = identity.desired(task,from:frame)
        let legacy = original.distance<=1.4 && simd_dot(frame.forward,original.direction)>0.978
        let updated = guide.needsKeyframe(frame)
        if legacy || updated {
            let rate = dense(task,rays,[frame])
            if legacy { old += 1; if rate<70 { oldMisses += 1 } }
            if updated { new += 1; if rate<70 { newMisses += 1 }; minNew=min(minNew,rate) }
        }
    }
    var placed = 0, oldShort = 0, guided = 0, short = 0, minimum = 100
    for frame in shots {
        let fixed = identity.desired(task,from:frame)
        guard fixed.distance<=1.4 else { continue }
        placed += 1
        let original = turn(frame,towards:fixed.direction)
        if dense(task,rays,[original])<70 { oldShort += 1 }
        guard let dot = guide.coach(original,normal).target else { continue }
        let aimed = turn(frame,towards:simd_normalize(dot-frame.position))
        guard guide.needsKeyframe(aimed) else { continue }
        guided += 1
        let rate = dense(task,rays,[aimed])
        minimum = min(minimum,rate)
        if rate<70 { short += 1 }
    }
    // Separate synthetic check: aim the sensor at the guidance dot at two
    // locations 18 cm apart. No assumption about real-world walkable space.
    let ray = SIMD3<Float>(task.direction)
    let flat = SIMD3(ray.x,0,ray.z)
    let horizontal = simd_length_squared(flat)>0.01 ? simd_normalize(flat) : GuideFrame.direction(ref.bearing,0)
    let side = simd_cross(horizontal,SIMD3<Float>(0,1,0))
    var pairs = 0, minPair = 100, trials = 0
    for back:Float in [0,0.2,0.4,0.6] {
        for delta:Float in [-0.18,0.18] {
            trials += 1
            var probe = guide
            var frames = [GuideFrame]()
            for shift in [0,delta] {
                // Start level: a reference shot outside the permitted pitch
                // first receives a tilt correction, not a target dot.
                var f = turn(ref,towards:horizontal)
                f.time = shift == 0 ? 1 : 2
                f.position += shift*side - back*horizontal
                guard let dot = probe.coach(f,normal).target else { break }
                f = turn(f,towards:simd_normalize(dot-f.position))
                frames.append(f)
                probe.saved(f)
            }
            if probe.done {
                pairs += 1
                minPair = min(minPair,dense(task,rays,frames))
            }
        }
    }
    var result:[String:Any] = ["frame":task.frame,"gapPixels":rays.count,"legacyEligible":old,
        "legacyBelow70":oldMisses,"eligible":new,"below70":newMisses,"simulatedPairs":pairs,"trials":trials]
    result["simulatedAiming"] = ["positions":placed,"legacyBelow70":oldShort,"eligible":guided,
                                 "below70":short,"minimumPercent":guided>0 ? minimum : nil]
    if pairs>0 { result["minimumSharedPercent"] = minPair }
    result["stations"]=checkPair(plan,shots,rays)
    if new>0 { result["minimumPercent"] = minNew }
    return result
}

@main struct EvaluateFraming {
    static func main() throws {
        let input = try JSONDecoder().decode(Input.self,from:FileHandle.standardInput.readDataToEndOfFile())
        guard input.plan.valid else { throw CocoaError(.fileReadCorruptFile) }
        let shots = input.cameras.map(camera)
        let results = input.plan.tasks.compactMap { $0.framing == nil ? nil : replay(input,$0,shots) }
        var report:[String:Any] = ["cameras":shots.count,"tasks":input.plan.tasks.count,"framed":results]
        if let walk=input.walk {
            // Replay only the new views, with their original camera axes.
            // The fused poses already use room coordinates. Assume a match
            // every two seconds and four written frames per second.
            var tracker=WalkPatchTracker(plan:input.plan)
            var spin=WalkPatchTracker(plan:input.plan)
            let origin=camera(walk[0]).position
            var first=[String:Int](), outlined=[String:Int]()
            for (i,row) in walk.enumerated() {
                var view=camera(row)
                view.time=Double(i)/4
                tracker.saved(view)
                var fixed=view
                fixed.position=origin
                spin.saved(fixed)
                if i%8==7, let estimate=AlignmentEstimate([0,0,0,0],time:view.time) {
                    tracker.located(estimate)
                    spin.located(estimate)
                }
                // Count candidate outlines in the full image before any
                // live occlusion checks or orientation-specific cropping.
                for gap in tracker.projections(view,display:.identity) ?? [] {
                    outlined[String(gap.frame),default:0]+=1
                }
                for frame in tracker.seen where first[String(frame)] == nil { first[String(frame)]=i+1 }
            }
            report["walk"]=["frames":walk.count,"firstSeen":first,"outlined":outlined,"stationary":spin.seen.sorted()] as [String:Any]
        }
        let data = try JSONSerialization.data(withJSONObject:report,options:[.sortedKeys])
        print(String(decoding:data,as:UTF8.self))
    }
}
