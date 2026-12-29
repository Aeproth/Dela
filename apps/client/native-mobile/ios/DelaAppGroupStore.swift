import Foundation
import ImageIO
import Security
import UIKit
import UniformTypeIdentifiers

/// Shared Keychain session credentials accessed by the main Dela iOS app,
/// `DelaNotificationServiceExtension`, and `DelaWidgetExtension`.
///
/// SECURITY: Never persists access tokens in plaintext `UserDefaults` or App Group JSON.
/// Build/Runtime Verification: Requires macOS + Xcode 16+ + Apple Developer signing with
/// matching Keychain Access Group and App Group entitlements (`group.com.dela.app`).
public struct DelaSharedCredentials {
    public let serverUrl: String
    public let deviceId: String
    public let accessToken: String
}

public enum DelaSharedKeychain {
    public static let service = "com.dela.app.sync"
    public static let accessGroup = "group.com.dela.app"

    private static let keyServerUrl = "dela_server_url"
    private static let keyDeviceId = "dela_device_id"
    private static let keyAccessToken = "dela_access_token"

    public static func loadCredentials() -> DelaSharedCredentials? {
        guard
            let serverUrl = readString(account: keyServerUrl),
            let deviceId = readString(account: keyDeviceId),
            let accessToken = readString(account: keyAccessToken),
            !serverUrl.isEmpty,
            !deviceId.isEmpty,
            !accessToken.isEmpty
        else {
            return nil
        }
        return DelaSharedCredentials(
            serverUrl: serverUrl,
            deviceId: deviceId,
            accessToken: accessToken
        )
    }

    public static func saveCredentials(_ creds: DelaSharedCredentials) -> Bool {
        let a = upsertString(creds.serverUrl, account: keyServerUrl)
        let b = upsertString(creds.deviceId, account: keyDeviceId)
        let c = upsertString(creds.accessToken, account: keyAccessToken)
        return a && b && c
    }

    public static func clearCredentials() {
        deleteItem(account: keyServerUrl)
        deleteItem(account: keyDeviceId)
        deleteItem(account: keyAccessToken)
    }

    private static func readString(account: String) -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrAccessGroup as String: accessGroup,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess, let data = item as? Data else {
            return nil
        }
        return String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func upsertString(_ value: String, account: String) -> Bool {
        guard let data = value.data(using: .utf8) else { return false }
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrAccessGroup as String: accessGroup
        ]
        let attrs: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlock
        ]
        let updateStatus = SecItemUpdate(query as CFDictionary, attrs as CFDictionary)
        if updateStatus == errSecSuccess {
            return true
        }
        var insertQuery = query
        attrs.forEach { insertQuery[$0.key] = $0.value }
        return SecItemAdd(insertQuery as CFDictionary, nil) == errSecSuccess
    }

    private static func deleteItem(account: String) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrAccessGroup as String: accessGroup
        ]
        SecItemDelete(query as CFDictionary)
    }
}

/// Pending server apply acknowledgement queued if the Notification Service Extension
/// committed a widget update while offline or right before its ~30s deadline expired.
public struct DelaPendingApplyAck: Codable {
    public let delaId: String
    public let seq: Int
    public let tempWallpaperId: String?
    public let deliveryId: String
}

/// Durable metadata persisted atomically in the App Group container (`widget_session.json`).
/// Tracks the currently active temporary wallpaper/widget session alongside a bounded list
/// of already-applied `deliveryId` markers for idempotent background push handling.
///
/// D-09: Stores `activeImageFilename` (versioned per delivery) so `DelaWidgetExtension` never
/// observes a torn `(new image, old metadata)` pair across concurrent extension/app accesses.
public struct DelaWidgetSession: Codable {
    public let deliveryId: String
    public let sessionId: String?
    public let delaId: String
    public let senderName: String
    public let title: String
    public let message: String
    public let activeImageFilename: String?
    public let expiresAt: Date
    public let updatedAt: Date
    public let isTemporary: Bool
    public let appliedDeliveryIds: [String]
}

/// Thread- and cross-process-safe App Group storage shared by the main Dela iOS app,
/// `DelaNotificationServiceExtension`, `DelaWidgetExtension`, and `GetLatestDelaWallpaperIntent`.
///
/// ORIGINAL WALLPAPER PRESERVATION INVARIANT:
/// - `default_original_widget.jpg` is ONLY updated when the user explicitly sets/confirms
///   their own wallpaper or taps "Keep Permanent".
/// - Incoming friend pushes write ONLY to versioned `active_temp_<id>.jpg` + `widget_session.json`.
/// - Multiple consecutive incoming pushes commit a fresh versioned temp image and advance
///   `expiresAt` without EVER overwriting `default_original_widget.jpg`.
public final class DelaAppGroupStore {
    public static let shared = DelaAppGroupStore()
    public static let appGroupId = "group.com.dela.app"

    private static let defaultOriginalFilename = "default_original_widget.jpg"
    private static let legacyTempFilename = "active_temp_widget.jpg"
    private static let legacyWallpaperFilename = "latest_wallpaper.png"
    private static let sessionFilename = "widget_session.json"
    private static let pendingAckFilename = "pending_apply_ack.json"
    private static let pendingWidgetTokenFilename = "pending_widget_push_token.txt"
    private static let lockFilename = ".dela_store.lock"
    private static let maxTrackedDeliveryIds = 50

    private let fileManager: FileManager
    private let encoder: JSONEncoder
    private let decoder: JSONDecoder

    public init(fileManager: FileManager = .default) {
        self.fileManager = fileManager
        let enc = JSONEncoder()
        enc.dateEncodingStrategy = .iso8601
        self.encoder = enc
        let dec = JSONDecoder()
        dec.dateDecodingStrategy = .iso8601
        self.decoder = dec
    }

    public func containerURL() -> URL? {
        fileManager.containerURL(forSecurityApplicationGroupIdentifier: Self.appGroupId)
    }

    public func defaultOriginalURL() -> URL? {
        containerURL()?.appendingPathComponent(Self.defaultOriginalFilename)
    }

    public func activeTempURL() -> URL? {
        if let session = loadSession(), let name = session.activeImageFilename, !name.isEmpty {
            return containerURL()?.appendingPathComponent(name)
        }
        return containerURL()?.appendingPathComponent(Self.legacyTempFilename)
    }

    public func activeTempImageURL(for session: DelaWidgetSession) -> URL? {
        let name = (session.activeImageFilename?.isEmpty == false)
            ? session.activeImageFilename!
            : Self.legacyTempFilename
        return containerURL()?.appendingPathComponent(name)
    }

    public func sessionURL() -> URL? {
        containerURL()?.appendingPathComponent(Self.sessionFilename)
    }

    private func pendingAckURL() -> URL? {
        containerURL()?.appendingPathComponent(Self.pendingAckFilename)
    }

    private func pendingWidgetTokenURL() -> URL? {
        containerURL()?.appendingPathComponent(Self.pendingWidgetTokenFilename)
    }

    private func lockURL() -> URL? {
        containerURL()?.appendingPathComponent(Self.lockFilename)
    }

    /// Serializes multi-file read-modify-write transactions across the main app and extensions
    /// using a coordinated App Group lock file.
    private func withCoordinatedTransaction<T>(_ body: (URL) -> T) -> T? {
        guard let container = containerURL(), let lock = lockURL() else { return nil }
        var result: T?
        var coordinatorError: NSError?
        let coordinator = NSFileCoordinator(filePresenter: nil)
        coordinator.coordinate(writingItemAt: lock, options: [], error: &coordinatorError) { _ in
            result = body(container)
        }
        return coordinatorError == nil ? result : nil
    }

    public func loadSession() -> DelaWidgetSession? {
        guard let url = sessionURL() else { return nil }
        var loaded: DelaWidgetSession?
        var coordinatorError: NSError?
        let coordinator = NSFileCoordinator(filePresenter: nil)
        coordinator.coordinate(readingItemAt: url, options: [], error: &coordinatorError) { readURL in
            guard let data = try? Data(contentsOf: readURL) else { return }
            loaded = try? self.decoder.decode(DelaWidgetSession.self, from: data)
        }
        return loaded
    }

    public func hasAlreadyApplied(deliveryId: String) -> Bool {
        guard !deliveryId.isEmpty, let existing = loadSession() else { return false }
        return existing.deliveryId == deliveryId || existing.appliedDeliveryIds.contains(deliveryId)
    }

    /// Saves the user's confirmed default/original wallpaper image atomically.
    /// Never called by incoming temporary push updates.
    @discardableResult
    public func saveDefaultOriginalImage(jpegData: Data) -> Bool {
        guard !jpegData.isEmpty else { return false }
        return withCoordinatedTransaction { container in
            let destURL = container.appendingPathComponent(Self.defaultOriginalFilename)
            do {
                try jpegData.write(to: destURL, options: .atomic)
                return true
            } catch {
                return false
            }
        } ?? false
    }

    /// Commits a downloaded & downsampled temporary wallpaper image and session metadata
    /// atomically inside a single coordinated transaction without ever modifying
    /// `default_original_widget.jpg` or exposing a torn `(image, metadata)` pair.
    @discardableResult
    public func commitIncomingTemporaryWallpaper(
        jpegData: Data,
        deliveryId: String,
        sessionId: String?,
        delaId: String,
        senderName: String,
        title: String,
        message: String,
        expiresAt: Date,
        now: Date = Date()
    ) -> Bool {
        guard !jpegData.isEmpty, !deliveryId.isEmpty else { return false }

        return withCoordinatedTransaction { container in
            let metaURL = container.appendingPathComponent(Self.sessionFilename)
            let existing: DelaWidgetSession? = (try? Data(contentsOf: metaURL))
                .flatMap { try? self.decoder.decode(DelaWidgetSession.self, from: $0) }

            // Re-check idempotency inside the lock to defeat concurrent push races
            if let existing = existing,
               existing.deliveryId == deliveryId || existing.appliedDeliveryIds.contains(deliveryId) {
                return true
            }

            let safeId = deliveryId.filter { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" }.prefix(48)
            let imageFilename = "active_temp_\(safeId.isEmpty ? UUID().uuidString : String(safeId)).jpg"
            let tempImageURL = container.appendingPathComponent(imageFilename)

            do {
                try jpegData.write(to: tempImageURL, options: .atomic)
            } catch {
                return false
            }

            let priorIds = existing?.appliedDeliveryIds ?? []
            var nextIds = priorIds.filter { $0 != deliveryId }
            nextIds.append(deliveryId)
            if nextIds.count > Self.maxTrackedDeliveryIds {
                nextIds = Array(nextIds.suffix(Self.maxTrackedDeliveryIds))
            }

            let session = DelaWidgetSession(
                deliveryId: deliveryId,
                sessionId: sessionId,
                delaId: delaId,
                senderName: senderName,
                title: title,
                message: message,
                activeImageFilename: imageFilename,
                expiresAt: expiresAt,
                updatedAt: now,
                isTemporary: true,
                appliedDeliveryIds: nextIds
            )

            guard let encoded = try? self.encoder.encode(session) else {
                try? self.fileManager.removeItem(at: tempImageURL)
                return false
            }

            do {
                try encoded.write(to: metaURL, options: .atomic)
            } catch {
                try? self.fileManager.removeItem(at: tempImageURL)
                return false
            }

            // Clean up superseded older temp image strictly AFTER widget_session.json committed
            if let prevName = existing?.activeImageFilename, prevName != imageFilename {
                try? self.fileManager.removeItem(at: container.appendingPathComponent(prevName))
            }
            return true
        } ?? false
    }

    /// Reconciles an active temporary session's authoritative server `revertAt` deadline
    /// inside the coordinated lock (called if `/sync-ack` returns server `revertAt`).
    public func updateActiveSessionExpiry(deliveryId: String, authoritativeExpiresAt: Date) {
        _ = withCoordinatedTransaction { container in
            let metaURL = container.appendingPathComponent(Self.sessionFilename)
            guard let data = try? Data(contentsOf: metaURL),
                  let existing = try? self.decoder.decode(DelaWidgetSession.self, from: data),
                  existing.isTemporary,
                  existing.deliveryId == deliveryId else {
                return
            }
            let updated = DelaWidgetSession(
                deliveryId: existing.deliveryId,
                sessionId: existing.sessionId,
                delaId: existing.delaId,
                senderName: existing.senderName,
                title: existing.title,
                message: existing.message,
                activeImageFilename: existing.activeImageFilename,
                expiresAt: authoritativeExpiresAt,
                updatedAt: Date(),
                isTemporary: true,
                appliedDeliveryIds: existing.appliedDeliveryIds
            )
            if let encoded = try? self.encoder.encode(updated) {
                try? encoded.write(to: metaURL, options: .atomic)
            }
        }
    }

    /// Promotes the active temporary image to become the new default/original image
    /// when the user explicitly selects "Keep Permanent" in the main app.
    @discardableResult
    public func promoteActiveTempToDefaultOriginal() -> Bool {
        return withCoordinatedTransaction { container in
            let metaURL = container.appendingPathComponent(Self.sessionFilename)
            let existing = (try? Data(contentsOf: metaURL))
                .flatMap { try? self.decoder.decode(DelaWidgetSession.self, from: $0) }
            let tempName = existing?.activeImageFilename ?? Self.legacyTempFilename
            let tempURL = container.appendingPathComponent(tempName)
            let defaultURL = container.appendingPathComponent(Self.defaultOriginalFilename)
            guard let data = try? Data(contentsOf: tempURL), !data.isEmpty else {
                return false
            }
            do {
                try data.write(to: defaultURL, options: .atomic)
                self.clearActiveTempUnlocked(container: container, existing: existing)
                return true
            } catch {
                return false
            }
        } ?? false
    }

    /// Removes active temporary image files and marks the session cleared while leaving
    /// `default_original_widget.jpg` untouched.
    public func clearActiveTempSession() {
        _ = withCoordinatedTransaction { container in
            let metaURL = container.appendingPathComponent(Self.sessionFilename)
            let existing = (try? Data(contentsOf: metaURL))
                .flatMap { try? self.decoder.decode(DelaWidgetSession.self, from: $0) }
            self.clearActiveTempUnlocked(container: container, existing: existing)
        }
    }

    private func clearActiveTempUnlocked(container: URL, existing: DelaWidgetSession?) {
        let metaURL = container.appendingPathComponent(Self.sessionFilename)
        if let existing = existing {
            let cleared = DelaWidgetSession(
                deliveryId: existing.deliveryId,
                sessionId: nil,
                delaId: existing.delaId,
                senderName: "Dela",
                title: "My Wallpaper",
                message: "",
                activeImageFilename: nil,
                expiresAt: Date.distantPast,
                updatedAt: Date(),
                isTemporary: false,
                appliedDeliveryIds: existing.appliedDeliveryIds
            )
            if let encoded = try? encoder.encode(cleared) {
                try? encoded.write(to: metaURL, options: .atomic)
            }
            if let activeName = existing.activeImageFilename {
                try? fileManager.removeItem(at: container.appendingPathComponent(activeName))
            }
        }
        let legacyTemp = container.appendingPathComponent(Self.legacyTempFilename)
        if fileManager.fileExists(atPath: legacyTemp.path) {
            try? fileManager.removeItem(at: legacyTemp)
        }
    }

    /// Cleans up expired temporary image files once `now >= expiresAt`.
    public func cleanupExpiredTempIfNeeded(now: Date = Date()) {
        guard let session = loadSession(), session.isTemporary, now >= session.expiresAt else {
            return
        }
        clearActiveTempSession()
    }

    public func savePendingApplyAck(_ ack: DelaPendingApplyAck) {
        _ = withCoordinatedTransaction { container in
            let url = container.appendingPathComponent(Self.pendingAckFilename)
            if let encoded = try? self.encoder.encode(ack) {
                try? encoded.write(to: url, options: .atomic)
            }
        }
    }

    public func loadPendingApplyAck() -> DelaPendingApplyAck? {
        guard let url = pendingAckURL(), let data = try? Data(contentsOf: url) else { return nil }
        return try? decoder.decode(DelaPendingApplyAck.self, from: data)
    }

    public func clearPendingApplyAck() {
        _ = withCoordinatedTransaction { container in
            let url = container.appendingPathComponent(Self.pendingAckFilename)
            try? self.fileManager.removeItem(at: url)
        }
    }

    /// Persists a WidgetKit push token so the main app can retry uploading it if iOS
    /// suspends the widget extension before `URLSession` finishes.
    public func savePendingWidgetPushToken(_ token: String?) {
        _ = withCoordinatedTransaction { container in
            let url = container.appendingPathComponent(Self.pendingWidgetTokenFilename)
            if let clean = token?.trimmingCharacters(in: .whitespacesAndNewlines), !clean.isEmpty {
                try? clean.data(using: .utf8)?.write(to: url, options: .atomic)
            } else {
                try? self.fileManager.removeItem(at: url)
            }
        }
    }

    public func loadPendingWidgetPushToken() -> String? {
        guard let url = pendingWidgetTokenURL(),
              let data = try? Data(contentsOf: url),
              let token = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !token.isEmpty else {
            return nil
        }
        return token
    }

    /// Returns the currently active wallpaper image URL (`active_temp_<id>.jpg` if an
    /// unexpired temporary session is active; otherwise `default_original_widget.jpg`,
    /// falling back to legacy `latest_wallpaper.png`).
    public func activeWallpaperFileURL(now: Date = Date()) -> URL? {
        if let session = loadSession(),
           session.isTemporary,
           now < session.expiresAt,
           let tempURL = activeTempImageURL(for: session),
           fileManager.fileExists(atPath: tempURL.path) {
            return tempURL
        }
        if let defaultURL = defaultOriginalURL(),
           fileManager.fileExists(atPath: defaultURL.path) {
            return defaultURL
        }
        if let legacyURL = containerURL()?.appendingPathComponent(Self.legacyWallpaperFilename),
           fileManager.fileExists(atPath: legacyURL.path) {
            return legacyURL
        }
        return nil
    }

    /// Memory-safe ImageIO downscaling directly from disk — avoids decoding 4K images into
    /// full uncompressed RAM bitmaps inside ~24 MB Notification Service Extension or ~30 MB
    /// WidgetKit extension processes.
    public static func downsampleImageFileToJpeg(
        fileURL: URL,
        maxPixelSize: Int = 1024,
        compressionQuality: CGFloat = 0.85
    ) -> Data? {
        let sourceOptions: [CFString: Any] = [
            kCGImageSourceShouldCache: false
        ]
        guard let source = CGImageSourceCreateWithURL(fileURL as CFURL, sourceOptions as CFDictionary) else {
            return nil
        }

        let thumbnailOptions: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceShouldCacheImmediately: false,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: max(256, maxPixelSize)
        ]
        guard let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, thumbnailOptions as CFDictionary) else {
            return nil
        }

        let outputData = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(
            outputData,
            UTType.jpeg.identifier as CFString,
            1,
            nil
        ) else {
            return nil
        }
        let destOptions: [CFString: Any] = [
            kCGImageDestinationLossyCompressionQuality: compressionQuality
        ]
        CGImageDestinationAddImage(dest, cgImage, destOptions as CFDictionary)
        guard CGImageDestinationFinalize(dest) else {
            return nil
        }
        return outputData as Data
    }

    /// Memory-safe `UIImage` thumbnail load from disk for WidgetKit views.
    public static func loadThumbnailUIImage(
        fileURL: URL,
        maxPixelSize: Int = 1024
    ) -> UIImage? {
        let sourceOptions: [CFString: Any] = [
            kCGImageSourceShouldCache: false
        ]
        guard let source = CGImageSourceCreateWithURL(fileURL as CFURL, sourceOptions as CFDictionary) else {
            return nil
        }
        let thumbnailOptions: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: max(256, maxPixelSize)
        ]
        guard let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, thumbnailOptions as CFDictionary) else {
            return nil
        }
        return UIImage(cgImage: cgImage)
    }

    /// Parses strict ISO-8601 UTC timestamps with or without fractional seconds.
    public static func parseIso8601Date(_ raw: String?) -> Date? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = fractional.date(from: trimmed) {
            return d
        }
        let plain = ISO8601DateFormatter()
        plain.formatOptions = [.withInternetDateTime]
        return plain.date(from: trimmed)
    }
}
