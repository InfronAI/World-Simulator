#if targetEnvironment(simulator)
import XCTest
import simd
import SwiftUI
@testable import WorldCapture

// Only the simulator uses these staged poses and the public room fixture.
// No live camera, device library or user scan enters the attachments.
final class GuideLayoutTests: XCTestCase {
    @MainActor private func attach<V: View>(_ view: V, name: String, size: CGSize,
                                            safe: UIEdgeInsets = .zero) throws {
        let content = view.environment(\.verticalSizeClass,size.width > size.height ? .compact : .regular)
            .environment(\.colorScheme, .dark).tint(mint)
        let host = UIHostingController(rootView:content)
        let rect = CGRect(origin:.zero, size:size)
        host.safeAreaRegions = []
        host.view.frame = rect
        host.additionalSafeAreaInsets = safe
        host.overrideUserInterfaceStyle = .dark
        host.view.backgroundColor = .black
        host.view.setNeedsLayout()
        host.view.layoutIfNeeded()
        let format = UIGraphicsImageRendererFormat()
        format.scale = 2
        let image = UIGraphicsImageRenderer(size:size, format:format).image { _ in
            host.view.drawHierarchy(in:rect, afterScreenUpdates:true)
        }
        XCTAssertEqual(image.size, size)
        let shot = XCTAttachment(image:image,quality:.original)
        shot.name = name + ".png"
        shot.lifetime = .keepAlways
        add(shot)
    }

    // Public photo under a reproducible wall, clear opening and foreground
    // surface. Use the real z-buffer and saved-view logic for the colours.
    private func coveragePreview(_ size:CGSize, starting:Bool=false) -> CoverageMap {
        func grid(_ x:Float,_ time:Double) -> SurfaceSamples {
            let eye=GuideFrame(time:time,position:SIMD3(x,0,0),forward:SIMD3(0,0,-1),
                lens:GuideLens(right:SIMD3(1,0,0),up:SIMD3(0,1,0),k:SIMD4(0.8,1.067,0.5,0.5)))
            var samples=SurfaceSamples(eye)!
            let a=SIMD3<Float>(-1.8,-0.5,-2), b=SIMD3<Float>(1.8,-0.5,-2)
            let c=SIMD3<Float>(1.8,0.81,-2), d=SIMD3<Float>(-1.8,0.57,-2)
            samples.triangle(a,b,c)
            samples.triangle(a,c,d)
            samples.triangle(SIMD3(-1,-0.34,-1.1),SIMD3(0.15,-0.34,-1.1),SIMD3(-0.28,0.2,-1.1))
            return samples
        }
        var field=SurfaceCoverage()
        if !starting {
            field.saved(grid(-1.16,0))
            field.saved(grid(-0.72,1))
        }
        let aspect=size.width/size.height
        let sx=max(1,4/3/aspect), sy=max(1,aspect*3/4)
        let display=CGAffineTransform(a:sx,b:0,c:0,d:sy,tx:(1-sx)/2,ty:(1-sy)/2)
        _=field.render(grid(0,2),display:display,aspect:aspect)
        return field.render(grid(0,3),display:display,aspect:aspect)
    }

    @MainActor func testGuideOnPhoneSizesAndOrientation() throws {
        guard let path = ProcessInfo.processInfo.environment["WORLD_CAPTURE_FIXTURE"] else {
            throw XCTSkip("Run npm run test:iphone to supply the public RGB sample.")
        }
        let file = URL(fileURLWithPath:path).appendingPathComponent("8.png")
        let room = try XCTUnwrap(UIImage(contentsOfFile:file.path))
        let coverage = GuideCoverage(seen:31, multiple: 23, low:7, level:24, span:1.89,
                                     lateral:0.41, travel:2.86, frames:26, heights:HeightCoverage(lower:1))
        let sweep = GuideInstruction(cue:.sweepRight, coverage:coverage, relativeHeading:116,
                                     targetIndex:5, accepting:true)
        let issue = GuideInstruction(cue:.texture, coverage:coverage, relativeHeading:116)
        let hold = GuideInstruction(cue:.moveSide, coverage: GuideCoverage(seen:1,low:1,frames:2),
                                    relativeHeading:2, aligned:true, accepting:true)
        func example(_ instruction:GuideInstruction, dot:CGPoint?, width:CGFloat, height:CGFloat, name:String,
                     safe:UIEdgeInsets = .zero) throws {
            let size = CGSize(width:width, height:height)
            let page = ZStack {
                Image(uiImage:room).resizable().scaledToFill()
                    .frame(width:size.width, height:size.height).clipped().ignoresSafeArea()
                GuideOverlay(instruction:instruction, dot:dot, floor:coverage == instruction.coverage,
                             voice:.constant(true),
                             insets:EdgeInsets(top:safe.top,leading:safe.left,bottom:safe.bottom,trailing:safe.right),
                             review:{}, done:{},showCoverage:.constant(true))
            }
            try attach(page, name:name, size:size)
        }
        let phone = UIEdgeInsets(top:47, left:0, bottom:34, right:0)
        let upper = GuideInstruction(cue:.upperPass, coverage:GuideCoverage(seen:4095, multiple:4095,
            low:4063, level:127, span:2.8, lateral:0.46, travel:7.3, frames:95,
            heights:HeightCoverage(lower:7, upper:1)), relativeHeading:90, targetIndex:3, accepting:true)
        try example(upper, dot:CGPoint(x:0.51,y:0.31), width:390, height:844, name:"GuideUpper",safe:phone)
        try example(sweep, dot:CGPoint(x:1.13,y:0.43), width:390, height:844, name:"GuidePortrait",safe:phone)
        try example(hold, dot:CGPoint(x:0.506,y:0.503), width:390, height:844, name:"GuideHold",safe:phone)
        try example(issue, dot:nil, width:320, height:568, name:"GuideCompact")
        try example(sweep, dot:CGPoint(x:0.86,y:0.37), width:844, height:390, name:"GuideLandscape",
                    safe:UIEdgeInsets(top:0,left:47,bottom:21,right:47))
        let tiles = (0..<576).map { i in i%24<8 && i/24<9 ? "A" : "Q" }.joined()
        let sample = PatchTarget(frame:7,source:nil,shot:7,aim:"up",coverage:0.875,target:[0.2,0.2],
                                 position:[0,0,0],direction:[0,0.6,-0.8],tiles:tiles)
        XCTAssertEqual(sample.gapCells.count,72)
        let reference = GapPhoto(item:sample,photo:room)
        try attach(reference,name:"GuideGapPhoto",size:CGSize(width:350,height:350))
        var packed = Array(repeating:UInt8(0),count:1152)
        var cells = Array(repeating:UInt8(81),count:576)
        var missed = 0
        for y in 4..<45 {
            for x in 3..<(24+y/3) where x+y > 18 && (y<28 || x<23) {
                packed[y*12+x/8] |= 128 >> (x%8)
                cells[y/4*24+x/4] -= 1
                missed += 1
            }
        }
        let precise = PatchTarget(frame:sample.frame,source:nil,shot:sample.shot,aim:sample.aim,
                              coverage:1-Float(missed)/9216,target:sample.target,position:sample.position,
                              direction:sample.direction,tiles:String(decoding:cells,as:UTF8.self),
                              missingMask:packed.map { String(format:"%02x",$0) }.joined())
        XCTAssertEqual(precise.gapCells.count,missed)
        try attach(GapPhoto(item:precise,photo:room),name:"GuidePreciseGap",size:CGSize(width:350,height:350))
        func task(_ frame:Int,_ cue:String,_ baseline: Float?) -> PatchTarget {
            let stations = baseline.map { [PatchStation(frame:1,offset:.zero,aim:SIMD3(0,0,-1)),PatchStation(frame:2,offset:SIMD3($0,0,0),aim:GuideFrame.direction(-13,0))] } ?? []
            let ref = PatchFraming(rim:(0..<16).map { i in
                let angle = Float(i)*Float.pi/8
                return SIMD3(0.22*cos(angle),0.25*sin(angle),-1)
            },forward:SIMD3(0,0,-1),up:SIMD3(0,1,0),lens:SIMD4(1,1,0.2,0.2),near:0.8,far:1.2,stations:stations)
            return PatchTarget(frame:frame,source:"demo",shot:frame,aim:"level",coverage:precise.coverage,
                target:precise.target,position:.init(repeating:0,count:3),direction:[0,0,-1],cue:cue,
                tiles:precise.tiles,missingMask:precise.missingMask,framing:ref)
        }
        let items = [task(8,"glare",0.23),task(4,"layers",0.20),task(1,"near",nil)]
        let draft = PatchPlan(id:UUID().uuidString,scene:UUID().uuidString,title:"Example living room",
                               expires:Date().timeIntervalSince1970*1000+60000,tasks:items)
        XCTAssertTrue(draft.valid)
        let thumbs = try Dictionary(uniqueKeysWithValues:items.map { target in
            let file = URL(fileURLWithPath:path).appendingPathComponent("\(target.frame).png")
            return (target.frame,try XCTUnwrap(UIImage(contentsOfFile:file.path)))
        })
        let card = PatchCard(plan:draft,history:[],suggested:true,voice:.constant(true),precise:true) { _ in }
            .environment(\.patchThumbnails,thumbs).foregroundStyle(.white).padding(22)
            .frame(maxWidth:.infinity,maxHeight:.infinity).background(base)
        try attach(card,name:"GuidePatchHome",size:CGSize(width:390,height:640))
        let walkHome=WalkStart(online:true,voice:.constant(false),requesting:false,available:true) {}
            .foregroundStyle(.white).padding(22).background(base)
        try attach(walkHome,name:"GuideWalkHome",size:CGSize(width:375,height:500))
        let walkPatch=PatchCard(plan:draft,history:[],suggested:true,voice:.constant(false)) { _ in }
            .environment(\.patchThumbnails,thumbs).foregroundStyle(.white).padding(22).background(base)
        try attach(walkPatch,name:"GuideWalkPatch",size:CGSize(width:375,height:560))
        func walk(_ name:String, _ size:CGSize, _ cue:GuideCue) throws {
            let hint=GuideInstruction(cue:cue,coverage:GuideCoverage(span:1.1,frames:36),accepting:!cue.caution)
            let portrait=size.width < size.height
            let overlay=ZStack {
                Image(uiImage:room).resizable().scaledToFill().frame(width:size.width,height:size.height).clipped()
                SurfacePaintView(map:coveragePreview(size),insets:portrait ? EdgeInsets(top:50,leading:0,bottom:34,trailing:0) : EdgeInsets())
                WalkOverlay(instruction:hint,sending:true,voice:.constant(true),
                            insets:portrait ? EdgeInsets(top:50,leading:0,bottom:34,trailing:0) :
                                EdgeInsets(top:0,leading:50,bottom:21,trailing:50),done:{},
                            showCoverage:.constant(true),tip:coveragePreview(size).tip)
            }
            try attach(overlay,name:name,size:size)
        }
        try walk("GuideWalk",CGSize(width:375,height:812),.ready)
        try walk("GuideWalkWide",CGSize(width:812,height:375),.slow)
        var reshoot = PatchGuide(plan:PatchPlan(id:draft.id,scene:draft.scene,title:draft.title,
                                                expires:draft.expires,tasks:Array(items.prefix(2))))
        reshoot.alignment=AlignmentEstimate([0,0,0,0],time:0)
        func simulated(_ position:Float,_ time:Double) -> GuideFrame {
            GuideFrame(time:time,position:SIMD3(position,0,0),forward:SIMD3(0,0,-1),features:65,
                       lens:GuideLens(right:SIMD3(1,0,0),up:SIMD3(0,1,0),k:SIMD4(1,1,0.5+position,0.5)))
        }
        func show(_ cam:GuideFrame,_ name:String,_ size:CGSize,_ confirmation:String?=nil) throws {
            let height=size.height, width=size.width
            let portrait=height>width
            let display=CGAffineTransform(a:portrait ? 1.9 : 1,b:0,c:0,d:portrait ? 1 : 1.5,
                                           tx:portrait ? -0.45 : 0,ty:portrait ? 0 : -0.25)
            let projected=try XCTUnwrap(reshoot.projection(cam,display:display))
            let instruction = reshoot.coach(cam,GuideInstruction(cue:.aim,coverage:coverage,accepting:true))
            let aim=instruction.target.flatMap { cam.lens?.project($0-cam.position,forward:cam.forward) }
            let dot=aim.map { CGPoint(x:CGFloat($0.x),y:CGFloat($0.y)).applying(display) }
            let guide=ZStack {
                Image(uiImage:room).resizable().scaledToFill().frame(width:width,height:height).clipped()
                GuideOverlay(instruction:instruction,dot:dot,floor:true,voice:.constant(true),
                    insets:portrait ? EdgeInsets(top:height>700 ? 47 : 20,leading:0,bottom:height>700 ? 34 : 4,trailing:0) :
                        EdgeInsets(top:0,leading:47,bottom:21,trailing:47),
                    review:{},done:{},live:"Mac · 726 points · Located",patch:reshoot,area:projected,confirmation:confirmation,showCoverage:.constant(true))
            }.environment(\.patchThumbnails,thumbs)
            try attach(guide,name:name,size:size)
        }
        var withAnchor=reshoot.plan
        withAnchor.anchor=PatchAnchor(frame:4,source:UUID().uuidString,shot:4,pitch:-8)
        var pinnedThumbs=thumbs
        let fourth=URL(fileURLWithPath:path).appendingPathComponent("2.png")
        pinnedThumbs[2]=try XCTUnwrap(UIImage(contentsOfFile:fourth.path))
        func freePatch(_ name:String, _ size:CGSize, _ count:Int, _ marked:Set<Int>, _ cue:GuideCue = .align, solo:Bool=false) throws {
            let portrait=size.width < size.height
            let plan=PatchPlan(id:draft.id,scene:draft.scene,title:draft.title,expires:draft.expires,
                               tasks:solo ? [items[0]]:items+[task(2,"overlap",nil)],anchor:withAnchor.anchor)
            let hint=GuideInstruction(cue:cue,coverage:GuideCoverage(span:count>10 ? 1.1:0,frames:count),accepting:!cue.caution)
            let safe=portrait ? EdgeInsets(top:solo ? 20:47,leading:0,bottom:solo ? 4:34,trailing:0) :
                EdgeInsets(top:0,leading:50,bottom:21,trailing:50)
            var map=coveragePreview(size,starting:count==0)
            if count>0 && !solo {
                map.gaps=reshoot.projection(simulated(0,1),display:.identity).map { [$0] }
            }
            let overlay=ZStack {
                Image(uiImage:room).resizable().scaledToFill().frame(width:size.width,height:size.height).clipped()
                SurfacePaintView(map:map,insets:safe,pinned:true)
                WalkPatchOverlay(plan:plan,instruction:hint,history:[],seen:marked,sending:!solo,
                    voice:.constant(true),insets:safe,reviewing:.constant(false),done:{},
                    showCoverage:.constant(true),tip:map.tip,matching:!solo,located:map.located,gapVisible:map.located && marked.count<4)
            }.environment(\.patchThumbnails,pinnedThumbs)
            try attach(overlay,name:name,size:size)
        }
        try freePatch("GuideWalkFind",CGSize(width:375,height:812),0,[])
        try freePatch("GuideWalkMove",CGSize(width:375,height:812),14,[8],.slow)
        try freePatch("GuideWalkAim",CGSize(width:375,height:812),36,[8,1],.ready)
        try freePatch("GuideWalkTurn",CGSize(width:812,height:375),52,[8,4,1,2],.ready)
        try freePatch("GuideWalkSolo",CGSize(width:320,height:568),28,[],.ready,solo:true)
        let cold=PatchGuide(plan:withAnchor)
        func poseScreen(_ guide:PatchGuide?,_ eye:GuideFrame,_ name:String) throws {
            let normal=GuideInstruction(cue:.aim,coverage:coverage,accepting:true)
            let hint:GuideInstruction
            if let guide { hint=guide.coach(eye,normal) }
            else {
                var scan=CaptureGuide()
                scan.didSave(simulated(0,0))
                hint=scan.inspect(eye)
            }
            let page=ZStack {
                Image(uiImage:room).resizable().scaledToFill().frame(width:390,height:844).clipped()
                GuideOverlay(instruction:hint,dot:hint.target == nil ? nil : CGPoint(x:0.38,y:0.44),
                    floor:true,voice:.constant(true),
                    insets:EdgeInsets(top:47,leading:0,bottom:34,trailing:0),review:{},done:{},
                    live:guide == nil ? "" : guide?.alignment == nil ? "Matching room" : "Mac · 726 points · Located",
                    patch:guide,showCoverage:.constant(true))
            }.environment(\.patchThumbnails,thumbs)
            try attach(page,name:name,size:CGSize(width:390,height:844))
        }
        try poseScreen(cold,simulated(0,1),"GuideFindRoom")
        var approach=simulated(-0.38,1)
        approach.position=SIMD3(-0.38,-0.12,0.64)
        approach.forward=GuideFrame.direction(14,-4)
        try poseScreen(reshoot,approach,"GuideApproach")
        var left=simulated(0.12,1)
        left.forward=GuideFrame.direction(5,-7)
        try poseScreen(nil,left,"GuideAngle")
        reshoot.saved(simulated(0,1))
        try show(simulated(0.06,2),"GuidePatchLive",CGSize(width:390,height:844))
        try show(simulated(0.06,2),"GuidePatchSmall",CGSize(width:320,height:568))
        var bright = simulated(0.06,2)
        bright.patchLight = .washedOut
        try show(bright,"GuidePatchBright",CGSize(width:390,height:844))
        try show(simulated(0.06,2),"GuidePatchWide",CGSize(width:844,height:390))
        var endpoint=simulated(0.18,3)
        endpoint.forward=GuideFrame.direction(-10,0)
        endpoint.lens=GuideLens(right:simd_cross(endpoint.forward,SIMD3(0,1,0)),up:SIMD3(0,1,0),k:SIMD4(1,1,0.5,0.5))
        reshoot.saved(endpoint)
        XCTAssertEqual(reshoot.index,1)
        try show(simulated(0,4),"GuidePatchNext",CGSize(width:390,height:844),"No. 1 I’ve got a picture. I’m ready for the next one")
        let gap = sample
        var patch=PatchGuide(plan:PatchPlan(id:UUID().uuidString,scene:UUID().uuidString,title:"Example living room",
                            expires:Date().timeIntervalSince1970*1000+60000,tasks:[gap]))
        patch.alignment=AlignmentEstimate([0,0,0,0],time:0)
        let direction = GuideFrame.direction(0,20)
        patch.saved(GuideFrame(time:1,position:.zero,forward:direction))
        let move = patch.coach(GuideFrame(time:1.5,position:SIMD3(0.08,0,0),forward:direction),upper)
        let live=ZStack {
            Image(uiImage:room).resizable().scaledToFill().frame(width:390,height:844).clipped()
            SurfacePaintView(map:coveragePreview(CGSize(width:390,height:844)))
            GuideOverlay(instruction:move,dot:CGPoint(x:0.51,y:0.49),floor:true,voice:.constant(false),
              insets:EdgeInsets(top:47,leading:0,bottom:34,trailing:0),review:{},done:{},
              live:"Mac · 726 points · Located",patch:patch,showCoverage:.constant(true))
        }
        try attach(live,name:"GuideLive",size:CGSize(width:390,height:844))
        var side = move
        side.patchSide = .left
        let directed=ZStack {
            Image(uiImage:room).resizable().scaledToFill().frame(width:375,height:812).clipped()
            GuideOverlay(instruction:side,dot:CGPoint(x:0.51,y:0.49),floor:true,voice:.constant(true),
              insets:EdgeInsets(top:44,leading:0,bottom:34,trailing:0),review:{},done:{},
              live:"Mac · 726 points · Located",patch:patch,showCoverage:.constant(true))
        }
        try attach(directed,name:"GuideSide",size:CGSize(width:375,height:812))
        var check = GuideInstruction(cue:.patchFit,coverage:upper.coverage,accepting:true)
        check.framing = PatchFit(mark:true,gap:[0x000f_ffff],rim:0x3f,gapCount:32,rimCount:16)
        check.patchText = "Pull a little distance to get more edges in the mirror"
        for size in [CGSize(width:375,height:812),CGSize(width:812,height:375)] {
            let portrait = size.height>size.width
            let guide = ZStack {
                Image(uiImage:room).resizable().scaledToFill().frame(width:size.width,height:size.height).clipped()
                GuideOverlay(instruction:check,dot:CGPoint(x:0.54,y:0.47),floor:true,voice:.constant(false),
                    insets:portrait ? EdgeInsets(top:44,leading:0,bottom:34,trailing:0) :
                        EdgeInsets(top:0,leading:44,bottom:21,trailing:44),
                    review:{},done:{},live:"Mac · 726 points · Located",patch:patch,showCoverage:.constant(true))
            }
            try attach(guide,name:portrait ? "GuideFraming" : "GuideFramingWide",size:size)
        }
        try attach(GuideReview(instruction:move,patch:patch,resume:{}), name:"GuidePatchReview",
                   size:CGSize(width:390,height:780),safe:UIEdgeInsets(top:12,left:0,bottom:34,right:0))
        try attach(GuideReview(instruction:sweep, resume:{}), name:"GuideReview",
                   size:CGSize(width:390,height:780),safe:UIEdgeInsets(top:12,left:0,bottom:34,right:0))
    }
}
#endif
