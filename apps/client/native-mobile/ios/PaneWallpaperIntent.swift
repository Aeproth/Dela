import AppIntents
import Foundation
import UniformTypeIdentifiers

/// Apple App Intents integration for iOS Shortcuts.
///
/// PLATFORM LIMITATION:
/// Apple prohibits third-party iOS apps from programmatically modifying the
/// Home Screen or Lock Screen wallpaper. This App Intent exposes the currently
/// active Pane image stored in `PaneAppGroupStore`:
/// - While an unexpired temporary Pane session is active (`now < expiresAt`), it
///   returns `active_temp_widget.jpg`.
/// - Once `expiresAt` passes (or when no temporary Pane is active), it cleans up
///   the expired temporary file and returns the user's preserved `default_original_widget.jpg`.
///
/// Users can chain `"Get Latest Pane Wallpaper"` -> Apple's built-in `"Set Wallpaper"`
/// action inside an Apple Shortcuts Personal Automation.
///
/// Build/Runtime Verification: Requires macOS + Xcode 16+ + iOS SDK (not available on Windows host).
@available(iOS 16.0, *)
struct GetLatestPaneWallpaperIntent: AppIntent {
    static var title: LocalizedStringResource = "Get Latest Pane Wallpaper"
    static var description = IntentDescription(
        "Returns the active Pane wallpaper (or automatically reverts to your saved original after 24 hours) for Apple Shortcuts."
    )

    func perform() async throws -> some IntentResult & ReturnsValue<IntentFile?> {
        let now = Date()
        let store = PaneAppGroupStore.shared
        store.cleanupExpiredTempIfNeeded(now: now)

        guard let imageURL = store.activeWallpaperFileURL(now: now) else {
            return .result(value: nil)
        }

        let data = try Data(contentsOf: imageURL)
        let isPng = imageURL.pathExtension.lowercased() == "png"
        let file = IntentFile(
            data: data,
            filename: isPng ? "pane-wallpaper.png" : "pane-wallpaper.jpg",
            type: isPng ? .png : .jpeg
        )
        return .result(value: file)
    }
}
