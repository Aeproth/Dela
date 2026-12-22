# Privacy Policy for Pane

**Effective Date:** 2026-12-05  
**Data Controller:** `[FILL IN: Your Name or Company Name]`  
**Support & Privacy Contact:** `[FILL IN: support@your-domain.tld]`  
**Public HTTPS URL:** `https://[FILL IN: your-domain.tld]/privacy/en`

---

## 1. Overview

Pane is a private social app that lets accepted friends share interactive canvases (Panes), wallpapers, and Sticky Notes between desktop and mobile devices. Pane is built on data minimization: there are no ads, no third-party advertising SDKs, and we never sell personal data.

## 2. Personal Data We Process

- **Account Information:** Username, email address, display name, optional bio/status text, Terms of Service acceptance timestamp, and salted cryptographic password hash (`scrypt`; plaintext passwords are never stored).
- **User-Generated Content (UGC):** Avatar photos, wallpapers, images, drawings, text, emojis, shared Panes, and Sticky Notes. EXIF, GPS location, and camera metadata are automatically stripped on the server upon upload.
- **Device & Delivery Data:** Device ID, device name, platform/OS version, screen dimensions, and Firebase Cloud Messaging (FCM) push token on Android.
- **Social & Safety Data:** Accepted friendships, invite codes, explicit device trust grants, user blocks, and abuse reports.
- **Security & Operational Data:** Rate-limiting counters (per IP and account) and minimal operational error logs to protect against brute-force attacks and abuse.

## 3. Purposes & Legal Basis (GDPR)

- **Service Delivery (GDPR Art. 6(1)(b) – Contract):** Account authentication, real-time shared Pane synchronization, user-approved remote wallpaper updates, and Sticky Note delivery.
- **Security & Abuse Prevention (GDPR Art. 6(1)(f) – Legitimate Interest):** Preventing unauthorized access, credential stuffing, spam, and objectionable content through blocking and moderation.

## 4. Privacy-First Push Notifications (Firebase Cloud Messaging)

To wake the Android app when closed, Pane uses Google Firebase Cloud Messaging (FCM). Pane transmits **strictly minimized wakeup signals** (device ID and object reference ID only).

- Message text, drawings, photos, and user display names are **never** sent via Google FCM.
- After wakeup, the app fetches the actual content directly from the Pane server over authenticated HTTPS.

## 5. Data Sharing & Third-Party Processors

- **Friends you choose:** Shared Panes and Sticky Notes are accessible only to accepted friends whom you explicitly invite or message.
- **Google Firebase Cloud Messaging (Google LLC):** Receives only the device FCM token and metadata-only wakeup IDs.
- **Cloudflare (Cloudflare, Inc.):** Provides encrypted HTTPS/WSS tunnel transport to the Pane server.
- Pane contains no advertising networks and no behavioral tracking SDKs.

## 6. Retention & Security

- Data is retained while your Pane account remains active.
- All external traffic uses HTTPS/WSS with HSTS. Local authentication tokens are encrypted with OS-backed security (Android Keystore / Windows DPAPI).
- Automated access-restricted server backups are kept for up to 14 days for disaster recovery and purged automatically afterwards.

## 7. Your Rights & Permanent Account Deletion

Under GDPR (Arts. 15–20) you have the right to access, rectify, export, restrict, or permanently erase your personal data, and to lodge a complaint with your supervisory authority.

You can **permanently and immediately delete your account** through two pathways:
1. **In-App:** Open Pane → **Profile → Privacy, Terms & Account Deletion → Delete Account**, enter your password, and type `DELETE`.
2. **Web (even after uninstalling Pane):** Visit `https://[FILL IN: your-domain.tld]/delete-account`, authenticate with your username/email and password, and type `DELETE`.

Deletion **immediately and permanently** removes: your account, email, profile, avatar, all of your private uploaded image files on disk, owned Panes, drawings on your Panes, sent and received Sticky Notes, friendships, sessions, registered devices, FCM tokens, and device trust grants. Non-avatar images that you actively placed onto another user's surviving shared Pane have ownership transferred without your identity to that surviving Pane's owner so other users' content does not break, and are physically removed from disk as soon as the last reference is deleted.

## 8. Children's Privacy

Pane is not directed to children under 13 (or the applicable age of digital consent in your jurisdiction). Contact `[FILL IN: support@your-domain.tld]` if you believe a minor created an account without consent and we will delete it immediately.
