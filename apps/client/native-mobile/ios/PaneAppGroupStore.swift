import Foundation
import ImageIO
import Security
import UIKit
import UniformTypeIdentifiers

/// Shared Keychain session credentials accessed by the main Pane iOS app,
/// `PaneNotificationServiceExtension`, and `PaneWidgetExtension`.
///
/// SECURITY: Never persists access tokens in plaintext `UserDefaults` or App Group JSON.
/// Build/Runtime Verification: Requires macOS + Xcode 16+ + Apple Developer signing with
/// matching Keychain Access Group and App Group entitlements (`group.com.pane.app`).
public struct PaneSharedCredentials {
    public let serverUrl: String
    public let deviceId: String
    public let accessToken: String
}

public enum PaneSharedKeychain {
    public static let service = "com.pane.app.sync"
    public static let accessGroup = "group.com.pane.app"

    private static let keyServerUrl = "pane_server_url"
    private static let keyDeviceId = "pane_device_id"
    private static let keyAccessToken = "pane_access_token"

    public static func loadCredentials() -> PaneSharedCredentials? {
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
        return PaneSharedCredentials(
            serverUrl: serverUrl,
            deviceId: deviceId,
            accessToken: accessToken
        )
    }

    public static func saveCredentials(_ creds: PaneSharedCredentials) -> Bool {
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

/// Durable metadata persisted atomically in the App Group container (`widget_session.json`).
/// Tracks the currently active temporary wallpaper/widget session alongside a bounded list
/// of already-applied `deliveryId` markers for idempotent background push handling.
public struct PaneWidgetSession: Codable {
    public let deliveryId: String
    public let sessionId: String?
    public let paneId: String
    public let senderName: String
    public let title: String
    public let message: String
    public let expiresAt: Date
    public let updatedAt: Date
    public let isTemporary: Bool
    public let appliedDeliveryIds: [String]
}

/// Thread- and process-safe App Group storage shared by the main Pane iOS app,
/// `PaneNotificationServiceExtension`, `PaneWidgetExtension`, and `GetLatestPaneWallpaperIntent`.
///
/// ORIGINAL WALLPAPER PRESERVATION INVARIANT:
/// - `default_original_widget.jpg` is ONLY updated when the user explicitly sets/confirms
///   their own wallpaper or taps "Keep Permanent".
/// - Incoming friend pushes write ONLY to `active_temp_widget.jpg` + `widget_session.json`.
/// - Multiple consecutive incoming pushes update `active_temp_widget.jpg` and extend
///   `expiresAt` without EVER overwriting `default_original_widget.jpg`.
public final class PaneAppGroupStore {
    public static let shared = PaneAppGroupStore()
    public static let appGroupId = "group.com.pane.app"

    private static let defaultOriginalFilename = "default_original_widget.jpg"
    private static let activeTempFilename = "active_temp_widget.jpg"
    private static let legacyWallpaperFilename = "latest_wallpaper.png"
    private static let sessionFilename = "widget_session.json"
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
        containerURL()?.appendingPathComponent(Self.activeTempFilename)
    }

    public func sessionURL() -> URL? {
        containerURL()?.appendingPathComponent(Self.sessionFilename)
    }

    public func loadSession() -> PaneWidgetSession? {
        guard let url = sessionURL() else { return nil }
        var loaded: PaneWidgetSession?
        var coordinatorError: NSError?
        let coordinator = NSFileCoordinator(filePresenter: nil)
        coordinator.coordinate(readingItemAt: url, options: [], error: &coordinatorError) { readURL in
            guard let data = try? Data(contentsOf: readURL) else { return }
            loaded = try? self.decoder.decode(PaneWidgetSession.self, from: data)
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
        guard !jpegData.isEmpty, let destURL = defaultOriginalURL() else { return false }
        return writeAtomicallyCoordinated(data: jpegData, to: destURL)
    }

    /// Commits a downloaded & downsampled temporary wallpaper image and session metadata
    /// atomically without ever modifying `default_original_widget.jpg`.
    @discardableResult
    public func commitIncomingTemporaryWallpaper(
        jpegData: Data,
        deliveryId: String,
        sessionId: String?,
        paneId: String,
        senderName: String,
        title: String,
        message: String,
        expiresAt: Date,
        now: Date = Date()
    ) -> Bool {
        guard
            !jpegData.isEmpty,
            let tempURL = activeTempURL(),
            let metaURL = sessionURL()
        else {
            return false
        }

        // Write image atomically first so the widget never sees a session pointing at a missing file
        guard writeAtomicallyCoordinated(data: jpegData, to: tempURL) else {
            return false
        }

        let priorIds = loadSession()?.appliedDeliveryIds ?? []
        var nextIds = priorIds.filter { $0 != deliveryId }
        nextIds.append(deliveryId)
        if nextIds.count > Self.maxTrackedDeliveryIds {
            nextIds = Array(nextIds.suffix(Self.maxTrackedDeliveryIds))
        }

        let session = PaneWidgetSession(
            deliveryId: deliveryId,
            sessionId: sessionId,
            paneId: paneId,
            senderName: senderName,
            title: title,
            message: message,
            expiresAt: expiresAt,
            updatedAt: now,
            isTemporary: true,
            appliedDeliveryIds: nextIds
        )

        guard let encoded = try? encoder.encode(session) else { return false }
        return writeAtomicallyCoordinated(data: encoded, to: metaURL)
    }

    /// Promotes the active temporary image to become the new default/original image
    /// when the user explicitly selects "Keep Permanent" in the main app.
    @discardableResult
    public func promoteActiveTempToDefaultOriginal() -> Bool {
        guard
            let tempURL = activeTempURL(),
            let defaultURL = defaultOriginalURL(),
            let data = readCoordinated(from: tempURL),
            !data.isEmpty
        else {
            return false
        }
        guard writeAtomicallyCoordinated(data: data, to: defaultURL) else {
            return false
        }
        clearActiveTempSession()
        return true
    }

    /// Removes the temporary image file and marks the active temporary session cleared.
    /// Leaves `default_original_widget.jpg` untouched.
    public func clearActiveTempSession() {
        if let tempURL = activeTempURL() {
            removeCoordinated(at: tempURL)
        }
        if let metaURL = sessionURL(), let existing = loadSession() {
            let cleared = PaneWidgetSession(
                deliveryId: existing.deliveryId,
                sessionId: nil,
                paneId: existing.paneId,
                senderName: "Pane",
                title: "My Wallpaper",
                message: "",
                expiresAt: Date.distantPast,
                updatedAt: Date(),
                isTemporary: false,
                appliedDeliveryIds: existing.appliedDeliveryIds
            )
            if let encoded = try? encoder.encode(cleared) {
                _ = writeAtomicallyCoordinated(data: encoded, to: metaURL)
            }
        }
    }

    /// Cleans up `active_temp_widget.jpg` if the active temporary session has already expired.
    public func cleanupExpiredTempIfNeeded(now: Date = Date()) {
        guard let session = loadSession(), session.isTemporary, now >= session.expiresAt else {
            return
        }
        clearActiveTempSession()
    }

    /// Returns the currently active wallpaper image URL (`active_temp_widget.jpg` if an
    /// unexpired temporary session is active; otherwise `default_original_widget.jpg`,
    /// falling back to legacy `latest_wallpaper.png`).
    public func activeWallpaperFileURL(now: Date = Date()) -> URL? {
        if let session = loadSession(),
           session.isTemporary,
           now < session.expiresAt,
           let tempURL = activeTempURL(),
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

    private func writeAtomicallyCoordinated(data: Data, to url: URL) -> Bool {
        var success = false
        var coordinatorError: NSError?
        let coordinator = NSFileCoordinator(filePresenter: nil)
        coordinator.coordinate(writingItemAt: url, options: .forReplacing, error: &coordinatorError) { writeURL in
            do {
                try data.write(to: writeURL, options: .atomic)
                success = true
            } catch {
                success = false
            }
        }
        return success && coordinatorError == nil
    }

    private func readCoordinated(from url: URL) -> Data? {
        var result: Data?
        var coordinatorError: NSError?
        let coordinator = NSFileCoordinator(filePresenter: nil)
        coordinator.coordinate(readingItemAt: url, options: [], error: &coordinatorError) { readURL in
            result = try? Data(contentsOf: readURL)
        }
        return result
    }

    private func removeCoordinated(at url: URL) {
        guard fileManager.fileExists(atPath: url.path) else { return }
        var coordinatorError: NSError?
        let coordinator = NSFileCoordinator(filePresenter: nil)
        coordinator.coordinate(writingItemAt: url, options: .forDeleting, error: &coordinatorError) { deleteURL in
            try? self.fileManager.removeItem(at: deleteURL)
        }
    }
}
