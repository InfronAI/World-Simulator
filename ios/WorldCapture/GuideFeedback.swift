import AVFoundation
import UIKit

// Speak a stable cue once. Never queue old directions behind the current one.
struct SpokenCueGate {
    private var candidate: GuideCue?
    private var candidateSide: PatchSide?
    private var since = 0.0
    private var last: GuideCue?
    private var at = -20.0

    mutating func next(_ cue: GuideCue, time: Double, side: PatchSide? = nil) -> String? {
        if candidate != cue || candidateSide != side {
            candidate = cue
            candidateSide = side
            since = time
        }
        guard time - since >= (cue.caution ? 0.35 : 0.6) else { return nil }
        let interval = cue == last ? 13.0 : cue == .ready ? 1.0 : cue.caution ? 2.5 : 4.2
        guard time - at >= interval else { return nil }
        at = time
        last = cue
        switch cue {
        case .moveSide: return "Keep aiming at the same point and take half a step sideways into clear space."
        case .sweepLeft: return "Take a slow walk and turn the camera left."
        case .sweepRight: return "Take a slow walk and turn the camera right."
        case .upperPass: return "Tilt up slightly to include the door frame and ceiling edge."
        case .sidePass:
            if let side { return "Check your surroundings. If clear, move slowly to the\(side.name)side." }
            return "Hold the angle, watch your step and move sideways into clear space."
        case .ready: return "You have enough views. Tap Done."
        case .align: return "Watch your step. Take a few slow steps along the room."
        case .patchGlare: return "Change the angle slightly to avoid glare."
        case .patchDark: return "The target is too dark. Add light near the marker."
        case .tooClose: return "Too close. Move back to include the surroundings."
        case .texture: return "Please take a picture of the furniture or the corner with details."
        case .aim: return "Hold this angle and move sideways slowly."
        default: return cue.title + "."
        }
    }
}

final class GuideFeedback {
    private let speech = AVSpeechSynthesizer()
    private var gate = SpokenCueGate()
    private var stage = GuideStage.origin
    private var lastTarget = 0
    private var spokenSide: PatchSide?
    private var announcedUntil = 0.0
    private let light = UIImpactFeedbackGenerator(style: .light)
    private let complete = UINotificationFeedbackGenerator()

    func reset() {
        stopVoice()
        stage = .origin
        lastTarget = 0
    }

    func stopVoice() {
        speech.stopSpeaking(at: .immediate)
        spokenSide = nil
        announcedUntil = 0
        gate = SpokenCueGate()
    }

    func update(_ instruction: GuideInstruction, at time: Double, voice: Bool, patchIndex:Int? = nil, patchDone:Bool = false) {
        let next = instruction.coverage.stage
        if let patchIndex {
            if patchIndex > lastTarget {
                lastTarget = patchIndex
                stopVoice()
                complete.notificationOccurred(.success)
                if voice && !instruction.cue.caution {
                    announce(patchDone ? "All targets captured." : "Target captured. Check the next one.")
                    announcedUntil = time+1.9
                    return
                }
            }
        } else if next != stage {
            stage = next
            if stage == .ready { complete.notificationOccurred(.success) }
            else { light.impactOccurred() }
        }
        if let spokenSide, spokenSide != instruction.patchSide {
            stopVoice()
        }
        guard time >= announcedUntil || instruction.cue.caution else { return }
        guard voice, var prompt = gate.next(instruction.cue, time: time,side:instruction.patchSide) else { return }
        spokenSide = instruction.patchSide
        if patchIndex != nil && instruction.cue == .align && instruction.goal?.position == .localize {
            prompt = "Match the furniture in the reference photo and move sideways slowly."
        }
        if patchIndex != nil && instruction.cue == .patchPosition {
            prompt = "Check your surroundings. The orange dot marks the reference position."
        }
        if patchIndex != nil && instruction.cue == .sidePass && instruction.patchSide == nil {
            prompt = "Follow the dot into clear space. Move slowly and watch your step."
        }
        announce(prompt)
    }

    func walk(_ instruction: GuideInstruction, at time: Double, voice: Bool) {
        if instruction.coverage.walkReady && stage != .ready {
            stage = .ready
            light.impactOccurred()
        }
        // Never queue turn, pose or target instructions during a free scan.
        guard voice else { return }
        let cue = instruction.cue
        if let prompt = gate.next(cue, time: time), cue.caution { announce(prompt) }
    }

    private func announce(_ prompt:String) {
        if UIAccessibility.isVoiceOverRunning {
            UIAccessibility.post(notification: .announcement, argument: prompt)
        } else {
            speech.stopSpeaking(at: .immediate)
            let line = AVSpeechUtterance(string: prompt)
            line.voice = AVSpeechSynthesisVoice(language: "en-US")
            line.rate = AVSpeechUtteranceDefaultSpeechRate
            speech.speak(line)
        }
    }
}
