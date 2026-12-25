import Foundation
import SwiftUI
import WidgetKit

/// Timeline entry for Pane Home Screen and Lock Screen WidgetKit widgets.
///
/// PLATFORM REALITIES (iOS):
/// - Apple prohibits third-party apps from changing the system Home/Lock Screen wallpaper directly.
/// - Pane on iOS delivers automatic temporary updates to Home/Lock Screen widgets via
///   `PaneNotificationServiceExtension` (`mutable-content: 1`) + `PaneAppGroupStore`.
/// - Automatic 24-hour revert is driven by a **two-entry WidgetKit timeline**:
///   Entry 1 at `now` shows the temporary image (`active_temp_widget.jpg`), and Entry 2 at
///   `expiresAt` automatically reverts to the user's preserved `default_original_widget.jpg`.
/// - WidgetKit reloads and WidgetKit Push Notifications are system-budgeted best-effort
///   opportunities (~40-70 reloads/day), NOT exact-second guarantees. Opening the main Pane
///   app always reconciles the authoritative server session state and refreshes timelines.
///
/// Build/Runtime Verification: Requires macOS + Xcode 16+ + Apple Developer signing + physical iPhone.
struct PaneWidgetEntry: TimelineEntry {
    let date: Date
    let senderName: String
    let title: String
    let message: String
    let isTemporary: Bool
    let expiresAt: Date?
    let image: UIImage?
}

struct PaneWidgetProvider: TimelineProvider {
    func placeholder(in context: Context) -> PaneWidgetEntry {
        PaneWidgetEntry(
            date: Date(),
            senderName: "Pane",
            title: "My Wallpaper",
            message: "Shared photos from friends appear here.",
            isTemporary: false,
            expiresAt: nil,
            image: nil
        )
    }

    func getSnapshot(in context: Context, completion: @escaping (PaneWidgetEntry) -> Void) {
        completion(loadCurrentEntry(now: Date()))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<PaneWidgetEntry>) -> Void) {
        let now = Date()
        let store = PaneAppGroupStore.shared

        // Clean up any already-expired temporary image so stale temp files never linger on disk
        store.cleanupExpiredTempIfNeeded(now: now)

        let defaultImage = loadDefaultOriginalImage(store: store)
        let defaultEntry = PaneWidgetEntry(
            date: now,
            senderName: "Pane",
            title: "My Wallpaper",
            message: "",
            isTemporary: false,
            expiresAt: nil,
            image: defaultImage
        )

        if let session = store.loadSession(),
           session.isTemporary,
           now < session.expiresAt,
           let tempURL = store.activeTempImageURL(for: session),
           let tempImage = PaneAppGroupStore.loadThumbnailUIImage(fileURL: tempURL, maxPixelSize: 1024) {
            let tempEntry = PaneWidgetEntry(
                date: now,
                senderName: session.senderName,
                title: session.title,
                message: session.message,
                isTemporary: true,
                expiresAt: session.expiresAt,
                image: tempImage
            )
            // Scheduled auto-revert entry at `expiresAt`: restores preserved `default_original_widget.jpg`
            // even while the main Pane app remains completely closed.
            let revertEntry = PaneWidgetEntry(
                date: session.expiresAt,
                senderName: "Pane",
                title: "My Wallpaper",
                message: "",
                isTemporary: false,
                expiresAt: nil,
                image: defaultImage
            )
            completion(Timeline(entries: [tempEntry, revertEntry], policy: .after(session.expiresAt)))
            return
        }

        // No active temporary session: use `.atEnd` to avoid unnecessary background polling budget use.
        completion(Timeline(entries: [defaultEntry], policy: .atEnd))
    }

    private func loadCurrentEntry(now: Date) -> PaneWidgetEntry {
        let store = PaneAppGroupStore.shared
        store.cleanupExpiredTempIfNeeded(now: now)

        if let session = store.loadSession(),
           session.isTemporary,
           now < session.expiresAt,
           let tempURL = store.activeTempImageURL(for: session),
           let tempImage = PaneAppGroupStore.loadThumbnailUIImage(fileURL: tempURL, maxPixelSize: 1024) {
            return PaneWidgetEntry(
                date: now,
                senderName: session.senderName,
                title: session.title,
                message: session.message,
                isTemporary: true,
                expiresAt: session.expiresAt,
                image: tempImage
            )
        }

        return PaneWidgetEntry(
            date: now,
            senderName: "Pane",
            title: "My Wallpaper",
            message: "",
            isTemporary: false,
            expiresAt: nil,
            image: loadDefaultOriginalImage(store: store)
        )
    }

    private func loadDefaultOriginalImage(store: PaneAppGroupStore) -> UIImage? {
        if let defaultURL = store.defaultOriginalURL(),
           FileManager.default.fileExists(atPath: defaultURL.path) {
            return PaneAppGroupStore.loadThumbnailUIImage(fileURL: defaultURL, maxPixelSize: 1024)
        }
        return nil
    }
}

struct PaneWidgetView: View {
    @Environment(\.widgetFamily) var family
    let entry: PaneWidgetEntry

    var body: some View {
        switch family {
        case .accessoryRectangular:
            VStack(alignment: .leading, spacing: 2) {
                Text(entry.senderName).font(.caption2).bold()
                if !entry.message.isEmpty {
                    Text(entry.message).font(.caption).lineLimit(2)
                }
            }
        case .accessoryCircular:
            ZStack {
                AccessoryWidgetBackground()
                Image(systemName: entry.isTemporary ? "sparkles.rectangle.stack" : "square.on.square")
            }
        default:
            ZStack(alignment: .bottomLeading) {
                if let uiImage = entry.image {
                    Image(uiImage: uiImage)
                        .resizable()
                        .scaledToFill()
                } else {
                    Color(red: 0.08, green: 0.11, blue: 0.14)
                }
                if entry.isTemporary {
                    HStack(spacing: 6) {
                        Text(entry.senderName)
                            .font(.caption2)
                            .bold()
                            .lineLimit(1)
                        if let expiresAt = entry.expiresAt {
                            Text(expiresAt, style: .relative)
                                .font(.caption2)
                                .opacity(0.85)
                                .lineLimit(1)
                        }
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(.ultraThinMaterial)
                    .clipShape(Capsule())
                    .padding(10)
                }
            }
        }
    }
}

@available(iOS 16.0, *)
struct PaneWidget: Widget {
    let kind = "PaneSharedWidget"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: PaneWidgetProvider()) { entry in
            PaneWidgetView(entry: entry)
        }
        .configurationDisplayName("Pane")
        .description("Displays shared photos from friends with automatic 24-hour revert to your wallpaper.")
        .supportedFamilies([
            .systemSmall,
            .systemMedium,
            .systemLarge,
            .accessoryRectangular,
            .accessoryCircular
        ])
    }
}

/// Optional WidgetKit Push Notification token handler (iOS 26+ SDK / Xcode 26+).
/// Registers the WidgetKit-specific push token (`apns-push-type: widgets`, topic
/// `<bundleId>.push-type.widgets`) with `PUT /api/devices/:id/push-token` (`widgetPushToken`)
/// so the Pane server can trigger direct WidgetKit push refreshes in addition to alert pushes.
///
/// NOTE: Guarded behind `#if compiler(>=6.2)` + `@available(iOS 26.0, *)` so older Xcode SDKs
/// continue compiling cleanly without unresolved `WidgetPushHandler` symbols.
#if compiler(>=6.2)
@available(iOS 26.0, *)
struct PaneWidgetPushHandler: WidgetPushHandler {
    func pushTokenDidChange(_ pushInfo: WidgetPushInfo, widgets: [WidgetInfo]) {
        guard let tokenData = pushInfo.token else { return }
        let hexToken = tokenData.map { String(format: "%02x", $0) }.joined()
        // D-09: Persist token first so the main app retries upload cleanly if iOS suspends
        // the extension process before URLSession completes.
        PaneAppGroupStore.shared.savePendingWidgetPushToken(hexToken)
        guard let creds = PaneSharedKeychain.loadCredentials() else { return }

        let baseUrl = creds.serverUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let encodedId = creds.deviceId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed),
              let url = URL(string: "\(baseUrl)/api/devices/\(encodedId)/push-token") else {
            return
        }

        var req = URLRequest(url: url)
        req.httpMethod = "PUT"
        req.timeoutInterval = 8
        req.setValue("Bearer \(creds.accessToken)", forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let body: [String: Any] = [
            "pushProvider": "apns",
            "widgetPushToken": hexToken
        ]
        req.httpBody = try? JSONSerialization.data(withJSONObject: body)
        URLSession.shared.dataTask(with: req) { _, response, _ in
            if let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) {
                PaneAppGroupStore.shared.savePendingWidgetPushToken(nil)
            }
        }.resume()
    }
}
#endif
