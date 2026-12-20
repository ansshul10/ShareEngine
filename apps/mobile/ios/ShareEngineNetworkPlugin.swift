import Foundation
import Network
import Tauri
import UIKit
import WebKit

final class StartNetworkArgs: Decodable {
    let deviceId: String
    let deviceName: String
    let certFp: String
    let port: UInt16
}

/**
 * Tauri 2 iOS Plugin bridging Apple Network.framework (`NWBrowser` / `NWListener` + AWDL P2P)
 * directly to `crates/se-mobile-core::platform::PlatformDiscoveryEvent`.
 */
@objc(ShareEngineNetworkPlugin)
final class ShareEngineNetworkPlugin: Plugin {
    private let queue = DispatchQueue(label: "dev.shareengine.mobile.nw", qos: .userInitiated)
    private var browser: NWBrowser?
    private var advertiser: NWListener?

    @objc public func startDiscovery(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(StartNetworkArgs.self)
        stopInternal()

        let params = NWParameters.tcp
        params.includePeerToPeer = true

        if let listenerPort = NWEndpoint.Port(rawValue: args.port),
           let listener = try? NWListener(using: params, on: listenerPort) {
            let txt = NWTXTRecord([
                "v": "1",
                "id": args.deviceId,
                "name": args.deviceName,
                "kind": "mobile",
                "fp": args.certFp,
            ])
            listener.service = NWListener.Service(
                name: args.deviceName,
                type: "_shareengine._tcp",
                domain: nil,
                txtRecord: txt
            )
            listener.stateUpdateHandler = { [weak self] state in
                switch state {
                case .ready:
                    self?.emitRadioState(state: "ready", detail: "Bonjour / AWDL listener active")
                case .waiting(let err), .failed(let err):
                    let denied = "\(err)".localizedCaseInsensitiveContains("PolicyDenied")
                    self?.emitRadioState(
                        state: denied ? "permissionRequired" : "radioDisabled",
                        detail: err.localizedDescription
                    )
                default:
                    break
                }
            }
            listener.start(queue: queue)
            self.advertiser = listener
        }

        let browseParams = NWParameters()
        browseParams.includePeerToPeer = true
        let nwBrowser = NWBrowser(
            for: .bonjourWithTXTRecord(type: "_shareengine._tcp", domain: nil),
            using: browseParams
        )
        nwBrowser.browseResultsChangedHandler = { [weak self] results, _ in
            guard let self else { return }
            for item in results {
                if case .service(let svcName, _, _, _) = item.endpoint,
                   case .bonjour(let txt) = item.metadata {
                    let id = txt["id"] ?? ""
                    let fp = txt["fp"] ?? ""
                    guard !id.isEmpty, id != args.deviceId, !fp.isEmpty else { continue }
                    self.resolveAndEmit(endpoint: item.endpoint, id: id, name: txt["name"] ?? svcName, fp: fp)
                }
            }
        }
        nwBrowser.start(queue: queue)
        self.browser = nwBrowser
        invoke.resolve()
    }

    @objc public func stopDiscovery(_ invoke: Invoke) {
        stopInternal()
        invoke.resolve()
    }

    private func resolveAndEmit(endpoint: NWEndpoint, id: String, name: String, fp: String) {
        let conn = NWConnection(to: endpoint, using: NWParameters.tcp)
        conn.stateUpdateHandler = { [weak self] state in
            if case .ready = state,
               let remoteEndpoint = conn.currentPath?.remoteEndpoint,
               case .hostPort(let host, let port) = remoteEndpoint {
                self?.trigger("platformDiscoveryEvent", data: [
                    "t": "peerFound",
                    "deviceId": id,
                    "name": name,
                    "kind": "mobile",
                    "address": "\(host)".components(separatedBy: "%").first ?? "\(host)",
                    "port": Int(port.rawValue),
                    "certFp": fp,
                    "link": "iosMultipeerLocal",
                ])
                conn.cancel()
            } else if case .failed = state {
                conn.cancel()
            }
        }
        conn.start(queue: queue)
    }

    private func emitRadioState(state: String, detail: String) {
        trigger("platformDiscoveryEvent", data: [
            "t": "radioStateChanged",
            "platform": "iosMultipeerLocal",
            "state": state,
            "detail": detail,
        ])
    }

    private func stopInternal() {
        browser?.cancel()
        browser = nil
        advertiser?.cancel()
        advertiser = nil
    }
}

