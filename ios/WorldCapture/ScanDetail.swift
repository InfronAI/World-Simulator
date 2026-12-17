import SwiftUI

struct ScanDetail: View {
    let record: ScanSummary
    @ObservedObject var model: Recorder
    @ObservedObject var link: MacLink
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var makingArchive = false
    @State private var archive: URL?
    @State private var deleting = false
    @State private var error = ""
    @State private var path: [CGPoint] = []

    var body: some View {
        Form {
            Section("This time") {
                if path.count > 1 {
                    Trace(points: path)
                        .frame(height: 148)
                        .accessibilityLabel("Take the path down view. Green point is the starting point. Orange point is its end point")
                }
                LabeledContent("Image", value: "\(record.count) frames")
                LabeledContent("Walking", value: String(format: "%.2f m", record.distance))
                LabeledContent("Deep Source", value: record.method == "lidar" ? "LiDAR" : "Mac Multi-perspective estimation")
                LabeledContent("Floor", value: record.hasFloor ? "Recognized" : "To be estimated")
            }
            if let coverage = record.guidance {
                Section("Viewing") {
                    GuideChecklist(coverage: coverage).padding(.vertical, 6)
                    Text(coverage.nextStep).font(.footnote).foregroundStyle(.secondary)
                }
            }
            Section("Room name") {
                TextField("Room name", text: $name)
                Button("Save New Name") {
                    do {
                        try ScanFiles.rename(record, name)
                        clearCopy()
                        model.history = ScanFiles.list()
                        dismiss()
                    } catch { self.error = "Unable to rename. Please check the scanned file." }
                }.disabled(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || name == record.name || makingArchive || link.isSending)
            }
            Section {
                SendScanButton(record:record,link:link)
                if let archive {
                    ShareLink(item: archive) { Label("Share or Save Scan ZIP", systemImage: "square.and.arrow.up") }
                } else {
                    Button(action: export) {
                        if makingArchive {
                            HStack { ProgressView(); Text("Packing scan…") }
                        } else {
                            Label("Generate Scan ZIP", systemImage: "doc.zipper")
                        }
                    }.disabled(makingArchive)
                }
            } footer: {
                Text("Space data with colour images, camera space and equipment records.Share only to trusted recipients.Mac Up through“iPhone Scan → Local files”Import.")
            }
            if !error.isEmpty { Text(error).foregroundStyle(.orange) }
            Section {
                Button("Remove Host Record", role: .destructive) { deleting = true }
                    .disabled(makingArchive || link.isSending)
            }
        }
        .navigationTitle("Scan Details")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear {
            name = record.name
            ScanFiles.writer.async {
                let points = (try? ScanFiles.open(record))?.frames.compactMap { frame -> CGPoint? in
                    let m = frame.cameraToWorld
                    guard m.count == 4, m[0].count == 4, m[2].count == 4 else { return nil }
                    return CGPoint(x: CGFloat(m[0][3]), y: CGFloat(m[2][3]))
                } ?? []
                DispatchQueue.main.async { path = points }
            }
        }
        .onDisappear(perform: clearCopy)
        .navigationBarBackButtonHidden(makingArchive)
        .interactiveDismissDisabled(makingArchive)
        .confirmationDialog("Remove this record and all original images?Operation cannot be revoked.", isPresented: $deleting, titleVisibility: .visible) {
            Button("Delete Record", role: .destructive) {
                do {
                    try ScanFiles.remove(record)
                    clearCopy()
                    model.history = ScanFiles.list()
                    model.phase = .ready
                    model.notice = ""
                    dismiss()
                } catch { self.error = "Delete incomplete, please try again." }
            }
            Button("Cancel", role: .cancel) {}
        }
    }

    private func clearCopy() {
        if let archive { try? FileManager.default.removeItem(at: archive) }
        archive = nil
    }

    private func export() {
        error = ""
        makingArchive = true
        ScanFiles.writer.async {
            let result = Result { try ScanFiles.archive(record) }
            DispatchQueue.main.async {
                makingArchive = false
                switch result {
                case .success(let file): archive = file
                case .failure: error = "Export failed. Check the remaining space and file integrity."
                }
            }
        }
    }
}

private struct Trace: View {
    let points: [CGPoint]

    var body: some View {
        Canvas { context, size in
            let xs = points.map(\.x), ys = points.map(\.y)
            guard let l = xs.min(), let r = xs.max(), let t = ys.min(), let b = ys.max() else { return }
            let scale = min((size.width-24)/max(r-l, 0.2), (size.height-24)/max(b-t, 0.2))
            let mapped = points.map { p in
                CGPoint(x: (p.x - (l+r)/2)*scale + size.width/2, y: (p.y - (t+b)/2)*scale + size.height/2)
            }
            var line = Path()
            line.addLines(mapped)
            context.stroke(line, with: .color(.mint.opacity(0.7)), lineWidth: 2)
            for i in [0, mapped.count-1] {
                let p = mapped[i]
                context.fill(Path(ellipseIn: CGRect(x: p.x-5, y: p.y-5, width: 10, height: 10)),
                             with: .color(i == 0 ? .mint : .orange))
            }
        }
    }
}
