import SwiftUI

// Tints describe this pass. Dashed outlines come from the earlier Mac
// reconstruction, so they can overlap green without reporting a repair.
struct SurfacePaintView:View {
    let map: CoverageMap
    var insets = EdgeInsets()
    var pinned = false

    var body: some View {
        Canvas { context,size in
            guard size.height>0, abs(size.width/size.height-map.aspect)<0.045,
                  map.cells.count==SurfaceSamples.count else { return }
            let w=SurfaceSamples.columns, h=SurfaceSamples.rows
            let imageToScreen=map.display.concatenating(CGAffineTransform(scaleX:size.width,y:size.height))
            var solid=Path(), stripes=Path(), marks=Path()
            for y in 0..<h {
                var x=0
                while x<w {
                    let start=x, state=map.cells[y*w+x]
                    repeat { x+=1 } while x<w && map.cells[y*w+x]==state
                    if state == .unknown { continue }
                    let r=CGRect(x:CGFloat(start)/CGFloat(w),y:CGFloat(y)/CGFloat(h),
                                 width:CGFloat(x-start)/CGFloat(w),height:1/CGFloat(h)).applying(imageToScreen)
                    if state == .scanned {
                        solid.addRect(r)
                        for i in start..<x where (i+y)%2==0 || x-start==1 {
                            let p=CGPoint(x:(CGFloat(i)+0.5)/CGFloat(w),y:(CGFloat(y)+0.5)/CGFloat(h)).applying(imageToScreen)
                            marks.addEllipse(in:CGRect(x:p.x-1.4,y:p.y-1.4,width:2.8,height:2.8))
                        }
                    } else { stripes.addRect(r) }
                }
            }
            context.fill(solid,with:.color(mint.opacity(0.18)))
            context.stroke(marks,with:.color(.black.opacity(0.36)),lineWidth:1.1)
            context.fill(marks,with:.color(mint))
            context.fill(stripes,with:.color(.orange.opacity(0.12)))
            if !stripes.isEmpty {
                var lines=Path()
                for x in stride(from:-size.height,to:size.width,by:18) {
                    lines.move(to:CGPoint(x:x,y:size.height))
                    lines.addLine(to:CGPoint(x:x+size.height,y:0))
                }
                var hatched=context
                hatched.clip(to:stripes)
                hatched.stroke(lines,with:.color(.black.opacity(0.15)),lineWidth:2)
                hatched.stroke(lines,with:.color(.orange.opacity(0.72)),lineWidth:1.2)
            }
            var caption:CGPoint?
            for gap in map.gaps ?? [] {
                var path=Path()
                for loop in gap.paths {
                    path.addLines(loop.map { CGPoint(x:$0.x*size.width,y:$0.y*size.height) })
                    path.closeSubpath()
                }
                context.stroke(path,with:.color(.black.opacity(0.7)),style:StrokeStyle(lineWidth:4,lineJoin:.round))
                context.stroke(path,with:.color(.orange),style:StrokeStyle(lineWidth:2.4,lineJoin:.round,dash:[7,4]))
                if caption==nil, (0.13...0.87).contains(gap.center.x), (0.33...0.68).contains(gap.center.y) {
                    caption=CGPoint(x:gap.center.x*size.width,y:gap.center.y*size.height)
                }
            }
            if let p=caption {
                let tag=CGRect(x:p.x-34,y:p.y-12,width:68,height:24)
                context.fill(Path(roundedRect:tag,cornerRadius:12),with:.color(.black.opacity(0.8)))
                context.draw(Text("Last Gap").font(.caption.bold()).foregroundColor(.orange),at:p)
            }
        }
        .mask {
            GeometryReader { proxy in
                let wide=proxy.size.width>proxy.size.height
                let top=insets.top+(wide ? 0 : (pinned ? 160:56))
                let bottom=insets.bottom+(wide ? 0:124)
                LinearGradient(stops:[.init(color:.clear,location:0),.init(color:.black,location:0.07),
                                      .init(color:.black,location:0.92),.init(color:.clear,location:1)],
                               startPoint:.top,endPoint:.bottom)
                    .padding(.top,top).padding(.bottom,bottom)
            }
        }
        .allowsHitTesting(false).accessibilityHidden(true)
    }
}

struct CoverageKey:View {
    @Binding var shown: Bool
    var compact = false
    var body:some View {
        Button { shown.toggle() } label: {
            HStack(spacing:compact ? 7:12) {
                if shown {
                    HStack(spacing:4) {
                        Image(systemName:"circle.fill").font(.system(size:8)).foregroundStyle(mint)
                        Text("This one’s cleared")
                    }
                    HStack(spacing:4) {
                        Image(systemName:"line.diagonal").foregroundStyle(.orange)
                        Text("It’s recommended again")
                    }
                    if !compact { Text("No color to judge").foregroundStyle(.white.opacity(0.7)) }
                } else { Text("Show Overwrite") }
                Image(systemName:shown ? "eye.fill" : "eye.slash").foregroundStyle(.white.opacity(0.76))
            }.font(.caption.weight(.medium)).foregroundStyle(.white)
            .lineLimit(1).minimumScaleFactor(0.8)
            .padding(.horizontal,12).frame(height:32)
            .background(.black.opacity(0.8),in:Capsule())
            .frame(minHeight:44).contentShape(Capsule())
        }.buttonStyle(.plain)
        .accessibilityLabel(shown ? "Green point is cleared. Orange slants are recommended again, colorless to judge.Hide Overwrite" : "Show Overwrite")
    }
}

struct GapPhoto:View, Equatable {
    static func == (lhs:Self,rhs:Self) -> Bool {
        lhs.photo === rhs.photo && lhs.item == rhs.item && lhs.showGap == rhs.showGap
    }
    let item:PatchTarget
    let photo:UIImage
    var showGap = true
    var body:some View {
        let cells = item.gapCells, side = item.gapSide
        Image(uiImage:photo).resizable().scaledToFit().overlay {
            if showGap {
                Canvas { context,size in
                    let dx = size.width/CGFloat(side), dy = size.height/CGFloat(side)
                    var gap = Path()
                    for index in cells {
                        gap.addRect(CGRect(x:CGFloat(index%side)*dx,y:CGFloat(index/side)*dy,
                                           width:dx,height:dy))
                    }
                    context.fill(gap,with:.color(.orange.opacity(0.42)))
                    let r = min(14,max(5,min(size.height,size.width)*0.065))
                    let p = CGPoint(x:CGFloat(item.target[0])*size.width,y:CGFloat(item.target[1])*size.height)
                    let ring = Path(ellipseIn:CGRect(x:p.x-r,y:p.y-r,width:2*r,height:2*r))
                    context.stroke(ring,with:.color(.black.opacity(0.6)),lineWidth:4)
                    context.stroke(ring,with:.color(.white),lineWidth:2)
                    context.fill(Path(ellipseIn:CGRect(x:p.x-2,y:p.y-2,width:4,height:4)),with:.color(.orange))
                }
            }
        }.accessibilityLabel(showGap ? "Retrieval Position, "+item.title : "The original picture from the last shoot")
    }
}

private struct ThumbnailKey: EnvironmentKey {
    static let defaultValue: [Int:UIImage] = [:]
}

extension EnvironmentValues {
    var patchThumbnails: [Int:UIImage] {
        get { self[ThumbnailKey.self] }
        set { self[ThumbnailKey.self] = newValue }
    }
}

struct ReferencePhoto:View {
    @Environment(\.patchThumbnails) private var thumbnails
    let item:PatchTarget
    let history:[ScanSummary]
    var enlarged = false
    var showGap = true
    @State private var photo:UIImage?
    @State private var missing = false
    var body:some View {
        Group {
            if let photo = photo ?? (enlarged ? nil : thumbnails[item.frame]) {
                GapPhoto(item:item,photo:photo,showGap:showGap).equatable()
            } else if enlarged {
                if missing {
                    Label("This is not the original on this machine. Please follow the view", systemImage:"photo")
                        .foregroundStyle(secondaryText)
                } else { ProgressView() }
            } else {
                Image(systemName:item.aim == "up" ? "arrow.up.to.line" : item.aim == "down" ? "arrow.down.to.line":"viewfinder")
                    .foregroundStyle(mint).frame(width:44,height:44)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius:7))
        .task(id:item) {
            let item=self.item, history=self.history, enlarged=self.enlarged
            photo=nil
            missing=false
            let value=await Task.detached(priority:.utility){item.reference(history:history,enlarged:enlarged)}.value
            if !Task.isCancelled { photo=value; missing=value == nil }
        }
    }
}

struct ReferenceButton:View {
    let item:PatchTarget
    let history:[ScanSummary]
    var wide = false
    var walk = false
    var tileSide: CGFloat? = nil
    var reviewing: ((Bool)->Void)? = nil
    @State private var examining=false
    @State private var showGap=true
    var body:some View {
        Button {
            showGap=true
            reviewing?(true)
            examining=true
        } label: {
            ReferencePhoto(item:item,history:history)
                .frame(width:tileSide ?? (wide ? 72:54),height:tileSide ?? (wide ? 72:64))
                .overlay(alignment:.bottomTrailing) {
                    if item.source != nil && tileSide == nil {
                        Image(systemName:"plus.magnifyingglass").font(.caption2.bold()).foregroundStyle(.white)
                            .padding(4).background(.black.opacity(0.75),in:Circle())
                    }
                }
        }.buttonStyle(.plain).disabled(item.source == nil)
        .accessibilityLabel("View"+item.title+", and the other way around")
        .sheet(isPresented:$examining,onDismiss:{ reviewing?(false) }) {
            NavigationStack {
                ScrollView {
                    VStack(alignment:.leading,spacing:16) {
                        ReferencePhoto(item:item,history:history,enlarged:true,showGap:showGap)
                            .frame(maxWidth:.infinity)
                        Toggle("Mark Last Gap",isOn:$showGap).tint(mint)
                        if walk {
                            Text("When you go through here, you sweep the area in the picture and the furniture next to it. The sequence and angle of the shoot are free to choose.")
                                .foregroundStyle(secondaryText).font(.subheadline)
                        } else if item.missingMask != nil {
                            Text(String(format:"This gap is in the original picture %.1f%%.Aim for the white circle and film the orange area and the perimeter with a clear edge.",
                                        Double(item.gapCells.count)*100/9216))
                                .foregroundStyle(secondaryText).font(.subheadline)
                        } else {
                            Text(item.gapCells.isEmpty ? "The white circle was the last marking." :
                                 "Orange is the broad range missing from the last map.Aim for the white circle. Bring the perimeter.")
                            .foregroundStyle(secondaryText).font(.subheadline)
                        }
                        if !walk { Label(item.detail,systemImage:"viewfinder").foregroundStyle(mint) }
                    }.padding(20)
                }.navigationTitle(item.title+" · No. "+String(item.frame)+" frames")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { Button("Done") { examining=false } }
            }.preferredColorScheme(.dark)
        }
    }
}

struct PatchCard: View {
    let plan: PatchPlan
    let history: [ScanSummary]
    let suggested: Bool
    @Binding var voice: Bool
    var starting = false
    var available = true
    var canWalk = true
    @State var precise = false
    @AppStorage("walkSceneGuide") private var sceneGuide = true
    let start: (PatchSelection) -> Void
    @State private var selection: Set<Int>?
    private var selected: Set<Int> {
        suggested ? selection ?? plan.recommended : Set(plan.tasks.map(\.frame))
    }

    var body: some View {
        VStack(alignment:.leading,spacing:12) {
            HStack(alignment:.center,spacing:8) {
                Image(systemName:"viewfinder").font(.title2.bold()).foregroundStyle(.orange)
                Text("Needs a rescan \(plan.tasks.count) locations").font(.title2.bold())
                Spacer(minLength:0)
                Button { voice.toggle() } label: {
                    Image(systemName:voice ? "speaker.wave.2.fill" : "speaker.slash.fill")
                        .font(.body).foregroundStyle(voice ? mint : secondaryText)
                        .frame(width:44,height:44).background(.white.opacity(0.07),in:Circle())
                }.accessibilityLabel(voice ? "Turn off the audio guide" : "Turn on the voice-guided")
            }
            Text(plan.title).font(.subheadline).foregroundStyle(secondaryText).lineLimit(2)
            if !precise && canWalk {
                Text("The photo will be fixed above, and the orange area will be cleared slowly.")
                    .font(.subheadline).foregroundStyle(secondaryText).fixedSize(horizontal:false,vertical:true)
                HStack(spacing:6) {
                    ForEach(plan.tasks) { item in
                        ReferenceButton(item:item,history:history,wide:plan.tasks.count<4,walk:true)
                            .frame(maxWidth:.infinity).padding(.vertical,4)
                            .background(base,in:RoundedRectangle(cornerRadius:10))
                    }
                }
                Toggle(isOn:$sceneGuide) {
                    Label("Live guidance",systemImage:"location.viewfinder").font(.headline)
                }.tint(mint).disabled(starting)
                Text(sceneGuide ? "Mark the last gap with a dotted line after positioning.It’s a pairing Mac Send thumbnails and thinner clouds." :
                       "Keep reference diagrams and this overwrite and send them after filming.")
                    .font(.footnote).foregroundStyle(secondaryText).fixedSize(horizontal:false,vertical:true)
                Button {
                    start(PatchSelection(id:plan.id,frames:plan.tasks.map(\.frame),walk:true,sceneGuide:sceneGuide))
                } label: {
                    Label(starting ? "Preparing…" : "Start rescan",systemImage:"figure.walk")
                        .font(.headline).frame(maxWidth:.infinity,minHeight:52).foregroundStyle(base)
                        .background(mint,in:RoundedRectangle(cornerRadius:14))
                }.disabled(!available || starting).opacity(available || starting ? 1 : 0.48)
                Text("You don’t have to look at the angle or tick each other, Mac It’s an automatic selection and integration.")
                    .font(.caption).foregroundStyle(secondaryText).fixedSize(horizontal:false,vertical:true)
            } else {
                HStack {
                    Text(plan.tasks.contains { !$0.gapCells.isEmpty } ? "Zoom in on the photo. Orange marks the gap" : "Zoom in on the picture. White circles mark the position")
                    Spacer(minLength:0)
                    if suggested { Text("Selected \(selected.count)/\(plan.tasks.count)").foregroundStyle(mint) }
                }.font(.caption).foregroundStyle(secondaryText)
                ForEach(plan.tasks) { item in
                    row(item)
                }
                Button {
                    start(PatchSelection(id:plan.id,frames:plan.tasks.map(\.frame).filter(selected.contains)))
                } label: {
                    HStack(spacing:8) {
                        if starting { ProgressView().tint(base) }
                        else { Image(systemName:"camera.viewfinder") }
                        Text(starting ? "Target confirmed…" : selected.isEmpty ? "Please select the position for the rescaning" : "Start rescan · \(selected.count) locations")
                    }.font(.headline).frame(maxWidth:.infinity,minHeight:52).foregroundStyle(base)
                        .background(mint,in:RoundedRectangle(cornerRadius:14))
                }.disabled(!available || starting || selected.isEmpty)
                    .opacity(starting || (available && !selected.isEmpty) ? 1 : 0.48)
                Text("The fixed furniture in the original room is now located.You’re going to have to match the one you’ve got Mac Share thumbnails and dot clouds, automatically return and try to merge after saving.")
                    .font(.caption).foregroundStyle(secondaryText).fixedSize(horizontal:false,vertical:true)
            }
            if canWalk {
                Button { precise.toggle() } label: {
                    Label(precise ? "Switching to Free Retrieval" : "You’re guided by the exact position",systemImage:precise ? "figure.walk" : "scope")
                        .font(.subheadline.weight(.medium)).frame(maxWidth:.infinity,minHeight:40)
                }.disabled(starting)
            }
        }.padding(15).background(panel,in:RoundedRectangle(cornerRadius:20))
            .overlay(RoundedRectangle(cornerRadius:20).stroke(.orange.opacity(0.45)))
    }

    private func row(_ item: PatchTarget) -> some View {
        let checked = selected.contains(item.frame)
        return HStack(spacing:10) {
            ReferenceButton(item:item,history:history,wide:true)
            Button {
                var next = selected
                if checked { next.remove(item.frame) } else { next.insert(item.frame) }
                selection = next
            } label: {
                HStack(spacing:4) {
                    VStack(alignment:.leading,spacing:4) {
                        Text(item.action).font(.subheadline.bold()).foregroundStyle(.white)
                        HStack(spacing:6) {
                            Text("No. \(item.frame) frames").foregroundStyle(secondaryText)
                            if item.missingMask != nil {
                                Text(String(format:"Gap %.1f%%",Double(item.gapCells.count)*100/9216))
                                    .foregroundStyle(.orange)
                            }
                        }.font(.caption.monospacedDigit()).minimumScaleFactor(0.86)
                        if let cm = item.lateralCM {
                            Text("Double · Translocation \(cm) cm").foregroundStyle(mint).font(.caption)
                        } else {
                            Text("Select an angle from the site").foregroundStyle(secondaryText).font(.caption)
                        }
                    }.multilineTextAlignment(.leading)
                    Spacer(minLength:0)
                    if suggested {
                        Image(systemName:checked ? "checkmark.circle.fill" : "circle")
                            .font(.title3).foregroundStyle(checked ? mint : secondaryText)
                    }
                }.frame(minHeight:72).contentShape(Rectangle())
            }.buttonStyle(.plain).disabled(!suggested || starting)
                .accessibilityValue(suggested ? (checked ? "Selected" : "Not selected") : "Mac Assign")
        }.padding(8)
            .background(checked ? mint.opacity(0.075) : base,in:RoundedRectangle(cornerRadius:13))
            .overlay(RoundedRectangle(cornerRadius:13).stroke(checked ? mint.opacity(0.5) : .white.opacity(0.12)))
    }
}

struct PatchAreaView: View {
    let area: PatchProjection
    let dot: CGPoint?

    var body: some View {
        Canvas { context,size in
            func scaled(_ p:CGPoint) -> CGPoint { CGPoint(x:p.x*size.width,y:p.y*size.height) }
            var gap = Path()
            for loop in area.paths {
                gap.addLines(loop.map(scaled))
                gap.closeSubpath()
            }
            context.fill(gap,with:.color(.orange.opacity(0.21)),style:FillStyle(eoFill:true))
            context.stroke(gap,with:.color(.black.opacity(0.55)),lineWidth:3.5)
            context.stroke(gap,with:.color(.orange),style:StrokeStyle(lineWidth:2,lineJoin:.round))
            let p = scaled(area.center)
            if let dot {
                let q = scaled(dot)
                if hypot(q.x-p.x,q.y-p.y) < 40 { return }
            }
            guard hypot(p.x-size.width/2,p.y-size.height/2) > 44 else { return }
            let ring = Path(ellipseIn:CGRect(x:p.x-11,y:p.y-11,width:22,height:22))
            context.stroke(ring,with:.color(.black.opacity(0.6)),lineWidth:4)
            context.stroke(ring,with:.color(.white),lineWidth:2)
        }.allowsHitTesting(false).accessibilityHidden(true)
    }
}

struct AnchorPhoto: View {
    let anchor:PatchAnchor
    let history:[ScanSummary]
    var enlarged=false
    @Environment(\.patchThumbnails) private var examples
    @State private var photo:UIImage?
    var body: some View {
        Group {
            if let image=photo ?? examples[anchor.frame] {
                Image(uiImage:image).resizable().scaledToFit()
            } else {
                Image(systemName:"viewfinder").font(.title).foregroundStyle(mint)
            }
        }.clipShape(RoundedRectangle(cornerRadius:9))
            .accessibilityLabel("Positioning Reference Map, No \(anchor.frame) frames")
            .task(id:anchor) {
                let ref=anchor.reference, history=self.history, enlarged=self.enlarged
                let image=await Task.detached(priority:.userInitiated) {
                    ref.image(history:history,enlarged:enlarged)
                }.value
                if !Task.isCancelled { photo=image }
            }
    }
}

// A top-down offset in camera coordinates. Up is the current direction
// of the lens, independent of portrait/landscape and the phone's pitch.
struct CameraOffsetDial: View {
    let offset:SIMD3<Float>
    var body:some View {
        Canvas { context,size in
            let r=min(size.width,size.height)/2
            let center=CGPoint(x:r,y:r)
            let distance=hypot(offset.x,offset.z)
            let factor = (r-5)/max(CGFloat(distance),0.20)
            let point=CGPoint(x:r+CGFloat(offset.x)*factor,y:r-CGFloat(offset.z)*factor)
            context.stroke(Path(ellipseIn:CGRect(x:1,y:1,width:2*r-2,height:2*r-2)),with:.color(.white.opacity(0.32)),lineWidth:1)
            var arrow=Path()
            arrow.addLines([CGPoint(x:r-4,y:r+4),CGPoint(x:r,y:r-5),CGPoint(x:r+4,y:r+4)])
            arrow.closeSubpath()
            if distance > 0.04 {
                var line=Path()
                line.move(to:center)
                line.addLine(to:point)
                context.stroke(line,with:.color(.orange),style:StrokeStyle(lineWidth:1.5,dash:[2,2]))
                context.fill(Path(ellipseIn:CGRect(x:point.x-4,y:point.y-4,width:8,height:8)),with:.color(.orange))
            }
            context.fill(arrow,with:.color(distance>0.04 ? .white : mint))
        }.frame(width:42,height:42).accessibilityHidden(true)
    }
}

struct CameraGoalView: View {
    let goal:CameraGoal
    let compact:Bool

    private func shift(_ v:Float,_ positive:String,_ negative:String) -> String? {
        let cm=Int((abs(v)*100).rounded())
        guard cm>=4 else { return nil }
        let value=cm>=100 ? String(format:"%.1f m",Double(cm)/100) : "\(cm) cm"
        return (v>0 ? positive : negative)+value
    }

    private var position:String {
        switch goal.position {
        case .localize: return "Waiting for location · We’re going to cross-reference the original"
        case .hold: return "Hold your position"
        case .aimFirst: return "You’ll have to focus on the green spot"
        case .findSpace: return "Pull the camera distance first"
        case .chooseSide(let d): return "Select empty side migration \(max(1,Int(ceil(d*100)))) cm"
        case .walk(let d): return d<0.1 ? "Keep the overlaps and move slowly" : String(format:"You have to move at least %.1f m",d)
        case .offset(let v):
            let parts=[shift(v.x,"Right ","Left "),shift(v.z,"Front ","After "),shift(v.y,"Tilt up ","Lower ")].compactMap{$0}
            return parts.isEmpty ? "We’re close. Hold your cell phone" : parts.joined(separator:"  ·  ")
        }
    }
    private func angle(_ v:Float,positive:String,negative:String,met:String) -> String {
        let n=Int(abs(v).rounded())
        if n<=2 { return met }
        return "\(v>0 ? positive : negative) \(n)°"
    }
    private var goalPitch:String {
        let n=Int(goal.pitch.rounded())
        return n == 0 ? "Targets are flat" : "Target\(n>0 ? "Angle" : "Overturned") \(abs(n))°"
    }
    private var aligned:Bool { abs(goal.turn ?? 0)<2.5 && abs(goal.tilt)<2.5 }
    var body: some View {
        HStack(spacing:9) {
            if case .offset(let offset)=goal.position, !compact { CameraOffsetDial(offset:offset) }
            VStack(alignment:.leading,spacing:compact ? 3 : 7) {
                HStack(spacing:8) {
                    Text("Camera").font(.caption.bold()).foregroundStyle(secondaryText)
                    if let turn=goal.turn {
                        Text(angle(turn,positive:"Turn right",negative:"Turn left",met:"Heading to the right"))
                    }
                    Text(angle(goal.tilt,positive:"Upper",negative:"Put pressure on it",met:"- I’m ready to bow"))
                    Spacer(minLength:0)
                    Text(goalPitch).font(.caption.weight(.medium)).foregroundStyle(.white.opacity(0.85))
                }.font(compact ? .caption.bold() : .subheadline.bold())
                    .foregroundStyle(aligned ? mint : .white)
                HStack(spacing:8) {
                    Text("Viewpoint").font(.caption.bold()).foregroundStyle(secondaryText)
                    Text(position)
                }.font(compact ? .caption.bold() : .subheadline.weight(.semibold))
                    .foregroundStyle(Color(red:1,green:0.79,blue:0.5))
            }.monospacedDigit().lineLimit(1).minimumScaleFactor(0.72)
        }.padding(.horizontal,12).padding(.vertical,compact ? 7 : 10)
            .background(.black.opacity(0.79),in:RoundedRectangle(cornerRadius:16))
            .overlay(RoundedRectangle(cornerRadius:16).stroke(.white.opacity(0.14)))
            .allowsHitTesting(false).accessibilityElement(children:.combine)
    }
}

struct LiveIndicator:View {
    let status:String
    let patch:PatchGuide?
    let history:[ScanSummary]
    let hint:String
    let fit:PatchFit?
    var locating = false
    var projected = false
    var exposureWarning = false
    var confirmation:String?
    var compact = false

    var body:some View {
        HStack(spacing:10) {
            if let anchor=patch?.plan.anchor, locating {
                AnchorPhoto(anchor:anchor,history:history)
                    .frame(width:compact ? 64 : 94,height:compact ? 60 : 108)
            } else if let current=patch?.current {
                ReferencePhoto(item:current,history:history)
                    .frame(width:compact ? 54 : 72,height:compact ? 58 : 82)
            }
            VStack(alignment:.leading,spacing:4) {
                if let patch {
                    if let anchor=patch.plan.anchor, locating {
                        Text("Position reference · No. \(anchor.frame) frames").font(.caption.bold()).foregroundStyle(.orange)
                        Text("Find the furniture in the picture first").font(compact ? .subheadline.bold() : .headline)
                            .lineLimit(1).minimumScaleFactor(0.75)
                        if !compact {
                            Text("Zoom in gently, slowly moving across the same edges.").font(.caption).foregroundStyle(secondaryText)
                        }
                    } else if let current=patch.current {
                        if let confirmation {
                            Label(confirmation,systemImage:"checkmark.circle.fill").foregroundStyle(mint)
                                .font(.caption.bold()).lineLimit(1).minimumScaleFactor(0.8)
                        } else {
                            Text("Rescan \(patch.index+1) / \(patch.plan.tasks.count)   ·   No. \(current.frame) frames")
                                .font(.caption.bold().monospacedDigit()).foregroundStyle(.orange)
                        }
                        Text(current.action).font(.headline).lineLimit(1).minimumScaleFactor(0.76)
                    } else {
                        Label("We’re done \(patch.index) Wait Mac Reaction",systemImage:"checkmark.circle.fill")
                            .font(.subheadline.bold()).foregroundStyle(mint)
                    }
                }
                if let fit {
                    Text("I’m going to be in   Gap \(fit.gapPercent)%   Edge \(fit.rimPercent)%")
                        .font(.caption.monospacedDigit().weight(.medium))
                        .foregroundStyle(fit.fits && !exposureWarning ? mint : Color.orange)
                        .lineLimit(1).minimumScaleFactor(0.75)
                }
                if projected && !compact && status.hasSuffix("Located") {
                    Label(exposureWarning ? "Located · Please adjust the brightness of the orange area" : "Located · Orange is the expected range. Follow the green point",systemImage:"viewfinder")
                        .font(.caption2).foregroundStyle(.white.opacity(0.86)).lineLimit(1).minimumScaleFactor(0.8)
                } else if !status.isEmpty && (!locating || !compact) {
                    Text(status).font(.caption2.monospacedDigit()).foregroundStyle(mint).lineLimit(2)
                }
                if patch == nil && !hint.isEmpty {
                    Text("To be completed · " + hint).font(.caption2).lineLimit(2)
                }
            }
            Spacer(minLength:0)
        }.padding(10).frame(maxWidth:patch == nil || compact ? 254 : .infinity)
            .background(.black.opacity(0.78), in:RoundedRectangle(cornerRadius:16))
    }
}

struct PatchSteps: View {
    let instruction:GuideInstruction
    private var step: Int {
        instruction.cue == .patchHold ? 2 : instruction.cue == .sidePass ? 1 : 0
    }
    var body:some View {
        HStack(spacing:6) {
            ForEach(0..<3,id:\.self) { i in
                let color = i==step ? mint : i<step ? mint.opacity(0.75) : .white.opacity(0.6)
                HStack(spacing:5) {
                    Image(systemName:i<step ? "checkmark.circle.fill" : "\(i+1).circle")
                    Text(["Aim","Sidestep","Steady"][i])
                }.font(.caption.bold()).foregroundStyle(color).frame(maxWidth:.infinity,minHeight:26)
                    .background(i==step ? mint.opacity(0.17) : .white.opacity(0.06),in:Capsule())
            }
        }.allowsHitTesting(false)
    }
}
