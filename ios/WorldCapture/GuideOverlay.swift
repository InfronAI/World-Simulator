import SwiftUI

private let amber = Color(red: 1, green: 0.77, blue: 0.45)

struct CoverageDial: View {
    var coverage: GuideCoverage
    var heading: Float
    var target: Int? = nil
    var body: some View {
        Canvas { context, size in
            let center = CGPoint(x: size.width/2, y: size.height/2)
            let radius = min(size.width, size.height) * 0.411
            let width = max(3, radius * 0.18)
            for i in 0..<GuideCoverage.directions {
                let angle = Double(i)*30 - 90
                let lamp = 1 << i
                let filled = coverage.seen & lamp != 0
                let paired = coverage.multiple & lamp != 0
                var arc = Path()
                arc.addArc(center: center, radius: radius, startAngle: .degrees(angle-11.5),
                           endAngle: .degrees(angle+11.5), clockwise: false)
                let color: Color = i == target ? amber : filled ? mint : .white.opacity(0.24)
                context.stroke(arc, with: .color(color), style: .init(lineWidth: width, lineCap: .butt))
                if paired {
                    var inside = Path()
                    inside.addArc(center: center, radius: radius - width, startAngle: .degrees(angle-10),
                                  endAngle: .degrees(angle+10), clockwise: false)
                    context.stroke(inside, with: .color(mint), lineWidth: 1.5)
                }
            }
            context.translateBy(x: center.x,y: center.y)
            context.rotate(by: .degrees(Double(heading)))
            var arrow = Path()
            arrow.addLines([CGPoint(x: 0, y: -radius*0.59), CGPoint(x: radius*0.36, y: radius*0.37),
                            CGPoint(x: 0, y: radius*0.19), CGPoint(x: -radius*0.36, y: radius*0.37)])
            arrow.closeSubpath()
            context.fill(arrow, with: .color(.white))
        }
        .aspectRatio(1,contentMode: .fit)
        .accessibilityLabel("Captured \(coverage.count) A direction, of which \(coverage.pairs) There are already more than one of them")
    }
}

private struct AimMarker: View {
    let instruction: GuideInstruction
    let dot: CGPoint?
    let compact: Bool

    var body: some View {
        Canvas { context, size in
            let center = CGPoint(x: size.width/2,y: size.height/2)
            let r: CGFloat = compact ? 21 : 32
            let accent = instruction.cue.caution ? amber : mint
            let inside = dot.map { hypot(($0.x-0.5)*size.width, ($0.y-0.5)*size.height) <= r } ?? true
            let correct = instruction.aligned && instruction.accepting && inside
            let edge: Color = correct || instruction.cue.caution ? accent : .white
            var corners = Path()
            for i in [-1.0,1.0] {
                for j in [-1.0,1.0] {
                    let x = center.x + i*r
                    let y = center.y + j*r
                    corners.move(to: CGPoint(x: x - i*r*0.49,y:y))
                    corners.addLine(to: CGPoint(x: x - 5*i,y:y))
                    corners.addQuadCurve(to: CGPoint(x:x,y:y-5*j), control: CGPoint(x:x,y:y))
                    corners.addLine(to: CGPoint(x:x,y:y-r*0.49*j))
                }
            }
            context.stroke(corners, with: .color(.black.opacity(0.32)), lineWidth: 4.8)
            context.stroke(corners, with: .color(edge), style: .init(lineWidth: 2.5,lineCap: .round))
            let focus = CGRect(x:center.x-3,y:center.y-3,width:6,height:6)
            context.fill(Path(ellipseIn: focus), with: .color(edge))

            guard let dot, !instruction.cue.caution else { return }
            let dx = (dot.x - 0.5)*size.width
            let dy = (dot.y - 0.5)*size.height
            let length = hypot(dx,dy)
            let limitX = size.width*0.41
            let limitY = max(40,min(size.height*0.25, center.y - (compact ? 100 : 212)))
            let ratio = min(1,limitX/max(abs(dx),1),limitY/max(abs(dy),1))
            let target = CGPoint(x: center.x+dx*ratio,y: center.y+dy*ratio)
            if length*ratio > r + 22 {
                var line = Path()
                line.move(to: CGPoint(x:center.x+dx*(r+6)/length,y:center.y+dy*(r+6)/length))
                line.addLine(to: CGPoint(x:target.x-dx*17/length,y:target.y-dy*17/length))
                context.stroke(line, with: .color(.white.opacity(0.9)),
                               style: .init(lineWidth: 2, lineCap: .round, dash: [2,6]))
            }
            let halo = CGRect(x:target.x-15,y:target.y-15,width:30,height:30)
            context.fill(Path(ellipseIn:halo),with: .color(.black.opacity(0.48)))
            context.stroke(Path(ellipseIn:halo),with: .color(mint),lineWidth: 1.8)
            if ratio < 1 || length*ratio > r {
                context.translateBy(x:target.x,y:target.y)
                context.rotate(by: .radians(atan2(dy,dx)))
                var icon = Path()
                icon.addLines([CGPoint(x:-3,y:-6),CGPoint(x:3,y:0),CGPoint(x:-3,y:6)])
                context.stroke(icon, with:.color(mint), style:.init(lineWidth:3,lineCap:.round,lineJoin:.round))
            } else {
                context.fill(Path(ellipseIn:halo.insetBy(dx:9,dy:9)),with:.color(mint))
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

struct GuideOverlay: View {
    let instruction: GuideInstruction
    let dot: CGPoint?
    let floor: Bool
    @Binding var voice: Bool
    var insets = EdgeInsets()
    let review: () -> Void
    let done: () -> Void
    var live: String = ""
    var liveHint: String = ""
    var patch: PatchGuide? = nil
    var history: [ScanSummary] = []
    var area: PatchProjection?
    var confirmation: String?
    @Binding var showCoverage: Bool
    @Environment(\.verticalSizeClass) private var vertical
    private var coverage: GuideCoverage { instruction.coverage }
    private var cue: GuideCue { instruction.cue }
    private var accent: Color { cue.caution ? amber : mint }
    private var compact: Bool { vertical == .compact }
    private var complete: Bool { patch?.ready(frames:coverage.frames) ?? coverage.ready }
    private var step: Int { patch.map { min($0.index+1,$0.plan.tasks.count) } ?? (coverage.stage.rawValue+1) }

    var body: some View {
        ZStack {
            LinearGradient(colors:[.black.opacity(0.42),.clear,.clear,.black.opacity(0.48)],
                           startPoint:.top,endPoint:.bottom)
                .allowsHitTesting(false)
            if let area { PatchAreaView(area:area,dot:dot) }
            AimMarker(instruction:instruction,dot:dot,compact:compact)
            if let side=instruction.patchSide, patch != nil, cue == .sidePass {
                Image(systemName:side.symbol)
                    .font(.system(size:26,weight:.bold)).foregroundStyle(base)
                    .frame(width:52,height:52).background(mint,in:Circle())
                    .overlay(Circle().stroke(.black.opacity(0.5),lineWidth:2))
                    .offset(x:side == .left ? -100 : 100)
                    .allowsHitTesting(false).accessibilityHidden(true)
            }
            GeometryReader { frame in
                let small = !compact && frame.size.height < 650
                controls(small:small)
                    .frame(maxWidth:.infinity,maxHeight:.infinity)
            }
        }
        .foregroundStyle(.white)
    }

    private func controls(small:Bool) -> some View {
        VStack(spacing: 8) {
            topBar(small:small)
            if compact {
                HStack(alignment:.top,spacing:10) {
                    livePanel(small:true)
                    Spacer(minLength:0)
                    if let goal=instruction.goal {
                        CameraGoalView(goal:goal,compact:true).frame(maxWidth:310)
                    }
                }
            } else {
                livePanel(small:small)
                if let goal=instruction.goal { CameraGoalView(goal:goal,compact:small) }
            }
            Spacer(minLength: 0)
            if !compact && !small {
                CoverageKey(shown:$showCoverage,compact:true)
                    .frame(maxWidth:.infinity,alignment:.leading)
            }
            if compact {
                HStack(spacing:10) {
                    message
                    actions
                        .frame(width:260)
                }
                .padding(9)
                .background(.black.opacity(0.8),in:RoundedRectangle(cornerRadius:20))
            } else {
                VStack(spacing: small ? 8 : 14) {
                    if !small && patch?.current != nil && !cue.caution && cue != .initializing {
                        PatchSteps(instruction:instruction)
                    }
                    message
                    Divider().overlay(.white.opacity(0.1))
                    actions
                }
                .padding(small ? 10 : 16)
                .background(.black.opacity(0.82),in:RoundedRectangle(cornerRadius:24))
                .overlay(RoundedRectangle(cornerRadius:24).stroke(.white.opacity(0.12)))
            }
        }
        .padding(.horizontal,compact ? 12 : 16)
        .padding(.vertical,compact ? 4 : 8)
        .frame(maxWidth: compact ? 980 : 590)
        .padding(insets)
    }

    @ViewBuilder private func livePanel(small:Bool) -> some View {
        if !live.isEmpty || patch != nil {
            let locating=patch?.current != nil && patch?.plan.anchor != nil && patch?.alignment == nil
            let showAnchor = locating || instruction.goal?.position == .localize
            LiveIndicator(status:live,patch:patch,history:history,
                          hint:compact || cue.caution ? "" : liveHint,fit:instruction.framing,
                          locating:showAnchor,projected:area != nil,
                          exposureWarning:cue == .patchDark || cue == .patchGlare,
                          confirmation:confirmation,compact:small)
                .contentShape(Rectangle())
                .onTapGesture { if patch != nil { review() } }
                .allowsHitTesting(patch != nil)
                .accessibilityHint(patch != nil ? "Pause and look at the reference photos" : "")
        }
    }

    private func topBar(small:Bool) -> some View {
        HStack(spacing: 8) {
            HStack(spacing: 9) {
                if !small {
                    ZStack {
                        Circle().fill(accent.opacity(0.16))
                        if complete {
                            Image(systemName:"checkmark").font(.subheadline.bold())
                        } else {
                            Text("\(step)").font(.system(.headline,design:.rounded))
                        }
                    }.foregroundStyle(accent).frame(width: 29, height: 29)
                }
                VStack(alignment: .leading, spacing: 4) {
                    Text(patch == nil ? coverage.stage.name : "Directing supplement").font(.subheadline.bold()).lineLimit(1)
                    HStack(spacing:3) {
                        ForEach(0..<(patch?.plan.tasks.count ?? 4),id:\.self) { i in
                            Capsule().fill(i < (patch?.index ?? step) ? mint : .white.opacity(0.25))
                                .frame(width: 15,height: 3)
                        }
                    }
                }
                Spacer(minLength:2)
                VStack(alignment:.trailing,spacing:2) {
                    HStack(spacing:5) {
                        Circle().fill(accent).frame(width:6,height:6)
                        Text(instruction.accepting ? "Automatic Collection" : cue.caution ? "Suspended collection" : "Adjust View")
                    }.font(.caption2.bold()).lineLimit(1).foregroundStyle(accent)
                    Text("\(coverage.frames) frames").font(.caption.bold().monospacedDigit())
                }
            }.padding(.vertical,9).padding(.leading,10).padding(.trailing,14)
                .background(.black.opacity(0.73), in:Capsule())
            if compact {
                CoverageKey(shown:$showCoverage,compact:true)
            } else if small {
                Button { showCoverage.toggle() } label: {
                    Image(systemName:showCoverage ? "eye.fill":"eye.slash")
                        .foregroundStyle(showCoverage ? mint : .white).frame(width:44,height:44)
                        .background(.black.opacity(0.73),in:Circle())
                }.accessibilityLabel(showCoverage ? "Hide Overwrite" : "Show Overwrite")
            }
            Button { voice.toggle() } label: {
                Image(systemName:voice ? "speaker.wave.2.fill" : "speaker.slash.fill")
                    .font(.body.weight(.medium)).frame(width:46,height:46)
                    .foregroundStyle(voice ? mint : .white)
                    .background(.black.opacity(0.73),in:Circle())
            }.accessibilityLabel(voice ? "Turn off the audio guide" : "Turn on the voice-guided")
        }
    }

    private var messageTitle: String {
        if cue == .patchPosition, let station=instruction.goal?.station { return "Close to the third \(station) Frame Position" }
        if cue == .texture && instruction.goal?.position == .localize { return "Match the original room first" }
        if cue == .moveSide && instruction.goal != nil { return "Keep your eyes open and move slowly" }
        return cue.title
    }

    private var message: some View {
        HStack(alignment:.center,spacing:12) {
            Image(systemName:instruction.patchSide?.symbol ?? cue.symbol)
                .font(.system(size:compact ? 18 : 21,weight:.semibold))
                .foregroundStyle(accent)
                .frame(width:compact ? 36 : 44,height:compact ? 36 : 44)
                .background(accent.opacity(0.14),in:Circle())
            VStack(alignment:.leading,spacing:5) {
                Text(instruction.patchSide.map { "When there’s space\($0.name)side" } ??
                     (cue == .sidePass && patch != nil ? "Move slowly across the empty side" : messageTitle))
                    .font(compact ? .headline : .title3.bold())
                    .lineLimit(2).minimumScaleFactor(0.8)
                    .foregroundStyle(cue.caution ? amber : .white)
                Text(instruction.detail).font(.subheadline.monospacedDigit()).foregroundStyle(.white.opacity(0.78))
                    .lineLimit(2).minimumScaleFactor(0.82)
                if let progress = instruction.patchProgress {
                    ProgressView(value:progress).tint(mint).accessibilityLabel("Current position migration progress")
                }
            }.fixedSize(horizontal:false, vertical:true)
            Spacer(minLength: 0)
        }
        .accessibilityElement(children: .combine)
    }

    private var actions: some View {
        HStack(spacing:5) {
            Button(action: review) {
                HStack(spacing:9) {
                    if let patch {
                        Image(systemName:"viewfinder.circle").font(.title2).foregroundStyle(mint)
                        VStack(alignment:.leading,spacing:4) {
                            Text("Captured \(patch.index)/\(patch.plan.tasks.count) locations").font(.subheadline.bold().monospacedDigit())
                            if !compact {
                                Text("Checking the status of the shoot").font(.caption).foregroundStyle(.white.opacity(0.72))
                            }
                        }
                    } else {
                        CoverageDial(coverage:coverage, heading:instruction.relativeHeading,
                                     target:instruction.targetIndex)
                            .frame(width:compact ? 43 : 49,height:compact ? 43 : 49)
                        VStack(alignment:.leading,spacing:4) {
                            HStack(spacing:4) {
                                ViewThatFits(in:.horizontal) {
                                    Text("\(coverage.count)/12 Orientation").fixedSize()
                                    Text("\(coverage.count)/12").fixedSize()
                                }.font(.subheadline.bold().monospacedDigit())
                                Image(systemName:"chevron.up").font(.caption2.bold())
                            }
                            if !compact {
                                ViewThatFits(in:.horizontal) {
                                    Text("\(coverage.travel,specifier:"%.1f") m · \(floor ? "The ground is recognized" : "Check Progress")").fixedSize()
                                    Text("Check Progress")
                                }
                                    .font(.caption.monospacedDigit()).foregroundStyle(.white.opacity(0.72))
                            }
                        }
                    }
                }
            }.buttonStyle(.plain).accessibilityLabel("Time out. Check the camera")
            Spacer(minLength:2)
            Button(action:done) {
                Group {
                    if patch != nil {
                        Label(complete ? (compact ? "Done" : "Finish the rescan") : "End",
                              systemImage:complete ? "checkmark" : "stop.fill")
                    } else {
                        ViewThatFits(in:.horizontal) {
                            if !compact { Label("Scan complete",systemImage:"stop.fill").fixedSize() }
                            Label("Done",systemImage:"stop.fill").fixedSize()
                        }
                    }
                }.font(.subheadline.bold()).lineLimit(1).minimumScaleFactor(0.8)
                    .padding(.horizontal,compact ? 12 : 14).frame(minHeight:46)
                    .foregroundStyle(patch != nil && !complete ? Color.white : base)
                    .background(patch != nil && !complete ? Color.white.opacity(0.14) : mint,in:Capsule())
            }
        }
    }
}
struct GuideChecklist: View {
    let coverage: GuideCoverage
    var body: some View {
        Grid(alignment:.trailing,horizontalSpacing:12,verticalSpacing:11) {
            GridRow {
                Text("Check").gridColumnAlignment(.leading)
                Text("Current")
                Text("Recommendation at least")
            }.font(.caption).foregroundStyle(secondaryText)
            row("Valid image", "\(coverage.frames)", "45 frames", coverage.frames >= 45)
            row("Move Range", String(format:"%.2f",coverage.span), "1.2 m", coverage.span >= 1.2)
            row("Walking", String(format:"%.2f",coverage.travel), "2.4 m", coverage.travel >= 2.4)
            row("Move Side", String(format:"%.2f",coverage.lateral), "0.32 m", coverage.lateral >= 0.32)
            row("Ring direction", "\(coverage.count)", "10 items", coverage.count >= 10)
            row("Multi-bed orientation", "\(coverage.pairs)", "6 items", coverage.pairs >= 6)
            row("Downward", "\(coverage.lowCount)", "3 items", coverage.lowCount >= 3)
            row("Flattery", "\(coverage.levelCount)", "3 items", coverage.levelCount >= 3)
            if let heights = coverage.heights {
                row("Ground change", "\(heights.lowerCount)", "\(HeightCoverage.goal) zone", heights.lowerCount >= HeightCoverage.goal)
                row("Change the top of the wall", "\(heights.upperCount)", "\(HeightCoverage.goal) zone", heights.upperCount >= HeightCoverage.goal)
            }
        }
        .font(.subheadline)
    }
    private func row(_ text:String, _ value:String, _ goal:String, _ reached:Bool) -> some View {
        GridRow {
            HStack {
                Image(systemName: reached ? "checkmark.circle.fill" : "circle")
                    .foregroundStyle(reached ? mint : .secondary)
                    .accessibilityLabel(reached ? "Achieved" : "Needs a rescan")
                Text(text)
                Spacer(minLength:0)
            }
            Text(value).monospacedDigit().foregroundStyle(reached ? mint : .white)
            Text(goal).monospacedDigit().foregroundStyle(secondaryText)
        }.accessibilityElement(children:.combine)
    }
}

struct GuideReview: View {
    let instruction: GuideInstruction
    var patch: PatchGuide? = nil
    var history: [ScanSummary] = []
    var useStations:Binding<Bool> = .constant(true)
    let resume: () -> Void
    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment:.leading,spacing:20) {
                    if let patch {
                        if let anchor=patch.plan.anchor, !patch.done,
                           patch.alignment == nil || instruction.goal?.position == .localize {
                            Text("Position reference · No. \(anchor.frame) frames").font(.headline).foregroundStyle(.orange)
                            AnchorPhoto(anchor:anchor,history:history,enlarged:true)
                                .frame(maxWidth:.infinity,maxHeight:340)
                            Text("We’ll get the same fixed furniture and the corner, we’ll keep the image overlapping, and then we’re gonna turn to the hole when we get a good position.")
                                .font(.subheadline).foregroundStyle(secondaryText)
                        }
                        if patch.hasReferencePair {
                            Toggle("Follow reference slot",isOn:useStations).tint(mint)
                            Text(useStations.wrappedValue ? "The starting point needs to be near the reference slot. We can close the barrier. We’ll take a two-angle shot." :
                                 "Switched to Custom Position. Keep gaps and edges in the mirror and move across the open side.")
                                .font(.footnote).foregroundStyle(secondaryText)
                        }
                        Text("Rescanning \(patch.index) / \(patch.plan.tasks.count) locations").font(.headline)
                        ForEach(Array(patch.plan.tasks.enumerated()),id:\.offset) { i,item in
                            HStack(spacing:12) {
                                Image(systemName:i < patch.index ? "checkmark.circle.fill" : "circle")
                                    .foregroundStyle(i < patch.index ? mint : secondaryText)
                                if item.source != nil {
                                    ReferenceButton(item:item,history:history)
                                }
                                VStack(alignment:.leading,spacing:4) {
                                    Text(item.action).font(.subheadline.bold())
                                    Text("No. \(item.frame) frames").font(.caption).foregroundStyle(secondaryText)
                                    if i==patch.index { Text(item.detail).font(.caption).foregroundStyle(.orange) }
                                }
                                Spacer(minLength:0)
                                Text(i < patch.index ? "Captured" : i == patch.index ? "Current" : "I’ll take a picture")
                                    .font(.subheadline).foregroundStyle(i == patch.index ? .orange : secondaryText)
                            }.padding(8).background(i==patch.index ? Color.orange.opacity(0.10) : panel,
                                                    in:RoundedRectangle(cornerRadius:12))
                        }
                        Divider()
                        Text("Saved \(instruction.coverage.frames) Frame, recommend at least \(PatchGuide.suggestedFrames) frames.")
                        Text("Point to the dot and move across to the open side 16 cm. Follow the dots and turn the camera. Keep two angles everywhere.")
                            .foregroundStyle(mint)
                        if patch.current?.framing != nil {
                            Text("Periscope ratio based on original map and margin distance.I want the gap and the edges of the perimeter in the mirror, and I want both angles to capture the same area.")
                                .font(.footnote).foregroundStyle(secondaryText)
                        }
                        Text("Suspended during inspection. If the location fails, focus on the original furniture, etc Mac Rematched. The actual gaps are to be examined after integration.")
                            .font(.footnote).foregroundStyle(secondaryText)
                    } else {
                        HStack(spacing:17) {
                            CoverageDial(coverage:instruction.coverage, heading:instruction.relativeHeading,
                                         target:instruction.targetIndex).frame(width:95,height:95)
                            VStack(alignment:.leading,spacing:6) {
                                Text("Captured \(instruction.coverage.count) / 12 Direction").font(.headline)
                                Text("The outer circle is the direction of the film. The inside circle is a change of position.Orange points to the next.")
                                    .foregroundStyle(secondaryText).font(.subheadline)
                            }
                        }
                        Text(instruction.coverage.nextStep).font(.subheadline).foregroundStyle(mint)
                        GuideChecklist(coverage:instruction.coverage)
                            .padding(16).background(panel,in:RoundedRectangle(cornerRadius:16))
                        Text("Ground, wall tops by four towards the region.Half-step around the same place, take another shot at the same location. It’s recommended three sectors each. The actual gap is on hold during the inspection Mac View after drawing.")
                            .font(.footnote).foregroundStyle(secondaryText)
                    }
                }.padding(20)
            }
            .navigationTitle("Viewing").navigationBarTitleDisplayMode(.inline)
            .safeAreaInset(edge:.bottom) {
                Button(action:resume) {
                    Label(patch?.current == nil ? "Continue capture" : "Go ahead and take the first one \((patch?.index ?? 0)+1) locations",systemImage:"play.fill").font(.headline).foregroundStyle(base)
                        .frame(maxWidth:.infinity,minHeight:52).background(mint,in:RoundedRectangle(cornerRadius:16))
                }.padding(16).background(.ultraThinMaterial)
            }
        }
    }
}

// Keep the field of view clear in free scans. No target, orientation,
// remote pose or countdown is needed to collect a usable frame.
struct WalkOverlay: View {
    let instruction: GuideInstruction
    let sending: Bool
    @Binding var voice: Bool
    let insets: EdgeInsets
    let done: () -> Void
    @Binding var showCoverage: Bool
    var tip: CoverageTip = .none

    private var coverage: GuideCoverage { instruction.coverage }
    private var warning: Bool { instruction.cue.caution }
    private var title: String {
        if warning { return instruction.cue.title }
        if coverage.frames == 0 { return "Slow down. Start recording automatically" }
        if showCoverage, let advice=tip.text { return advice }
        if coverage.walkReady { return "We’ll finish the area we want to film" }
        if !coverage.canBuildWalk { return "Hold on to your cell phone and walk and sweep" }
        return "Keep cleaning around the furniture and walls"
    }
    private var subtitle: String {
        if warning { return "It’ll continue automatically when it’s clear and stable" }
        if !coverage.canBuildWalk { return "Watch your step. Try not to just stand there" }
        if !sending { return "Save the original on the phone. It can be imported later Mac" }
        return "Mac It automatically selects the film and creates a new scene"
    }

    var body: some View {
        VStack(spacing:10) {
            HStack(spacing:8) {
                HStack(spacing:9) {
                    Circle().fill(warning ? Color.orange : mint).frame(width:9,height:9)
                    Text("Free scan").font(.headline)
                    Text(warning ? "Suspended collection" : "Captured \(coverage.frames) Chang")
                        .font(.subheadline.monospacedDigit()).foregroundStyle(warning ? .orange : mint)
                }.padding(.horizontal,16).frame(minHeight:46).background(.black.opacity(0.78),in:Capsule())
                Spacer(minLength:0)
                Button { voice.toggle() } label: {
                    Image(systemName:voice ? "speaker.wave.2.fill" : "speaker.slash.fill")
                        .frame(width:46,height:46).background(.black.opacity(0.76),in:Circle())
                        .foregroundStyle(voice ? mint : .white)
                }.accessibilityLabel(voice ? "Close Voice Alarm" : "Turn on the voice alert")
            }
            Spacer(minLength:0)
            CoverageKey(shown:$showCoverage)
            VStack(alignment:.leading,spacing:14) {
                HStack(spacing:12) {
                    Image(systemName:warning ? instruction.cue.symbol : coverage.walkReady && (!showCoverage || tip == .none) ? "checkmark.circle.fill" : "figure.walk")
                        .font(.title2).frame(width:28).foregroundStyle(warning ? .orange : mint)
                    VStack(alignment:.leading,spacing:5) {
                        Text(title).font(.headline).fixedSize(horizontal:false,vertical:true)
                        Text(subtitle).font(.subheadline).foregroundStyle(.white.opacity(0.78))
                            .fixedSize(horizontal:false,vertical:true)
                    }
                }
                Button(action:done) {
                    Label(coverage.canBuildWalk && sending ? "Complete and build maps" : "End scan",
                          systemImage:"stop.fill").font(.headline)
                        .frame(maxWidth:.infinity,minHeight:50).foregroundStyle(base)
                        .background(mint,in:RoundedRectangle(cornerRadius:15))
                }
            }.padding(16).frame(maxWidth:480).background(.black.opacity(0.8),in:RoundedRectangle(cornerRadius:22))
        }
        .foregroundStyle(.white).padding(insets).padding(14)
    }
}

// The same photos, in the same order, stay visible for the whole pass.
// Status gets its own space so even a corner gap stays visible.
struct WalkPatchOverlay: View {
    let plan: PatchPlan
    let instruction: GuideInstruction
    let history: [ScanSummary]
    let seen: Set<Int>
    let sending: Bool
    @Binding var voice: Bool
    let insets: EdgeInsets
    @Binding var reviewing: Bool
    let done: () -> Void
    @Binding var showCoverage: Bool
    var tip: CoverageTip = .none
    var matching = false
    var located = false
    var gapVisible = false
    @Environment(\.verticalSizeClass) private var vertical
    private var compact: Bool { vertical == .compact }
    private var coverage: GuideCoverage { instruction.coverage }
    private var warning: Bool { instruction.cue.caution }

    private var advice: String {
        if warning { return instruction.cue.title }
        if coverage.frames>=10 && !coverage.canBuildWalk { return "Hold your cell phone. Take a few slow steps" }
        if matching && !located { return "First, clean the furniture and the corner in the original picture" }
        if coverage.canBuildWalk && seen.count == plan.tasks.count { return "It’s all in. It’ll be over" }
        if showCoverage && gapVisible { return "Sweep the dotted line and the furniture around it" }
        if showCoverage && tip != .covered, let hint=tip.text { return hint }
        return "Walk slowly. Clear the mark"
    }

    private var status: String {
        if warning { return "Continue automatically when stable and clear" }
        if !sending { return "Captured \(coverage.frames) Chang · Store only current" }
        let location=matching ? (located ? "The original room is located" : "Matching the original room") : "AutoRecord"
        return "\(location) · Captured \(coverage.frames) Chang"
    }

    private var references: some View {
        VStack(spacing:4) {
            HStack(spacing:7) {
                Image(systemName:"viewfinder").foregroundStyle(.orange)
                Text("To be completed").font(.headline)
                if plan.tasks.contains(where:{ $0.source != nil }) {
                    Text("Zoom in on the point").font(.footnote).foregroundStyle(.white.opacity(0.75))
                }
                Spacer(minLength:0)
                Button { voice.toggle() } label: {
                    Image(systemName:voice ? "speaker.wave.2.fill" : "speaker.slash.fill")
                        .foregroundStyle(voice ? mint : .white).frame(width:44,height:44)
                        .contentShape(Rectangle())
                }.accessibilityLabel(voice ? "Close Voice Alarm" : "Turn on the voice alert")
            }.padding(.leading,4)
            GeometryReader { geometry in
                let n=CGFloat(max(1,plan.tasks.count))
                let side=min(geometry.size.height-18, max(1,(geometry.size.width-6*(n-1))/n))
                HStack(spacing:6) {
                    ForEach(plan.tasks) { item in
                        let marked=seen.contains(item.frame)
                        VStack(spacing:0) {
                            ReferenceButton(item:item,history:history,walk:true,tileSide:side,reviewing:{ reviewing=$0 })
                                .frame(maxWidth:.infinity,maxHeight:.infinity)
                                .background(.white.opacity(0.08),in:RoundedRectangle(cornerRadius:9))
                                .accessibilityValue(marked ? "Mirrored" : "")
                            HStack(spacing:3) {
                                Image(systemName:"checkmark.circle.fill")
                                Text("Mirrored")
                            }
                            .font(.caption2.bold()).lineLimit(1).minimumScaleFactor(0.75)
                            .foregroundStyle(mint).frame(height:18).opacity(marked ? 1:0)
                            .accessibilityHidden(true)
                        }
                    }
                }
            }.frame(height:compact ? 76 : (plan.tasks.count<4 ? 108:94))
        }
        .padding(.horizontal,10).padding(.bottom,4)
        .frame(maxWidth:compact ? 310:420)
        .background(.black.opacity(0.8),in:RoundedRectangle(cornerRadius:20))
    }

    private var controls: some View {
        VStack(spacing:compact ? 7:13) {
            HStack(spacing:9) {
                Image(systemName:warning ? instruction.cue.symbol : "figure.walk")
                    .font(.title3).foregroundStyle(warning ? .orange : mint)
                VStack(alignment:.leading,spacing:3) {
                    Text(advice).font(.headline).lineLimit(2).minimumScaleFactor(0.86)
                    Text(status)
                        .font(.footnote.monospacedDigit()).foregroundStyle(.white.opacity(0.76))
                }
                Spacer(minLength:0)
            }.padding(.horizontal,4)
            Button(action:done) {
                Label(coverage.canBuildWalk && sending ? "Completed and integrated" : "End scan",systemImage:"stop.fill")
                    .font(.headline).frame(maxWidth:.infinity,minHeight:compact ? 44:50)
                    .foregroundStyle(base).background(mint,in:RoundedRectangle(cornerRadius:14))
            }
        }
        .padding(compact ? 10:14).frame(maxWidth:compact ? 310:440)
        .background(.black.opacity(0.8),in:RoundedRectangle(cornerRadius:21))
    }

    var body: some View {
        VStack(spacing:0) {
            references.frame(maxWidth:.infinity,alignment:compact ? .leading:.center)
            Spacer(minLength:0)
            if compact {
                HStack(alignment:.bottom,spacing:8) {
                    CoverageKey(shown:$showCoverage,compact:true)
                    Spacer(minLength:0)
                    controls
                }
            } else {
                CoverageKey(shown:$showCoverage)
                controls
            }
        }
        .foregroundStyle(.white).padding(insets).padding(compact ? 8:12)
    }
}
