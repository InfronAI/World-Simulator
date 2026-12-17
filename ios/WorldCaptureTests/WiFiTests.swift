import XCTest
import Foundation
@testable import WorldCapture

final class WiFiTests:XCTestCase {
    let endpoint = MacEndpoint(address:"192.168.1.180",port:5187,pin:String(repeating:"e",count:64))

    func testOnlySupportedPrivateIPv4ServicesCanBecomeTargets() throws {
        let pin = endpoint.pin
        let record = ["v":"1","ip":endpoint.address,"port":"5187","pin":pin]
        XCTAssertEqual(MacEndpoint(record:record),endpoint)
        for host in ["localhost","127.0.0.1","localhost.local","1.1.1.1","192.168.1.999","10.0.0.5:5187",
                     "192.168.2.18/other","172.15.0.1","172.32.0.1","010.0.0.2","10.1..0.1"] {
            XCTAssertFalse(MacEndpoint.privateAddress(host))
        }
        for host in ["10.42.10.2","172.16.2.4","172.31.255.3","192.168.0.50"] {
            XCTAssertTrue(MacEndpoint.privateAddress(host))
        }
        for (key,value) in [("v","2"),("pin",""),("pin",String(repeating:"Q",count:64)),
                             ("port","80"),("port","65536"),("port","a")] {
            var copy = record
            copy[key] = value
            XCTAssertNil(MacEndpoint(record:copy))
        }
    }

    func testCredentialIsBoundToTheSameCertificateThroughAddressChanges() throws {
        let trust = try XCTUnwrap(MacTrust.new(endpoint))
        XCTAssertTrue(trust.valid)
        XCTAssertEqual(trust.code.count,6)
        XCTAssertTrue(trust.code.allSatisfy(\.isNumber))
        // The same test vector is checked by the Mac receiver.
        XCTAssertEqual(MacTrust(endpoint,token:String(repeating:"0",count:64)).code,"189824")
        let moved = MacEndpoint(address:"192.168.1.51",port:5601,pin:endpoint.pin)
        XCTAssertEqual(trust.moved(to:moved)?.digest,trust.digest)
        let wrong = MacEndpoint(address:endpoint.address,port:5187,pin:String(repeating:"c",count:64))
        XCTAssertNil(trust.moved(to:wrong))
    }

    func testWiredHandoffPersistsAndDoesNotEnterScanMetadata() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at:dir,withIntermediateDirectories:true)
        defer { try? FileManager.default.removeItem(at:dir) }
        let store = MacTrustStore(library:dir)
        let peer = try XCTUnwrap(MacTrust.new(endpoint))
        try JSONEncoder().encode(peer).write(to:store.handoff)
        XCTAssertEqual(store.takeUSB(),peer)
        XCTAssertFalse(FileManager.default.fileExists(atPath:store.handoff.path))
        XCTAssertEqual(store.read(store.saved),peer)
        var sample = Scan(lidar:false)
        sample.guidance = GuideCoverage(heights:HeightCoverage(lower:7,upper:9))
        let record = ScanSummary(sample)
        XCTAssertEqual(WiFiRecord(record).lowerSides,3)
        XCTAssertEqual(WiFiRecord(record).upperSides,2)
        let body = try JSONEncoder().encode(MacSync(busy:false,lidar:false,scans:[WiFiRecord(record)]))
        let info = String(decoding:body,as:UTF8.self)
        for excluded in [peer.pin,peer.token,"cameraToWorld","sparse","timestamp","pathLength","heights"] {
            XCTAssertFalse(info.contains(excluded))
        }
        store.clear()
        XCTAssertNil(store.read(store.saved))
    }

    #if targetEnvironment(simulator)
    @MainActor func testBonjourPairAndTransferPublicExample() async throws {
        guard let path = ProcessInfo.processInfo.environment["WORLD_WIFI_FIXTURE"] else {
            throw XCTSkip("Run npm run test:wifi to use a temporary receiver and the public room.")
        }
        let root = URL(fileURLWithPath:path)
        func load<T:Decodable>(_ name:String) throws -> T {
            try JSONDecoder().decode(T.self,from:Data(contentsOf:root.appendingPathComponent(name)))
        }
        let trust:MacTrust = try load("peer.json")
        let source:Scan = try load("scan.json")
        let archive = root.appendingPathComponent("scan.zip")
        let info = MacSync(busy:false,lidar:false,scans:[WiFiRecord(ScanSummary(source))])
        XCTAssertTrue(trust.endpoint.onLocalInterface)
        let discovery = MacDiscovery()
        let found = expectation(description:"Private test receiver discovered over Bonjour")
        found.assertForOverFulfill = false
        discovery.onChange = { peers in
            if peers.contains(trust.endpoint) { found.fulfill() }
        }
        discovery.start()
        defer { discovery.stop() }
        await fulfillment(of:[found], timeout:15)
        var changed = trust
        changed.pin = String(repeating:"0",count:64)
        do {
            _ = try await MacClient(changed).sync(info)
            XCTFail("A different receiver certificate should fail verification.")
        } catch { /* the negative case must not create a pairing */ }
        let client = MacClient(trust)
        var accepted = false
        for _ in 0..<40 {
            if try await client.pair() { accepted = true; break }
            try await Task.sleep(for:.milliseconds(250))
        }
        XCTAssertTrue(accepted)
        guard accepted else { return }
        let synced = try await client.sync(info)
        XCTAssertEqual(synced.ok,true)
        let frame=try XCTUnwrap(source.frames.first)
        let point=Array(frame.cameraToWorld.prefix(3)).map{$0[3]}
        var sample=frame
        sample=CaptureFrame(rgb:frame.rgb,timestamp:frame.timestamp,intrinsics:frame.intrinsics,
            cameraToWorld:frame.cameraToWorld,sparse:[[point[0],point[1],point[2]-1]])
        let packet=try XCTUnwrap(LiveFrame.make(id:source.id,index:1,plan:nil,root:root,frame:sample,
                                                   heights:HeightCoverage()))
        let live=try await client.live(packet)
        XCTAssertEqual(live.samples,1)
        XCTAssertNotNil(live.hint)
        var requested: MacReply.Request?
        for _ in 0..<40 {
            let reply = try await client.sync(info)
            if let order = reply.request { requested = order; break }
            try await Task.sleep(for:.milliseconds(250))
        }
        let order = try XCTUnwrap(requested)
        XCTAssertEqual(order.scan,source.id)
        try await client.upload(archive,order:order,progress:{ _ in })
        let again = MacClient(trust)
        let reconnected = try await again.sync(info)
        XCTAssertEqual(reconnected.received,order.id)
        let send = try await again.send(source.id)
        let second = try XCTUnwrap(send.request)
        XCTAssertNotEqual(order.id,second.id)
        try await again.upload(archive,order:second,progress:{ _ in })
        let done = try await again.sync(info)
        XCTAssertEqual(done.received,second.id)
    }
    #endif
}
