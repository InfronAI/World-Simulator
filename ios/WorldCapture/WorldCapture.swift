import SwiftUI
import ARKit

let mint = Color(red: 0.40, green: 0.92, blue: 0.80)
let base = Color(red: 0.063, green: 0.079, blue: 0.098)
let panel = Color(red: 0.105, green: 0.126, blue: 0.153)
let secondaryText = Color(red: 0.66, green: 0.71, blue: 0.77)

@main
struct WorldCaptureApp: App {
    @StateObject private var recorder = Recorder()
    @StateObject private var link = MacLink()
    @Environment(\.scenePhase) var scene
    var body: some Scene {
        WindowGroup {
            CaptureRoot(model: recorder, link: link)
                .preferredColorScheme(.dark).tint(mint)
                .onChange(of: scene,initial:true) { _, phase in
                    if phase == .active, NSClassFromString("XCTestCase") == nil { link.activate(recorder) }
                    if phase == .background {
                        link.suspend()
                        recorder.finish("Apply to background. Record stopped.")
                    }
                }
        }
    }
}

struct CaptureRoot: View {
    @ObservedObject var model: Recorder
    @ObservedObject var link: MacLink
    @State private var list = false
    @State private var early = false
    @State private var live = false
    @State private var showCoverage = true
    @State private var newRoom = false
    @State private var guided = false
    private var reshoot: PatchPlan? { link.connected ? link.plan ?? link.suggestion : nil }
    @State private var showingReview = false

    var body: some View {
        ZStack {
            base.ignoresSafeArea()
            if model.phase == .recording {
                GeometryReader { geometry in
                    ZStack {
                        Camera(model: model)
                        if showCoverage && !model.reviewing {
                            SurfacePaintView(map:model.coverageMap,insets:geometry.safeAreaInsets,pinned:model.walkPlan != nil)
                        }
                        if model.walking, let plan=model.walkPlan {
                            WalkPatchOverlay(plan:plan,instruction:model.instruction,history:model.history,
                                seen:model.seenAreas,sending:model.receiver != nil,voice:$model.voiceEnabled,
                                insets:geometry.safeAreaInsets,reviewing:$model.reviewing,done:finishWalk,
                                showCoverage:$showCoverage,tip:model.coverageMap.tip,matching:model.transmitting,
                                located:model.coverageMap.located,
                                gapVisible:model.coverageMap.gaps?.contains { !model.seenAreas.contains($0.frame) } == true)
                        } else if model.walking {
                            WalkOverlay(instruction:model.instruction,sending:model.receiver != nil,
                                        voice:$model.voiceEnabled,insets:geometry.safeAreaInsets,done:finishWalk,
                                        showCoverage:$showCoverage,tip:model.coverageMap.tip)
                        } else {
                            GuideOverlay(instruction: model.instruction, dot: model.dot, floor: model.hasFloor,
                                voice: $model.voiceEnabled, insets: geometry.safeAreaInsets,
                                review: { model.reviewing = true; showingReview = true },
                                done: {
                                    if model.patch.map({$0.ready(frames: model.frames)}) ?? model.instruction.coverage.ready { model.finish() }
                                    else { model.reviewing = true; early = true }
                                },live:model.liveStatus,liveHint:model.liveHint,patch:model.patch,history:model.history,
                                  area:model.patchArea,confirmation:model.patchConfirmation,showCoverage:$showCoverage)
                        }
                    }.ignoresSafeArea()
                }
                .sheet(isPresented: $showingReview, onDismiss: { model.reviewing = false }) {
                    GuideReview(instruction: model.instruction, patch: model.patch, history:model.history, useStations:$model.useStations, resume:{ showingReview = false })
                        .presentationDragIndicator(.visible)
                }
            } else if model.phase == .finishing {
                VStack(spacing: 20) {
                    if model.notice.isEmpty {
                        ProgressView()
                        Text("Saving Scan…")
                    } else {
                        Text(model.notice)
                        Button("Retry Save", action: model.retrySave)
                    }
                }
            } else {
                GeometryReader { size in
                    ScrollView {
                        VStack(alignment: .leading, spacing: 18) {
                            HStack {
                                Label("World Simulator", systemImage: "cube.transparent")
                                    .font(.system(size: 17, weight: .semibold))
                                Spacer()
                                Button { list = true } label: {
                                    Label("Records \(model.history.count)", systemImage: "clock.arrow.circlepath")
                                }.font(.subheadline)
                            }
                            MacLinkButton(link:link)
                            if model.phase == .saved, let record = model.history.first {
                                saved(record)
                            } else {
                                if let plan = reshoot, !newRoom {
                                    PatchCard(plan:plan, history:model.history, suggested:link.plan == nil,
                                              voice:$model.voiceEnabled, starting:link.starting != nil,
                                              available:model.available && model.phase == .ready && !link.isSending,
                                              canWalk:link.walkReceiver != nil) { selection in
                                        if let pending = link.plan, selection.matches(pending) {
                                            model.start(live:selection.live,plan:pending,walk:selection.walk,receiver:link.walkReceiver)
                                        } else { link.requestPatch(selection) }
                                    }.id(plan.id)
                                }
                                if !link.patchError.isEmpty {
                                    Text(link.patchError).font(.footnote).foregroundStyle(.orange)
                                }
                                if reshoot != nil {
                                    Button {
                                        withAnimation { newRoom.toggle() }
                                    } label: {
                                        HStack {
                                            Label(newRoom ? "Go back to the current room to catch the shoot" : "Scan New Rooms", systemImage:newRoom ? "arrow.uturn.backward" : "plus.viewfinder")
                                            Spacer()
                                            Image(systemName:newRoom ? "chevron.up" : "chevron.down")
                                        }.font(.subheadline.weight(.medium)).frame(minHeight:44)
                                            .contentShape(Rectangle())
                                    }.foregroundStyle(secondaryText)
                                }
                                if reshoot == nil || newRoom {
                                    if !guided {
                                        WalkStart(online:link.walkReceiver != nil,voice:$model.voiceEnabled,
                                                  requesting:model.phase == .requesting,available:model.available && !link.isSending) {
                                            model.start(walk:true,receiver:link.walkReceiver)
                                        }
                                    } else { introduction }
                                    if guided && link.connected {
                                        Toggle(isOn:$live) {
                                            VStack(alignment:.leading,spacing:5) {
                                                Label("Mac Live mapping",systemImage:"point.3.connected.trianglepath.dotted")
                                                    .font(.subheadline.weight(.medium))
                                                Text("This scan shared thumbnails and a sparse point cloud. Coverage review also works offline.")
                                                    .font(.caption).foregroundStyle(secondaryText)
                                            }
                                        }.padding(16).background(panel,in:RoundedRectangle(cornerRadius:16))
                                    }
                                }
                            }
                            if !model.notice.isEmpty {
                                Text(model.notice).font(.subheadline).foregroundStyle(.orange)
                            }
                            Spacer(minLength: 0)
                            if model.showSettings {
                                Button("Go to Camera Settings") {
                                    if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
                                }
                            }
                            if model.phase == .saved {
                                if let plan=reshoot, plan.id != (model.walkPlan?.id ?? model.patch?.plan.id), !link.isSending, model.walkOrder == nil || link.result(for:model.walkOrder?.scan ?? "")?.stage == "done" {
                                    primary("View \(plan.tasks.count) To be completed", "viewfinder") {
                                        model.notice = ""
                                        model.phase = .ready
                                    }
                                } else {
                                    primary("Return Home Page", "arrow.left") { model.notice = ""; model.phase = .ready }
                                }
                            } else if reshoot == nil || newRoom {
                                if guided {
                                    primary(model.phase == .requesting ? "Waiting for camera authorization" : "Start leading scan", "viewfinder") {
                                        model.start(live:live && link.connected)
                                    }.disabled(!model.available || model.phase == .requesting || link.isSending)
                                }
                                Button {
                                    guided.toggle()
                                    live=false
                                } label: {
                                    Label(guided ? "Back to Free Scan" : "Direct by angle",systemImage:guided ? "figure.walk" : "scope")
                                        .font(.subheadline.weight(.medium)).frame(maxWidth:.infinity,minHeight:42)
                                }.disabled(model.phase != .ready || link.isSending)
                            }
                            Label("The original scan is on the phone. Only matches Mac Share", systemImage: "lock")
                                .font(.caption).foregroundStyle(secondaryText).frame(maxWidth: .infinity)
                        }
                        .padding(22).frame(maxWidth: 560, minHeight: size.size.height)
                        .frame(maxWidth: .infinity)
                    }
                }
            }
        }
        .onChange(of: reshoot?.id) { _, next in if next == nil { newRoom = false } }
        .onChange(of: model.phase) { _, phase in
            if phase != .recording { early = false; showingReview = false; live=false; showCoverage=true }
            if phase == .saved { guided=false; newRoom=false }
        }
        .alert(model.frames == 0 ? "We haven’t recorded the footage yet" : "It’s a little bit more than that", isPresented: $early) {
            Button("Keep scanning", role: .cancel) { model.reviewing = false }
            Button(model.frames == 0 ? "Stop Scanning" : "Stop and Save") { model.finish() }
        } message: {
            if model.walking {
                Text("Too few distinct viewpoints. Move a few more steps or finish and save the recording locally.")
            } else {
                Text(model.frames < 10 ? "At least 10 The frame is the map.Stop now and only keep the logs." :
                model.patch == nil ? model.instruction.coverage.nextStep : "It is recommended that the target be pointed in turn and moved across the board. Now stop trying to merge with saved images.")
            }
        }
        .sheet(isPresented: $list) {
            NavigationStack {
                List {
                    if model.history.isEmpty { Text("No scans yet").foregroundStyle(secondaryText) }
                    ForEach(model.history) { s in
                        NavigationLink {
                            ScanDetail(record: s, model: model, link:link)
                        } label: {
                            VStack(alignment: .leading, spacing: 6) {
                                Text(s.name).font(.headline)
                                Text("\(s.count) frames  ·  \(s.distance, specifier: "%.1f") m  ·  \(s.method == "lidar" ? "LiDAR" : "Multi-view")")
                                    .foregroundStyle(secondaryText).font(.subheadline)
                                Text(s.id.prefix(8)).font(.caption.monospaced()).foregroundStyle(mint)
                            }.padding(.vertical, 6)
                        }
                    }
                }.navigationTitle("This is the machine scan")
                    .toolbar { Button("Done") { list = false } }
            }
        }
    }

    var introduction: some View {
        Group {
            VStack(alignment: .leading, spacing: 9) {
                Text("Scan a room").font(.system(size: 32, weight: .bold))
                Text(model.available ? "Adjust the view with the dots and take the picture automatically when it fits" : "This device is not supported AR World Tracking")
                    .foregroundStyle(secondaryText).font(.subheadline)
            }
            RoomDrawing().frame(height: 143).background(
                RadialGradient(colors: [mint.opacity(0.13), panel], center: .center, startRadius: 4, endRadius: 190))
                .clipShape(RoundedRectangle(cornerRadius: 20))
                .overlay(RoundedRectangle(cornerRadius: 20).stroke(.white.opacity(0.08)))
            VStack(alignment: .leading, spacing: 15) {
                item("viewfinder", "Point to the corner and put the floor and furniture in the mirror")
                item("figure.walk", "Move across to the open space, slowly walk and turn the camera")
                item("circle.dotted", "Follow the direction loop and watch your step and the surroundings")
            }
            Toggle(isOn: $model.voiceEnabled) {
                Label("Voice guide", systemImage: model.voiceEnabled ? "speaker.wave.2.fill" : "speaker.slash")
                    .font(.subheadline.weight(.medium))
            }.tint(mint.opacity(0.8)).padding(.horizontal,16).padding(.vertical,11)
                .background(panel,in:RoundedRectangle(cornerRadius:16))
        }
    }

    func item(_ icon: String, _ text: String) -> some View {
        HStack(spacing: 14) {
            Image(systemName: icon).frame(width: 26).foregroundStyle(mint)
            Text(text).font(.system(size: 15))
        }
    }

    private func finishWalk() {
        if model.instruction.coverage.canBuildWalk { model.finish() }
        else { model.reviewing = true; early = true }
    }

    func saved(_ s: ScanSummary) -> some View {
        VStack(alignment: .leading, spacing: 23) {
            Image(systemName: "checkmark.circle.fill").font(.system(size: 58)).foregroundStyle(mint)
            Text("Scan saved on this device").font(.title.bold())
            VStack(alignment: .leading, spacing: 10) {
                Text(s.name).font(.headline)
                Text("\(s.count) frames  ·  Move \(s.distance, specifier: "%.1f") m")
                Text(s.hasFloor ? "The ground is recognized" : "The ground’s going to be high Mac Upper estimate").foregroundStyle(secondaryText)
                if model.walking {
                    if let report=link.result(for:s.id) {
                        Label(report.summary(patch:model.walkPlan != nil), systemImage:report.stage == "done" ? "checkmark.circle.fill" : "desktopcomputer")
                            .foregroundStyle(["failed","projectChanged"].contains(report.stage) ? Color.orange : mint)
                        if report.stage == "building" || report.stage == "merging" {
                            ProgressView(value:Double(report.percent),total:100).tint(mint)
                        }
                    } else if model.walkOrder != nil {
                        Text(link.sent == s.id ? "Sent, please Mac View construction results" :
                            link.connected ? "Keep App At the foreground, wait Mac Receive" : "Waiting for reconnection Mac")
                            .foregroundStyle(mint)
                    } else if model.walkPlan != nil && s.guidance?.canBuildWalk == true {
                        Text("Rescan interrupted or expired. The recording is on this device. Review it on your Mac before merging.").foregroundStyle(.orange)
                    } else if s.guidance?.canBuildWalk != true {
                        Text("Too few views. Saved on this device only.").foregroundStyle(.orange)
                    }
                } else if let patch=model.patch {
                    Text("Rescanning \(patch.index) / \(patch.plan.tasks.count) locations")
                        .foregroundStyle(patch.done ? mint : .orange)
                    Text(s.count >= 10 ? "After completion of the drawing, in Mac of“Same position re-entry”View Gap Change." : "Not yet 10 Frame, for the time being, we can only keep it on board.")
                        .font(.footnote).foregroundStyle(secondaryText)
                } else if let coverage = s.guidance {
                    Text("Captured \(coverage.count) directions · \(coverage.pairs) with multiple views")
                    Text(coverage.nextStep).font(.footnote)
                        .foregroundStyle(coverage.ready ? mint : .orange)
                } else if s.count < 24 || s.distance < 0.75 {
                    Text("Too few viewpoints. Try another pass.").foregroundStyle(.orange)
                }
            }.frame(maxWidth: .infinity, alignment: .leading).padding(20).background(panel, in: RoundedRectangle(cornerRadius: 16))
            if !model.walking && model.patch != nil && s.count >= 10 && link.connected {
                item("arrow.triangle.merge","Keep App in the foreground.Mac We’ll get it and build it on our own, then try to integrate. If the task is over, it can be manually integrated from the scene bank.")
            }
            if link.connected && (model.patch == nil || model.finishedPlan == nil) &&
                (model.walkOrder == nil || link.result(for:s.id)?.stage == "failed") {
                SendScanButton(record:s,link:link)
            } else if !link.connected {
                item("wifi", "Put the phone with Mac Access the same Wi-Fi, Or through USB Connect")
            }
            if model.patch == nil && model.walkPlan == nil && model.walkOrder == nil && (!model.walking || s.guidance?.canBuildWalk == true) { item("desktopcomputer", "in Mac Open the workstation“iPhone Scan”, Select this log to start mapping") }
            Button("View records and export ZIP") { list = true }.tint(mint)
        }.padding(.top, 24)
    }

    func primary(_ text: String, _ symbol: String, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label(text, systemImage: symbol).font(.headline).frame(maxWidth: .infinity, minHeight: 54)
                .foregroundStyle(base).background(mint, in: RoundedRectangle(cornerRadius: 15))
        }
    }
}


struct WalkStart: View {
    let online: Bool
    @Binding var voice: Bool
    let requesting, available: Bool
    let start: () -> Void
    var body: some View {
        VStack(alignment:.leading,spacing:16) {
            Text("Free scan").font(.system(size:32,weight:.bold))
            Text("Hold your phone steady and walk slowly.").font(.headline).foregroundStyle(.white.opacity(0.9))
            RoomDrawing().frame(height:152).background(
                RadialGradient(colors:[mint.opacity(0.15),panel],center:.center,startRadius:4,endRadius:180))
                .clipShape(RoundedRectangle(cornerRadius:20))
            Label("The green point means it’s been cleaned. The orange slant reminds you to change your position.",systemImage:"figure.walk")
                .font(.subheadline).fixedSize(horizontal:false,vertical:true)
            Label(online ? "Automatically transmit to paired after completion Mac, Select a film and create a new scene." :
                  "This one is on the phone. It’s available later Mac Graphics.",systemImage:online ? "desktopcomputer" : "iphone")
                .font(.subheadline).foregroundStyle(secondaryText).fixedSize(horizontal:false,vertical:true)
            Toggle(isOn:$voice) {
                Label("Voice alarm", systemImage:voice ? "speaker.wave.2.fill" : "speaker.slash")
                    .font(.subheadline.weight(.medium))
            }.tint(mint.opacity(0.8))
            Button(action:start) {
                Label(requesting ? "Waiting for camera authorization" : "Start free scan",systemImage:"camera.viewfinder")
                    .font(.headline).foregroundStyle(base).frame(maxWidth:.infinity,minHeight:54)
                    .background(mint,in:RoundedRectangle(cornerRadius:15))
            }.disabled(!available || requesting).opacity(available ? 1:0.5)
        }
    }
}

struct Camera: UIViewRepresentable {
    let model: Recorder
    func makeUIView(context: Context) -> ARSCNView {
        let view = ARSCNView()
        view.session = model.session
        view.session.delegate = model
        model.preview = view
        view.automaticallyUpdatesLighting = false
        return view
    }
    func updateUIView(_ uiView: ARSCNView, context: Context) {}
}

// A projected floor grid, two walls, sofa and table, with the suggested walking path.
struct RoomDrawing: View {
    var body: some View {
        Canvas { ctx, size in
            let s = min(size.width/14, size.height/9.9)
            func p(_ x: CGFloat, _ z: CGFloat, _ y: CGFloat = 0) -> CGPoint {
                CGPoint(x: size.width/2 + (x-z)*s, y: size.height*0.53 + (x+z-4.5)*s*0.43 - y*s)
            }
            func line(_ pts: [CGPoint], _ alpha: Double, _ fill: Double = 0, _ dotted: Bool = false) {
                var poly = Path()
                poly.addLines(pts)
                if fill > 0 { ctx.fill(poly, with: .color(mint.opacity(fill))) }
                ctx.stroke(poly, with: .color(mint.opacity(alpha)), style: StrokeStyle(lineWidth: alpha < 0.4 ? 0.7 : 1.4, lineJoin: .round, dash: dotted ? [4,4] : []))
            }
            for n in -2...8 {
                let a = CGFloat(n)
                line([p(a,-2),p(a,8)],0.14)
                line([p(-2,a),p(8,a)],0.14)
            }
            line([p(0,6),p(0,0),p(6,0),p(6,6),p(0,6)],0.6,0.08)
            line([p(0,6),p(0,6,2.05),p(0,0,2.05),p(6,0,2.05),p(6,0)],0.85,0.06)
            line([p(0,0),p(0,0,2.05)],0.65)
            func box(_ x: CGFloat, _ z: CGFloat, _ w: CGFloat, _ d: CGFloat, _ h: CGFloat) {
                let pts = [p(x,z,h),p(x+w,z,h),p(x+w,z+d,h),p(x,z+d,h),p(x,z,h)]
                line(pts,0.9,0.23)
                line([pts[1],p(x+w,z),p(x+w,z+d),p(x,z+d),pts[3]],0.8,0.12)
                line([pts[2],p(x+w,z+d)],0.84)
            }
            box(0.4,1,1.4,3.1,0.63)
            box(0.4,1,0.38,3.1,1.23)
            box(2.5,1.54,1.15,2.18,0.52)
            box(4.8,0.3,0.9,1.25,1.74)
            line([p(1.25,4.7),p(3.8,4.7),p(4.45,4.1),p(4.45,1.8)],1,0,true)
            let end = p(4.45,1.8)
            ctx.fill(Path(ellipseIn: CGRect(x:end.x-4,y:end.y-4,width:8,height:8)), with: .color(.white))
        }.clipped().accessibilityHidden(true)
    }
}
