import SwiftUI

struct MacLinkButton: View {
    @ObservedObject var link: MacLink
    @State private var show = false

    var body: some View {
        Button { show = true } label: {
            HStack(spacing:12) {
                Image(systemName:link.connected ? "wifi" : link.enabled ? "wifi.exclamationmark" : "wifi.slash")
                    .font(.system(size:17,weight:.medium))
                    .foregroundStyle(link.connected ? mint : secondaryText)
                    .frame(width:34,height:34)
                    .background((link.connected ? mint : secondaryText).opacity(0.13), in:Circle())
                VStack(alignment:.leading,spacing:4) {
                    Text(link.title).font(.subheadline.weight(.semibold))
                        .foregroundStyle(link.connected ? mint : .white)
                    Text(link.subtitle).font(.caption.monospacedDigit()).foregroundStyle(secondaryText)
                        .lineLimit(2).minimumScaleFactor(0.83)
                    if link.connected,let project=link.project {
                        Label("Project · "+project.name,systemImage:"folder").font(.subheadline.weight(.medium))
                            .foregroundStyle(.white).lineLimit(2)
                    }
                    if let progress = link.progress { ProgressView(value:progress) }
                }
                Spacer(minLength:2)
                Image(systemName:"chevron.right").font(.caption.bold()).foregroundStyle(secondaryText)
            }.frame(maxWidth:.infinity,alignment:.leading)
                .padding(13).background(panel,in:RoundedRectangle(cornerRadius:16))
        }.buttonStyle(.plain)
            .sheet(isPresented:$show) { MacLinkView(link:link) }
    }
}

struct SendScanButton: View {
    let record: ScanSummary
    @ObservedObject var link:MacLink

    var body: some View {
        if link.connected && record.count >= 10 {
            VStack(alignment:.leading,spacing:7) {
                Button { link.send(record) } label: {
                    if link.transfer?.scan == record.id || link.outbound == record.id {
                        Label(link.progress == nil ? "We’re preparing the scan package…" : "Sending to Mac…",systemImage:"wifi")
                    } else if link.sent == record.id {
                        Label("Sended, sent again",systemImage:"checkmark.circle")
                    } else {
                        Label("Pass Wi-Fi Send to Mac",systemImage:"arrow.up.to.line")
                    }
                }
                .disabled(link.isSending)
                .font(.body.weight(.medium)).foregroundStyle(mint)
                if let progress = link.progress, link.transfer?.scan == record.id { ProgressView(value:progress) }
                if !link.message.isEmpty && (link.sent == record.id || link.sent == nil) {
                    Text(link.message).font(.footnote).foregroundStyle(secondaryText)
                }
            }
        }
    }
}

struct MacLinkView:View {
    @ObservedObject var link: MacLink
    @Environment(\.dismiss) private var dismiss
    @State private var address = ""
    @State private var forget = false

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Toggle("Auto Connection Mac",isOn:Binding(get:{link.enabled},set:link.setEnabled))
                        .disabled(link.isSending)
                    if link.enabled {
                        Label(link.title,systemImage:link.connected ? "checkmark.circle.fill" : "wifi")
                            .foregroundStyle(link.connected ? mint : .white)
                        if let mac = link.trusted {
                            LabeledContent("Workstation",value:mac.title)
                            LabeledContent("LAN address",value:mac.location).monospacedDigit()
                        }
                        if !link.message.isEmpty {
                            Text(link.message).font(.footnote).foregroundStyle(secondaryText)
                        }
                        if link.permissionDenied || !link.connected {
                            Button("Go to settings, allow access to local networks") {
                                if let url = URL(string:UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
                            }
                        }
                    }
                } footer: {
                    Text("Open Mac Workstation, keep the same cell phone Wi-Fi. Only pairs after connection Mac Sync Recent 160 Name, Time and Shoot Statistics of the Scan. You can only transmit the original image after you select the record.")
                }
                if link.enabled {
                    if link.pending != nil {
                        Section("Check the pairing codes on both ends") {
                            VStack(spacing:12) {
                                Text(link.code).font(.system(size:34,weight:.semibold,design:.rounded))
                                    .monospacedDigit().tracking(5).foregroundStyle(mint)
                                Text("Open Mac of“iPhone Scan”, Confirm display of the same six-digit number, dot“Allow pairing”.")
                                    .font(.subheadline).foregroundStyle(secondaryText)
                            }.frame(maxWidth:.infinity).padding(.vertical,8)
                            if link.approved {
                                Button("Same number on both ends. Connect this one Mac") { link.confirmPair() }
                            }
                            Button("Un pairing",role:.cancel) { link.cancelPair() }
                        }
                    } else {
                        if !link.connected || !link.nearby.isEmpty {
                            Section("Same Wi-Fi Get off the work desk") {
                                if link.nearby.isEmpty {
                                    Text("Searching… Please make sure the desk is open Wi-Fi Connect.").font(.subheadline).foregroundStyle(secondaryText)
                                }
                                ForEach(link.nearby) { mac in
                                    let selected = mac.pin == link.trusted?.pin && !link.needsPairing
                                    Button {
                                        if selected { link.retry() } else { link.pair(mac) }
                                    } label: {
                                        HStack {
                                            Image(systemName:"desktopcomputer")
                                            VStack(alignment:.leading,spacing:4) {
                                                Text(mac.title).foregroundStyle(.white)
                                                Text(mac.location).monospacedDigit().font(.caption).foregroundStyle(secondaryText)
                                            }
                                            Spacer()
                                            Text(selected ? link.connected ? "Connected" : "Reconnect" : "Pair").font(.subheadline)
                                        }
                                    }.disabled(link.isSending || (selected && link.connected))
                                }
                                Button("Retrace") { link.retry() }.disabled(link.isSending)
                            }
                        }
                        if link.trusted != nil && !link.connected && !link.needsPairing {
                            Section("Matched Mac Changed the address") {
                                TextField("IP:Port",text:$address).keyboardType(.numbersAndPunctuation).autocorrectionDisabled()
                                Button("Reconnect to new address") { link.changeAddress(address) }
                                    .disabled(address.isEmpty || link.isSending)
                            }
                        }
                        if link.trusted != nil {
                            Section {
                                Button("Forget this one Mac",role:.destructive) { forget = true }.disabled(link.isSending)
                            }
                        }
                    }
                }
            }
            .navigationTitle("Wi-Fi Connect").navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("Done") { dismiss() } }
            .confirmationDialog("Remove the local pair?Saved scans are not affected.",isPresented:$forget,titleVisibility:.visible) {
                Button("Forget it Mac",role:.destructive) { link.forget() }
            }
        }
    }
}
