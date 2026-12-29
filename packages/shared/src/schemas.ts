import { z } from 'zod';

export const usernameSchema = z
  .string()
  .trim()
  .min(3, 'Username must be at least 3 characters')
  .max(24, 'Username must be at most 24 characters')
  .regex(
    /^[a-zA-Z0-9_.]+$/,
    'Username may only contain letters, numbers, underscores, and dots',
  )
  .transform((v) => v.toLowerCase());

export const emailSchema = z
  .string()
  .trim()
  .email('Enter a valid email address')
  .max(254)
  .transform((v) => v.toLowerCase());

export const passwordSchema = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .max(128, 'Password must be at most 128 characters');

export const displayNameSchema = z
  .string()
  .trim()
  .min(1, 'Display name is required')
  .max(48, 'Display name must be at most 48 characters');

export const deviceIdSchema = z
  .string()
  .trim()
  .min(8, 'Device ID is too short')
  .max(80, 'Device ID is too long')
  .regex(/^[a-zA-Z0-9._-]+$/, 'Device ID contains invalid characters');

export const registerSchema = z.object({
  username: usernameSchema,
  email: emailSchema,
  password: passwordSchema,
  displayName: displayNameSchema,
  deviceName: z.string().trim().min(1).max(80).optional(),
  deviceId: deviceIdSchema.optional(),
  acceptTerms: z
    .boolean()
    .refine((v) => v === true, {
      message: 'You must accept the Terms of Service and Privacy Policy',
    })
    .optional(),
});

export const deleteAccountSchema = z.object({
  password: z.string().min(1, 'Password is required').max(128),
  confirmation: z.literal('DELETE', {
    errorMap: () => ({ message: 'Type DELETE to confirm permanent account deletion' }),
  }),
});

export const loginSchema = z.object({
  identifier: z
    .string()
    .trim()
    .min(1, 'Email or username is required')
    .max(254),
  password: z.string().min(1, 'Password is required').max(128),
  deviceName: z.string().trim().min(1).max(80).optional(),
  deviceId: deviceIdSchema.optional(),
});

export const refreshSchema = z.object({
  refreshToken: z.string().min(16, 'Invalid refresh token'),
  deviceId: deviceIdSchema.optional(),
});

export const logoutSchema = z.object({
  refreshToken: z.string().min(16).optional(),
  allDevices: z.boolean().optional(),
  deviceId: deviceIdSchema.optional(),
});

export const wsTicketRequestSchema = z.object({
  deviceId: deviceIdSchema.optional(),
});

export const updateProfileSchema = z
  .object({
    displayName: displayNameSchema.optional(),
    username: usernameSchema.optional(),
    bio: z.string().trim().max(160, 'Bio must be at most 160 characters').optional(),
    statusText: z
      .string()
      .trim()
      .max(60, 'Status must be at most 60 characters')
      .optional(),
  })
  .refine(
    (val) =>
      val.displayName !== undefined ||
      val.username !== undefined ||
      val.bio !== undefined ||
      val.statusText !== undefined,
    { message: 'Provide at least one profile field to update' },
  );

// --- Phase 2: Delas, Crops & Canvas Operations ---

export const wallpaperTargetSchema = z.enum([
  'none',
  'home',
  'lock',
  'desktop',
  'both',
]);

export const delaKindSchema = z.enum(['blank', 'wallpaper']);

export const aspectRatioSchema = z.enum(['9:16', '16:9', '4:5', '1:1', '3:4']);

export const backgroundCropSchema = z
  .object({
    x: z.number().min(0).max(0.95),
    y: z.number().min(0).max(0.95),
    width: z.number().min(0.05).max(1),
    height: z.number().min(0.05).max(1),
    rotation: z.number().min(-360).max(360).default(0),
    flipX: z.boolean().optional(),
  })
  .refine((c) => c.x + c.width <= 1.001 && c.y + c.height <= 1.001, {
    message: 'Crop rectangle must stay within image bounds',
  });

export const createDelaSchema = z.object({
  title: z.string().trim().min(1, 'Title is required').max(64).default('Untitled Dela'),
  kind: delaKindSchema.default('blank'),
  wallpaperTarget: wallpaperTargetSchema.default('none'),
  aspectRatio: aspectRatioSchema.default('9:16'),
  backgroundAssetId: z.string().uuid().nullable().optional(),
  backgroundCrop: backgroundCropSchema.nullable().optional(),
});

export const updateDelaSchema = z
  .object({
    title: z.string().trim().min(1).max(64).optional(),
    kind: delaKindSchema.optional(),
    wallpaperTarget: wallpaperTargetSchema.optional(),
    aspectRatio: aspectRatioSchema.optional(),
    backgroundAssetId: z.string().uuid().nullable().optional(),
    backgroundCrop: backgroundCropSchema.nullable().optional(),
  })
  .refine(
    (val) =>
      val.title !== undefined ||
      val.kind !== undefined ||
      val.wallpaperTarget !== undefined ||
      val.aspectRatio !== undefined ||
      val.backgroundAssetId !== undefined ||
      val.backgroundCrop !== undefined,
    { message: 'Provide at least one dela field to update' },
  );

const colorSchema = z
  .string()
  .trim()
  .min(3)
  .max(40)
  .regex(/^(#[0-9a-fA-F]{3,8}|rgba?\([0-9.,\s%]+\))$/, 'Invalid color format');

const normalizedPointSchema = z.object({
  x: z.number().min(-0.5).max(1.5),
  y: z.number().min(-0.5).max(1.5),
  pressure: z.number().min(0).max(1).optional(),
});

export const imageFilterPresetSchema = z.enum([
  'none',
  'bw',
  'sepia',
  'warm',
  'cool',
  'fisheye',
]);

export const imageFilterSettingsSchema = z.object({
  preset: imageFilterPresetSchema.default('none'),
  brightness: z.number().min(0.5).max(1.5).default(1),
  contrast: z.number().min(0.5).max(1.5).default(1),
  saturation: z.number().min(0).max(2).default(1),
  warmth: z.number().min(-1).max(1).default(0),
  fisheye: z.number().min(0).max(1).optional(),
});

export const strokeObjectSchema = z.object({
  id: z.string().min(1).max(80),
  type: z.literal('stroke'),
  authorId: z.string().min(1).max(80),
  brush: z.enum(['pen', 'marker', 'highlighter', 'neon', 'calligraphy']),
  color: colorSchema,
  size: z.number().min(0.001).max(0.25),
  opacity: z.number().min(0.05).max(1),
  points: z.array(normalizedPointSchema).min(1).max(10_000),
  x: z.number().min(-2).max(2),
  y: z.number().min(-2).max(2),
  scale: z.number().min(0.1).max(10),
  rotation: z.number().min(-360).max(360),
  zIndex: z.number().int().min(-10_000).max(10_000).optional(),
  deleted: z.boolean().default(false),
});

export const shapeObjectSchema = z.object({
  id: z.string().min(1).max(80),
  type: z.literal('shape'),
  authorId: z.string().min(1).max(80),
  shapeKind: z.enum(['rect', 'ellipse', 'line', 'arrow']),
  color: colorSchema,
  fillColor: colorSchema.nullable(),
  strokeWidth: z.number().min(0.001).max(0.15),
  x: z.number().min(-2).max(2),
  y: z.number().min(-2).max(2),
  width: z.number().min(-2).max(2),
  height: z.number().min(-2).max(2),
  rotation: z.number().min(-360).max(360),
  zIndex: z.number().int().min(-10_000).max(10_000).optional(),
  deleted: z.boolean().default(false),
});

export const textObjectSchema = z.object({
  id: z.string().min(1).max(80),
  type: z.literal('text'),
  authorId: z.string().min(1).max(80),
  content: z.string().min(1).max(500),
  color: colorSchema,
  backgroundColor: colorSchema.nullable(),
  fontFamily: z.enum(['sans', 'serif', 'mono', 'handwritten']),
  fontSize: z.number().min(0.015).max(0.25),
  align: z.enum(['left', 'center', 'right']),
  x: z.number().min(-2).max(2),
  y: z.number().min(-2).max(2),
  scale: z.number().min(0.2).max(8),
  rotation: z.number().min(-360).max(360),
  zIndex: z.number().int().min(-10_000).max(10_000).optional(),
  deleted: z.boolean().default(false),
});

export const emojiStickerObjectSchema = z.object({
  id: z.string().min(1).max(80),
  type: z.enum(['emoji', 'sticker']),
  authorId: z.string().min(1).max(80),
  value: z.string().min(1).max(64),
  x: z.number().min(-2).max(2),
  y: z.number().min(-2).max(2),
  scale: z.number().min(0.2).max(8),
  rotation: z.number().min(-360).max(360),
  zIndex: z.number().int().min(-10_000).max(10_000).optional(),
  deleted: z.boolean().default(false),
});

const localStickyStrokeSchema = strokeObjectSchema.extend({
  points: z.array(normalizedPointSchema).min(1).max(2000),
});

export const stickyCanvasObjectSchema = z
  .object({
    id: z.string().min(1).max(80),
    type: z.literal('sticky_note'),
    authorId: z.string().min(1).max(80),
    title: z.string().max(80).default(''),
    content: z.string().max(500).default(''),
    colorTheme: z
      .enum(['cream', 'sky', 'rose', 'mint', 'lavender', 'charcoal'])
      .default('cream'),
    backgroundColor: colorSchema.nullable().default(null),
    textColor: colorSchema.nullable().default(null),
    fontFamily: z.enum(['sans', 'serif', 'mono', 'handwritten']).default('handwritten'),
    fontSize: z.number().min(0.014).max(0.14).default(0.036),
    align: z.enum(['left', 'center', 'right']).default('left'),
    doodleStrokes: z.array(localStickyStrokeSchema).max(40).default([]),
    imageAssetId: z.string().uuid().nullable().default(null),
    x: z.number().min(-1.5).max(1.5),
    y: z.number().min(-1.5).max(1.5),
    width: z.number().min(0.1).max(1.2),
    height: z.number().min(0.08).max(1.2),
    rotation: z.number().min(-360).max(360).default(0),
    pinned: z.boolean().default(true),
    zIndex: z.number().int().min(-10_000).max(10_000).optional(),
    deleted: z.boolean().default(false),
  })
  .refine(
    (v) =>
      v.title.trim().length > 0 ||
      v.content.trim().length > 0 ||
      v.doodleStrokes.length > 0 ||
      v.imageAssetId !== null,
    { message: 'Sticky note must include text, a doodle, or an image' },
  );

export const imageCanvasObjectSchema = z.object({
  id: z.string().min(1).max(80),
  type: z.literal('image'),
  authorId: z.string().min(1).max(80),
  assetId: z.string().uuid(),
  fit: z.enum(['cover', 'contain']).default('cover'),
  borderRadius: z.number().min(0).max(0.5).default(0.06),
  opacity: z.number().min(0.1).max(1).default(1),
  filter: imageFilterSettingsSchema.nullable().optional(),
  x: z.number().min(-1.5).max(1.5),
  y: z.number().min(-1.5).max(1.5),
  width: z.number().min(0.05).max(1.5),
  height: z.number().min(0.05).max(1.5),
  rotation: z.number().min(-360).max(360).default(0),
  zIndex: z.number().int().min(-10_000).max(10_000).optional(),
  deleted: z.boolean().default(false),
});

export const canvasObjectSchema = z.union([
  strokeObjectSchema,
  shapeObjectSchema,
  textObjectSchema,
  emojiStickerObjectSchema,
  stickyCanvasObjectSchema,
  imageCanvasObjectSchema,
]);

const objectPatchSchema = z
  .object({
    x: z.number().min(-2).max(2).optional(),
    y: z.number().min(-2).max(2).optional(),
    width: z.number().min(-2).max(2).optional(),
    height: z.number().min(-2).max(2).optional(),
    scale: z.number().min(0.1).max(10).optional(),
    rotation: z.number().min(-360).max(360).optional(),
    title: z.string().max(80).optional(),
    content: z.string().max(500).optional(),
    color: colorSchema.optional(),
    fillColor: colorSchema.nullable().optional(),
    backgroundColor: colorSchema.nullable().optional(),
    textColor: colorSchema.nullable().optional(),
    colorTheme: z
      .enum(['cream', 'sky', 'rose', 'mint', 'lavender', 'charcoal'])
      .optional(),
    fontFamily: z.enum(['sans', 'serif', 'mono', 'handwritten']).optional(),
    fontSize: z.number().min(0.014).max(0.25).optional(),
    align: z.enum(['left', 'center', 'right']).optional(),
    doodleStrokes: z.array(localStickyStrokeSchema).max(40).optional(),
    imageAssetId: z.string().uuid().nullable().optional(),
    pinned: z.boolean().optional(),
    assetId: z.string().uuid().optional(),
    fit: z.enum(['cover', 'contain']).optional(),
    borderRadius: z.number().min(0).max(0.5).optional(),
    filter: imageFilterSettingsSchema.nullable().optional(),
    zIndex: z.number().int().min(-10_000).max(10_000).optional(),
    strokeWidth: z.number().min(0.001).max(0.15).optional(),
    size: z.number().min(0.001).max(0.25).optional(),
    opacity: z.number().min(0.05).max(1).optional(),
  })
  .strict();

export const canvasOpInputSchema = z.discriminatedUnion('opType', [
  z.object({
    opId: z.string().min(1).max(80),
    clientOpId: z.string().min(1).max(80),
    opType: z.literal('add_object'),
    targetObjectId: z.string().min(1).max(80),
    payload: z.object({ object: canvasObjectSchema }),
  }),
  z.object({
    opId: z.string().min(1).max(80),
    clientOpId: z.string().min(1).max(80),
    opType: z.literal('update_object'),
    targetObjectId: z.string().min(1).max(80),
    payload: z.object({ patch: objectPatchSchema }),
  }),
  z.object({
    opId: z.string().min(1).max(80),
    clientOpId: z.string().min(1).max(80),
    opType: z.literal('delete_object'),
    targetObjectId: z.string().min(1).max(80),
    payload: z.object({}).passthrough(),
  }),
  z.object({
    opId: z.string().min(1).max(80),
    clientOpId: z.string().min(1).max(80),
    opType: z.literal('restore_object'),
    targetObjectId: z.string().min(1).max(80),
    payload: z.object({}).passthrough(),
  }),
  z.object({
    opId: z.string().min(1).max(80),
    clientOpId: z.string().min(1).max(80),
    opType: z.literal('set_background'),
    targetObjectId: z.null(),
    payload: z.object({
      backgroundAssetId: z.string().uuid().nullable(),
      backgroundCrop: backgroundCropSchema.nullable(),
      backgroundFilter: imageFilterSettingsSchema.nullable().optional(),
      backgroundColor: colorSchema.nullable().optional(),
    }),
  }),
  z.object({
    opId: z.string().min(1).max(80),
    clientOpId: z.string().min(1).max(80),
    opType: z.literal('clear_canvas'),
    targetObjectId: z.null(),
    payload: z.object({}).passthrough(),
  }),
]);

export const appendOpsSchema = z.object({
  ops: z.array(canvasOpInputSchema).min(1).max(100),
});

// --- Phase 3: Friends, Sharing, Permissions, Sticky Notes & WebSocket ---

export const sendFriendRequestSchema = z.object({
  targetUserId: z.string().uuid('Invalid user ID'),
});

export const createInviteCodeSchema = z.object({
  maxUses: z.number().int().min(1).max(50).default(5),
  expiresInHours: z.number().int().min(1).max(168).default(72),
});

export const redeemInviteCodeSchema = z.object({
  code: z
    .string()
    .trim()
    .min(6, 'Invite code is too short')
    .max(32)
    .transform((v) => v.toUpperCase()),
});

export const blockUserSchema = z.object({
  userId: z.string().uuid('Invalid user ID'),
});

export const createReportSchema = z.object({
  reportedUserId: z.string().uuid('Invalid user ID'),
  targetType: z.enum(['user', 'dela', 'sticky_note']),
  targetId: z.string().min(1).max(80),
  reason: z.enum([
    'spam',
    'harassment',
    'inappropriate_content',
    'unauthorized_access',
    'other',
  ]),
  details: z.string().trim().max(500).default(''),
});

export const shareableRoleSchema = z.enum(['editor', 'sticky_only', 'viewer']);

export const addDelaMemberSchema = z.object({
  userId: z.string().uuid('Invalid user ID'),
  role: shareableRoleSchema.default('editor'),
  canChangeWallpaper: z.boolean().default(false),
});

export const updateDelaMemberSchema = z
  .object({
    role: shareableRoleSchema.optional(),
    canChangeWallpaper: z.boolean().optional(),
  })
  .refine(
    (v) => v.role !== undefined || v.canChangeWallpaper !== undefined,
    { message: 'Provide role or canChangeWallpaper to update' },
  );

export const updateMyDelaPrefsSchema = z.object({
  autoApplyWallpaper: z.boolean().optional(),
  wallpaperTargetOverride: wallpaperTargetSchema.nullable().optional(),
});

export const stickyColorThemeSchema = z.enum([
  'cream',
  'sky',
  'rose',
  'mint',
  'lavender',
  'charcoal',
]);

export const deliveryModeSchema = z.enum([
  'board',
  'widget',
  'notification',
  'lockscreen',
]);

const stickyStrokeSchema = strokeObjectSchema.extend({
  points: z.array(normalizedPointSchema).min(1).max(2000),
});

export const createStickyNoteSchema = z
  .object({
    recipientId: z.string().uuid('Select a friend to send this note to'),
    delaId: z.string().uuid().nullable().optional(),
    noteType: z.enum(['text', 'drawing', 'emoji', 'mixed']).default('text'),
    textContent: z.string().trim().max(280, 'Note text max 280 characters').default(''),
    drawingOps: z.array(stickyStrokeSchema).max(30).default([]),
    previewAssetId: z.string().uuid().nullable().optional(),
    colorTheme: stickyColorThemeSchema.default('cream'),
    deliveryMode: deliveryModeSchema.default('board'),
    expiresInHours: z.number().int().min(1).max(720).nullable().optional(),
  })
  .refine(
    (val) => val.textContent.length > 0 || val.drawingOps.length > 0,
    { message: 'Include text, an emoji, or a doodle in your sticky note' },
  );

export const updateStickyNoteSchema = z
  .object({
    textContent: z.string().trim().max(280, 'Note text max 280 characters').optional(),
    drawingOps: z.array(stickyStrokeSchema).max(30).optional(),
    colorTheme: stickyColorThemeSchema.optional(),
    deliveryMode: deliveryModeSchema.optional(),
  })
  .refine(
    (val) =>
      val.textContent !== undefined ||
      val.drawingOps !== undefined ||
      val.colorTheme !== undefined ||
      val.deliveryMode !== undefined,
    { message: 'Provide at least one field to update' },
  );

export const wsClientMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('join_dela'),
    delaId: z.string().uuid(),
    lastSeq: z.number().int().min(0).optional(),
  }),
  z.object({
    type: z.literal('leave_dela'),
    delaId: z.string().uuid(),
  }),
  z.object({
    type: z.literal('sync_request'),
    delaId: z.string().uuid(),
    lastSeq: z.number().int().min(0),
  }),
  z.object({
    type: z.literal('submit_ops'),
    delaId: z.string().uuid(),
    ops: z.array(canvasOpInputSchema).min(1).max(100),
  }),
  z.object({
    type: z.literal('cursor_move'),
    delaId: z.string().uuid(),
    x: z.number().min(-0.5).max(1.5),
    y: z.number().min(-0.5).max(1.5),
    activeTool: z.string().max(24).optional(),
  }),
  z.object({
    type: z.literal('live_stroke'),
    delaId: z.string().uuid(),
    stroke: strokeObjectSchema.nullable(),
  }),
  z.object({
    type: z.literal('ping'),
  }),
  z.object({
    type: z.literal('register_device'),
    deviceId: deviceIdSchema,
  }),
  z.object({
    type: z.literal('surface_received'),
    deviceId: deviceIdSchema,
    delaId: z.string().uuid(),
    seq: z.number().int().min(0),
    syncUpdatedAt: z.string().max(80).optional(),
    tempWallpaperId: z.string().uuid().optional(),
  }),
]);

export type RegisterInput = z.infer<typeof registerSchema>;
export type DeleteAccountInput = z.infer<typeof deleteAccountSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
export type RefreshInput = z.infer<typeof refreshSchema>;
export type LogoutInput = z.infer<typeof logoutSchema>;
export type WsTicketRequestInput = z.infer<typeof wsTicketRequestSchema>;
export type UpdateProfileInput = z.infer<typeof updateProfileSchema>;
export type CreateDelaInput = z.infer<typeof createDelaSchema>;
export type UpdateDelaInput = z.infer<typeof updateDelaSchema>;
export type CanvasOpInput = z.infer<typeof canvasOpInputSchema>;
export type AppendOpsInput = z.infer<typeof appendOpsSchema>;
export type SendFriendRequestInput = z.infer<typeof sendFriendRequestSchema>;
export type CreateInviteCodeInput = z.infer<typeof createInviteCodeSchema>;
export type RedeemInviteCodeInput = z.infer<typeof redeemInviteCodeSchema>;
export type BlockUserInput = z.infer<typeof blockUserSchema>;
export type CreateReportInput = z.infer<typeof createReportSchema>;
export type AddDelaMemberInput = z.infer<typeof addDelaMemberSchema>;
export type UpdateDelaMemberInput = z.infer<typeof updateDelaMemberSchema>;
export type UpdateMyDelaPrefsInput = z.infer<typeof updateMyDelaPrefsSchema>;
export type CreateStickyNoteInput = z.infer<typeof createStickyNoteSchema>;
export type UpdateStickyNoteInput = z.infer<typeof updateStickyNoteSchema>;
export type WsClientMessage = z.infer<typeof wsClientMessageSchema>;

// --- Phase A: Device Registry & Persistent One-Time Authorization ---

export const devicePlatformSchema = z.enum([
  'android',
  'ios',
  'windows',
  'macos',
  'linux',
  'web',
]);

export const pushProviderSchema = z.enum(['lan_ws', 'fcm', 'apns', 'none']);

export const registerDeviceSchema = z.object({
  id: deviceIdSchema,
  deviceName: z.string().trim().min(1, 'Device name is required').max(80),
  platform: devicePlatformSchema,
  osVersion: z.string().trim().max(64).default(''),
  screenWidth: z.number().int().min(200).max(16_384).nullable().optional(),
  screenHeight: z.number().int().min(200).max(16_384).nullable().optional(),
  pushProvider: pushProviderSchema.default('lan_ws'),
  pushToken: z.string().trim().min(8).max(4096).nullable().optional(),
  supportsWallpaper: z.boolean().default(false),
  supportsLockWallpaper: z.boolean().default(false),
  supportsHomeWidgets: z.boolean().default(false),
  debounceMs: z.number().int().min(1000).max(15_000).default(2500),
});

export const friendWallpaperPermissionStatusSchema = z.enum([
  'active',
  'paused',
  'revoked',
]);

export const updateFriendWallpaperPermissionSchema = z.object({
  status: friendWallpaperPermissionStatusSchema,
});

export const createDirectTrustGrantSchema = z
  .object({
    deviceId: deviceIdSchema,
    granteeUserId: z.string().uuid('Select a friend to authorize'),
    allowWallpaper: z.boolean().default(true),
    wallpaperTarget: wallpaperTargetSchema.default('both'),
    allowHomeStickies: z.boolean().default(true),
    linkedDelaId: z.string().uuid().nullable().optional(),
  })
  .refine((v) => v.allowWallpaper || v.allowHomeStickies, {
    message: 'Grant at least wallpaper or home screen sticky permission',
  });

export const updateTrustGrantSchema = z
  .object({
    status: z.enum(['active', 'paused']).optional(),
    allowWallpaper: z.boolean().optional(),
    wallpaperTarget: wallpaperTargetSchema.optional(),
    allowHomeStickies: z.boolean().optional(),
    linkedDelaId: z.string().uuid().nullable().optional(),
  })
  .refine(
    (v) =>
      v.status !== undefined ||
      v.allowWallpaper !== undefined ||
      v.wallpaperTarget !== undefined ||
      v.allowHomeStickies !== undefined ||
      v.linkedDelaId !== undefined,
    { message: 'Provide at least one trust grant field to update' },
  );

export const deviceSyncAckSchema = z.object({
  delaId: z.string().uuid(),
  appliedSeq: z.number().int().min(0),
  status: z.enum(['synced', 'error', 'superseded', 'missing_original']).default('synced'),
  errorMessage: z.string().trim().max(300).nullable().optional(),
  syncMarker: z.string().trim().max(80).nullable().optional(),
  tempWallpaperId: z.string().uuid().nullable().optional(),
  homeApplied: z.boolean().optional(),
  lockApplied: z.boolean().optional(),
  appliedAt: z.string().datetime({ offset: true }).nullable().optional(),
});

export const updateDevicePushTokenSchema = z
  .object({
    pushProvider: pushProviderSchema.optional(),
    pushToken: z.string().trim().min(8).max(4096).nullable().optional(),
    widgetPushToken: z.string().trim().min(8).max(4096).nullable().optional(),
  })
  .refine(
    (v) =>
      (v.pushProvider !== undefined && v.pushToken !== undefined) ||
      v.widgetPushToken !== undefined,
    {
      message:
        'Provide pushProvider + pushToken or widgetPushToken to update device push registration',
    },
  );

export const sendDelaSchema = z.object({
  recipientUserId: z.string().uuid().optional(),
  idempotencyKey: z.string().trim().min(4).max(128).optional(),
  /**
   * Optional test-only TTL override (10s..24h). Strictly ignored in production builds
   * where 24 hours (86_400_000 ms) is always enforced.
   */
  durationMs: z.number().int().min(10_000).max(24 * 60 * 60 * 1000).optional(),
});

export const sharedWallpaperSourceSchema = z.enum([
  'imported',
  'personal_canvas',
  'permanent_dela',
]);

export const upsertSharedWallpaperSchema = z.object({
  assetId: z.string().uuid(),
  sharingEnabled: z.boolean().optional().default(true),
  sourceLabel: sharedWallpaperSourceSchema.optional().default('imported'),
});

export const updateSharedWallpaperSharingSchema = z.object({
  sharingEnabled: z.boolean(),
});

export const confirmTempWallpaperApplySchema = z.object({
  applied: z.boolean(),
  homeApplied: z.boolean().optional().default(false),
  lockApplied: z.boolean().optional().default(false),
  errorMessage: z.string().trim().max(300).nullable().optional(),
  appliedAt: z.string().datetime({ offset: true }).nullable().optional(),
});

export const confirmTempWallpaperRevertSchema = z.object({
  reverted: z.boolean(),
  homeRestored: z.boolean().optional().default(false),
  lockRestored: z.boolean().optional().default(false),
  errorMessage: z.string().trim().max(300).nullable().optional(),
});

export const keepTempWallpaperPermanentSchema = z.object({
  permanentAssetId: z.string().uuid().nullable().optional(),
});

export type RegisterDeviceInput = z.infer<typeof registerDeviceSchema>;
export type UpdateFriendWallpaperPermissionInput = z.infer<
  typeof updateFriendWallpaperPermissionSchema
>;
export type CreateDirectTrustGrantInput = z.infer<typeof createDirectTrustGrantSchema>;
export type UpdateTrustGrantInput = z.infer<typeof updateTrustGrantSchema>;
export type DeviceSyncAckInput = z.infer<typeof deviceSyncAckSchema>;
export type UpdateDevicePushTokenInput = z.infer<typeof updateDevicePushTokenSchema>;
export type SendDelaInput = z.infer<typeof sendDelaSchema>;
export type UpsertSharedWallpaperInput = z.infer<typeof upsertSharedWallpaperSchema>;
export type UpdateSharedWallpaperSharingInput = z.infer<typeof updateSharedWallpaperSharingSchema>;
export type ConfirmTempWallpaperApplyInput = z.infer<typeof confirmTempWallpaperApplySchema>;
export type ConfirmTempWallpaperRevertInput = z.infer<typeof confirmTempWallpaperRevertSchema>;
export type KeepTempWallpaperPermanentInput = z.infer<typeof keepTempWallpaperPermanentSchema>;
