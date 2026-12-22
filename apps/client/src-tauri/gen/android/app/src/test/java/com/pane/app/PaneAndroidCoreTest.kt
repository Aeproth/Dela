package com.pane.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Automated JVM unit tests for Phase C Android native core logic:
 * - Phase B SurfaceRenderDocument v1 parsing & z-order fidelity
 * - Exact Sticky theme palette parity with @pane/shared
 * - Phase A persistent one-time trust grant authorization policy
 * - Debounce clamping, Binder-safe Sticky Widget sizing, and LAN/HTTPS URL security policy
 */
class PaneAndroidCoreTest {

    @Test
    fun parsesCanonicalSurfaceRenderDocumentPreservingAllObjectTypesAndZOrder() {
        val sampleJson = """
        {
          "surface": {
            "specVersion": 1,
            "paneId": "pane-android-1",
            "seq": 42,
            "aspectRatio": "9:16",
            "target": "android_wallpaper",
            "background": {
              "assetId": "asset-bg-1",
              "crop": { "x": 0.05, "y": 0.1, "width": 0.9, "height": 0.8, "rotation": 90 },
              "fillColor": "#ffffff"
            },
            "objects": [
              {
                "id": "obj-img-1",
                "type": "image",
                "authorId": "user-a",
                "assetId": "asset-photo-1",
                "fit": "cover",
                "borderRadius": 0.12,
                "opacity": 0.95,
                "x": 0.1,
                "y": 0.15,
                "width": 0.5,
                "height": 0.3,
                "rotation": -6.5,
                "deleted": false
              },
              {
                "id": "obj-deleted",
                "type": "text",
                "authorId": "user-a",
                "content": "Should be filtered out",
                "color": "#000000",
                "backgroundColor": null,
                "fontFamily": "sans",
                "fontSize": 0.04,
                "align": "center",
                "x": 0.5,
                "y": 0.5,
                "scale": 1.0,
                "rotation": 0,
                "deleted": true
              },
              {
                "id": "obj-sticky-1",
                "type": "sticky_note",
                "authorId": "user-a",
                "title": "Coffee Date",
                "content": "Meet at 15:00 by the harbor!",
                "colorTheme": "lavender",
                "backgroundColor": null,
                "textColor": null,
                "fontFamily": "handwritten",
                "fontSize": 0.038,
                "align": "left",
                "doodleStrokes": [
                  {
                    "id": "doodle-1",
                    "type": "stroke",
                    "authorId": "user-a",
                    "brush": "calligraphy",
                    "color": "#7c3aed",
                    "size": 0.02,
                    "opacity": 1.0,
                    "points": [
                      { "x": 0.1, "y": 0.8, "pressure": 0.4 },
                      { "x": 0.6, "y": 0.85, "pressure": 0.85 }
                    ],
                    "x": 0,
                    "y": 0,
                    "scale": 1,
                    "rotation": 0,
                    "deleted": false
                  }
                ],
                "imageAssetId": "asset-sticky-thumb",
                "x": 0.22,
                "y": 0.48,
                "width": 0.56,
                "height": 0.29,
                "rotation": 7.5,
                "pinned": true,
                "deleted": false
              },
              {
                "id": "obj-stroke-1",
                "type": "stroke",
                "authorId": "user-b",
                "brush": "neon",
                "color": "#ff2d55",
                "size": 0.012,
                "opacity": 0.9,
                "points": [{ "x": 0.2, "y": 0.2 }, { "x": 0.8, "y": 0.25 }],
                "x": 0.01,
                "y": -0.02,
                "scale": 1.1,
                "rotation": 12,
                "deleted": false
              },
              {
                "id": "obj-shape-1",
                "type": "shape",
                "authorId": "user-b",
                "shapeKind": "arrow",
                "color": "#007aff",
                "fillColor": null,
                "strokeWidth": 0.008,
                "x": 0.1,
                "y": 0.6,
                "width": 0.3,
                "height": 0.15,
                "rotation": -15,
                "deleted": false
              },
              {
                "id": "obj-sticker-1",
                "type": "sticker",
                "authorId": "user-a",
                "value": "sticker:miss",
                "x": 0.72,
                "y": 0.22,
                "scale": 1.25,
                "rotation": 8,
                "deleted": false
              }
            ],
            "referencedAssetIds": ["asset-bg-1", "asset-photo-1", "asset-sticky-thumb"]
          }
        }
        """.trimIndent()

        val doc = SurfaceDocumentParser.parseSurfaceDocument(sampleJson)
        assertEquals(SURFACE_RENDER_SPEC_VERSION, doc.specVersion)
        assertEquals("pane-android-1", doc.paneId)
        assertEquals(42L, doc.seq)
        assertEquals("9:16", doc.aspectRatio)
        assertEquals("asset-bg-1", doc.background.assetId)
        assertEquals(90f, doc.background.crop?.rotation)

        // Deleted object filtered out; exact z-order preserved for remaining 5 objects
        assertEquals(5, doc.objects.size)
        assertEquals("obj-img-1", doc.objects[0].id)
        assertEquals("obj-sticky-1", doc.objects[1].id)
        assertEquals("obj-stroke-1", doc.objects[2].id)
        assertEquals("obj-shape-1", doc.objects[3].id)
        assertEquals("obj-sticker-1", doc.objects[4].id)

        val img = doc.objects[0] as SurfaceObject.ImageObj
        assertEquals("cover", img.fit)
        assertEquals(-6.5f, img.rotation, 0.001f)
        assertEquals(0.12f, img.borderRadius, 0.001f)

        val sticky = doc.objects[1] as SurfaceObject.StickyNoteObj
        assertEquals("Coffee Date", sticky.title)
        assertEquals("lavender", sticky.colorTheme)
        assertEquals(7.5f, sticky.rotation, 0.001f)
        assertTrue(sticky.pinned)
        assertEquals(1, sticky.doodleStrokes.size)
        assertEquals("calligraphy", sticky.doodleStrokes[0].brush)
        assertEquals("asset-sticky-thumb", sticky.imageAssetId)

        assertTrue(doc.referencedAssetIds.containsAll(listOf("asset-bg-1", "asset-photo-1", "asset-sticky-thumb")))
    }

    @Test
    fun stickyThemePaletteMatchesSharedSpecExactly() {
        assertEquals(6, PanePalettes.STICKY_THEME_PALETTE.size)
        assertEquals("#fff7cc", PanePalettes.stickyTheme("cream").bg)
        assertEquals("#dff0ff", PanePalettes.stickyTheme("sky").bg)
        assertEquals("#ffe3ec", PanePalettes.stickyTheme("rose").bg)
        assertEquals("#dff8e8", PanePalettes.stickyTheme("mint").bg)
        assertEquals("#efe5ff", PanePalettes.stickyTheme("lavender").bg)
        assertEquals("#232428", PanePalettes.stickyTheme("charcoal").bg)
        assertEquals("#ff9500", PanePalettes.stickyTheme("charcoal").pinColor)
        assertEquals("Butter", PanePalettes.stickyTheme("unknown-fallback").label)
    }

    @Test
    fun enforcesPersistentOneTimeTrustGrantsLocally() {
        val grantsJson = """
        {
          "incomingForMyDevices": [
            {
              "id": "grant-active",
              "deviceId": "dev-pixel-1",
              "granteeUserId": "user-alice",
              "status": "active",
              "allowWallpaper": true,
              "wallpaperTarget": "both",
              "allowHomeStickies": true,
              "linkedPaneId": "pane-shared-1",
              "grantee": { "displayName": "Alice" }
            },
            {
              "id": "grant-paused",
              "deviceId": "dev-pixel-1",
              "granteeUserId": "user-bob",
              "status": "paused",
              "allowWallpaper": true,
              "wallpaperTarget": "home",
              "allowHomeStickies": true,
              "linkedPaneId": "pane-shared-2",
              "grantee": { "displayName": "Bob" }
            },
            {
              "id": "grant-revoked",
              "deviceId": "dev-pixel-1",
              "granteeUserId": "user-eve",
              "status": "revoked",
              "allowWallpaper": true,
              "wallpaperTarget": "both",
              "allowHomeStickies": true,
              "linkedPaneId": null,
              "grantee": { "displayName": "Eve" }
            }
          ]
        }
        """.trimIndent()

        val grants = SurfaceDocumentParser.parseTrustGrants(grantsJson)
        assertEquals(3, grants.size)

        val validPending = PendingSyncEntry(
            grantId = "grant-active",
            paneId = "pane-shared-1",
            paneTitle = "Our Board",
            granteeUserId = "user-alice",
            granteeDisplayName = "Alice",
            currentSeq = 10,
            lastAppliedSeq = 4,
            allowWallpaper = true,
            wallpaperTarget = "both",
            allowHomeStickies = true,
            debounceMs = 2500,
        )
        assertNotNull(PanePolicy.isPendingEntryAuthorized(validPending, "dev-pixel-1", grants))

        // Wrong deviceId rejected
        assertNull(PanePolicy.isPendingEntryAuthorized(validPending, "dev-other-phone", grants))

        // Wrong linked pane rejected
        val wrongPane = validPending.copy(paneId = "pane-unauthorized")
        assertNull(PanePolicy.isPendingEntryAuthorized(wrongPane, "dev-pixel-1", grants))

        // Paused grant rejected
        val pausedPending = validPending.copy(grantId = "grant-paused", paneId = "pane-shared-2")
        assertNull(PanePolicy.isPendingEntryAuthorized(pausedPending, "dev-pixel-1", grants))

        // Revoked grant rejected
        val revokedPending = validPending.copy(grantId = "grant-revoked")
        assertNull(PanePolicy.isPendingEntryAuthorized(revokedPending, "dev-pixel-1", grants))
    }

    @Test
    fun clampsDebounceAndKeepsWidgetBitmapsBinderSafe() {
        assertEquals(1000L, PanePolicy.clampDebounceMs(200L))
        assertEquals(2500L, PanePolicy.clampDebounceMs(2500L))
        assertEquals(15000L, PanePolicy.clampDebounceMs(90000L))

        // 4x4 widget on ultra-dense 3.5x display must stay <= 400,000 pixels (~1.6MB ARGB)
        val (w4x4, h4x4) = PanePolicy.computeWidgetBitmapSize(widthDp = 360, heightDp = 360, density = 3.5f)
        assertTrue("Pixels=${w4x4 * h4x4} exceeded safe cap", w4x4 * h4x4 <= PanePolicy.MAX_WIDGET_BITMAP_PIXELS + 2000)
        assertTrue(w4x4 >= 500 && h4x4 >= 500)

        // 4x2 landscape widget maintains wider aspect ratio than height
        val (w4x2, h4x2) = PanePolicy.computeWidgetBitmapSize(widthDp = 320, heightDp = 160, density = 2.5f)
        assertTrue(w4x2 > h4x2)
        assertTrue(w4x2 * h4x2 <= PanePolicy.MAX_WIDGET_BITMAP_PIXELS + 2000)
    }

    @Test
    fun enforcesSafeLanHttpAndHttpsUrlPolicy() {
        // Debug/test builds allow private RFC1918 LAN HTTP + loopback + HTTPS, while always blocking public HTTP
        assertTrue(PanePolicy.isAllowedServerUrl("http://192.168.3.2:4100", allowDebugLanCleartext = true))
        assertTrue(PanePolicy.isAllowedServerUrl("http://192.168.3.2.:4100", allowDebugLanCleartext = true))
        assertTrue(PanePolicy.isAllowedServerUrl("\uFEFFhttp://192.168.3.2\u200B:4100", allowDebugLanCleartext = true))
        assertTrue(PanePolicy.isAllowedServerUrl("http://192.168.3.2:4000", allowDebugLanCleartext = true))
        assertTrue(PanePolicy.isAllowedServerUrl("http://10.0.2.2:4000", allowDebugLanCleartext = true))
        assertTrue(PanePolicy.isAllowedServerUrl("http://10.20.30.40:4100", allowDebugLanCleartext = true))
        assertTrue(PanePolicy.isAllowedServerUrl("http://172.16.4.9:4000", allowDebugLanCleartext = true))
        assertTrue(PanePolicy.isAllowedServerUrl("http://172.31.255.254:4100", allowDebugLanCleartext = true))
        assertTrue(PanePolicy.isAllowedServerUrl("http://localhost:4100", allowDebugLanCleartext = true))
        assertTrue(PanePolicy.isAllowedServerUrl("http://localhost.:4100", allowDebugLanCleartext = true))
        assertTrue(PanePolicy.isAllowedServerUrl("http://127.0.0.1:4100", allowDebugLanCleartext = true))
        assertTrue(PanePolicy.isAllowedServerUrl("http://127.0.0.2:4100", allowDebugLanCleartext = true))
        assertTrue(PanePolicy.isAllowedServerUrl("http://[::1]:4100", allowDebugLanCleartext = true))
        assertTrue(PanePolicy.isAllowedServerUrl("http://[::ffff:192.168.3.2]:4100", allowDebugLanCleartext = true))
        assertTrue(PanePolicy.isAllowedServerUrl("http://[::ffff:c0a8:302]:4100", allowDebugLanCleartext = true))
        assertTrue(PanePolicy.isAllowedServerUrl("https://pane.example.com", allowDebugLanCleartext = true))

        // Arbitrary public HTTP hosts MUST be rejected even in test/debug builds
        assertFalse(PanePolicy.isAllowedServerUrl("http://pane.example.com", allowDebugLanCleartext = true))
        assertFalse(PanePolicy.isAllowedServerUrl("http://8.8.8.8:4000", allowDebugLanCleartext = true))
        assertFalse(PanePolicy.isAllowedServerUrl("http://1.1.1.1:4100", allowDebugLanCleartext = true))
        assertFalse(PanePolicy.isAllowedServerUrl("http://172.15.255.254:4100", allowDebugLanCleartext = true))
        assertFalse(PanePolicy.isAllowedServerUrl("http://172.32.0.1:4100", allowDebugLanCleartext = true))
        assertFalse(PanePolicy.isAllowedServerUrl("http://192.169.3.2:4100", allowDebugLanCleartext = true))
        assertFalse(PanePolicy.isAllowedServerUrl("http://[::ffff:8.8.8.8]:4100", allowDebugLanCleartext = true))
        assertFalse(PanePolicy.isAllowedServerUrl("http://192.168.3.2.evil.com:4100", allowDebugLanCleartext = true))
        assertFalse(PanePolicy.isAllowedServerUrl("http://localhost.evil.com:4100", allowDebugLanCleartext = true))
        assertFalse(PanePolicy.isAllowedServerUrl("ftp://192.168.3.2:4000", allowDebugLanCleartext = true))
        assertFalse(PanePolicy.isAllowedServerUrl("not-a-url", allowDebugLanCleartext = true))

        // Release builds (F-05) strictly require HTTPS and reject ALL cleartext HTTP, including private LAN
        assertTrue(PanePolicy.isAllowedServerUrl("https://advice-filters-tapes-wildlife.trycloudflare.com", allowDebugLanCleartext = false))
        assertTrue(PanePolicy.isAllowedServerUrl("https://pane.example.com", allowDebugLanCleartext = false))
        assertFalse(PanePolicy.isAllowedServerUrl("http://192.168.3.2:4100", allowDebugLanCleartext = false))
        assertFalse(PanePolicy.isAllowedServerUrl("http://192.168.3.2:4000", allowDebugLanCleartext = false))
        assertFalse(PanePolicy.isAllowedServerUrl("http://10.0.2.2:4000", allowDebugLanCleartext = false))
        assertFalse(PanePolicy.isAllowedServerUrl("http://172.16.4.9:4000", allowDebugLanCleartext = false))
        assertFalse(PanePolicy.isAllowedServerUrl("http://localhost:4000", allowDebugLanCleartext = false))
        assertFalse(PanePolicy.isAllowedServerUrl("http://127.0.0.1:4100", allowDebugLanCleartext = false))
        assertFalse(PanePolicy.isAllowedServerUrl("http://pane.example.com", allowDebugLanCleartext = false))
    }

    @Test
    fun parsesHexRgbAndRgbaCssColorsCorrectly() {
        assertEquals(0xFFFFF7CC.toInt(), PanePolicy.parseColorArgb("#fff7cc"))
        assertEquals(0xFFFFFFFF.toInt(), PanePolicy.parseColorArgb("#fff"))
        assertEquals(0xFF0071E3.toInt(), PanePolicy.parseColorArgb("rgb(0, 113, 227)"))
        val shadow = PanePolicy.parseColorArgb("rgba(28, 22, 8, 0.22)")
        val alpha = (shadow ushr 24) and 0xFF
        assertTrue("Expected ~56 alpha, got $alpha", alpha in 54..58)
    }

    @Test
    fun parsesPendingSyncWithForceApplyAndAuthorizesGeneralFriendGrant() {
        val pendingJson = """
        {
          "pending": [
            {
              "grantId": "grant-general",
              "paneId": "pane-friend-direct",
              "paneTitle": "Maya",
              "granteeUserId": "user-maya",
              "granteeDisplayName": "Maya",
              "currentSeq": 5,
              "lastAppliedSeq": 5,
              "allowWallpaper": true,
              "wallpaperTarget": "both",
              "allowHomeStickies": true,
              "debounceMs": 0,
              "forceApply": true
            }
          ]
        }
        """.trimIndent()

        val parsed = SurfaceDocumentParser.parsePendingSyncList(pendingJson)
        assertEquals(1, parsed.size)
        assertTrue(parsed[0].forceApply)
        assertEquals(5L, parsed[0].currentSeq)
        assertEquals(5L, parsed[0].lastAppliedSeq)

        val generalGrant = LocalTrustGrant(
            id = "grant-general",
            deviceId = "dev-oneplus-9",
            granteeUserId = "user-maya",
            granteeDisplayName = "Maya",
            status = "active",
            allowWallpaper = true,
            wallpaperTarget = "both",
            allowHomeStickies = true,
            linkedPaneId = null,
        )
        assertNotNull(PanePolicy.isPendingEntryAuthorized(parsed[0], "dev-oneplus-9", listOf(generalGrant)))
    }

    @Test
    fun evaluatesFcmPayloadsWithStrictDeviceBindingAndDeduplication() {
        val localDev = "dev-and-oneplus9-001"

        // Signed-out or wrong-device payloads are strictly ignored
        assertEquals(
            FcmMessageAction.Ignore,
            PanePolicy.evaluateFcmPayload(
                data = mapOf("type" to "device_surface_update", "deviceId" to localDev, "paneId" to "p1"),
                localDeviceId = localDev,
                hasValidSession = false,
            ),
        )
        assertEquals(
            FcmMessageAction.Ignore,
            PanePolicy.evaluateFcmPayload(
                data = mapOf("type" to "device_surface_update", "deviceId" to "dev-other", "paneId" to "p1"),
                localDeviceId = localDev,
                hasValidSession = true,
            ),
        )

        // Valid manual_sync push schedules immediate WorkManager sync
        val wake = PanePolicy.evaluateFcmPayload(
            data = mapOf(
                "type" to "device_surface_update",
                "deviceId" to localDev,
                "paneId" to "pane-42",
                "seq" to "12",
                "reason" to "manual_sync",
                "debounceMs" to "0",
                "syncUpdatedAt" to "2026-12-04T19:00:00.000Z",
            ),
            localDeviceId = localDev,
            hasValidSession = true,
            lastAppliedMarkerLookup = { null },
        )
        assertEquals(FcmMessageAction.WakeSurfaceSync("pane-42", 0L, true), wake)

        // Exact same syncUpdatedAt marker already applied locally -> ignored (zero double delivery!)
        val dupWake = PanePolicy.evaluateFcmPayload(
            data = mapOf(
                "type" to "device_surface_update",
                "deviceId" to localDev,
                "paneId" to "pane-42",
                "seq" to "12",
                "reason" to "manual_sync",
                "debounceMs" to "0",
                "syncUpdatedAt" to "2026-12-04T19:00:00.000Z",
            ),
            localDeviceId = localDev,
            hasValidSession = true,
            lastAppliedMarkerLookup = { PanePolicy.buildSyncMarker(12L, "2026-12-04T19:00:00.000Z") },
        )
        assertEquals(FcmMessageAction.Ignore, dupWake)

        // Revocation notifications route cleanly; legacy trust_grant_pending payloads are ignored
        // under single-step mutual friend approval (no second Allow/Decline prompt).
        assertEquals(
            FcmMessageAction.RevokeGrant("grant-99"),
            PanePolicy.evaluateFcmPayload(
                data = mapOf("type" to "trust_grant_revoked", "deviceId" to localDev, "grantId" to "grant-99"),
                localDeviceId = localDev,
                hasValidSession = true,
            ),
        )
        assertEquals(
            FcmMessageAction.Ignore,
            PanePolicy.evaluateFcmPayload(
                data = mapOf(
                    "type" to "trust_grant_pending",
                    "deviceId" to localDev,
                    "grantId" to "grant-77",
                ),
                localDeviceId = localDev,
                hasValidSession = true,
            ),
        )
        assertEquals(
            FcmMessageAction.Ignore,
            PanePolicy.evaluateFcmPayload(
                data = mapOf(
                    "type" to "trust_grant_pending",
                    "deviceId" to localDev,
                    "grantId" to "grant-77",
                    "senderName" to "Spoofed Name",
                ),
                localDeviceId = localDev,
                hasValidSession = true,
            ),
        )
    }

    @Test
    fun computeRootContentInsetsPreservesSystemBarsAndLiftsRootAboveImeKeyboard() {
        // Keyboard closed: preserves system bar bottom inset and reports imeVisible=false
        val closed = PanePolicy.computeRootContentInsets(
            sysLeft = 0,
            sysTop = 108,
            sysRight = 0,
            sysBottom = 132,
            imeBottom = 0,
        )
        assertEquals(RootContentInsets(0, 108, 0, 132, imeVisible = false, imeHeightPx = 0), closed)

        // Keyboard open on OnePlus 9: bottom padding lifts content above IME keyboard!
        val open = PanePolicy.computeRootContentInsets(
            sysLeft = 0,
            sysTop = 108,
            sysRight = 0,
            sysBottom = 132,
            imeBottom = 940,
        )
        assertEquals(RootContentInsets(0, 108, 0, 940, imeVisible = true, imeHeightPx = 808), open)

        // Edge case: IME height <= nav bar height -> never negative and not considered open
        val edge = PanePolicy.computeRootContentInsets(
            sysLeft = -10,
            sysTop = 96,
            sysRight = 24,
            sysBottom = 132,
            imeBottom = 132,
        )
        assertEquals(RootContentInsets(0, 96, 24, 132, imeVisible = false, imeHeightPx = 0), edge)
    }

    @Test
    fun deduplicatesSameSendMarkerWhileAllowingNewerSameSeqResend() {
        val entryT1 = PendingSyncEntry(
            grantId = "g1",
            paneId = "p1",
            paneTitle = "Shared",
            granteeUserId = "u1",
            granteeDisplayName = "Alex",
            currentSeq = 7,
            lastAppliedSeq = 7,
            allowWallpaper = true,
            wallpaperTarget = "both",
            allowHomeStickies = true,
            debounceMs = 0,
            forceApply = true,
            pendingUpdatedAt = "2026-12-04T19:01:00.000Z",
        )
        val markerT1 = PanePolicy.buildSyncMarker(7L, "2026-12-04T19:01:00.000Z")

        // Same Send Pane marker already applied -> skip duplicate apply
        assertTrue(PanePolicy.isSameSendAlreadyApplied(entryT1, 7L, markerT1))

        // Deliberate second Send Pane with same seq=7 but newer monotonic pendingUpdatedAt -> MUST apply
        val entryT2 = entryT1.copy(pendingUpdatedAt = "2026-12-04T19:01:05.000Z")
        assertFalse(PanePolicy.isSameSendAlreadyApplied(entryT2, 7L, markerT1))
    }

    @Test
    fun switchesAutomaticallyBetweenFcmPushModeAndLanForegroundService() {
        // Active FCM on both phone and server -> no foreground LAN service needed (zero battery overhead)
        assertFalse(
            PanePolicy.shouldRunLanForegroundService(
                serverUrl = "https://pane.example.com",
                activeGrantCount = 2,
                hasFcmToken = true,
                serverFcmConfigured = true,
                userOptedOut = false,
            ),
        )

        // Local LAN without FCM -> LAN foreground service runs in debug, blocked for HTTP in release
        assertTrue(
            PanePolicy.shouldRunLanForegroundService(
                serverUrl = "http://192.168.3.2:4000",
                activeGrantCount = 1,
                hasFcmToken = false,
                serverFcmConfigured = false,
                userOptedOut = false,
                allowDebugLanCleartext = true,
            ),
        )
        assertFalse(
            PanePolicy.shouldRunLanForegroundService(
                serverUrl = "http://192.168.3.2:4000",
                activeGrantCount = 1,
                hasFcmToken = false,
                serverFcmConfigured = false,
                userOptedOut = false,
                allowDebugLanCleartext = false,
            ),
        )

        // Zero active grants or user opted out -> always OFF
        assertFalse(
            PanePolicy.shouldRunLanForegroundService(
                serverUrl = "http://192.168.3.2:4000",
                activeGrantCount = 0,
                hasFcmToken = false,
                serverFcmConfigured = false,
                userOptedOut = false,
            ),
        )
        assertFalse(
            PanePolicy.shouldRunLanForegroundService(
                serverUrl = "http://192.168.3.2:4000",
                activeGrantCount = 2,
                hasFcmToken = false,
                serverFcmConfigured = false,
                userOptedOut = true,
            ),
        )
    }

    @Test
    fun derivesStickyWidgetDocumentLocallyWithoutRedundantNetworkFetch() {
        val rawWallpaperJson = """
        {
          "surface": {
            "specVersion": 1,
            "paneId": "pane-fast-sticky",
            "seq": 19,
            "aspectRatio": "9:16",
            "target": "android_wallpaper",
            "background": {
              "assetId": "asset-heavy-4k-bg",
              "crop": { "x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0, "rotation": 0 },
              "fillColor": "#000000"
            },
            "objects": [
              {
                "id": "sticky-1",
                "type": "sticky_note",
                "authorId": "u1",
                "title": "Quick Note",
                "content": "Delivered in ~1s!",
                "colorTheme": "mint",
                "backgroundColor": null,
                "textColor": null,
                "fontFamily": "handwritten",
                "fontSize": 0.036,
                "align": "left",
                "doodleStrokes": [],
                "imageAssetId": "asset-note-img",
                "x": 0.2,
                "y": 0.3,
                "width": 0.5,
                "height": 0.25,
                "rotation": 3.0,
                "pinned": true,
                "deleted": false
              }
            ],
            "referencedAssetIds": ["asset-heavy-4k-bg", "asset-note-img"]
          }
        }
        """.trimIndent()

        val wallpaperDoc = SurfaceDocumentParser.parseSurfaceDocument(rawWallpaperJson)
        val widgetDoc = wallpaperDoc.toStickyWidgetDocument()
        assertEquals("android_sticky_widget", widgetDoc.target)
        assertNull(widgetDoc.background.assetId)
        assertEquals("#f7f7f5", widgetDoc.background.fillColor)
        assertEquals(listOf("asset-note-img"), widgetDoc.referencedAssetIds)
        assertEquals(1, widgetDoc.objects.size)

        // JSON transformation produces an identical parseable widget document
        val derivedJson = SurfaceDocumentParser.deriveStickyWidgetJson(rawWallpaperJson)
        val reparsed = SurfaceDocumentParser.parseSurfaceDocument(derivedJson)
        assertEquals("android_sticky_widget", reparsed.target)
        assertNull(reparsed.background.assetId)
        assertEquals("#f7f7f5", reparsed.background.fillColor)
        assertEquals(listOf("asset-note-img"), reparsed.referencedAssetIds)
        assertEquals("sticky-1", reparsed.objects[0].id)
    }

    @Test
    fun routesStickyNoteFcmPayloadWithStrictDeviceAndSessionBinding() {
        val localDev = "dev-and-oneplus9-sticky"

        // Pure privacy-first wakeup with ONLY { type, deviceId, noteId } (no previewText / senderName)
        val validAction = PanePolicy.evaluateFcmPayload(
            data = mapOf(
                "type" to "sticky_note_received",
                "deviceId" to localDev,
                "noteId" to "note-55",
            ),
            localDeviceId = localDev,
            hasValidSession = true,
        )
        assertEquals(FcmMessageAction.FetchStickyNote("note-55"), validAction)

        // Even if unexpected legacy text fields are present, never trust or pass FCM text through
        val legacyPayloadAction = PanePolicy.evaluateFcmPayload(
            data = mapOf(
                "type" to "sticky_note_received",
                "deviceId" to localDev,
                "noteId" to "note-55",
                "senderName" to "Spoofed",
                "previewText" to "Untrusted FCM text",
            ),
            localDeviceId = localDev,
            hasValidSession = true,
        )
        assertEquals(FcmMessageAction.FetchStickyNote("note-55"), legacyPayloadAction)

        // Missing noteId, wrong device, or signed-out session -> strictly ignored
        assertEquals(
            FcmMessageAction.Ignore,
            PanePolicy.evaluateFcmPayload(
                data = mapOf("type" to "sticky_note_received", "deviceId" to localDev, "noteId" to ""),
                localDeviceId = localDev,
                hasValidSession = true,
            ),
        )
        assertEquals(
            FcmMessageAction.Ignore,
            PanePolicy.evaluateFcmPayload(
                data = mapOf("type" to "sticky_note_received", "deviceId" to "other-dev", "noteId" to "note-55"),
                localDeviceId = localDev,
                hasValidSession = true,
            ),
        )
        assertEquals(
            FcmMessageAction.Ignore,
            PanePolicy.evaluateFcmPayload(
                data = mapOf("type" to "sticky_note_received", "deviceId" to localDev, "noteId" to "note-55"),
                localDeviceId = localDev,
                hasValidSession = false,
            ),
        )
    }

    @Test
    fun parsesAuthenticatedStickyNoteNotificationPayloadsSafely() {
        val textNoteJson = """
        {
          "note": {
            "id": "note-101",
            "textContent": "Pick up oat milk on the way home!",
            "drawingOps": [],
            "sender": { "displayName": "Maya" }
          }
        }
        """.trimIndent()
        assertEquals(
            StickyNoteNotificationPayload("note-101", "Maya", "Pick up oat milk on the way home!"),
            SurfaceDocumentParser.parseStickyNoteNotification(textNoteJson),
        )

        val doodleOnlyJson = """
        {
          "note": {
            "id": "note-102",
            "textContent": "   ",
            "drawingOps": [{ "id": "s1" }],
            "sender": { "displayName": "Alex" }
          }
        }
        """.trimIndent()
        assertEquals(
            StickyNoteNotificationPayload("note-102", "Alex", "Sent you a handwritten doodle"),
            SurfaceDocumentParser.parseStickyNoteNotification(doodleOnlyJson),
        )

        val fallbackJson = """{ "note": { "id": "note-103", "textContent": "", "drawingOps": [] } }"""
        assertEquals(
            StickyNoteNotificationPayload("note-103", "Friend", "Sent you a sticky note"),
            SurfaceDocumentParser.parseStickyNoteNotification(fallbackJson),
        )

        assertNull(SurfaceDocumentParser.parseStickyNoteNotification("""{ "note": { "id": "" } }"""))
        assertNull(SurfaceDocumentParser.parseStickyNoteNotification("not-json"))
    }

    @Test
    fun stripsTokensFromLanWsUrlAndIgnoresLegacyPendingGrantFcm() {
        // F-11: Android LAN WebSocket URL MUST NEVER embed JWT tokens in query parameters
        val httpsWsUrl = PaneLanSyncService.buildLanWsUrl("https://pane.example.com/", "dev-pixel-9")
        assertEquals("wss://pane.example.com/ws?deviceId=dev-pixel-9", httpsWsUrl)
        assertFalse(httpsWsUrl.contains("token="))

        val lanWsUrl = PaneLanSyncService.buildLanWsUrl("http://192.168.3.2:4000", "dev-pixel-9")
        assertEquals("ws://192.168.3.2:4000/ws?deviceId=dev-pixel-9", lanWsUrl)
        assertFalse(lanWsUrl.contains("token="))

        // Legacy trust_grant_pending FCM payloads are strictly ignored under single-step mutual friend approval
        assertEquals(
            FcmMessageAction.Ignore,
            PanePolicy.evaluateFcmPayload(
                data = mapOf(
                    "type" to "trust_grant_pending",
                    "deviceId" to "dev-pixel-9",
                    "grantId" to "grant-501",
                ),
                localDeviceId = "dev-pixel-9",
                hasValidSession = true,
            ),
        )
    }

    private class InMemorySyncKeyValueStore : SyncKeyValueStore {
        val data = LinkedHashMap<String, String>()
        val commitHistory = ArrayList<Map<String, String?>>()

        override fun getString(key: String): String? = data[key]

        override fun putStringsCommit(values: Map<String, String?>): Boolean {
            commitHistory.add(LinkedHashMap(values))
            for ((k, v) in values) {
                if (v == null) data.remove(k) else data[k] = v
            }
            return true
        }
    }

    private fun newSoftwareAes256Cipher(seedByte: Byte = 0x2A): AesGcmTokenCipher {
        val rawKey = ByteArray(32) { idx -> ((seedByte.toInt() + idx * 17) and 0xFF).toByte() }
        val secretKey = javax.crypto.spec.SecretKeySpec(rawKey, "AES")
        return AesGcmTokenCipher(keyProvider = { secretKey }, useProviderGeneratedIv = false)
    }

    @Test
    fun encryptsRotatesAndClearsTokensInAndroidTokenVaultWithoutPlaintext() {
        val kv = InMemorySyncKeyValueStore()
        val vault = PaneTokenVault(kv, newSoftwareAes256Cipher())

        assertTrue(vault.saveTokens("jwt.access.v1", "refresh.secret.v1"))

        // Plaintext keys MUST NOT exist; stored ciphertexts MUST NOT contain raw token strings
        assertNull(kv.data[PaneTokenVault.KEY_LEGACY_ACCESS])
        assertNull(kv.data[PaneTokenVault.KEY_LEGACY_REFRESH])
        val encAccess = kv.data[PaneTokenVault.KEY_ENC_ACCESS]!!
        val encRefresh = kv.data[PaneTokenVault.KEY_ENC_REFRESH]!!
        assertTrue(encAccess.startsWith(AesGcmTokenCipher.ENVELOPE_PREFIX))
        assertTrue(encRefresh.startsWith(AesGcmTokenCipher.ENVELOPE_PREFIX))
        assertFalse(encAccess.contains("jwt.access.v1"))
        assertFalse(encRefresh.contains("refresh.secret.v1"))

        val loaded = vault.loadTokens()
        assertFalse(loaded.corrupted)
        assertEquals("jwt.access.v1", loaded.tokens?.accessToken)
        assertEquals("refresh.secret.v1", loaded.tokens?.refreshToken)

        // Token rotation produces fresh ciphertexts and preserves decryptability
        assertTrue(vault.saveTokens("jwt.access.v2", "refresh.secret.v2"))
        val rotated = vault.loadTokens()
        assertEquals("jwt.access.v2", rotated.tokens?.accessToken)
        assertEquals("refresh.secret.v2", rotated.tokens?.refreshToken)

        // Logout / clear wipes all token entries
        vault.clearTokens()
        assertTrue(kv.data.isEmpty())
        val afterClear = vault.loadTokens()
        assertNull(afterClear.tokens)
        assertFalse(afterClear.corrupted)
    }

    @Test
    fun migratesLegacyPlaintextTokensOnlyAfterVerifiedEncryptionAndWipesOnFailure() {
        // 1. Successful verified migration from legacy plaintext keys
        val kv = InMemorySyncKeyValueStore()
        kv.data[PaneTokenVault.KEY_LEGACY_ACCESS] = "legacy.access.token"
        kv.data[PaneTokenVault.KEY_LEGACY_REFRESH] = "legacy.refresh.token"

        val vault = PaneTokenVault(kv, newSoftwareAes256Cipher())
        val migrated = vault.loadTokens()
        assertTrue(migrated.migratedFromLegacy)
        assertFalse(migrated.corrupted)
        assertEquals("legacy.access.token", migrated.tokens?.accessToken)
        assertEquals("legacy.refresh.token", migrated.tokens?.refreshToken)

        // Legacy plaintext keys removed AFTER encrypted keys were committed and verified
        assertNull(kv.data[PaneTokenVault.KEY_LEGACY_ACCESS])
        assertNull(kv.data[PaneTokenVault.KEY_LEGACY_REFRESH])
        assertNotNull(kv.data[PaneTokenVault.KEY_ENC_ACCESS])
        assertTrue(kv.commitHistory.size >= 2)
        assertTrue(kv.commitHistory[0].containsKey(PaneTokenVault.KEY_ENC_ACCESS))
        assertTrue(kv.commitHistory[1][PaneTokenVault.KEY_LEGACY_ACCESS] == null)

        // 2. Persistent encryption failure during migration MUST NOT leave legacy plaintext tokens behind
        val failKv = InMemorySyncKeyValueStore()
        failKv.data[PaneTokenVault.KEY_LEGACY_ACCESS] = "legacy.insecure.token"
        failKv.data[PaneTokenVault.KEY_LEGACY_REFRESH] = "legacy.insecure.refresh"

        val failingCipher = object : PaneTokenCipher {
            override fun encrypt(plaintext: String): String =
                throw TokenTemporarilyUnavailableException("Keystore unavailable")
            override fun decrypt(ciphertext: String): String =
                throw TokenTemporarilyUnavailableException("Keystore unavailable")
        }
        val failingVault = PaneTokenVault(failKv, failingCipher, maxTransientRetries = 2, retryDelayMs = 0L)
        val failed = failingVault.loadTokens()
        assertNull(failed.tokens)
        assertFalse(failed.corrupted)
        assertTrue(failed.temporarilyUnavailable)
        assertNotNull(failed.error)
        assertNull(failKv.data[PaneTokenVault.KEY_LEGACY_ACCESS])
        assertNull(failKv.data[PaneTokenVault.KEY_LEGACY_REFRESH])
        assertNull(failKv.data[PaneTokenVault.KEY_ENC_ACCESS])

        // 3. Transient Keystore hiccup during legacy migration succeeds via bounded retry without losing session
        val flakyKv = InMemorySyncKeyValueStore()
        flakyKv.data[PaneTokenVault.KEY_LEGACY_ACCESS] = "legacy.retry.access"
        flakyKv.data[PaneTokenVault.KEY_LEGACY_REFRESH] = "legacy.retry.refresh"
        val realCipher = newSoftwareAes256Cipher(0x42)
        var encryptAttempts = 0
        val flakyCipher = object : PaneTokenCipher {
            override fun encrypt(plaintext: String): String {
                encryptAttempts++
                if (encryptAttempts == 1) {
                    throw TokenTemporarilyUnavailableException("Brief Keystore busy")
                }
                return realCipher.encrypt(plaintext)
            }
            override fun decrypt(ciphertext: String): String = realCipher.decrypt(ciphertext)
        }
        val retryVault = PaneTokenVault(flakyKv, flakyCipher, maxTransientRetries = 2, retryDelayMs = 0L)
        val retryRes = retryVault.loadTokens()
        assertTrue(retryRes.migratedFromLegacy)
        assertFalse(retryRes.corrupted)
        assertFalse(retryRes.temporarilyUnavailable)
        assertEquals("legacy.retry.access", retryRes.tokens?.accessToken)
        assertEquals("legacy.retry.refresh", retryRes.tokens?.refreshToken)
        assertNull(flakyKv.data[PaneTokenVault.KEY_LEGACY_ACCESS])
        assertNotNull(flakyKv.data[PaneTokenVault.KEY_ENC_ACCESS])
    }

    @Test
    fun detectsTamperedCiphertextOrWrongKeyAndFailsClosedSafely() {
        val kv = InMemorySyncKeyValueStore()
        val vaultKeyA = PaneTokenVault(kv, newSoftwareAes256Cipher(0x11), maxTransientRetries = 2, retryDelayMs = 0L)
        vaultKeyA.saveTokens("secret.access.999", "secret.refresh.999")

        // Wrong Keystore key -> permanent corruption: fails closed, returns corrupted=true, wipes unreadable entries
        val vaultKeyB = PaneTokenVault(kv, newSoftwareAes256Cipher(0x77), maxTransientRetries = 2, retryDelayMs = 0L)
        val wrongKeyRes = vaultKeyB.loadTokens()
        assertNull(wrongKeyRes.tokens)
        assertTrue(wrongKeyRes.corrupted)
        assertFalse(wrongKeyRes.temporarilyUnavailable)
        assertNull(kv.data[PaneTokenVault.KEY_ENC_ACCESS])
        assertNull(kv.data[PaneTokenVault.KEY_ENC_REFRESH])

        // Tampered ciphertext -> GCM auth tag rejects as permanent corruption and wipes corrupted entries
        vaultKeyA.saveTokens("secret.access.888", "secret.refresh.888")
        val orig = kv.data[PaneTokenVault.KEY_ENC_ACCESS]!!
        val lastChar = if (orig.last() == 'A') 'B' else 'A'
        kv.data[PaneTokenVault.KEY_ENC_ACCESS] = orig.dropLast(1) + lastChar

        val tamperedRes = vaultKeyA.loadTokens()
        assertNull(tamperedRes.tokens)
        assertTrue(tamperedRes.corrupted)
        assertFalse(tamperedRes.temporarilyUnavailable)
        assertNull(kv.data[PaneTokenVault.KEY_ENC_ACCESS])
        assertNull(kv.data[PaneTokenVault.KEY_ENC_REFRESH])
    }

    @Test
    fun decryptNeverGeneratesNewKeyWhenMissingAndPreservesVaultOnTransientKeystoreError() {
        // 1. Decrypt with missing Keystore key MUST NOT call encryptKeyProvider (never generates a new key)
        var encryptProviderCalls = 0
        val rawKey = ByteArray(32) { idx -> ((0x33 + idx * 13) and 0xFF).toByte() }
        val keySpec = javax.crypto.spec.SecretKeySpec(rawKey, "AES")
        val initialCipher = AesGcmTokenCipher(
            encryptKeyProvider = { keySpec },
            decryptKeyProvider = { keySpec },
            useProviderGeneratedIv = false,
        )
        val kv = InMemorySyncKeyValueStore()
        val initialVault = PaneTokenVault(kv, initialCipher, maxTransientRetries = 2, retryDelayMs = 0L)
        assertTrue(initialVault.saveTokens("access.original.key", "refresh.original.key"))

        val missingKeyCipher = AesGcmTokenCipher(
            encryptKeyProvider = {
                encryptProviderCalls++
                keySpec
            },
            decryptKeyProvider = { null },
            useProviderGeneratedIv = false,
        )
        val missingKeyVault = PaneTokenVault(kv, missingKeyCipher, maxTransientRetries = 2, retryDelayMs = 0L)
        val missingRes = missingKeyVault.loadTokens()
        assertEquals(0, encryptProviderCalls)
        assertNull(missingRes.tokens)
        assertTrue(missingRes.corrupted)
        assertFalse(missingRes.temporarilyUnavailable)
        // Missing key is permanent corruption -> controlled cleanup
        assertNull(kv.data[PaneTokenVault.KEY_ENC_ACCESS])

        // 2. Transient Android Keystore unavailability MUST NEVER delete valid encrypted tokens
        assertTrue(initialVault.saveTokens("access.intact.v1", "refresh.intact.v1"))
        val savedEncAccess = kv.data[PaneTokenVault.KEY_ENC_ACCESS]!!
        val savedEncRefresh = kv.data[PaneTokenVault.KEY_ENC_REFRESH]!!

        var failTransient = true
        var decryptAttempts = 0
        val transientlyFailingCipher = object : PaneTokenCipher {
            override fun encrypt(plaintext: String): String {
                if (failTransient) throw TokenTemporarilyUnavailableException("Keystore daemon restarting")
                return initialCipher.encrypt(plaintext)
            }
            override fun decrypt(ciphertext: String): String {
                decryptAttempts++
                if (failTransient) throw TokenTemporarilyUnavailableException("Keystore daemon restarting")
                return initialCipher.decrypt(ciphertext)
            }
        }
        val resilientVault = PaneTokenVault(kv, transientlyFailingCipher, maxTransientRetries = 2, retryDelayMs = 0L)

        // Load during outage -> bounded retries (1 + 2 = 3), returns temporarilyUnavailable, preserves ciphertexts
        val outageRes = resilientVault.loadTokens()
        assertEquals(3, decryptAttempts)
        assertNull(outageRes.tokens)
        assertFalse(outageRes.corrupted)
        assertTrue(outageRes.temporarilyUnavailable)
        assertEquals(savedEncAccess, kv.data[PaneTokenVault.KEY_ENC_ACCESS])
        assertEquals(savedEncRefresh, kv.data[PaneTokenVault.KEY_ENC_REFRESH])

        // Save during outage ALSO preserves previously stored valid ciphertexts untouched
        var saveThrew = false
        try {
            resilientVault.saveTokens("access.v2", "refresh.v2")
        } catch (_: TokenTemporarilyUnavailableException) {
            saveThrew = true
        }
        assertTrue(saveThrew)
        assertEquals(savedEncAccess, kv.data[PaneTokenVault.KEY_ENC_ACCESS])
        assertEquals(savedEncRefresh, kv.data[PaneTokenVault.KEY_ENC_REFRESH])

        // Once Keystore recovers -> session loads cleanly without re-login!
        failTransient = false
        val recovered = resilientVault.loadTokens()
        assertFalse(recovered.corrupted)
        assertFalse(recovered.temporarilyUnavailable)
        assertEquals("access.intact.v1", recovered.tokens?.accessToken)
        assertEquals("refresh.intact.v1", recovered.tokens?.refreshToken)
    }

    @Test
    fun parsesNonDestructiveBackgroundAndImageObjectFiltersSafely() {
        val rawJson = """
        {
          "surface": {
            "specVersion": 1,
            "paneId": "pane-filters-android",
            "seq": 4,
            "aspectRatio": "9:16",
            "target": "android_wallpaper",
            "background": {
              "assetId": "bg-1",
              "crop": null,
              "fillColor": "#000000",
              "filter": {
                "preset": "warm",
                "brightness": 1.25,
                "contrast": 1.15,
                "saturation": 1.3,
                "warmth": 0.45
              }
            },
            "objects": [
              {
                "id": "img-filtered",
                "type": "image",
                "authorId": "u1",
                "assetId": "img-1",
                "fit": "cover",
                "borderRadius": 0.08,
                "opacity": 1.0,
                "filter": {
                  "preset": "bw",
                  "brightness": 2.5,
                  "contrast": 0.1,
                  "saturation": 0.0,
                  "warmth": -5.0
                },
                "x": 0.1,
                "y": 0.2,
                "width": 0.5,
                "height": 0.4,
                "rotation": 0,
                "deleted": false
              }
            ],
            "referencedAssetIds": ["bg-1", "img-1"]
          }
        }
        """.trimIndent()

        val doc = SurfaceDocumentParser.parseSurfaceDocument(rawJson)
        val bgFilter = doc.background.filter
        assertNotNull(bgFilter)
        assertEquals("warm", bgFilter!!.preset)
        assertEquals(1.25f, bgFilter.brightness, 0.001f)
        assertEquals(1.15f, bgFilter.contrast, 0.001f)
        assertEquals(1.3f, bgFilter.saturation, 0.001f)
        assertEquals(0.45f, bgFilter.warmth, 0.001f)

        val imgObj = doc.objects[0] as SurfaceObject.ImageObj
        val imgFilter = imgObj.filter
        assertNotNull(imgFilter)
        assertEquals("bw", imgFilter!!.preset)
        // Out-of-range values clamped safely
        assertEquals(1.5f, imgFilter.brightness, 0.001f)
        assertEquals(0.5f, imgFilter.contrast, 0.001f)
        assertEquals(-1.0f, imgFilter.warmth, 0.001f)
    }

    @Test
    fun reportsWallpaperSuccessOnlyWhenOsConfirmsAndHandlesOemLockRestrictionsHonestly() {
        // 1. Both Home and Lock succeeded (non-zero IDs)
        val bothOk = PaneWallpaperApplier.evaluateApplyResult(
            wantsHome = true,
            wantsLock = true,
            homeResultId = 101,
            homeError = null,
            lockResultId = 102,
            lockError = null,
            width = 1080,
            height = 2400,
        )
        assertTrue(bothOk.applied)
        assertTrue(bothOk.homeApplied)
        assertTrue(bothOk.lockApplied)
        assertNull(bothOk.lockError)

        // 2. Home succeeded, Lock returned 0 (OEM silent failure) -> honest partial report
        val lockZero = PaneWallpaperApplier.evaluateApplyResult(
            wantsHome = true,
            wantsLock = true,
            homeResultId = 101,
            homeError = null,
            lockResultId = 0,
            lockError = null,
            width = 1080,
            height = 2400,
        )
        assertTrue(lockZero.applied)
        assertTrue(lockZero.homeApplied)
        assertFalse(lockZero.lockApplied)
        assertNotNull(lockZero.lockError)
        assertTrue(lockZero.method.contains("Lock Screen not changed"))

        // 3. Home returned 0 -> MUST throw (never report false success!)
        val homeZeroFailed = runCatching {
            PaneWallpaperApplier.evaluateApplyResult(
                wantsHome = true,
                wantsLock = true,
                homeResultId = 0,
                homeError = null,
                lockResultId = 102,
                lockError = null,
                width = 1080,
                height = 2400,
            )
        }.isFailure
        assertTrue(homeZeroFailed)

        // 4. Lock-only target returned 0 -> MUST throw
        val lockOnlyFailed = runCatching {
            PaneWallpaperApplier.evaluateApplyResult(
                wantsHome = false,
                wantsLock = true,
                homeResultId = 0,
                homeError = null,
                lockResultId = 0,
                lockError = null,
                width = 1080,
                height = 2400,
            )
        }.isFailure
        assertTrue(lockOnlyFailed)

        // 5. Home OK + Lock threw SecurityException -> honest partial report with lockError
        val oemLockRestricted = PaneWallpaperApplier.evaluateApplyResult(
            wantsHome = true,
            wantsLock = true,
            homeResultId = 77,
            homeError = null,
            lockResultId = 0,
            lockError = "SecurityException: OEM lock screen blocked",
            width = 1080,
            height = 2400,
        )
        assertTrue(oemLockRestricted.applied)
        assertTrue(oemLockRestricted.homeApplied)
        assertFalse(oemLockRestricted.lockApplied)
        assertEquals("SecurityException: OEM lock screen blocked", oemLockRestricted.lockError)
    }

    @Test
    fun parsesFisheyeFilterAndComputesTrueOpticalRadialWarp() {
        val rawJson = """
        {
          "surface": {
            "specVersion": 1,
            "paneId": "pane-fisheye",
            "seq": 9,
            "aspectRatio": "9:16",
            "target": "android_wallpaper",
            "background": {
              "assetId": "bg-fisheye",
              "crop": null,
              "fillColor": "#000000",
              "filter": {
                "preset": "fisheye",
                "brightness": 1.0,
                "contrast": 1.0,
                "saturation": 1.0,
                "warmth": 0.0,
                "fisheye": 0.75
              }
            },
            "objects": [],
            "referencedAssetIds": ["bg-fisheye"]
          }
        }
        """.trimIndent()

        val doc = SurfaceDocumentParser.parseSurfaceDocument(rawJson)
        val filter = doc.background.filter
        assertNotNull(filter)
        assertEquals("fisheye", filter!!.preset)
        assertEquals(0.75f, filter.fisheye, 0.001f)
        assertFalse(filter.isIdentity())

        // 0% strength -> strict identity
        val (idX, idY, idV) = PanePolicy.mapFisheyeDestToSource(120f, 180f, 400, 600, 0f)
        assertEquals(120f, idX, 0.001f)
        assertEquals(180f, idY, 0.001f)
        assertEquals(1f, idV, 0.001f)

        // Center pixel stays fixed at every strength (0..100%)
        val cx = 199.5f
        val cy = 299.5f
        for (s in listOf(0f, 0.25f, 0.5f, 0.75f, 1f)) {
            val (mx, my, _) = PanePolicy.mapFisheyeDestToSource(cx, cy, 400, 600, s)
            assertEquals(cx, mx, 0.01f)
            assertEquals(cy, my, 0.01f)
        }

        // Convex bulge pulls off-center pixels inward toward center monotonically as strength increases
        val (sx25, _, _) = PanePolicy.mapFisheyeDestToSource(300f, cy, 400, 600, 0.25f)
        val (sx50, _, _) = PanePolicy.mapFisheyeDestToSource(300f, cy, 400, 600, 0.50f)
        val (sx100, _, _) = PanePolicy.mapFisheyeDestToSource(300f, cy, 400, 600, 1.0f)
        assertTrue("25% fisheye must pull toward center", sx25 < 300f && sx25 > cx)
        assertTrue("50% fisheye must warp stronger than 25%", sx50 < sx25 && sx50 > cx)
        assertTrue("100% fisheye must warp stronger than 50%", sx100 < sx50 && sx100 > cx)
    }

    @Test
    fun enforcesVersionSafe24HourTempRevertDecisionsAndIsoParsing() {
        val baseEpoch = IsoTimeParser.parseUtcEpochMs("2026-12-08T12:00:00.000Z")
        assertNotNull(baseEpoch)
        val revertAt = baseEpoch!! + 86_400_000L

        val active = ActiveTempWallpaperState(
            id = "temp-v2",
            version = 2L,
            paneId = "pane-1",
            paneTitle = "Shared",
            senderDisplayName = "Maya",
            revertAtEpochMs = revertAt,
            originalAssetId = "orig-1",
            originalWallpaperVersion = 1L,
            target = "both",
            keptPermanent = false,
        )

        // Null state -> skip
        assertEquals(
            TempRevertDecision.SKIP_NO_ACTIVE,
            PanePolicy.evaluateTempRevertDecision(null, "temp-v2", 2L, revertAt + 1000L),
        )
        // Before 24h deadline -> not due yet
        assertEquals(
            TempRevertDecision.SKIP_NOT_DUE_YET,
            PanePolicy.evaluateTempRevertDecision(active, "temp-v2", 2L, revertAt - 60_000L),
        )
        // Exactly at / past 24h deadline -> proceed!
        assertEquals(
            TempRevertDecision.PROCEED,
            PanePolicy.evaluateTempRevertDecision(active, "temp-v2", 2L, revertAt),
        )
        // Stale older job (temp-v1 / version 1) MUST NEVER revert newer temp-v2!
        assertEquals(
            TempRevertDecision.SKIP_STALE_VERSION,
            PanePolicy.evaluateTempRevertDecision(active, "temp-v1", 1L, revertAt + 5000L),
        )
        assertEquals(
            TempRevertDecision.SKIP_STALE_VERSION,
            PanePolicy.evaluateTempRevertDecision(active, "temp-v2", 1L, revertAt + 5000L),
        )
        // Recipient clicked Keep Permanent -> NEVER revert even past 24h!
        assertEquals(
            TempRevertDecision.SKIP_KEPT_PERMANENT,
            PanePolicy.evaluateTempRevertDecision(
                active.copy(keptPermanent = true),
                "temp-v2",
                2L,
                revertAt + 999_999L,
                forceImmediate = true,
            ),
        )
        // Manual Restore Original Now before 24h -> proceeds when forceImmediate=true
        assertEquals(
            TempRevertDecision.PROCEED,
            PanePolicy.evaluateTempRevertDecision(active, "temp-v2", 2L, baseEpoch + 10_000L, forceImmediate = true),
        )

        // Pending sync JSON carries temp wallpaper metadata cleanly
        val pendingJson = """
        {
          "pending": [
            {
              "grantId": "g-1",
              "paneId": "p-1",
              "paneTitle": "Maya",
              "granteeUserId": "u-maya",
              "granteeDisplayName": "Maya",
              "currentSeq": 8,
              "lastAppliedSeq": 7,
              "allowWallpaper": true,
              "wallpaperTarget": "both",
              "allowHomeStickies": false,
              "debounceMs": 0,
              "forceApply": true,
              "pendingUpdatedAt": "2026-12-08T12:00:00.000Z",
              "tempWallpaperId": "temp-v2",
              "tempWallpaperVersion": 2,
              "originalAssetId": "orig-1",
              "originalWallpaperVersion": 1
            }
          ]
        }
        """.trimIndent()
        val parsed = SurfaceDocumentParser.parsePendingSyncList(pendingJson)
        assertEquals(1, parsed.size)
        assertEquals("temp-v2", parsed[0].tempWallpaperId)
        assertEquals(2L, parsed[0].tempWallpaperVersion)
        assertEquals("orig-1", parsed[0].originalAssetId)
        assertEquals(1L, parsed[0].originalWallpaperVersion)
    }

    @Test
    fun parsesJpegExifOrientationSafelyWithoutExternalDependencies() {
        // Minimal synthetic JPEG with EXIF APP1 big-endian ("MM") IFD0 containing tag 0x0112 = 6 (Rotate 90)
        val jpegRotate90 = byteArrayOf(
            0xFF.toByte(), 0xD8.toByte(), // SOI
            0xFF.toByte(), 0xE1.toByte(), // APP1
            0x00, 0x22, // length = 34 bytes
            'E'.code.toByte(), 'x'.code.toByte(), 'i'.code.toByte(), 'f'.code.toByte(), 0x00, 0x00,
            'M'.code.toByte(), 'M'.code.toByte(), 0x00, 0x2A, // Big-endian TIFF header
            0x00, 0x00, 0x00, 0x08, // IFD0 offset = 8
            0x00, 0x01, // 1 entry
            0x01, 0x12, // Tag 0x0112 (Orientation)
            0x00, 0x03, // Type SHORT
            0x00, 0x00, 0x00, 0x01, // Count = 1
            0x00, 0x06, 0x00, 0x00, // Value = 6 (Rotate 90 CW)
            0x00, 0x00, 0x00, 0x00, // Next IFD = 0
            0xFF.toByte(), 0xD9.toByte(), // EOI
        )
        assertEquals(JpegExifParser.ORIENTATION_ROTATE_90, JpegExifParser.readOrientation(jpegRotate90))
        // Non-JPEG / empty bytes safely default to normal orientation
        assertEquals(JpegExifParser.ORIENTATION_NORMAL, JpegExifParser.readOrientation(ByteArray(0)))
        assertEquals(JpegExifParser.ORIENTATION_NORMAL, JpegExifParser.readOrientation(byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47)))
    }

    @Test
    fun protectsOriginalWallpaperBaselineAcrossSequentialTempSendsAndBlocksMissingBackup() {
        // Rule 8: First temporary send with NO verified local original backup MUST be blocked before overwrite
        val blocked = PanePolicy.resolveOriginalBaselineForIncomingTemp(
            existingActive = null,
            existingHomeValid = false,
            existingLockValid = false,
            incomingOriginalAssetId = null,
            incomingOriginalVersion = 0L,
            freshHomePath = null,
            freshLockPath = null,
        )
        assertFalse(blocked.canProceed)
        assertNotNull(blocked.blockReason)

        // Rule 1 & 10: First temporary send (Anna -> Erik) captures & locks Erik's separate Home & Lock backups
        val firstApply = PanePolicy.resolveOriginalBaselineForIncomingTemp(
            existingActive = null,
            existingHomeValid = false,
            existingLockValid = false,
            incomingOriginalAssetId = "orig-erik-v1",
            incomingOriginalVersion = 1L,
            freshHomePath = "/originals/erik-home.bin",
            freshLockPath = "/originals/erik-lock.bin",
        )
        assertTrue(firstApply.canProceed)
        assertFalse(firstApply.reusedLockedBaseline)
        assertEquals("orig-erik-v1", firstApply.originalAssetId)
        assertEquals("/originals/erik-home.bin", firstApply.localOriginalHomePath)
        assertEquals("/originals/erik-lock.bin", firstApply.localOriginalLockPath)

        val activeAfterAnna = ActiveTempWallpaperState(
            id = "temp-anna",
            version = 1L,
            paneId = "pane-anna",
            paneTitle = "Anna",
            senderDisplayName = "Anna",
            revertAtEpochMs = System.currentTimeMillis() + 86_400_000L,
            originalAssetId = firstApply.originalAssetId,
            originalWallpaperVersion = firstApply.originalWallpaperVersion,
            target = "both",
            keptPermanent = false,
            localOriginalHomePath = firstApply.localOriginalHomePath,
            localOriginalLockPath = firstApply.localOriginalLockPath,
            homeApplied = true,
            lockApplied = true,
        )

        // Rules 2, 3, 4: Second sequential temp send (Bob -> Erik) while Anna's temp is active
        // MUST lock and reuse Erik's pre-temporary Home & Lock backups — NEVER Anna's image!
        val secondApply = PanePolicy.resolveOriginalBaselineForIncomingTemp(
            existingActive = activeAfterAnna,
            existingHomeValid = true,
            existingLockValid = true,
            incomingOriginalAssetId = "spoof-temp-anna",
            incomingOriginalVersion = 1L,
            freshHomePath = "/originals/anna-temp.png",
            freshLockPath = "/originals/anna-temp.png",
        )
        assertTrue(secondApply.canProceed)
        assertTrue(secondApply.reusedLockedBaseline)
        assertEquals("orig-erik-v1", secondApply.originalAssetId)
        assertEquals("/originals/erik-home.bin", secondApply.localOriginalHomePath)
        assertEquals("/originals/erik-lock.bin", secondApply.localOriginalLockPath)

        // Rule 5: If Erik explicitly uploaded a NEW permanent original (version 2 > 1), use his new original!
        val afterUserUpdatedPermanent = PanePolicy.resolveOriginalBaselineForIncomingTemp(
            existingActive = activeAfterAnna,
            existingHomeValid = true,
            existingLockValid = true,
            incomingOriginalAssetId = "orig-erik-v2",
            incomingOriginalVersion = 2L,
            freshHomePath = "/originals/erik-v2.bin",
            freshLockPath = "/originals/erik-v2.bin",
        )
        assertTrue(afterUserUpdatedPermanent.canProceed)
        assertFalse(afterUserUpdatedPermanent.reusedLockedBaseline)
        assertEquals("orig-erik-v2", afterUserUpdatedPermanent.originalAssetId)
        assertEquals("/originals/erik-v2.bin", afterUserUpdatedPermanent.localOriginalHomePath)

        // Rule 8: If active locked backup file vanished on disk and no verified server original exists -> BLOCK!
        val vanishedBackup = PanePolicy.resolveOriginalBaselineForIncomingTemp(
            existingActive = activeAfterAnna,
            existingHomeValid = false,
            existingLockValid = false,
            incomingOriginalAssetId = null,
            incomingOriginalVersion = 1L,
            freshHomePath = null,
            freshLockPath = null,
        )
        assertFalse(vanishedBackup.canProceed)
        assertNotNull(vanishedBackup.blockReason)
    }

    @Test
    fun evaluatesSeparateHomeAndLockScreenRevertHonestly() {
        // Both Home & Lock restored cleanly
        val bothOk = PanePolicy.evaluateSeparateHomeLockRevert(
            restoreHome = true,
            homeResultId = 42,
            homeError = null,
            restoreLock = true,
            lockResultId = 43,
            lockError = null,
        )
        assertTrue(bothOk.overallReverted)
        assertTrue(bothOk.homeRestored)
        assertTrue(bothOk.lockRestored)
        assertFalse(bothOk.partialLockBlocked)
        assertNull(bothOk.errorMessage)

        // Rule 10: Home restored, Lock Screen restricted by OEM/OS -> honest partial report!
        val partialLock = PanePolicy.evaluateSeparateHomeLockRevert(
            restoreHome = true,
            homeResultId = 44,
            homeError = null,
            restoreLock = true,
            lockResultId = 0,
            lockError = "SecurityException: OEM lock screen blocked",
        )
        assertTrue(partialLock.overallReverted)
        assertTrue(partialLock.homeRestored)
        assertFalse(partialLock.lockRestored)
        assertTrue(partialLock.partialLockBlocked)
        assertTrue(partialLock.errorMessage!!.contains("Lock Screen"))

        // Rule 8: Home Screen failed -> MUST NOT report overallReverted=true!
        val homeFailed = PanePolicy.evaluateSeparateHomeLockRevert(
            restoreHome = true,
            homeResultId = 0,
            homeError = "IO error decoding bitmap",
            restoreLock = true,
            lockResultId = 45,
            lockError = null,
        )
        assertFalse(homeFailed.overallReverted)
        assertFalse(homeFailed.homeRestored)
        assertTrue(homeFailed.lockRestored)
        assertTrue(homeFailed.errorMessage!!.contains("Home Screen"))

        // Lock-only target failed -> MUST NOT report overallReverted=true!
        val lockOnlyFailed = PanePolicy.evaluateSeparateHomeLockRevert(
            restoreHome = false,
            homeResultId = 0,
            homeError = null,
            restoreLock = true,
            lockResultId = 0,
            lockError = "OEM denied FLAG_LOCK",
        )
        assertFalse(lockOnlyFailed.overallReverted)
        assertFalse(lockOnlyFailed.homeRestored)
        assertFalse(lockOnlyFailed.lockRestored)
        assertTrue(lockOnlyFailed.partialLockBlocked)
    }

    @Test
    fun computesCamera2JpegOrientationCorrectlyForBackAndFrontLenses() {
        // Standard portrait Android phone: back sensor=90, front sensor=270
        assertEquals(90, PaneCameraProcessor.computeJpegOrientation(90, 0, isFrontFacing = false))
        assertEquals(0, PaneCameraProcessor.computeJpegOrientation(90, 90, isFrontFacing = false))
        assertEquals(270, PaneCameraProcessor.computeJpegOrientation(90, 180, isFrontFacing = false))
        assertEquals(180, PaneCameraProcessor.computeJpegOrientation(90, 270, isFrontFacing = false))

        assertEquals(270, PaneCameraProcessor.computeJpegOrientation(270, 0, isFrontFacing = true))
        assertEquals(0, PaneCameraProcessor.computeJpegOrientation(270, 90, isFrontFacing = true))
        assertEquals(90, PaneCameraProcessor.computeJpegOrientation(270, 180, isFrontFacing = true))
        assertEquals(180, PaneCameraProcessor.computeJpegOrientation(270, 270, isFrontFacing = true))
    }

    @Test
    fun detectsUniversalAndroidOemCameraFamiliesAndSelectsSafeStrategyAndCapabilities() {
        // DEL 6.4: Major OEMs with verified system camera prioritize OEM ISP pipeline (with Camera2 fallback)
        val onePlus = PaneCameraProfiler.resolveDeviceProfile(
            manufacturer = "OnePlus",
            brand = "OnePlus",
            model = "LE2113",
            sdkInt = 34,
            hasVerifiedSystemCamera = true,
            hasCamera2Hardware = true,
        )
        assertEquals(OemCameraFamily.ONEPLUS, onePlus.oemFamily)
        assertEquals(CameraCaptureStrategy.OEM_SYSTEM_CAMERA_FIRST, onePlus.strategy)
        assertEquals(2400, onePlus.maxCaptureEdgePx)
        assertEquals(94, onePlus.jpegQuality)

        val samsung = PaneCameraProfiler.resolveDeviceProfile(
            manufacturer = "samsung",
            brand = "samsung",
            model = "SM-S928B",
            sdkInt = 34,
            hasVerifiedSystemCamera = true,
            hasCamera2Hardware = true,
        )
        assertEquals(OemCameraFamily.SAMSUNG, samsung.oemFamily)
        assertEquals(CameraCaptureStrategy.OEM_SYSTEM_CAMERA_FIRST, samsung.strategy)

        val pixel = PaneCameraProfiler.resolveDeviceProfile(
            manufacturer = "Google",
            brand = "google",
            model = "Pixel 9 Pro",
            sdkInt = 35,
            hasVerifiedSystemCamera = true,
            hasCamera2Hardware = true,
        )
        assertEquals(OemCameraFamily.GOOGLE_PIXEL, pixel.oemFamily)
        assertEquals(CameraCaptureStrategy.OEM_SYSTEM_CAMERA_FIRST, pixel.strategy)

        assertEquals(OemCameraFamily.XIAOMI, PaneCameraProfiler.detectOemFamily("Xiaomi", "Redmi", "Note 13"))
        assertEquals(OemCameraFamily.MOTOROLA, PaneCameraProfiler.detectOemFamily("motorola", "motorola", "moto g"))
        assertEquals(OemCameraFamily.SONY, PaneCameraProfiler.detectOemFamily("Sony", "Sony", "Xperia 1 VI"))

        // Generic Android or devices without verified system camera use hardware-tuned Camera2 first
        val generic = PaneCameraProfiler.resolveDeviceProfile(
            manufacturer = "Acme",
            brand = "Acme",
            model = "Phone 1",
            sdkInt = 34,
            hasVerifiedSystemCamera = true,
            hasCamera2Hardware = true,
        )
        assertEquals(OemCameraFamily.GENERIC, generic.oemFamily)
        assertEquals(CameraCaptureStrategy.IN_APP_CAMERA2_FIRST, generic.strategy)

        val onePlusNoSysCam = PaneCameraProfiler.resolveDeviceProfile(
            manufacturer = "OnePlus",
            brand = "OnePlus",
            model = "LE2113",
            sdkInt = 34,
            hasVerifiedSystemCamera = false,
            hasCamera2Hardware = true,
        )
        assertEquals(CameraCaptureStrategy.IN_APP_CAMERA2_FIRST, onePlusNoSysCam.strategy)

        // Camera2 tuning plan ONLY enables advertised hardware capabilities (never unsupported modes)
        val minimalPlan = PaneCameraProfiler.buildCamera2TuningPlan(Camera2HardwareCapabilities())
        assertFalse(minimalPlan.useHdrSceneMode)
        assertNull(minimalPlan.noiseReductionMode)
        assertNull(minimalPlan.edgeMode)
        assertNull(minimalPlan.opticalStabilizationMode)
        assertNull(minimalPlan.videoStabilizationMode)

        val fullPlan = PaneCameraProfiler.buildCamera2TuningPlan(
            Camera2HardwareCapabilities(
                availableControlModes = intArrayOf(1, 2), // AUTO, USE_SCENE_MODE
                availableSceneModes = intArrayOf(18),     // HDR
                availableNoiseReductionModes = intArrayOf(1, 2), // FAST, HIGH_QUALITY
                availableEdgeModes = intArrayOf(1, 2),           // FAST, HIGH_QUALITY
                availableOpticalStabilization = intArrayOf(0, 1), // OFF, ON
                availableAberrationModes = intArrayOf(2),         // HIGH_QUALITY
                availableAfModes = intArrayOf(0, 1, 4),           // CONTINUOUS_PICTURE
                availableAwbModes = intArrayOf(0, 1),             // AUTO
            ),
        )
        assertTrue(fullPlan.useHdrSceneMode)
        assertEquals(2, fullPlan.noiseReductionMode)
        assertEquals(2, fullPlan.edgeMode)
        assertEquals(1, fullPlan.opticalStabilizationMode)
        assertNull(fullPlan.videoStabilizationMode) // Prefer OIS over EIS when OIS is available
        assertEquals(2, fullPlan.aberrationMode)
        assertEquals(4, fullPlan.afMode)
        assertEquals(1, fullPlan.awbMode)
    }

    @Test
    fun computesStaticWallpaperCenterCropAndParsesFlipXMirroring() {
        // DEL 8: Wide 16:9 image cropped cleanly to 1080x2400 single-screen portrait without scroll overhang
        val wideCrop = PanePolicy.computeStaticWallpaperCenterCrop(
            srcWidth = 1920,
            srcHeight = 1080,
            targetWidth = 1080,
            targetHeight = 2400,
        )
        assertEquals(0, wideCrop.top)
        assertEquals(1080, wideCrop.height)
        assertEquals(486, wideCrop.width)
        assertEquals((1920 - 486) / 2, wideCrop.left)

        // Exact matching portrait dimensions -> untouched full crop
        val exactCrop = PanePolicy.computeStaticWallpaperCenterCrop(1080, 2400, 1080, 2400)
        assertEquals(0, exactCrop.left)
        assertEquals(0, exactCrop.top)
        assertEquals(1080, exactCrop.width)
        assertEquals(2400, exactCrop.height)

        // DEL 3: BackgroundCrop.flipX parses accurately from canonical SurfaceRenderDocument JSON
        val json = """
            {
              "specVersion": 1,
              "paneId": "pane-mirror-1",
              "seq": 5,
              "aspectRatio": "9:16",
              "target": "android_wallpaper",
              "background": {
                "assetId": "asset-mirror-1",
                "fillColor": "#000000",
                "crop": { "x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0, "rotation": 90, "flipX": true }
              },
              "objects": [],
              "referencedAssetIds": ["asset-mirror-1"]
            }
        """.trimIndent()
        val parsed = SurfaceDocumentParser.parseSurfaceDocument(json)
        assertEquals(90f, parsed.background.crop?.rotation)
        assertEquals(true, parsed.background.crop?.flipX)
    }

    @Test
    fun handlesAndroidBackNavigationStepBackAndDoubleBackRootExit() {
        // Quoted WebView JS result "handled" always stays in-app
        assertEquals(
            AndroidBackAction.CONSUMED_IN_APP,
            PaneBackNavigationPolicy.decide(
                rawJsResult = "\"handled\"",
                nowElapsedMs = 10_000L,
                lastRootPressElapsedMs = 9_500L,
            ),
        )
        assertEquals(
            AndroidBackAction.CONSUMED_IN_APP,
            PaneBackNavigationPolicy.decide(
                rawJsResult = "  HANDLED ",
                nowElapsedMs = 10_000L,
                lastRootPressElapsedMs = 0L,
            ),
        )

        // First back press at root shows exit hint instead of immediately closing the app
        assertEquals(
            AndroidBackAction.SHOW_EXIT_HINT,
            PaneBackNavigationPolicy.decide(
                rawJsResult = "\"at_root\"",
                nowElapsedMs = 20_000L,
                lastRootPressElapsedMs = 0L,
            ),
        )

        // Second back press at root within default 2000ms window exits cleanly
        assertEquals(
            AndroidBackAction.EXIT_APP,
            PaneBackNavigationPolicy.decide(
                rawJsResult = "\"at_root\"",
                nowElapsedMs = 21_400L,
                lastRootPressElapsedMs = 20_000L,
            ),
        )

        // Boundary: exact 2000ms still exits cleanly
        assertEquals(
            AndroidBackAction.EXIT_APP,
            PaneBackNavigationPolicy.decide(
                rawJsResult = "at_root",
                nowElapsedMs = 22_000L,
                lastRootPressElapsedMs = 20_000L,
            ),
        )

        // Second back press after window expired shows hint again (prevents accidental exit)
        assertEquals(
            AndroidBackAction.SHOW_EXIT_HINT,
            PaneBackNavigationPolicy.decide(
                rawJsResult = "\"at_root\"",
                nowElapsedMs = 22_001L,
                lastRootPressElapsedMs = 20_000L,
            ),
        )

        // Unloaded WebView / null / unhandled falls back to system back cleanly
        assertEquals(
            AndroidBackAction.EXIT_APP,
            PaneBackNavigationPolicy.decide(
                rawJsResult = null,
                nowElapsedMs = 30_000L,
                lastRootPressElapsedMs = 0L,
            ),
        )
        assertEquals(
            AndroidBackAction.EXIT_APP,
            PaneBackNavigationPolicy.decide(
                rawJsResult = "\"unhandled\"",
                nowElapsedMs = 30_000L,
                lastRootPressElapsedMs = 0L,
            ),
        )
    }

    @Test
    fun preventsStaleWebViewSessionConfigureFromClobberingNewerWorkerRotatedTokens() {
        // Same user + worker rotated tokens to v2 while WebView passes stale v1 -> MUST preserve v2!
        assertTrue(
            PanePolicy.shouldPreserveWorkerRotatedTokens(
                incomingAccessToken = "jwt.v1",
                incomingRefreshToken = "rt.v1",
                incomingUserId = "user-1",
                existingUserId = "user-1",
                existingAccessToken = "jwt.v2",
                existingRefreshToken = "rt.v2",
                wasRotatedByWorker = true,
            ),
        )

        // Different user login -> MUST NOT preserve old user's tokens
        assertFalse(
            PanePolicy.shouldPreserveWorkerRotatedTokens(
                incomingAccessToken = "jwt.other",
                incomingRefreshToken = "rt.other",
                incomingUserId = "user-2",
                existingUserId = "user-1",
                existingAccessToken = "jwt.v2",
                existingRefreshToken = "rt.v2",
                wasRotatedByWorker = true,
            ),
        )

        // Logout (null incomingAccessToken) -> MUST NOT preserve tokens
        assertFalse(
            PanePolicy.shouldPreserveWorkerRotatedTokens(
                incomingAccessToken = null,
                incomingRefreshToken = null,
                incomingUserId = "user-1",
                existingUserId = "user-1",
                existingAccessToken = "jwt.v2",
                existingRefreshToken = "rt.v2",
                wasRotatedByWorker = true,
            ),
        )

        // Matching tokens already adopted -> no preservation needed
        assertFalse(
            PanePolicy.shouldPreserveWorkerRotatedTokens(
                incomingAccessToken = "jwt.v2",
                incomingRefreshToken = "rt.v2",
                incomingUserId = "user-1",
                existingUserId = "user-1",
                existingAccessToken = "jwt.v2",
                existingRefreshToken = "rt.v2",
                wasRotatedByWorker = true,
            ),
        )
    }

    @Test
    fun detectsImageFormatsAndSelectsStreamForJpegPngAndDownsampledBitmapForWebp() {
        val jpegHeader = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xE0.toByte(), 0, 0, 0, 0, 0, 0, 0, 0)
        val pngHeader = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0)
        val webpHeader = byteArrayOf(
            'R'.code.toByte(), 'I'.code.toByte(), 'F'.code.toByte(), 'F'.code.toByte(),
            0x20, 0x00, 0x00, 0x00,
            'W'.code.toByte(), 'E'.code.toByte(), 'B'.code.toByte(), 'P'.code.toByte(),
        )
        val invalidHeader = byteArrayOf(0x00, 0x01, 0x02, 0x03)

        assertEquals("jpeg", PanePolicy.detectImageFormat(jpegHeader))
        assertEquals("png", PanePolicy.detectImageFormat(pngHeader))
        assertEquals("webp", PanePolicy.detectImageFormat(webpHeader))
        assertNull(PanePolicy.detectImageFormat(invalidHeader))
        assertNull(PanePolicy.detectImageFormat(byteArrayOf(0xFF.toByte(), 0xD8.toByte())))

        // JPEG/PNG with valid dimensions -> zero-OOM WallpaperManager.setStream()
        assertEquals(
            WallpaperApplyStrategy.USE_STREAM,
            PanePolicy.chooseWallpaperApplyStrategy("jpeg", 4000, 3000),
        )
        assertEquals(
            WallpaperApplyStrategy.USE_STREAM,
            PanePolicy.chooseWallpaperApplyStrategy("png", 1080, 2400),
        )
        // WebP or invalid dimensions -> downsampled setBitmap() fallback
        assertEquals(
            WallpaperApplyStrategy.USE_DOWNSAMPLED_BITMAP,
            PanePolicy.chooseWallpaperApplyStrategy("webp", 4000, 3000),
        )
        assertEquals(
            WallpaperApplyStrategy.USE_DOWNSAMPLED_BITMAP,
            PanePolicy.chooseWallpaperApplyStrategy("jpeg", 0, 0),
        )
        assertEquals(
            WallpaperApplyStrategy.USE_DOWNSAMPLED_BITMAP,
            PanePolicy.chooseWallpaperApplyStrategy(null, 1080, 2400),
        )

        // Power-of-two inSampleSize bounds 4K/8K images safely in background workers
        assertEquals(1, PanePolicy.computeDecodeInSampleSize(1080, 2400, 2400))
        assertEquals(2, PanePolicy.computeDecodeInSampleSize(4000, 3000, 2000))
        assertEquals(4, PanePolicy.computeDecodeInSampleSize(8000, 6000, 1800))
    }

    @Test
    fun identifiesPureDirectPhotoSurfaceForZeroBitmapStreamFastPath() {
        val pureJson = """
        {
          "surface": {
            "specVersion": 1,
            "paneId": "pane-pure",
            "seq": 3,
            "aspectRatio": "9:16",
            "target": "android_wallpaper",
            "background": {
              "assetId": "asset-4k-photo",
              "fillColor": "#000000"
            },
            "objects": [],
            "referencedAssetIds": ["asset-4k-photo"]
          }
        }
        """.trimIndent()
        val pureDoc = SurfaceDocumentParser.parseSurfaceDocument(pureJson)
        assertTrue(PanePolicy.isPureDirectPhotoSurface(pureDoc))

        // With fisheye or warm filter -> must render through Canvas pipeline (not raw stream)
        val filteredDoc = pureDoc.copy(
            background = pureDoc.background.copy(
                filter = ImageFilterSettings(preset = "fisheye", fisheye = 0.6f),
            ),
        )
        assertFalse(PanePolicy.isPureDirectPhotoSurface(filteredDoc))

        // With crop rotation or flipX -> must render through Canvas pipeline
        val rotatedDoc = pureDoc.copy(
            background = pureDoc.background.copy(
                crop = BackgroundCrop(0f, 0f, 1f, 1f, rotation = 90f, flipX = false),
            ),
        )
        assertFalse(PanePolicy.isPureDirectPhotoSurface(rotatedDoc))

        // With visible text/stroke overlay -> must render through Canvas pipeline
        val annotatedDoc = pureDoc.copy(
            objects = listOf(
                SurfaceObject.TextObj(
                    id = "t1",
                    authorId = "u1",
                    content = "Hi!",
                    color = "#ffffff",
                    backgroundColor = null,
                    fontFamily = "sans",
                    fontSize = 0.05f,
                    align = "center",
                    x = 0.5f,
                    y = 0.5f,
                    scale = 1f,
                    rotation = 0f,
                    deleted = false,
                ),
            ),
        )
        assertFalse(PanePolicy.isPureDirectPhotoSurface(annotatedDoc))
    }

    @Test
    fun skipsExpiredDeliveriesAndParsesDeliveryIdAndShortTestTtl() {
        val localDev = "dev-oneplus9-test"
        val nowMs = IsoTimeParser.parseUtcEpochMs("2026-12-22T12:00:00.000Z")!!

        // Expired FCM push -> dropped immediately without waking WorkManager
        assertEquals(
            FcmMessageAction.Ignore,
            PanePolicy.evaluateFcmPayload(
                data = mapOf(
                    "type" to "device_surface_update",
                    "deviceId" to localDev,
                    "paneId" to "pane-1",
                    "seq" to "4",
                    "reason" to "manual_sync",
                    "deliveryId" to "del-expired",
                    "expiresAt" to "2026-12-22T11:55:00.000Z",
                ),
                localDeviceId = localDev,
                hasValidSession = true,
                nowEpochMs = nowMs,
            ),
        )

        // Unexpired FCM push with short 2-minute TTL -> wakes immediate WorkManager sync
        assertEquals(
            FcmMessageAction.WakeSurfaceSync("pane-1", 0L, true),
            PanePolicy.evaluateFcmPayload(
                data = mapOf(
                    "type" to "device_surface_update",
                    "deviceId" to localDev,
                    "paneId" to "pane-1",
                    "seq" to "5",
                    "reason" to "manual_sync",
                    "deliveryId" to "del-active-2m",
                    "durationMs" to "120000",
                    "expiresAt" to "2026-12-22T12:02:00.000Z",
                ),
                localDeviceId = localDev,
                hasValidSession = true,
                nowEpochMs = nowMs,
            ),
        )

        // PendingSyncEntry parses deliveryId, durationMs (e.g. 2-min test TTL), and expiresAt accurately
        val pendingJson = """
        {
          "pending": [
            {
              "grantId": "grant-1",
              "paneId": "pane-1",
              "paneTitle": "Anna",
              "granteeUserId": "user-anna",
              "granteeDisplayName": "Anna",
              "currentSeq": 5,
              "lastAppliedSeq": 4,
              "allowWallpaper": true,
              "wallpaperTarget": "both",
              "allowHomeStickies": false,
              "debounceMs": 0,
              "forceApply": true,
              "pendingUpdatedAt": "2026-12-22T12:00:00.000Z",
              "deliveryId": "del-short-ttl-1",
              "tempWallpaperId": "tw-short-1",
              "tempWallpaperVersion": 1,
              "originalAssetId": "orig-erik-1",
              "originalWallpaperVersion": 1,
              "durationMs": 120000,
              "expiresAt": "2026-12-22T12:02:00.000Z"
            }
          ]
        }
        """.trimIndent()
        val parsed = SurfaceDocumentParser.parsePendingSyncList(pendingJson)
        assertEquals(1, parsed.size)
        assertEquals("del-short-ttl-1", parsed[0].deliveryId)
        assertEquals(120_000L, parsed[0].durationMs)
        assertEquals("2026-12-22T12:02:00.000Z", parsed[0].expiresAt)
        assertFalse(PanePolicy.isDeliveryExpired(parsed[0].expiresAt, nowMs))
        assertTrue(PanePolicy.isDeliveryExpired(parsed[0].expiresAt, nowMs + 120_000L))

        // Short 2-minute TTL active temp state skips revert at +1m and proceeds at +2m
        val shortActive = ActiveTempWallpaperState(
            id = "tw-short-1",
            version = 1L,
            paneId = "pane-1",
            paneTitle = "Anna",
            senderDisplayName = "Anna",
            revertAtEpochMs = nowMs + 120_000L,
            originalAssetId = "orig-erik-1",
            originalWallpaperVersion = 1L,
            target = "both",
            keptPermanent = false,
            localOriginalHomePath = "/originals/erik-home.bin",
            localOriginalLockPath = "/originals/erik-lock.bin",
            homeApplied = true,
            lockApplied = true,
        )
        assertEquals(
            TempRevertDecision.SKIP_NOT_DUE_YET,
            PanePolicy.evaluateTempRevertDecision(
                active = shortActive,
                expectedTempId = "tw-short-1",
                expectedVersion = 1L,
                nowEpochMs = nowMs + 60_000L,
                forceImmediate = false,
            ),
        )
        assertEquals(
            TempRevertDecision.PROCEED,
            PanePolicy.evaluateTempRevertDecision(
                active = shortActive,
                expectedTempId = "tw-short-1",
                expectedVersion = 1L,
                nowEpochMs = nowMs + 120_000L,
                forceImmediate = false,
            ),
        )
    }

    @Test
    fun handlesAndroid14SecurityExceptionFallbackSafelyWithoutOverwritingOriginal() {
        // Android 14+ throws SecurityException on WallpaperManager.getWallpaperFile() -> freshHomePath == null.
        // Case 1: User has NOT set a wallpaper in Pane Settings -> My Wallpaper AND OS blocked reading.
        // MUST refuse to apply temporary wallpaper and direct user to Settings -> My Wallpaper.
        val blockedOnAndroid14 = PanePolicy.resolveOriginalBaselineForIncomingTemp(
            existingActive = null,
            existingHomeValid = false,
            existingLockValid = false,
            incomingOriginalAssetId = null,
            incomingOriginalVersion = 0L,
            freshHomePath = null,
            freshLockPath = null,
        )
        assertFalse(blockedOnAndroid14.canProceed)
        assertTrue(blockedOnAndroid14.blockReason!!.contains("Settings → My Wallpaper"))

        // Case 2: User confirmed their wallpaper in Pane Settings -> My Wallpaper (saved locally).
        // Even though Android 14+ OS reading threw SecurityException, Pane's verified local original lets it proceed safely!
        val paneStoredOriginal = PanePolicy.resolveOriginalBaselineForIncomingTemp(
            existingActive = null,
            existingHomeValid = false,
            existingLockValid = false,
            incomingOriginalAssetId = "orig-user-confirmed-v1",
            incomingOriginalVersion = 1L,
            freshHomePath = "/originals/orig-user-confirmed-v1.bin",
            freshLockPath = "/originals/orig-user-confirmed-v1.bin",
        )
        assertTrue(paneStoredOriginal.canProceed)
        assertEquals("orig-user-confirmed-v1", paneStoredOriginal.originalAssetId)
        assertEquals("/originals/orig-user-confirmed-v1.bin", paneStoredOriginal.localOriginalHomePath)
    }
}
