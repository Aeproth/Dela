import Foundation
import UserNotifications
import WidgetKit

/// iOS `UNNotificationServiceExtension` target for Pane background wallpaper/widget updates.
///
/// WHY THIS EXTENSION IS REQUIRED ON iOS:
/// - iOS does NOT wake a force-quit (swiped-away) app with silent `content-available: 1` pushes.
/// - Sending a visible alert push with `mutable-content: 1` wakes this lightweight native
///   extension even when the main Pane app is completely closed, without booting the Rust/WebView
///   engine.
///
/// MEMORY & TIMEOUT DISCIPLINE:
/// - Extensions have ~30 seconds wall-clock time (`serviceExtensionTimeWillExpire()`) and a
///   strict ~24 MB RAM ceiling.
/// - Images are downloaded directly to disk via `URLSession.downloadTask` and downsampled via
///   ImageIO `CGImageSourceCreateThumbnailAtIndex` (max 1024 px) — never decoded as a full
///   in-memory 4K `UIImage`.
/// - Auth tokens and private image URLs are NEVER passed inside APNs payloads; this extension
///   fetches the surface and background asset over authenticated HTTPS using the device's own
///   shared Keychain credentials (`PaneSharedKeychain`).
/// - After committing the image to App Group storage, sends a short-timeout best-effort
///   `/sync-ack` so the server records authoritative `appliedAt`/`revertAt` (or persists
///   `PanePendingApplyAck` in App Group for main-app retry if offline/timed out).
///
/// Build/Runtime Verification: Requires macOS + Xcode 16+ + Apple Developer signing and an
/// iOS Notification Service Extension target configured with App Group `group.com.pane.app`.
public final class PaneNotificationServiceExtension: UNNotificationServiceExtension {
    private let stateLock = NSLock()
    private var contentHandler: ((UNNotificationContent) -> Void)?
    private var bestAttemptContent: UNMutableNotificationContent?
    private var activeSession: URLSession?
    private var activeTask: URLSessionTask?
    private var completed = false

    public override func didReceive(
        _ request: UNNotificationRequest,
        withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
    ) {
        let mutableContent = (request.content.mutableCopy() as? UNMutableNotificationContent)
            ?? UNMutableNotificationContent()

        stateLock.lock()
        self.contentHandler = contentHandler
        self.bestAttemptContent = mutableContent
        self.completed = false
        stateLock.unlock()

        guard let paneDict = request.content.userInfo["pane"] as? [String: Any] else {
            finishDelivery(with: mutableContent)
            return
        }

        let action = (paneDict["action"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard action == "UPDATE_WALLPAPER" else {
            finishDelivery(with: mutableContent)
            return
        }

        let paneId = (paneDict["paneId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let deliveryId = (paneDict["deliveryId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let sessionId = (paneDict["sessionId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let seq = (paneDict["seq"] as? NSNumber)?.intValue ?? 0
        let durationMs = (paneDict["durationMs"] as? NSNumber)?.doubleValue ?? 86_400_000.0
        let deliveryExpiresAtIso = paneDict["expiresAt"] as? String

        guard !paneId.isEmpty, !deliveryId.isEmpty else {
            finishDelivery(with: mutableContent)
            return
        }

        let now = Date()
        // Drop deliveries whose queue expiration deadline has already passed
        if let parsedDeliveryExpiry = PaneAppGroupStore.parseIso8601Date(deliveryExpiresAtIso),
           parsedDeliveryExpiry <= now {
            finishDelivery(with: mutableContent)
            return
        }

        // Display revert timer starts from application time (`now + durationMs`), NEVER from
        // the 7-day offline queue expiration timestamp; reconciled if `/sync-ack` returns `revertAt`.
        let clampedSeconds = max(10.0, min(86_400.0, durationMs / 1000.0))
        let displayExpiresAt = now.addingTimeInterval(clampedSeconds)

        // Idempotent duplicate protection: never re-download or overwrite state for same deliveryId
        if PaneAppGroupStore.shared.hasAlreadyApplied(deliveryId: deliveryId) {
            finishDelivery(with: mutableContent)
            return
        }

        guard let creds = PaneSharedKeychain.loadCredentials(),
              isSafeServerUrl(creds.serverUrl) else {
            finishDelivery(with: mutableContent)
            return
        }

        let senderLabel = extractSenderLabel(from: mutableContent.body)
        fetchAndApplyUpdate(
            creds: creds,
            paneId: paneId,
            seq: seq,
            deliveryId: deliveryId,
            sessionId: sessionId,
            senderName: senderLabel,
            displayExpiresAt: displayExpiresAt,
            content: mutableContent
        )
    }

    public override func serviceExtensionTimeWillExpire() {
        // iOS is about to terminate the extension (~30s deadline). Cancel in-flight network
        // work immediately and deliver the best-effort alert without corrupting App Group state.
        stateLock.lock()
        let task = activeTask
        let session = activeSession
        let content = bestAttemptContent ?? UNMutableNotificationContent()
        activeTask = nil
        activeSession = nil
        stateLock.unlock()

        task?.cancel()
        session?.invalidateAndCancel()
        finishDelivery(with: content)
    }

    private func fetchAndApplyUpdate(
        creds: PaneSharedCredentials,
        paneId: String,
        seq: Int,
        deliveryId: String,
        sessionId: String?,
        senderName: String,
        displayExpiresAt: Date,
        content: UNMutableNotificationContent
    ) {
        let baseUrl = creds.serverUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let encodedPaneId = paneId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed),
              let surfaceUrl = URL(string: "\(baseUrl)/api/panes/\(encodedPaneId)/surface?target=ios_widget") else {
            finishDelivery(with: content)
            return
        }

        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 10
        config.timeoutIntervalForResource = 22
        config.waitsForConnectivity = false
        let session = URLSession(configuration: config)

        var surfaceReq = URLRequest(url: surfaceUrl)
        surfaceReq.httpMethod = "GET"
        surfaceReq.setValue("Bearer \(creds.accessToken)", forHTTPHeaderField: "Authorization")

        let surfaceTask = session.dataTask(with: surfaceReq) { [weak self] data, response, error in
            guard let self = self else { return }
            guard error == nil,
                  let http = response as? HTTPURLResponse,
                  (200..<300).contains(http.statusCode),
                  let data = data,
                  let assetId = Self.extractBackgroundAssetId(from: data) else {
                self.finishDelivery(with: content)
                return
            }

            let resolvedSeq = max(seq, Self.extractSurfaceSeq(from: data))
            self.downloadAndCommitAsset(
                session: session,
                creds: creds,
                baseUrl: baseUrl,
                assetId: assetId,
                paneId: paneId,
                seq: resolvedSeq,
                deliveryId: deliveryId,
                sessionId: sessionId,
                senderName: senderName,
                displayExpiresAt: displayExpiresAt,
                content: content
            )
        }

        setActiveNetwork(session: session, task: surfaceTask)
        surfaceTask.resume()
    }

    private func downloadAndCommitAsset(
        session: URLSession,
        creds: PaneSharedCredentials,
        baseUrl: String,
        assetId: String,
        paneId: String,
        seq: Int,
        deliveryId: String,
        sessionId: String?,
        senderName: String,
        displayExpiresAt: Date,
        content: UNMutableNotificationContent
    ) {
        guard let encodedAssetId = assetId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed),
              let assetUrl = URL(string: "\(baseUrl)/api/assets/\(encodedAssetId)") else {
            finishDelivery(with: content)
            return
        }

        var assetReq = URLRequest(url: assetUrl)
        assetReq.httpMethod = "GET"
        assetReq.setValue("Bearer \(creds.accessToken)", forHTTPHeaderField: "Authorization")

        // Stream directly to a temporary file on disk (never buffering a 4K image in extension RAM)
        let downloadTask = session.downloadTask(with: assetReq) { [weak self] tempFileUrl, response, error in
            guard let self = self else { return }
            defer {
                if let tempFileUrl = tempFileUrl {
                    try? FileManager.default.removeItem(at: tempFileUrl)
                }
            }

            guard error == nil,
                  let http = response as? HTTPURLResponse,
                  (200..<300).contains(http.statusCode),
                  let tempFileUrl = tempFileUrl,
                  let downsampledJpeg = PaneAppGroupStore.downsampleImageFileToJpeg(
                      fileURL: tempFileUrl,
                      maxPixelSize: 1024,
                      compressionQuality: 0.85
                  ) else {
                self.finishDelivery(with: content)
                return
            }

            let committed = PaneAppGroupStore.shared.commitIncomingTemporaryWallpaper(
                jpegData: downsampledJpeg,
                deliveryId: deliveryId,
                sessionId: sessionId,
                paneId: paneId,
                senderName: senderName,
                title: "Pane",
                message: "\(senderName) updated your wallpaper",
                expiresAt: displayExpiresAt
            )

            guard committed else {
                self.finishDelivery(with: content)
                return
            }

            // Request a WidgetKit timeline refresh (subject to iOS system reload budget).
            WidgetCenter.shared.reloadAllTimelines()

            // Attach a compact thumbnail preview to the notification banner cleanly
            if let attachUrl = Self.writeNotificationAttachmentTempFile(jpegData: downsampledJpeg, deliveryId: deliveryId) {
                do {
                    let attachment = try UNNotificationAttachment(
                        identifier: "pane-\(deliveryId)",
                        url: attachUrl,
                        options: [UNNotificationAttachmentOptionsTypeHintKey: "public.jpeg"]
                    )
                    content.attachments = [attachment]
                } catch {
                    // Clean up orphaned temp file if UNNotificationAttachment rejected it
                    try? FileManager.default.removeItem(at: attachUrl)
                }
            }

            // Persist pending apply ack first so if the extension times out or network fails,
            // the main app flushes `/sync-ack` cleanly upon next open.
            let pendingAck = PanePendingApplyAck(
                paneId: paneId,
                seq: seq,
                tempWallpaperId: sessionId,
                deliveryId: deliveryId
            )
            PaneAppGroupStore.shared.savePendingApplyAck(pendingAck)

            self.sendBestEffortSyncAck(
                session: session,
                creds: creds,
                baseUrl: baseUrl,
                ack: pendingAck,
                content: content
            )
        }

        setActiveNetwork(session: session, task: downloadTask)
        downloadTask.resume()
    }

    private func sendBestEffortSyncAck(
        session: URLSession,
        creds: PaneSharedCredentials,
        baseUrl: String,
        ack: PanePendingApplyAck,
        content: UNMutableNotificationContent
    ) {
        guard let encDevice = creds.deviceId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed),
              let ackUrl = URL(string: "\(baseUrl)/api/devices/\(encDevice)/sync-ack") else {
            finishDelivery(with: content)
            return
        }

        var body: [String: Any] = [
            "paneId": ack.paneId,
            "appliedSeq": ack.seq,
            "status": "synced",
            "homeApplied": true,
            "lockApplied": false
        ]
        if let tempId = ack.tempWallpaperId, !tempId.isEmpty {
            body["tempWallpaperId"] = tempId
        }

        var req = URLRequest(url: ackUrl)
        req.httpMethod = "POST"
        req.timeoutInterval = 4
        req.setValue("Bearer \(creds.accessToken)", forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: body)

        let ackTask = session.dataTask(with: req) { [weak self] data, response, _ in
            guard let self = self else { return }
            if let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) {
                PaneAppGroupStore.shared.clearPendingApplyAck()
                if let data = data,
                   let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   let tempObj = root["temporaryWallpaper"] as? [String: Any],
                   let revertIso = tempObj["revertAt"] as? String,
                   let serverRevertDate = PaneAppGroupStore.parseIso8601Date(revertIso) {
                    PaneAppGroupStore.shared.updateActiveSessionExpiry(
                        deliveryId: ack.deliveryId,
                        authoritativeExpiresAt: serverRevertDate
                    )
                    WidgetCenter.shared.reloadAllTimelines()
                }
            }
            self.finishDelivery(with: content)
        }
        setActiveNetwork(session: session, task: ackTask)
        ackTask.resume()
    }

    private func setActiveNetwork(session: URLSession, task: URLSessionTask) {
        stateLock.lock()
        activeSession = session
        activeTask = task
        stateLock.unlock()
    }

    private func finishDelivery(with content: UNNotificationContent) {
        stateLock.lock()
        if completed {
            stateLock.unlock()
            return
        }
        completed = true
        let handler = contentHandler
        let session = activeSession
        contentHandler = nil
        activeTask = nil
        activeSession = nil
        stateLock.unlock()

        session?.finishTasksAndInvalidate()
        handler?(content)
    }

    private func isSafeServerUrl(_ raw: String) -> Bool {
        guard let url = URL(string: raw), let scheme = url.scheme?.lowercased() else {
            return false
        }
        #if DEBUG
        return scheme == "https" || scheme == "http"
        #else
        return scheme == "https"
        #endif
    }

    private func extractSenderLabel(from body: String) -> String {
        let suffix = " updated your wallpaper"
        if body.hasSuffix(suffix) {
            let candidate = String(body.dropLast(suffix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
            if !candidate.isEmpty { return candidate }
        }
        return "Friend"
    }

    private static func extractBackgroundAssetId(from surfaceJsonData: Data) -> String? {
        guard let root = try? JSONSerialization.jsonObject(with: surfaceJsonData) as? [String: Any] else {
            return nil
        }
        let surface = (root["surface"] as? [String: Any]) ?? root
        let background = surface["background"] as? [String: Any]
        let assetId = (background?["assetId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        return (assetId?.isEmpty == false) ? assetId : nil
    }

    private static func extractSurfaceSeq(from surfaceJsonData: Data) -> Int {
        guard let root = try? JSONSerialization.jsonObject(with: surfaceJsonData) as? [String: Any] else {
            return 0
        }
        let surface = (root["surface"] as? [String: Any]) ?? root
        return (surface["seq"] as? NSNumber)?.intValue ?? 0
    }

    private static func writeNotificationAttachmentTempFile(jpegData: Data, deliveryId: String) -> URL? {
        let safeId = deliveryId.filter { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" }
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("pane-notif-\(safeId.isEmpty ? UUID().uuidString : safeId).jpg")
        do {
            try jpegData.write(to: url, options: .atomic)
            return url
        } catch {
            return nil
        }
    }
}
