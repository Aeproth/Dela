export type WallpaperTarget = 'none' | 'home' | 'lock' | 'desktop' | 'both';
export type PaneKind = 'blank' | 'wallpaper';
export type PaneRole = 'owner' | 'editor' | 'sticky_only' | 'viewer';
export type FriendshipStatus = 'pending' | 'accepted' | 'declined';
export type AssetKind = 'avatar' | 'wallpaper' | 'sticker' | 'sticky_preview';
export type StickyNoteType = 'text' | 'drawing' | 'emoji' | 'mixed';
export type DeliveryMode = 'board' | 'widget' | 'notification' | 'lockscreen';
export type StickyColorTheme =
  | 'cream'
  | 'sky'
  | 'rose'
  | 'mint'
  | 'lavender'
  | 'charcoal';
export type StickyDeliveryStatus = 'queued' | 'delivered' | 'read';
export type CanvasAspectRatio = '9:16' | '16:9' | '4:5' | '1:1' | '3:4';

export interface UserProfile {
  id: string;
  username: string;
  email: string;
  displayName: string;
  bio: string;
  statusText: string;
  avatarAssetId: string | null;
  avatarUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PublicUserProfile {
  id: string;
  username: string;
  displayName: string;
  bio: string;
  statusText: string;
  avatarAssetId: string | null;
  avatarUrl: string | null;
}

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
  expiresInSeconds: number;
}

export interface AuthResponse {
  user: UserProfile;
  tokens: AuthTokens;
  deviceIdConflict?: boolean;
}

export interface WsTicketResponse {
  ticket: string;
  expiresInSeconds: number;
}

export interface DeleteAccountResponse {
  ok: true;
  deletedFiles: number;
}

export interface SessionInfo {
  id: string;
  deviceName: string;
  createdAt: string;
  expiresAt: string;
  isCurrent: boolean;
}

export interface AssetInfo {
  id: string;
  ownerId: string;
  kind: AssetKind;
  mimeType: string;
  byteSize: number;
  width: number | null;
  height: number | null;
  url: string;
  sha256: string;
  createdAt: string;
}

export type RuntimeKind = 'tauri-native' | 'browser';
export type TargetOS = 'windows' | 'macos' | 'linux' | 'android' | 'ios' | 'web';

export interface PlatformCapabilities {
  runtime: RuntimeKind;
  os: TargetOS;
  appVersion: string;
  canSetDesktopWallpaper: boolean;
  canSetHomeWallpaper: boolean;
  canSetLockWallpaper: boolean;
  canShowNativeNotifications: boolean;
  canShowSystemTray: boolean;
  canProvideWidgets: boolean;
  canUseNativeCamera?: boolean;
  canSaveToGallery?: boolean;
  wallpaperLimitationNote: string | null;
}

// --- Phase 4: Native Device Integrations ---

export type WallpaperFit = 'fill' | 'fit' | 'stretch' | 'tile' | 'center' | 'span';
export type OverlayCorner = 'top-right' | 'bottom-right' | 'top-left' | 'bottom-left';

export interface MonitorInfo {
  id: string;
  name: string;
  width: number;
  height: number;
  x: number;
  y: number;
  isPrimary: boolean;
}

export interface NativeActiveTempWallpaper {
  id: string;
  version: number;
  paneId: string;
  paneTitle: string;
  senderDisplayName: string;
  revertAtEpochMs: number;
  originalAssetId: string | null;
  originalWallpaperVersion: number;
  originalLocalPath: string | null;
  keptPermanent: boolean;
}

export interface NativeIntegrationConfig {
  autoApplyPaneId: string | null;
  autoApplyEnabled: boolean;
  wallpaperFit: WallpaperFit;
  monitorId: string | null; // null = all monitors
  originalWallpaperPath: string | null;
  lastAppliedWallpaperPath: string | null;
  minimizeToTrayOnClose: boolean;
  launchOnStartup: boolean;
  notificationsEnabled: boolean;
  notifyOnStickyNote: boolean;
  notifyOnWallpaperUpdate: boolean;
  stickyOverlayEnabled: boolean;
  stickyOverlayAlwaysOnTop: boolean;
  stickyOverlayCorner: OverlayCorner;
  activeTempWallpaper?: NativeActiveTempWallpaper | null;
}

export interface ApplyWallpaperResult {
  applied: boolean;
  path: string;
  monitorId: string | null;
  fit: WallpaperFit;
  method: string;
  previousWallpaperPath: string | null;
}

export interface NotificationResult {
  shown: boolean;
  deduplicated: boolean;
  suppressedByPreference: boolean;
  backend: string;
}

// --- Phase A: Device Registry, Persistent One-Time Authorization & PushTransport ---

export type DevicePlatform = 'android' | 'ios' | 'windows' | 'macos' | 'linux' | 'web';
export type PushProvider = 'lan_ws' | 'fcm' | 'apns' | 'none';
export type FriendWallpaperPermissionStatus = 'active' | 'paused' | 'revoked';
export type TrustGrantStatus = 'active' | 'paused' | 'revoked';
export type DeviceSyncStatus = 'pending' | 'synced' | 'error';

export interface PublicDeviceSummary {
  id: string;
  deviceName: string;
  platform: DevicePlatform;
  screenWidth: number | null;
  screenHeight: number | null;
  supportsWallpaper: boolean;
  supportsLockWallpaper: boolean;
  supportsHomeWidgets: boolean;
  debounceMs: number;
  lastSeenAt: string;
  isOnline?: boolean;
}

export interface DeviceRecord extends PublicDeviceSummary {
  userId: string;
  osVersion: string;
  pushProvider: PushProvider;
  hasPushToken: boolean;
  createdAt: string;
  revokedAt: string | null;
}

export interface DeviceSyncStateRecord {
  deviceId: string;
  paneId: string;
  lastAppliedSeq: number;
  lastAppliedAt: string | null;
  status: DeviceSyncStatus;
  lastError: string | null;
  updatedAt: string;
}

export interface DeviceTrustGrantRecord {
  id: string;
  ownerUserId: string;
  deviceId: string;
  granteeUserId: string;
  requestedByUserId: string;
  status: TrustGrantStatus;
  allowWallpaper: boolean;
  wallpaperTarget: WallpaperTarget;
  allowHomeStickies: boolean;
  linkedPaneId: string | null;
  grantedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
  owner: PublicUserProfile;
  grantee: PublicUserProfile;
  device: PublicDeviceSummary;
  syncState: DeviceSyncStateRecord | null;
}

export interface TrustGrantsOverview {
  incomingForMyDevices: DeviceTrustGrantRecord[];
  outgoingToFriends: DeviceTrustGrantRecord[];
}

export interface DevicePendingSyncItem {
  grantId: string;
  paneId: string;
  paneTitle: string;
  granteeUserId: string;
  granteeDisplayName: string;
  currentSeq: number;
  lastAppliedSeq: number;
  allowWallpaper: boolean;
  wallpaperTarget: WallpaperTarget;
  allowHomeStickies: boolean;
  debounceMs: number;
  forceApply?: boolean;
  pendingUpdatedAt?: string;
  deliveryId?: string | null;
  tempWallpaperId?: string | null;
  tempWallpaperVersion?: number | null;
  originalAssetId?: string | null;
  originalWallpaperVersion?: number | null;
  durationMs?: number | null;
  expiresAt?: string | null;
}

export interface ServerPushCapabilities {
  fcmConfigured: boolean;
  apnsConfigured?: boolean;
}

// --- Shared Original Wallpapers & 24h Temporary Wallpaper Revert ---

export const TEMPORARY_WALLPAPER_DURATION_MS = 24 * 60 * 60 * 1000;

export type SharedWallpaperSource = 'imported' | 'personal_canvas' | 'permanent_pane';

export interface SharedWallpaperRecord {
  ownerUserId: string;
  assetId: string;
  assetUrl: string;
  sharingEnabled: boolean;
  version: number;
  sourceLabel: SharedWallpaperSource;
  createdAt: string;
  updatedAt: string;
}

export interface FriendSharedWallpaperResponse {
  ownerUserId: string;
  sharingEnabled: boolean;
  sharedWallpaper: SharedWallpaperRecord | null;
}

export type TemporaryWallpaperStatus =
  | 'pending'
  | 'applied'
  | 'declined'
  | 'kept_permanent'
  | 'reverted'
  | 'superseded'
  | 'expired_pending_revert'
  | 'revert_failed';

export interface TemporaryWallpaperRecord {
  id: string;
  paneId: string;
  paneTitle: string;
  paneSeq: number;
  senderUserId: string;
  recipientUserId: string;
  deviceId: string;
  grantId: string | null;
  version: number;
  idempotencyKey: string | null;
  status: TemporaryWallpaperStatus;
  originalAssetId: string | null;
  originalAssetUrl: string | null;
  originalWallpaperVersion: number;
  durationMs: number;
  createdAt: string;
  receivedAt: string | null;
  appliedAt: string | null;
  revertAt: string | null;
  resolvedAt: string | null;
  remainingMs: number | null;
  homeApplied: boolean;
  lockApplied: boolean;
  applyError: string | null;
  revertHomeOk: boolean;
  revertLockOk: boolean;
  revertError: string | null;
  savedToGalleryAt: string | null;
  updatedAt: string;
  sender: PublicUserProfile;
  device?: PublicDeviceSummary | null;
}

export type DeviceDeliveryStage =
  | 'sent'
  | 'received'
  | 'applied'
  | 'queued_offline'
  | 'failed';

export type SendPaneDeliveryStatus =
  | 'sent'
  | 'queued_offline'
  | 'paused'
  | 'revoked'
  | 'no_device';

export interface SendPaneDeviceOutcome {
  deviceId: string;
  deviceName: string;
  platform: DevicePlatform;
  outcome: 'sent_live' | 'queued_offline' | 'paused' | 'revoked';
  grantId?: string;
  transport?: PushProvider;
  tempWallpaperId?: string;
  tempWallpaperVersion?: number;
}

export interface SendPaneResult {
  status: SendPaneDeliveryStatus;
  paneId: string;
  seq: number;
  recipientUserId: string;
  recipientDisplayName: string;
  deliveredLiveCount: number;
  queuedOfflineCount: number;
  requestedApprovalCount: number;
  devices: SendPaneDeviceOutcome[];
}

// --- Social: Friends, Requests, Invites, Blocks, Reports ---

export type RelationshipStatus =
  | 'none'
  | 'friends'
  | 'incoming_request'
  | 'outgoing_request';

export interface UserSearchResult extends PublicUserProfile {
  relationship: RelationshipStatus;
  friendshipId: string | null;
}

export interface FriendRecord {
  friendshipId: string;
  since: string;
  user: PublicUserProfile;
  /** Optimized thumbnail URL for this accepted friend's latest active wallpaper (cache-busted). */
  wallpaperThumbUrl?: string | null;
  wallpaperUpdatedAt?: string | null;
  /** Whether THIS user currently allows this friend to update THIS user's wallpaper. */
  myWallpaperPermission?: FriendWallpaperPermissionStatus;
  /** Whether this friend currently allows THIS user to update their wallpaper. */
  friendWallpaperPermission?: FriendWallpaperPermissionStatus;
}

export interface FriendRequestRecord {
  id: string;
  requesterId: string;
  addresseeId: string;
  status: FriendshipStatus;
  createdAt: string;
  user: PublicUserProfile;
}

export interface BlockedUserRecord {
  blockedAt: string;
  user: PublicUserProfile;
}

export interface InviteCodeInfo {
  code: string;
  maxUses: number;
  usesCount: number;
  expiresAt: string;
  createdAt: string;
}

export interface FriendsOverview {
  friends: FriendRecord[];
  incomingRequests: FriendRequestRecord[];
  outgoingRequests: FriendRequestRecord[];
  blocked: BlockedUserRecord[];
}

export interface PaneMemberInfo {
  paneId: string;
  userId: string;
  role: PaneRole;
  canChangeWallpaper: boolean;
  autoApplyWallpaper: boolean;
  wallpaperTargetOverride: WallpaperTarget | null;
  addedBy: string;
  createdAt: string;
  user: PublicUserProfile;
}

// --- Collaborative Canvas & Pane Models ---

export interface NormalizedPoint {
  x: number; // 0..1
  y: number; // 0..1
  pressure?: number; // 0..1
}

export type BrushStyle = 'pen' | 'marker' | 'highlighter' | 'neon' | 'calligraphy';
export type ImageFilterPreset = 'none' | 'bw' | 'sepia' | 'warm' | 'cool' | 'fisheye';

export interface ImageFilterSettings {
  preset: ImageFilterPreset;
  brightness: number; // 0.5..1.5 (1 = normal)
  contrast: number; // 0.5..1.5 (1 = normal)
  saturation: number; // 0..2 (1 = normal)
  warmth: number; // -1..1 (0 = normal, >0 warmer, <0 cooler)
  fisheye?: number; // 0..1 (0 = off, 1 = extreme optical barrel fisheye distortion)
}

export interface StrokeObject {
  id: string;
  type: 'stroke';
  authorId: string;
  brush: BrushStyle;
  color: string;
  size: number; // normalized fraction of canvas width
  opacity: number;
  points: NormalizedPoint[];
  x: number;
  y: number;
  scale: number;
  rotation: number;
  zIndex?: number;
  deleted: boolean;
}

export interface ShapeObject {
  id: string;
  type: 'shape';
  authorId: string;
  shapeKind: 'rect' | 'ellipse' | 'line' | 'arrow';
  color: string;
  fillColor: string | null;
  strokeWidth: number;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  zIndex?: number;
  deleted: boolean;
}

export interface TextObject {
  id: string;
  type: 'text';
  authorId: string;
  content: string;
  color: string;
  backgroundColor: string | null;
  fontFamily: 'sans' | 'serif' | 'mono' | 'handwritten';
  fontSize: number; // normalized fraction of canvas width
  align: 'left' | 'center' | 'right';
  x: number;
  y: number;
  scale: number;
  rotation: number;
  zIndex?: number;
  deleted: boolean;
}

export interface EmojiStickerObject {
  id: string;
  type: 'emoji' | 'sticker';
  authorId: string;
  value: string; // Unicode emoji or sticker key
  x: number;
  y: number;
  scale: number;
  rotation: number;
  zIndex?: number;
  deleted: boolean;
}

export interface StickyCanvasObject {
  id: string;
  type: 'sticky_note';
  authorId: string;
  title: string;
  content: string;
  colorTheme: StickyColorTheme;
  backgroundColor: string | null;
  textColor: string | null;
  fontFamily: 'sans' | 'serif' | 'mono' | 'handwritten';
  fontSize: number; // normalized fraction of canvas width
  align: 'left' | 'center' | 'right';
  doodleStrokes: StrokeObject[]; // normalized 0..1 local coordinates inside the sticky note frame
  imageAssetId: string | null;
  x: number; // top-left normalized 0..1
  y: number; // top-left normalized 0..1
  width: number; // normalized 0.12..0.95
  height: number; // normalized 0.08..0.95
  rotation: number; // degrees (-360..360)
  pinned: boolean;
  zIndex?: number;
  deleted: boolean;
}

export interface ImageCanvasObject {
  id: string;
  type: 'image';
  authorId: string;
  assetId: string;
  fit: 'cover' | 'contain';
  borderRadius: number; // normalized 0..0.5 of min(width, height)
  opacity: number; // 0.1..1
  filter?: ImageFilterSettings | null;
  x: number; // top-left normalized 0..1
  y: number; // top-left normalized 0..1
  width: number; // normalized 0.06..1
  height: number; // normalized 0.06..1
  rotation: number; // degrees (-360..360)
  zIndex?: number;
  deleted: boolean;
}

export type CanvasObject =
  | StrokeObject
  | ShapeObject
  | TextObject
  | EmojiStickerObject
  | StickyCanvasObject
  | ImageCanvasObject;

export type CanvasOpType =
  | 'add_object'
  | 'update_object'
  | 'delete_object'
  | 'restore_object'
  | 'set_background'
  | 'clear_canvas';

export interface CanvasOp {
  seq?: number;
  opId: string;
  paneId: string;
  actorId: string;
  clientOpId: string;
  opType: CanvasOpType;
  targetObjectId: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface BackgroundCrop {
  x: number; // 0..1
  y: number; // 0..1
  width: number; // 0.05..1
  height: number; // 0.05..1
  rotation: number; // degrees
  flipX?: boolean;
}

export interface CanvasState {
  paneId: string;
  lastSeq: number;
  backgroundAssetId: string | null;
  backgroundCrop: BackgroundCrop | null;
  backgroundFilter?: ImageFilterSettings | null;
  backgroundColor?: string | null;
  objects: Record<string, CanvasObject>;
  objectOrder: string[];
}

export interface PaneSummary {
  id: string;
  ownerId: string;
  title: string;
  kind: PaneKind;
  wallpaperTarget: WallpaperTarget;
  backgroundAssetId: string | null;
  backgroundUrl: string | null;
  backgroundCrop: BackgroundCrop | null;
  aspectRatio: CanvasAspectRatio;
  currentSeq: number;
  role: PaneRole;
  canChangeWallpaper: boolean;
  autoApplyWallpaper?: boolean;
  wallpaperTargetOverride?: WallpaperTarget | null;
  memberCount?: number;
  createdAt: string;
  updatedAt: string;
}

export interface PaneDetail extends PaneSummary {
  ops: CanvasOp[];
}

// --- Sticky Notes & Screen Messages ---

export interface StickyNoteRecord {
  id: string;
  senderId: string;
  recipientId: string;
  paneId: string | null;
  noteType: StickyNoteType;
  textContent: string;
  drawingOps: StrokeObject[];
  previewAssetId: string | null;
  previewUrl: string | null;
  colorTheme: StickyColorTheme;
  deliveryMode: DeliveryMode;
  deliveryStatus: StickyDeliveryStatus;
  isRead: boolean;
  readAt: string | null;
  expiresAt: string | null;
  createdAt: string;
  sender: PublicUserProfile;
  recipient: PublicUserProfile;
}

// --- Real-Time WebSocket Protocol ---

export interface PresenceUser {
  userId: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  joinedAt: string;
}

export type WsServerMessage =
  | {
      type: 'connected';
      userId: string;
      deviceId?: string | null;
      serverTime: string;
    }
  | {
      type: 'device_bound';
      deviceId: string;
      hasPendingSync: boolean;
      serverTime: string;
    }
  | {
      type: 'delivery_status_update';
      paneId: string;
      seq: number;
      recipientUserId: string;
      deviceId: string;
      deviceName?: string;
      status: DeviceDeliveryStage;
      tempWallpaperId?: string | null;
      errorMessage?: string | null;
      updatedAt: string;
    }
  | {
      type: 'device_presence_changed';
      userId: string;
      deviceId: string;
      isOnline: boolean;
      serverTime: string;
    }
  | {
      type: 'pane_joined';
      paneId: string;
      role: PaneRole;
      canChangeWallpaper: boolean;
      currentSeq: number;
      missedOps: CanvasOp[];
      presence: PresenceUser[];
    }
  | {
      type: 'sync_response';
      paneId: string;
      currentSeq: number;
      ops: CanvasOp[];
    }
  | {
      type: 'ops_broadcast';
      paneId: string;
      ops: CanvasOp[];
      currentSeq: number;
    }
  | {
      type: 'presence_update';
      paneId: string;
      presence: PresenceUser[];
    }
  | {
      type: 'cursor_update';
      paneId: string;
      userId: string;
      username: string;
      displayName: string;
      x: number;
      y: number;
      activeTool?: string;
    }
  | {
      type: 'live_stroke_update';
      paneId: string;
      userId: string;
      stroke: StrokeObject | null;
    }
  | {
      type: 'permission_revoked';
      paneId: string;
      reason: string;
    }
  | {
      type: 'permission_updated';
      paneId: string;
      role: PaneRole;
      canChangeWallpaper: boolean;
    }
  | {
      type: 'sticky_note_received';
      note: StickyNoteRecord;
    }
  | {
      type: 'sticky_note_updated';
      note: StickyNoteRecord;
    }
  | {
      type: 'sticky_note_deleted';
      noteId: string;
    }
  | {
      type: 'sticky_note_read';
      noteId: string;
      readAt: string;
    }
  | {
      type: 'friend_event';
      event:
        | 'request_received'
        | 'request_accepted'
        | 'request_declined'
        | 'friend_removed'
        | 'profile_updated'
        | 'permission_updated';
      userId: string;
    }
  | {
      type: 'trust_grant_updated';
      grant: DeviceTrustGrantRecord;
    }
  | {
      type: 'trust_grant_revoked';
      grantId: string;
      deviceId: string;
      ownerUserId: string;
      granteeUserId: string;
      reason: string;
    }
  | {
      type: 'device_surface_update';
      deviceId: string;
      grantId: string;
      paneId: string;
      seq: number;
      actorId: string;
      reason: 'pane_ops' | 'wallpaper_change' | 'manual_sync';
      debounceMs: number;
      syncUpdatedAt?: string;
      deliveryId?: string;
      tempWallpaperId?: string;
      tempWallpaperVersion?: number;
      originalAssetId?: string | null;
      originalWallpaperVersion?: number;
      durationMs?: number;
      expiresAt?: string | null;
    }
  | {
      type: 'shared_wallpaper_updated';
      ownerUserId: string;
      sharingEnabled: boolean;
      version: number;
      assetId: string | null;
    }
  | {
      type: 'temp_wallpaper_updated';
      temporaryWallpaper: TemporaryWallpaperRecord;
      serverTime: string;
    }
  | {
      type: 'pong';
      serverTime: string;
    }
  | {
      type: 'error';
      code: string;
      message: string;
      paneId?: string;
    };
