import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  ArrowUpRight,
  Brush,
  Camera,
  Check,
  Circle,
  Copy,
  Crop,
  Download,
  Eraser,
  Eye,
  FlipHorizontal2,
  Image as ImageIcon,
  ImagePlus,
  Layers,
  Minus,
  Monitor,
  MousePointer2,
  Redo2,
  RotateCcw,
  RotateCw,
  Send,
  Share2,
  SlidersHorizontal,
  Smile,
  Square,
  StickyNote,
  Trash2,
  Type,
  Undo2,
  Upload,
  X,
} from 'lucide-react';
import {
  STICKY_THEME_PALETTE,
  applyCanvasOp,
  buildRedoOps,
  buildUndoOps,
  canDrawOnDela,
  canManageMembers,
  canModifyWallpaper,
  canRedo,
  canUndo,
  canvasOpInputSchema,
  collectReferencedAssetIds,
  createEmptyCanvasState,
  createUndoHistory,
  getVisibleCanvasObjects,
  pushUndoAction,
  reduceCanvasOps,
  type BackgroundCrop,
  type BrushStyle,
  type CanvasAspectRatio,
  type CanvasObject,
  type CanvasOp,
  type CanvasOpInput,
  type CanvasState,
  type FriendSharedWallpaperResponse,
  type ImageCanvasObject,
  type ImageFilterPreset,
  type ImageFilterSettings,
  type DelaDetail,
  type PlatformCapabilities,
  type PublicUserProfile,
  type SendDelaResult,
  type ShapeObject,
  type StickyCanvasObject,
  type StickyColorTheme,
  type StrokeObject,
  type TextObject,
  type UndoHistoryState,
} from '@dela/shared';
import { api, ApiError } from '../../lib/api.js';
import {
  ASPECT_SPECS,
  COLOR_PALETTE,
  DEFAULT_IMAGE_FILTER,
  IMAGE_FILTER_PRESETS,
  STICKER_PRESETS,
  computeEffectivePhotoRatio,
  ensureEmojiFontLoaded,
  exportCanvasToPngBlob,
  getEffectiveFisheyeStrength,
  getHandlePositions,
  getObjectBounds,
  hitTestTopmostObject,
  isDefaultImageFilter,
  renderCanvasToContext,
} from '../../lib/canvas-renderer.js';
import {
  acknowledgePendingOps,
  enqueuePendingOps,
  pruneInvalidPendingOps,
} from '../../lib/offline-queue.js';
import { BackPriority, useBackHandler } from '../../lib/navigation-back.js';
import { useStudioKeyboardViewport } from '../../lib/keyboard-viewport.js';
import {
  applyAndroidWallpaperSurface,
  applyDesktopWallpaper,
  getNativeConfig,
  getPlatformCapabilities,
  isTauriRuntime,
  refreshAndroidStickyWidget,
  saveImageToGalleryOrPictures,
} from '../../lib/platform.js';
import { realtimeClient } from '../../lib/realtime.js';
import {
  DEFAULT_STUDIO_VIEWPORT,
  applyFocalZoom,
  applyPanDelta,
  applyPinchPan,
  clampStudioViewport,
  computeSharpCanvasScale,
  isViewportZoomed,
  screenToNormalized,
  type ScreenPoint,
  type StudioViewportState,
  type ViewportRect,
} from '../../lib/studio-viewport.js';
import { useAuthenticatedImage } from '../../lib/use-auth-image.js';
import { CameraCaptureModal } from './CameraCaptureModal.js';
import { CropOverlay } from './CropOverlay.js';
import { EmojiPickerPanel } from './EmojiPickerPanel.js';
import { SendToFriendModal } from './SendToFriendModal.js';
import { ShareDelaModal } from './ShareDelaModal.js';
import {
  StickyNoteComposerModal,
  type StickyCanvasDraft,
} from './StickyNoteComposerModal.js';
import {
  DEFAULT_TEXT_DRAFT,
  TextComposerModal,
  type TextDraft,
} from './TextComposerModal.js';

type StudioTool = 'select' | 'draw' | 'eraser' | 'shape' | 'emoji' | 'filter';
type StudioPanel = 'filter' | 'draw' | 'text' | 'shape' | 'stickers' | 'crop' | 'layers';

interface RemoteCursor {
  userId: string;
  username: string;
  displayName: string;
  x: number;
  y: number;
  activeTool?: string;
  updatedAt: number;
}

interface DelaStudioViewProps {
  delaId: string;
  userId: string;
  onBack: () => void;
  recipientFriend?: PublicUserProfile | null;
  isPersonalDela?: boolean;
  capabilities?: PlatformCapabilities | null;
  initialFriendWallpaper?: FriendSharedWallpaperResponse | null;
}

function makeId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `id-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function toOpInput(op: CanvasOp): CanvasOpInput {
  return {
    opId: op.opId,
    clientOpId: op.clientOpId,
    opType: op.opType,
    targetObjectId: op.targetObjectId,
    payload: op.payload,
  } as CanvasOpInput;
}

const BRUSH_OPTIONS: Array<{ id: BrushStyle; label: string }> = [
  { id: 'pen', label: 'Pen' },
  { id: 'marker', label: 'Marker' },
  { id: 'highlighter', label: 'Highlighter' },
  { id: 'neon', label: 'Neon' },
  { id: 'calligraphy', label: 'Calligraphy' },
];

const SHAPE_OPTIONS: Array<{
  id: ShapeObject['shapeKind'];
  label: string;
  icon: React.ReactNode;
}> = [
  { id: 'rect', label: 'Rect', icon: <Square size={14} /> },
  { id: 'ellipse', label: 'Circle', icon: <Circle size={14} /> },
  { id: 'line', label: 'Line', icon: <Minus size={14} /> },
  { id: 'arrow', label: 'Arrow', icon: <ArrowUpRight size={14} /> },
];

export function DelaStudioView({
  delaId,
  userId,
  onBack,
  recipientFriend = null,
  isPersonalDela = false,
  capabilities = null,
  initialFriendWallpaper = null,
}: DelaStudioViewProps) {
  const [dela, setDela] = useState<DelaDetail | null>(null);
  const [canvasState, setCanvasState] = useState<CanvasState>(() =>
    createEmptyCanvasState(delaId),
  );
  const [history, setHistory] = useState<UndoHistoryState>(createUndoHistory);
  const [loading, setLoading] = useState(true);
  const [banner, setBanner] = useState<string | null>(null);

  // Real-time collaboration state
  const [remoteCursors, setRemoteCursors] = useState<Record<string, RemoteCursor>>({});
  const [remoteLiveStrokes, setRemoteLiveStrokes] = useState<Record<string, StrokeObject>>({});
  const [showShareModal, setShowShareModal] = useState(false);
  const [showSendToFriendModal, setShowSendToFriendModal] = useState(false);

  // Active tool & styling (contextual submenus start CLOSED by default!)
  const [tool, setTool] = useState<StudioTool>('draw');
  const [activePanel, setActivePanel] = useState<StudioPanel | null>(null);
  const [showClearAllConfirm, setShowClearAllConfirm] = useState(false);
  const [brush, setBrush] = useState<BrushStyle>('pen');
  const [color, setColor] = useState<string>('#141517');
  const [brushSize, setBrushSize] = useState<number>(0.014);
  const [brushOpacity, setBrushOpacity] = useState<number>(1);
  const [shapeKind, setShapeKind] = useState<ShapeObject['shapeKind']>('arrow');
  const [shapeFill, setShapeFill] = useState<'none' | 'soft' | 'solid'>('none');
  const [emojiFontReady, setEmojiFontReady] = useState(false);

  useEffect(() => {
    let active = true;
    void ensureEmojiFontLoaded().then(() => {
      if (active) setEmojiFontReady(true);
    });
    return () => {
      active = false;
    };
  }, []);

  // Selection, preview, modals
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [previewObj, setPreviewObj] = useState<CanvasObject | null>(null);
  const [showTextModal, setShowTextModal] = useState(false);
  const [editingTextId, setEditingTextId] = useState<string | null>(null);
  const [liveTextDraft, setLiveTextDraft] = useState<TextDraft | null>(null);
  const [showStickyModal, setShowStickyModal] = useState(false);
  const [editingStickyId, setEditingStickyId] = useState<string | null>(null);
  const [showCropModal, setShowCropModal] = useState(false);
  const [showCameraModal, setShowCameraModal] = useState(false);
  const [friendWallpaper, setFriendWallpaper] =
    useState<FriendSharedWallpaperResponse | null>(initialFriendWallpaper);
  const [exporting, setExporting] = useState(false);
  const [applyingWall, setApplyingWall] = useState(false);
  const [sendingDela, setSendingDela] = useState(false);
  const sendingDelaRef = useRef(false);
  const [sendStatus, setSendStatus] = useState<{
    tone: 'success' | 'info' | 'error';
    text: string;
  } | null>(null);

  // Auto-dismiss send confirmation toast without requiring manual dismissal
  useEffect(() => {
    if (!sendStatus) return;
    const durationMs =
      sendStatus.tone === 'success'
        ? 2500
        : sendStatus.tone === 'info'
          ? 4500
          : 6000;
    const timer = window.setTimeout(() => {
      setSendStatus(null);
    }, durationMs);
    return () => window.clearTimeout(timer);
  }, [sendStatus]);
  const [resolvedRecipient, setResolvedRecipient] = useState<PublicUserProfile | null>(
    recipientFriend,
  );
  const [wallNotice, setWallNotice] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState('');
  const isNativeDesktop = isTauriRuntime();

  useEffect(() => {
    setResolvedRecipient(recipientFriend);
  }, [recipientFriend]);

  useEffect(() => {
    setFriendWallpaper(initialFriendWallpaper);
  }, [initialFriendWallpaper]);

  // Fetch friend's shared original wallpaper metadata so Studio always knows whether it is available
  useEffect(() => {
    if (isPersonalDela || !resolvedRecipient) return;
    if (typeof api.getFriendSharedWallpaper !== 'function') return;
    let active = true;
    const friendId = resolvedRecipient.id;
    const refreshFriendWall = () => {
      void api
        .getFriendSharedWallpaper(friendId)
        .then((res) => {
          if (active) setFriendWallpaper(res);
        })
        .catch(() => {});
    };
    refreshFriendWall();
    const unsub = realtimeClient.onMessage((msg) => {
      if (
        msg.type === 'shared_wallpaper_updated' &&
        msg.ownerUserId === friendId
      ) {
        refreshFriendWall();
      }
    });
    return () => {
      active = false;
      unsub();
    };
  }, [resolvedRecipient, isPersonalDela]);

  // If opened without explicit recipientFriend (e.g. from deep link), infer the collaborator on a 2-person dela
  useEffect(() => {
    if (isPersonalDela || recipientFriend) return;
    if (typeof api.listDelaMembers !== 'function') return;
    let active = true;
    void api
      .listDelaMembers(delaId)
      .then((members) => {
        if (!active) return;
        const others = members.filter((m) => m.userId !== userId);
        if (others.length === 1) {
          setResolvedRecipient(others[0]!.user);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [delaId, userId, isPersonalDela, recipientFriend]);

  // Refs for canvas, viewport zoom/pan, timers, and deduplication
  const stageRef = useRef<HTMLDivElement | null>(null);
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const photoInputRef = useRef<HTMLInputElement | null>(null);
  const imageObjectInputRef = useRef<HTMLInputElement | null>(null);
  const appliedClientOpIdsRef = useRef<Set<string>>(new Set());
  const lastSeqRef = useRef<number>(0);
  const lastCursorSentRef = useRef<number>(0);
  const lastStrokeSentRef = useRef<number>(0);

  // Instagram-style multitouch pinch-to-zoom & 2-finger pan viewport state
  const [viewport, setViewport] = useState<StudioViewportState>(DEFAULT_STUDIO_VIEWPORT);
  const viewportRef = useRef<StudioViewportState>(DEFAULT_STUDIO_VIEWPORT);
  const activePointersRef = useRef<Map<number, ScreenPoint>>(new Map());
  const isPinchingRef = useRef(false);
  const suppressDrawUntilAllUpRef = useRef(false);

  const updateViewport = useCallback((next: StudioViewportState) => {
    viewportRef.current = next;
    setViewport(next);
  }, []);

  const resetViewport = useCallback(() => {
    updateViewport(DEFAULT_STUDIO_VIEWPORT);
  }, [updateViewport]);

  // Android system/gesture back navigation stack (modals > submenus > Studio -> caller)
  useBackHandler(showClearAllConfirm, BackPriority.MODAL, () => setShowClearAllConfirm(false));
  const openTextEditor = useCallback((existing?: TextObject | null) => {
    setActivePanel(null);
    if (existing) {
      setEditingTextId(existing.id);
      setLiveTextDraft({
        content: existing.content,
        color: existing.color,
        backgroundColor: existing.backgroundColor,
        fontFamily: existing.fontFamily,
        fontSize: existing.fontSize,
        align: existing.align,
        x: existing.x,
        y: existing.y,
      });
    } else {
      setEditingTextId(null);
      setLiveTextDraft({ ...DEFAULT_TEXT_DRAFT });
    }
    setShowTextModal(true);
  }, []);

  const closeTextEditor = useCallback(() => {
    setShowTextModal(false);
    setEditingTextId(null);
    setLiveTextDraft(null);
  }, []);

  useBackHandler(showTextModal, BackPriority.MODAL, closeTextEditor);
  useBackHandler(showStickyModal, BackPriority.MODAL, () => {
    setShowStickyModal(false);
    setEditingStickyId(null);
  });
  useBackHandler(showCropModal, BackPriority.MODAL, () => setShowCropModal(false));
  useBackHandler(showCameraModal, BackPriority.MODAL, () => setShowCameraModal(false));
  useBackHandler(showSendToFriendModal, BackPriority.MODAL, () =>
    setShowSendToFriendModal(false),
  );
  useBackHandler(showShareModal, BackPriority.MODAL, () => setShowShareModal(false));
  useBackHandler(Boolean(activePanel), BackPriority.SUBMENU, () => setActivePanel(null));
  useBackHandler(true, BackPriority.STUDIO, onBack);

  const [stageSize, setStageSize] = useState<{ w: number; h: number }>({
    w: 360,
    h: 640,
  });

  const interactionRef = useRef<
    | null
    | { mode: 'pan'; lastClientX: number; lastClientY: number }
    | { mode: 'draw'; stroke: StrokeObject }
    | { mode: 'shape'; shape: ShapeObject; startX: number; startY: number }
    | { mode: 'erase'; erasedIds: Set<string> }
    | {
        mode: 'move';
        objectId: string;
        startNx: number;
        startNy: number;
        origX: number;
        origY: number;
        lastDx: number;
        lastDy: number;
      }
    | {
        mode: 'resize';
        objectId: string;
        cx: number;
        cy: number;
        startDist: number;
        origX: number;
        origY: number;
        origScale: number;
        origWidth: number;
        origHeight: number;
        boxKind: 'none' | 'shape' | 'centered_box';
        lastPatch: Partial<CanvasObject> | null;
      }
    | {
        mode: 'rotate';
        objectId: string;
        cx: number;
        cy: number;
        startAngle: number;
        origRotation: number;
        lastRotation: number;
      }
    | {
        mode: 'drag_live_text';
        startNx: number;
        startNy: number;
        origX: number;
        origY: number;
      }
  >(null);

  const memberPerm = useMemo(
    () =>
      dela
        ? { role: dela.role, canChangeWallpaper: dela.canChangeWallpaper }
        : null,
    [dela],
  );
  const canEdit = canDrawOnDela(memberPerm);
  const canEditWall = canModifyWallpaper(memberPerm);
  const isOwner = canManageMembers(memberPerm);

  // Authenticated background image + independent canvas image assets
  const bgUrl = canvasState.backgroundAssetId
    ? `/api/assets/${canvasState.backgroundAssetId}`
    : null;
  const bgObjectUrl = useAuthenticatedImage(bgUrl);
  const [bgImageEl, setBgImageEl] = useState<HTMLImageElement | null>(null);
  const [assetImages, setAssetImages] = useState<Map<string, HTMLImageElement>>(
    () => new Map(),
  );
  const loadedAssetIdsRef = useRef<Set<string>>(new Set());

  const referencedAssetIdsKey = useMemo(
    () => collectReferencedAssetIds(canvasState, false).sort().join(','),
    [canvasState],
  );

  useEffect(() => {
    const ids = referencedAssetIdsKey ? referencedAssetIdsKey.split(',') : [];
    const missing = ids.filter((id) => !loadedAssetIdsRef.current.has(id));
    if (missing.length === 0) return;

    let active = true;
    for (const id of missing) {
      loadedAssetIdsRef.current.add(id);
      void api
        .fetchAssetBlob(`/api/assets/${id}`)
        .then(
          (blob) =>
            new Promise<HTMLImageElement>((resolve, reject) => {
              const url = URL.createObjectURL(blob);
              const img = new Image();
              img.onload = () => {
                URL.revokeObjectURL(url);
                resolve(img);
              };
              img.onerror = (err) => {
                URL.revokeObjectURL(url);
                reject(err);
              };
              img.src = url;
            }),
        )
        .then((img) => {
          if (!active) return;
          setAssetImages((prev) => {
            const next = new Map(prev);
            next.set(id, img);
            return next;
          });
        })
        .catch(() => {
          loadedAssetIdsRef.current.delete(id);
        });
    }
    return () => {
      active = false;
    };
  }, [referencedAssetIdsKey]);

  useEffect(() => {
    if (!bgObjectUrl) {
      setBgImageEl(null);
      return;
    }
    let active = true;
    const img = new Image();
    img.onload = () => {
      if (active) setBgImageEl(img);
    };
    img.src = bgObjectUrl;
    return () => {
      active = false;
    };
  }, [bgObjectUrl]);

  // Apply a list of server-authoritative ops safely (skipping already-applied optimistic local ops)
  const applyServerOps = useCallback((ops: CanvasOp[], serverSeq?: number) => {
    if (ops.length === 0 && serverSeq === undefined) return;

    const ackedIds: string[] = [];
    const newOps: CanvasOp[] = [];
    for (const op of ops) {
      if (op.clientOpId) {
        ackedIds.push(op.clientOpId);
      }
      if (!appliedClientOpIdsRef.current.has(op.clientOpId)) {
        appliedClientOpIdsRef.current.add(op.clientOpId);
        newOps.push(op);
      }
    }

    if (ackedIds.length > 0) {
      acknowledgePendingOps(delaId, ackedIds);
    }

    setCanvasState((prev) => {
      const reduced = newOps.reduce(applyCanvasOp, prev);
      const maxSeq = Math.max(
        reduced.lastSeq,
        serverSeq ?? 0,
        ...ops.map((o) => o.seq ?? 0),
      );
      lastSeqRef.current = maxSeq;
      return { ...reduced, lastSeq: maxSeq };
    });
  }, [delaId]);

  // Initial HTTP dela load + replay any queued offline ops locally
  useEffect(() => {
    let active = true;
    setLoading(true);
    appliedClientOpIdsRef.current.clear();
    updateViewport(DEFAULT_STUDIO_VIEWPORT);

    api
      .getDela(delaId)
      .then((detail) => {
        if (!active) return;
        setDela(detail);
        setTitleDraft(detail.title);

        for (const op of detail.ops) {
          appliedClientOpIdsRef.current.add(op.clientOpId);
        }

        const initial = reduceCanvasOps(delaId, detail.ops);
        lastSeqRef.current = Math.max(initial.lastSeq, detail.currentSeq);

        let merged: CanvasState = {
          ...initial,
          lastSeq: lastSeqRef.current,
          backgroundAssetId:
            initial.backgroundAssetId ?? detail.backgroundAssetId,
          backgroundCrop: initial.backgroundCrop ?? detail.backgroundCrop,
        };

        // Re-apply any valid unsent offline queued ops locally (auto-pruning any corrupted entries)
        const queued = pruneInvalidPendingOps(delaId);
        if (queued.length > 0) {
          for (const q of queued) {
            if (!appliedClientOpIdsRef.current.has(q.clientOpId)) {
              appliedClientOpIdsRef.current.add(q.clientOpId);
              merged = applyCanvasOp(merged, {
                ...q,
                delaId,
                actorId: userId,
                createdAt: new Date().toISOString(),
              });
            }
          }
        }

        setCanvasState(merged);
        if (!merged.backgroundAssetId && merged.backgroundColor === '#000000') {
          setColor('#ffffff');
        }
        setHistory(createUndoHistory());
      })
      .catch((err) => {
        if (active) {
          setBanner(err instanceof Error ? err.message : 'Failed to load dela');
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [delaId, userId]);

  // Real-Time WebSocket room subscription, reconnect catch-up & offline queue flush
  useEffect(() => {
    const unsubStatus = realtimeClient.onStatusChange((status) => {
      if (status === 'connected') {
        realtimeClient.joinDela(delaId, lastSeqRef.current);
      }
    });

    const unsubMsg = realtimeClient.onMessage((msg) => {
      if (msg.type === 'dela_joined' && msg.delaId === delaId) {
        setDela((prev) =>
          prev
            ? {
                ...prev,
                role: msg.role,
                canChangeWallpaper: msg.canChangeWallpaper,
                currentSeq: msg.currentSeq,
              }
            : prev,
        );
        applyServerOps(msg.missedOps, msg.currentSeq);

        // Flush any valid queued offline ops safely on join/reconnect in chunks of <= 50
        const queued = pruneInvalidPendingOps(delaId);
        if (queued.length > 0) {
          for (let i = 0; i < queued.length; i += 50) {
            realtimeClient.submitOps(delaId, queued.slice(i, i + 50));
          }
        }
      } else if (msg.type === 'sync_response' && msg.delaId === delaId) {
        applyServerOps(msg.ops, msg.currentSeq);
      } else if (msg.type === 'ops_broadcast' && msg.delaId === delaId) {
        applyServerOps(msg.ops, msg.currentSeq);
      } else if (msg.type === 'cursor_update' && msg.delaId === delaId) {
        setRemoteCursors((prev) => ({
          ...prev,
          [msg.userId]: {
            userId: msg.userId,
            username: msg.username,
            displayName: msg.displayName,
            x: msg.x,
            y: msg.y,
            activeTool: msg.activeTool,
            updatedAt: Date.now(),
          },
        }));
      } else if (msg.type === 'live_stroke_update' && msg.delaId === delaId) {
        setRemoteLiveStrokes((prev) => {
          const next = { ...prev };
          if (msg.stroke) {
            next[msg.userId] = msg.stroke;
          } else {
            delete next[msg.userId];
          }
          return next;
        });
      } else if (msg.type === 'permission_updated' && msg.delaId === delaId) {
        setDela((prev) =>
          prev
            ? {
                ...prev,
                role: msg.role,
                canChangeWallpaper: msg.canChangeWallpaper,
              }
            : prev,
        );
        setBanner(`Your permission on this dela was updated to ${msg.role}.`);
      } else if (msg.type === 'permission_revoked' && msg.delaId === delaId) {
        setBanner(`Access revoked: ${msg.reason}`);
        setTimeout(() => onBack(), 1200);
      } else if (msg.type === 'delivery_status_update' && msg.delaId === delaId) {
        if (msg.status === 'failed') {
          setSendStatus({
            tone: 'error',
            text: msg.errorMessage || 'Device failed to apply wallpaper.',
          });
        }
      } else if (msg.type === 'error' && msg.delaId === delaId) {
        setBanner(msg.message);
      }
    });

    // Reap stale remote cursors every 4s
    const cursorReaper = setInterval(() => {
      const cutoff = Date.now() - 5000;
      setRemoteCursors((prev) => {
        const next: Record<string, RemoteCursor> = {};
        for (const [uid, c] of Object.entries(prev)) {
          if (c.updatedAt > cutoff) next[uid] = c;
        }
        return next;
      });
    }, 4000);

    return () => {
      clearInterval(cursorReaper);
      unsubStatus();
      unsubMsg();
      realtimeClient.leaveDela(delaId);
    };
  }, [delaId, applyServerOps, onBack]);

  const aspectRatio: CanvasAspectRatio = dela?.aspectRatio ?? '9:16';
  // Automatically adapt canvas proportions to the uploaded photo (preserving full image without distortion)
  const aspectNumber = useMemo(() => {
    if (bgImageEl && (bgImageEl.naturalWidth || bgImageEl.width) > 0) {
      return computeEffectivePhotoRatio(bgImageEl, canvasState.backgroundCrop);
    }
    return ASPECT_SPECS[aspectRatio].ratio;
  }, [bgImageEl, canvasState.backgroundCrop, aspectRatio]);

  const { keyboardOpen, effectiveHeightPx } = useStudioKeyboardViewport();

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;

    const recalc = () => {
      const rect = stage.getBoundingClientRect();
      const availW = rect.width > 0 ? Math.max(120, rect.width - 10) : 200;
      const availH = rect.height > 0 ? Math.max(84, rect.height - 8) : 200;
      let w = availW;
      let h = w / aspectNumber;
      if (h > availH) {
        h = availH;
        w = h * aspectNumber;
      }
      const nextW = Math.round(w);
      const nextH = Math.round(h);
      setStageSize({ w: nextW, h: nextH });
      // Keep any active zoom & pan clamped cleanly if window/orientation resizes (never reset zoom!)
      if (isViewportZoomed(viewportRef.current)) {
        updateViewport(clampStudioViewport(viewportRef.current, nextW, nextH));
      }
    };

    recalc();
    if (typeof ResizeObserver !== 'undefined') {
      const obs = new ResizeObserver(recalc);
      obs.observe(stage);
      return () => obs.disconnect();
    }
    window.addEventListener('resize', recalc);
    return () => window.removeEventListener('resize', recalc);
  }, [aspectNumber, updateViewport, showTextModal, keyboardOpen, effectiveHeightPx]);

  // Helper returning the untransformed canvas anchor rect in screen coordinates
  const getAnchorRect = useCallback((): ViewportRect => {
    const anchor = anchorRef.current;
    if (anchor) {
      const r = anchor.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        return { left: r.left, top: r.top, width: r.width, height: r.height };
      }
    }
    const canvas = canvasRef.current;
    if (canvas) {
      const r = canvas.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        return { left: r.left, top: r.top, width: r.width, height: r.height };
      }
    }
    return { left: 0, top: 0, width: stageSize.w, height: stageSize.h };
  }, [stageSize.w, stageSize.h]);

  // Windows/macOS trackpad pinch (ctrlKey wheel) + zoomed 2-finger trackpad scroll pan
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const factor = Math.exp(-e.deltaY * 0.006);
        const next = applyFocalZoom(
          viewportRef.current,
          e.clientX,
          e.clientY,
          factor,
          getAnchorRect(),
        );
        updateViewport(next);
      } else if (isViewportZoomed(viewportRef.current)) {
        e.preventDefault();
        const rect = getAnchorRect();
        const next = applyPanDelta(
          viewportRef.current,
          -e.deltaX,
          -e.deltaY,
          rect.width,
          rect.height,
        );
        updateViewport(next);
      }
    };
    stage.addEventListener('wheel', onWheel, { passive: false });
    return () => stage.removeEventListener('wheel', onWheel);
  }, [getAnchorRect, updateViewport]);

  const remoteStrokeList = useMemo(
    () => Object.values(remoteLiveStrokes),
    [remoteLiveStrokes],
  );

  // Live Instagram-style text preview rendered directly onto the photo as user types/styles/drags
  const liveTextPreviewObject = useMemo<TextObject | null>(() => {
    if (!showTextModal || !liveTextDraft) return null;
    if (liveTextDraft.content.length === 0) return null;
    const existing = editingTextId ? canvasState.objects[editingTextId] : null;
    const existingText = existing && existing.type === 'text' ? existing : null;
    return {
      id: editingTextId ?? '__live_text_preview__',
      type: 'text',
      authorId: userId,
      content: liveTextDraft.content,
      color: liveTextDraft.color,
      backgroundColor: liveTextDraft.backgroundColor,
      fontFamily: liveTextDraft.fontFamily,
      fontSize: liveTextDraft.fontSize,
      align: liveTextDraft.align,
      x: liveTextDraft.x ?? existingText?.x ?? 0.5,
      y: liveTextDraft.y ?? existingText?.y ?? 0.45,
      scale: existingText?.scale ?? 1,
      rotation: existingText?.rotation ?? 0,
      deleted: false,
    };
  }, [showTextModal, liveTextDraft, editingTextId, canvasState.objects, userId]);

  const renderedCanvasState = useMemo(() => {
    if (!showTextModal || !editingTextId) return canvasState;
    const existing = canvasState.objects[editingTextId];
    if (!existing || existing.type !== 'text') return canvasState;
    return {
      ...canvasState,
      objects: {
        ...canvasState.objects,
        [editingTextId]: { ...existing, deleted: true },
      },
    };
  }, [showTextModal, editingTextId, canvasState]);

  // Paint canvas whenever state, preview, live text draft, remote live strokes, selection, zoom sharpness, or bg changes
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const renderScale = computeSharpCanvasScale(
      stageSize.w,
      stageSize.h,
      window.devicePixelRatio || 1,
      viewport.zoom,
    );
    canvas.width = Math.round(stageSize.w * renderScale);
    canvas.height = Math.round(stageSize.h * renderScale);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.save();
    ctx.scale(renderScale, renderScale);
    renderCanvasToContext(ctx, stageSize.w, stageSize.h, renderedCanvasState, {
      backgroundImage: bgImageEl,
      assetImages,
      backgroundFill:
        renderedCanvasState.backgroundColor ?? (bgImageEl ? '#000000' : '#ffffff'),
      activePreviewObject: liveTextPreviewObject ?? previewObj,
      remoteLiveStrokes: remoteStrokeList,
      selectedObjectId: !showTextModal && tool === 'select' && canEdit ? selectedId : null,
      showPhoneSafeZones: false,
    });
    ctx.restore();
  }, [
    renderedCanvasState,
    bgImageEl,
    assetImages,
    liveTextPreviewObject,
    previewObj,
    remoteStrokeList,
    selectedId,
    showTextModal,
    tool,
    canEdit,
    stageSize,
    viewport.zoom,
    emojiFontReady,
  ]);

  // Offline-first + Real-Time WebSocket commit pipeline
  const commitOps = useCallback(
    async (ops: CanvasOp[]) => {
      if (ops.length === 0) return;

      const rawInputs = ops.map(toOpInput);
      const inputs = rawInputs.filter((inp) => canvasOpInputSchema.safeParse(inp).success);
      if (inputs.length === 0) {
        setBanner('Skipped invalid canvas operation.');
        return;
      }

      const validOpIds = new Set(inputs.map((i) => i.clientOpId));
      const validOps = ops.filter((o) => validOpIds.has(o.clientOpId));
      for (const op of validOps) {
        appliedClientOpIdsRef.current.add(op.clientOpId);
      }

      setCanvasState((prev) => validOps.reduce(applyCanvasOp, prev));
      enqueuePendingOps(delaId, inputs);
      setBanner(null);

      // 1. Prefer live WebSocket when connected (chunked to <= 50 ops per frame)
      if (realtimeClient.getStatus() === 'connected') {
        let allSent = true;
        for (let i = 0; i < inputs.length; i += 50) {
          if (!realtimeClient.submitOps(delaId, inputs.slice(i, i + 50))) {
            allSent = false;
            break;
          }
        }
        if (allSent) return;
      }

      // 2. If explicitly offline, keep safely queued until reconnect
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return;
      }

      // 3. Fallback to HTTP REST (chunked to <= 50 ops per request)
      try {
        let latestSeq = lastSeqRef.current;
        for (let i = 0; i < inputs.length; i += 50) {
          const chunk = inputs.slice(i, i + 50);
          const res = await api.appendOps(delaId, chunk);
          acknowledgePendingOps(
            delaId,
            chunk.map((c) => c.clientOpId),
          );
          latestSeq = Math.max(latestSeq, res.currentSeq);
        }
        lastSeqRef.current = latestSeq;
        setCanvasState((prev) => ({
          ...prev,
          lastSeq: Math.max(prev.lastSeq, latestSeq),
        }));
      } catch (err) {
        // Never leave permanently rejected 400/403 ops trapped in the offline queue
        const status =
          typeof ApiError === 'function' && err instanceof ApiError
            ? err.status
            : typeof (err as { status?: unknown })?.status === 'number'
              ? (err as { status: number }).status
              : null;
        // Only drop permanently invalid client ops (400/403/404/413/422) — NEVER discard
        // unsent user strokes on transient 401/408/429 failures!
        if (
          status !== null &&
          (status === 400 ||
            status === 403 ||
            status === 404 ||
            status === 413 ||
            status === 422)
        ) {
          acknowledgePendingOps(
            delaId,
            inputs.map((i) => i.clientOpId),
          );
          const issues = (err as { issues?: Array<{ message: string }> })?.issues;
          setBanner(
            issues?.[0]?.message ??
              (err instanceof Error ? err.message : 'Canvas operation rejected'),
          );
        }
      }
    },
    [delaId],
  );

  const handleUndo = useCallback(() => {
    if (!canEdit) return;
    const result = buildUndoOps(history, {
      delaId,
      actorId: userId,
      createId: makeId,
    });
    if (result.ops.length === 0) return;
    setHistory(result.nextHistory);
    setSelectedId(null);
    void commitOps(result.ops);
  }, [canEdit, history, delaId, userId, commitOps]);

  const handleRedo = useCallback(() => {
    if (!canEdit) return;
    const result = buildRedoOps(history, {
      delaId,
      actorId: userId,
      createId: makeId,
    });
    if (result.ops.length === 0) return;
    setHistory(result.nextHistory);
    void commitOps(result.ops);
  }, [canEdit, history, delaId, userId, commitOps]);

  const deleteObjectById = useCallback(
    (objectId: string) => {
      if (!canEdit) return;
      const op: CanvasOp = {
        opId: makeId(),
        delaId,
        actorId: userId,
        clientOpId: makeId(),
        opType: 'delete_object',
        targetObjectId: objectId,
        payload: {},
        createdAt: new Date().toISOString(),
      };
      setHistory((h) => pushUndoAction(h, { kind: 'delete_object', objectId }));
      if (selectedId === objectId) setSelectedId(null);
      void commitOps([op]);
    },
    [canEdit, delaId, userId, selectedId, commitOps],
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT')
      ) {
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        handleRedo();
        return;
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && selectedId) {
        e.preventDefault();
        deleteObjectById(selectedId);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleUndo, handleRedo, selectedId, deleteObjectById]);

  function getNormalizedPointer(e: React.PointerEvent<HTMLCanvasElement>) {
    const vp = viewportRef.current;
    const anchor = anchorRef.current;
    const anchorRect = anchor?.getBoundingClientRect();
    let nx: number;
    let ny: number;

    if (anchorRect && anchorRect.width > 0 && anchorRect.height > 0) {
      const mapped = screenToNormalized(e.clientX, e.clientY, anchorRect, vp);
      nx = mapped.nx;
      ny = mapped.ny;
    } else {
      const rect = e.currentTarget.getBoundingClientRect();
      if (isViewportZoomed(vp) && rect.width > 0 && rect.height > 0) {
        // In real browsers canvas.getBoundingClientRect() already includes CSS scale(zoom);
        // in jsdom tests CSS transforms aren't applied so apply explicit viewport inverse.
        const looksCssScaled = Math.abs(rect.width - stageSize.w * vp.zoom) < 2;
        if (looksCssScaled) {
          const rawNx = (e.clientX - rect.left) / rect.width;
          const rawNy = (e.clientY - rect.top) / rect.height;
          nx = Number.isFinite(rawNx) ? Math.max(-0.25, Math.min(1.25, rawNx)) : 0.5;
          ny = Number.isFinite(rawNy) ? Math.max(-0.25, Math.min(1.25, rawNy)) : 0.5;
        } else {
          const mapped = screenToNormalized(e.clientX, e.clientY, rect, vp);
          nx = mapped.nx;
          ny = mapped.ny;
        }
      } else {
        const rawNx = rect.width > 0 ? (e.clientX - rect.left) / rect.width : 0.5;
        const rawNy = rect.height > 0 ? (e.clientY - rect.top) / rect.height : 0.5;
        nx = Number.isFinite(rawNx) ? Math.max(-0.25, Math.min(1.25, rawNx)) : 0.5;
        ny = Number.isFinite(rawNy) ? Math.max(-0.25, Math.min(1.25, rawNy)) : 0.5;
      }
    }

    const rawPressure = e.pointerType === 'pen' && e.pressure > 0 ? e.pressure : 0.5;
    const pressure = Number.isFinite(rawPressure)
      ? Math.max(0, Math.min(1, rawPressure))
      : 0.5;
    return { nx, ny, pressure };
  }

  function cancelActiveSinglePointerInteraction() {
    const active = interactionRef.current;
    interactionRef.current = null;
    if (!active) return;
    if (active.mode === 'draw') {
      setPreviewObj(null);
      realtimeClient.sendLiveStroke(delaId, null);
    } else if (active.mode === 'shape') {
      setPreviewObj(null);
    } else if (active.mode === 'move') {
      // Revert optimistic local drag so a 2-finger pinch interrupting a move never diverges
      // Studio's visual canvas from the server/recipient state.
      setCanvasState((prev) => {
        const obj = prev.objects[active.objectId];
        if (!obj) return prev;
        return {
          ...prev,
          objects: {
            ...prev.objects,
            [active.objectId]: { ...obj, x: active.origX, y: active.origY },
          },
        };
      });
    } else if (active.mode === 'resize') {
      setCanvasState((prev) => {
        const obj = prev.objects[active.objectId];
        if (!obj) return prev;
        const reverted: CanvasObject =
          active.boxKind === 'shape' || active.boxKind === 'centered_box'
            ? ({
                ...obj,
                x: active.origX,
                y: active.origY,
                width: active.origWidth,
                height: active.origHeight,
              } as CanvasObject)
            : ({ ...obj, scale: active.origScale } as CanvasObject);
        return {
          ...prev,
          objects: {
            ...prev.objects,
            [active.objectId]: reverted,
          },
        };
      });
    } else if (active.mode === 'rotate') {
      setCanvasState((prev) => {
        const obj = prev.objects[active.objectId];
        if (!obj) return prev;
        return {
          ...prev,
          objects: {
            ...prev.objects,
            [active.objectId]: { ...obj, rotation: active.origRotation },
          },
        };
      });
    }
  }

  function handlePointerDown(e: React.PointerEvent<HTMLCanvasElement>) {
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic events in unit tests
    }

    // Track active pointers for smooth 2-finger pinch-to-zoom & 2-finger pan
    activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    // Two or more fingers ALWAYS mean zoom/pan — immediately cancel any accidental 1-finger stroke!
    if (activePointersRef.current.size >= 2) {
      cancelActiveSinglePointerInteraction();
      isPinchingRef.current = true;
      suppressDrawUntilAllUpRef.current = true;
      return;
    }

    // While finishing a pinch gesture (1 finger still lifting), do NOT draw a stray mark
    if (suppressDrawUntilAllUpRef.current) {
      return;
    }

    // Middle-mouse drag or Alt+drag pans smoothly on desktop when zoomed in
    if (isViewportZoomed(viewportRef.current) && (e.button === 1 || e.altKey)) {
      interactionRef.current = {
        mode: 'pan',
        lastClientX: e.clientX,
        lastClientY: e.clientY,
      };
      return;
    }

    if (!canEdit) return;
    const { nx, ny, pressure } = getNormalizedPointer(e);

    // While live Instagram-style text editing is open, dragging on the photo directly
    // repositions the live text preview without drawing stray strokes.
    if (showTextModal && liveTextDraft) {
      interactionRef.current = {
        mode: 'drag_live_text',
        startNx: nx,
        startNy: ny,
        origX: liveTextDraft.x ?? 0.5,
        origY: liveTextDraft.y ?? 0.45,
      };
      return;
    }

    if (tool === 'draw' || tool === 'shape' || tool === 'eraser') {
      setActivePanel(null);
    }

    if (tool === 'draw') {
      const stroke: StrokeObject = {
        id: makeId(),
        type: 'stroke',
        authorId: userId,
        brush,
        color,
        size: brushSize,
        opacity: brushOpacity,
        points: [{ x: nx, y: ny, pressure }],
        x: 0,
        y: 0,
        scale: 1,
        rotation: 0,
        deleted: false,
      };
      interactionRef.current = { mode: 'draw', stroke };
      setPreviewObj(stroke);
      realtimeClient.sendLiveStroke(delaId, stroke);
      return;
    }

    if (tool === 'shape') {
      const resolvedFill =
        shapeFill === 'none'
          ? null
          : shapeFill === 'solid'
            ? color
            : `${color}33`;
      const shape: ShapeObject = {
        id: makeId(),
        type: 'shape',
        authorId: userId,
        shapeKind,
        color,
        fillColor: shapeKind === 'line' || shapeKind === 'arrow' ? null : resolvedFill,
        strokeWidth: Math.max(0.006, brushSize * 0.65),
        x: nx,
        y: ny,
        width: 0.001,
        height: 0.001,
        rotation: 0,
        deleted: false,
      };
      interactionRef.current = { mode: 'shape', shape, startX: nx, startY: ny };
      setPreviewObj(shape);
      return;
    }

    if (tool === 'eraser') {
      const erasedIds = new Set<string>();
      const hit = hitTestTopmostObject(canvasState, nx, ny, aspectNumber, 0.03);
      if (hit) {
        erasedIds.add(hit.id);
        deleteObjectById(hit.id);
      }
      interactionRef.current = { mode: 'erase', erasedIds };
      return;
    }

    if (tool === 'select') {
      if (selectedId) {
        const current = canvasState.objects[selectedId];
        if (current && !current.deleted) {
          const bounds = getObjectBounds(current, aspectNumber);
          const handles = getHandlePositions(bounds, aspectNumber);
          const distResize = Math.hypot(nx - handles.resize.x, ny - handles.resize.y);
          const distRotate = Math.hypot(nx - handles.rotate.x, ny - handles.rotate.y);

          if (distResize <= 0.045) {
            const startDist = Math.max(
              0.02,
              Math.hypot(nx - bounds.cx, (ny - bounds.cy) / aspectNumber),
            );
            const boxKind: 'none' | 'shape' | 'centered_box' =
              current.type === 'shape'
                ? 'shape'
                : current.type === 'sticky_note' || current.type === 'image'
                  ? 'centered_box'
                  : 'none';
            interactionRef.current = {
              mode: 'resize',
              objectId: current.id,
              cx: bounds.cx,
              cy: bounds.cy,
              startDist,
              origX: current.x,
              origY: current.y,
              origScale:
                current.type === 'shape' ||
                current.type === 'sticky_note' ||
                current.type === 'image'
                  ? 1
                  : current.scale,
              origWidth:
                current.type === 'shape' ||
                current.type === 'sticky_note' ||
                current.type === 'image'
                  ? current.width
                  : 0,
              origHeight:
                current.type === 'shape' ||
                current.type === 'sticky_note' ||
                current.type === 'image'
                  ? current.height
                  : 0,
              boxKind,
              lastPatch: null,
            };
            return;
          }

          if (distRotate <= 0.045) {
            const startAngle =
              (Math.atan2((ny - bounds.cy) / aspectNumber, nx - bounds.cx) * 180) /
              Math.PI;
            interactionRef.current = {
              mode: 'rotate',
              objectId: current.id,
              cx: bounds.cx,
              cy: bounds.cy,
              startAngle,
              origRotation: current.rotation,
              lastRotation: current.rotation,
            };
            return;
          }
        }
      }

      const hit = hitTestTopmostObject(canvasState, nx, ny, aspectNumber, 0.025);
      if (hit) {
        setSelectedId(hit.id);
        interactionRef.current = {
          mode: 'move',
          objectId: hit.id,
          startNx: nx,
          startNy: ny,
          origX: hit.x,
          origY: hit.y,
          lastDx: 0,
          lastDy: 0,
        };
      } else {
        setSelectedId(null);
        interactionRef.current = null;
      }
    }
  }

  function handlePointerMove(e: React.PointerEvent<HTMLCanvasElement>) {
    // 1. Two-finger pinch-to-zoom & simultaneous pan
    if (activePointersRef.current.has(e.pointerId)) {
      if (isPinchingRef.current && activePointersRef.current.size >= 2) {
        const entries = Array.from(activePointersRef.current.entries());
        const [idA, prevA] = entries[0]!;
        const [idB, prevB] = entries[1]!;
        const nextPoint: ScreenPoint = { x: e.clientX, y: e.clientY };
        activePointersRef.current.set(e.pointerId, nextPoint);
        const nextA = e.pointerId === idA ? nextPoint : prevA;
        const nextB = e.pointerId === idB ? nextPoint : prevB;
        const nextVp = applyPinchPan(
          viewportRef.current,
          prevA,
          prevB,
          nextA,
          nextB,
          getAnchorRect(),
        );
        updateViewport(nextVp);
        return;
      }
      activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }

    if (suppressDrawUntilAllUpRef.current) return;

    const active = interactionRef.current;
    if (active?.mode === 'pan') {
      const dx = e.clientX - active.lastClientX;
      const dy = e.clientY - active.lastClientY;
      active.lastClientX = e.clientX;
      active.lastClientY = e.clientY;
      const rect = getAnchorRect();
      updateViewport(applyPanDelta(viewportRef.current, dx, dy, rect.width, rect.height));
      return;
    }

    const { nx, ny, pressure } = getNormalizedPointer(e);

    // Throttled live cursor presence broadcast
    const now = Date.now();
    if (now - lastCursorSentRef.current > 55) {
      lastCursorSentRef.current = now;
      realtimeClient.sendCursor(delaId, nx, ny, tool);
    }

    if (!active || !canEdit) return;

    if (active.mode === 'drag_live_text') {
      const nextX = Math.max(0.06, Math.min(0.94, active.origX + (nx - active.startNx)));
      const nextY = Math.max(0.06, Math.min(0.94, active.origY + (ny - active.startNy)));
      setLiveTextDraft((prev) => (prev ? { ...prev, x: nextX, y: nextY } : prev));
      return;
    }

    if (active.mode === 'draw') {
      const pts = active.stroke.points;
      const last = pts[pts.length - 1]!;
      // Scale point sampling threshold inversely with zoom so precision details draw smoothly!
      const minStep = 0.0025 / Math.max(1, viewportRef.current.zoom);
      if (Math.hypot(nx - last.x, ny - last.y) < minStep) return;
      // Keep stroke point count safely below the 10,000-point schema limit
      if (pts.length >= 9500) return;
      const nextStroke: StrokeObject = {
        ...active.stroke,
        points: [...pts, { x: nx, y: ny, pressure }],
      };
      active.stroke = nextStroke;
      setPreviewObj(nextStroke);

      if (now - lastStrokeSentRef.current > 45) {
        lastStrokeSentRef.current = now;
        realtimeClient.sendLiveStroke(delaId, nextStroke);
      }
      return;
    }

    if (active.mode === 'shape') {
      const nextShape: ShapeObject = {
        ...active.shape,
        width: Math.max(-1.5, Math.min(1.5, nx - active.startX)),
        height: Math.max(-1.5, Math.min(1.5, ny - active.startY)),
      };
      active.shape = nextShape;
      setPreviewObj(nextShape);
      return;
    }

    if (active.mode === 'erase') {
      const hit = hitTestTopmostObject(canvasState, nx, ny, aspectNumber, 0.03);
      if (hit && !active.erasedIds.has(hit.id)) {
        active.erasedIds.add(hit.id);
        deleteObjectById(hit.id);
      }
      return;
    }

    if (active.mode === 'move') {
      const dx = nx - active.startNx;
      const dy = ny - active.startNy;
      active.lastDx = dx;
      active.lastDy = dy;
      setCanvasState((prev) => {
        const obj = prev.objects[active.objectId];
        if (!obj) return prev;
        return {
          ...prev,
          objects: {
            ...prev.objects,
            [active.objectId]: {
              ...obj,
              x: active.origX + dx,
              y: active.origY + dy,
            },
          },
        };
      });
      return;
    }

    if (active.mode === 'resize') {
      const curDist = Math.max(
        0.015,
        Math.hypot(nx - active.cx, (ny - active.cy) / aspectNumber),
      );
      const factor = Math.max(0.25, Math.min(5, curDist / active.startDist));

      let patch: Partial<CanvasObject>;
      if (active.boxKind === 'shape') {
        // FE-13: Keep shape center fixed during resize and clamp within schema [-2, 2] bounds
        const rawW = active.origWidth * factor;
        const rawH = active.origHeight * factor;
        const clampedW = Number(Math.max(-1.8, Math.min(1.8, rawW)).toFixed(4));
        const clampedH = Number(Math.max(-1.8, Math.min(1.8, rawH)).toFixed(4));
        const nextX = Number(
          Math.max(-1.5, Math.min(1.5, active.cx - clampedW / 2)).toFixed(4),
        );
        const nextY = Number(
          Math.max(-1.5, Math.min(1.5, active.cy - clampedH / 2)).toFixed(4),
        );
        patch = {
          x: nextX,
          y: nextY,
          width: clampedW,
          height: clampedH,
        };
      } else if (active.boxKind === 'centered_box') {
        const nextW = Number(
          Math.max(0.1, Math.min(1.1, active.origWidth * factor)).toFixed(4),
        );
        const nextH = Number(
          Math.max(0.08, Math.min(1.1, active.origHeight * factor)).toFixed(4),
        );
        patch = {
          x: Number((active.cx - nextW / 2).toFixed(4)),
          y: Number((active.cy - nextH / 2).toFixed(4)),
          width: nextW,
          height: nextH,
        };
      } else {
        patch = {
          scale: Number(
            Math.max(0.25, Math.min(6, active.origScale * factor)).toFixed(3),
          ),
        };
      }
      active.lastPatch = patch;

      setCanvasState((prev) => {
        const obj = prev.objects[active.objectId];
        if (!obj) return prev;
        return {
          ...prev,
          objects: {
            ...prev.objects,
            [active.objectId]: { ...obj, ...patch } as CanvasObject,
          },
        };
      });
      return;
    }

    if (active.mode === 'rotate') {
      const angle =
        (Math.atan2((ny - active.cy) / aspectNumber, nx - active.cx) * 180) /
        Math.PI;
      const nextRotation = Math.round(
        active.origRotation + (angle - active.startAngle),
      );
      const clamped = (((nextRotation + 180) % 360) + 360) % 360 - 180;
      active.lastRotation = clamped;

      setCanvasState((prev) => {
        const obj = prev.objects[active.objectId];
        if (!obj) return prev;
        return {
          ...prev,
          objects: {
            ...prev.objects,
            [active.objectId]: { ...obj, rotation: clamped },
          },
        };
      });
    }
  }

  function handlePointerUp(e?: React.PointerEvent<HTMLCanvasElement>) {
    if (e) {
      activePointersRef.current.delete(e.pointerId);
    } else {
      activePointersRef.current.clear();
    }

    if (isPinchingRef.current) {
      if (activePointersRef.current.size < 2) {
        isPinchingRef.current = false;
      }
      if (activePointersRef.current.size === 0) {
        suppressDrawUntilAllUpRef.current = false;
      }
      return;
    }

    if (suppressDrawUntilAllUpRef.current) {
      if (activePointersRef.current.size === 0) {
        suppressDrawUntilAllUpRef.current = false;
      }
      return;
    }

    const active = interactionRef.current;
    interactionRef.current = null;
    if (!active || active.mode === 'pan' || active.mode === 'drag_live_text') return;

    if (active.mode === 'draw') {
      setPreviewObj(null);
      realtimeClient.sendLiveStroke(delaId, null);
      const stroke = active.stroke;
      const op: CanvasOp = {
        opId: makeId(),
        delaId,
        actorId: userId,
        clientOpId: makeId(),
        opType: 'add_object',
        targetObjectId: stroke.id,
        payload: { object: stroke },
        createdAt: new Date().toISOString(),
      };
      setHistory((h) => pushUndoAction(h, { kind: 'add_object', objectId: stroke.id }));
      void commitOps([op]);
      return;
    }

    if (active.mode === 'shape') {
      setPreviewObj(null);
      const shape = active.shape;
      if (Math.hypot(shape.width, shape.height) < 0.012) return;
      const op: CanvasOp = {
        opId: makeId(),
        delaId,
        actorId: userId,
        clientOpId: makeId(),
        opType: 'add_object',
        targetObjectId: shape.id,
        payload: { object: shape },
        createdAt: new Date().toISOString(),
      };
      setHistory((h) => pushUndoAction(h, { kind: 'add_object', objectId: shape.id }));
      void commitOps([op]);
      return;
    }

    if (active.mode === 'move') {
      if (Math.hypot(active.lastDx, active.lastDy) < 0.002) return;
      const nextPatch = {
        x: Number(Math.max(-1.5, Math.min(1.5, active.origX + active.lastDx)).toFixed(4)),
        y: Number(Math.max(-1.5, Math.min(1.5, active.origY + active.lastDy)).toFixed(4)),
      };
      const prevPatch = { x: active.origX, y: active.origY };
      const op: CanvasOp = {
        opId: makeId(),
        delaId,
        actorId: userId,
        clientOpId: makeId(),
        opType: 'update_object',
        targetObjectId: active.objectId,
        payload: { patch: nextPatch },
        createdAt: new Date().toISOString(),
      };
      setHistory((h) =>
        pushUndoAction(h, {
          kind: 'update_object',
          objectId: active.objectId,
          prevPatch,
          nextPatch,
        }),
      );
      void commitOps([op]);
      return;
    }

    if (active.mode === 'resize' && active.lastPatch) {
      const prevPatch: Partial<CanvasObject> =
        active.boxKind === 'shape'
          ? {
              x: active.origX,
              y: active.origY,
              width: active.origWidth,
              height: active.origHeight,
            }
          : active.boxKind === 'centered_box'
            ? {
                x: active.origX,
                y: active.origY,
                width: active.origWidth,
                height: active.origHeight,
              }
            : { scale: active.origScale };
      const op: CanvasOp = {
        opId: makeId(),
        delaId,
        actorId: userId,
        clientOpId: makeId(),
        opType: 'update_object',
        targetObjectId: active.objectId,
        payload: { patch: active.lastPatch },
        createdAt: new Date().toISOString(),
      };
      setHistory((h) =>
        pushUndoAction(h, {
          kind: 'update_object',
          objectId: active.objectId,
          prevPatch,
          nextPatch: active.lastPatch!,
        }),
      );
      void commitOps([op]);
      return;
    }

    if (active.mode === 'rotate') {
      if (active.lastRotation === active.origRotation) return;
      const op: CanvasOp = {
        opId: makeId(),
        delaId,
        actorId: userId,
        clientOpId: makeId(),
        opType: 'update_object',
        targetObjectId: active.objectId,
        payload: { patch: { rotation: active.lastRotation } },
        createdAt: new Date().toISOString(),
      };
      setHistory((h) =>
        pushUndoAction(h, {
          kind: 'update_object',
          objectId: active.objectId,
          prevPatch: { rotation: active.origRotation },
          nextPatch: { rotation: active.lastRotation },
        }),
      );
      void commitOps([op]);
    }
  }

  function handleCanvasDoubleClick(e: React.MouseEvent<HTMLCanvasElement>) {
    const { nx, ny } = screenToNormalized(
      e.clientX,
      e.clientY,
      getAnchorRect(),
      viewportRef.current,
    );
    if (canEdit) {
      const hit = hitTestTopmostObject(canvasState, nx, ny, aspectNumber, 0.03);
      if (hit && hit.type === 'text') {
        setSelectedId(hit.id);
        openTextEditor(hit);
        return;
      }
      if (hit && hit.type === 'sticky_note') {
        setSelectedId(hit.id);
        setEditingStickyId(hit.id);
        setShowStickyModal(true);
        return;
      }
    }
    if (isViewportZoomed(viewportRef.current)) {
      resetViewport();
    }
  }

  function handleConfirmStickyNote(draft: StickyCanvasDraft) {
    if (!canEdit) return;
    if (editingStickyId) {
      const existing = canvasState.objects[editingStickyId];
      if (existing && existing.type === 'sticky_note') {
        const prevPatch: Partial<StickyCanvasObject> = {
          title: existing.title,
          content: existing.content,
          colorTheme: existing.colorTheme,
          backgroundColor: existing.backgroundColor,
          textColor: existing.textColor,
          fontFamily: existing.fontFamily,
          fontSize: existing.fontSize,
          align: existing.align,
          doodleStrokes: existing.doodleStrokes,
          imageAssetId: existing.imageAssetId,
          pinned: existing.pinned,
        };
        const op: CanvasOp = {
          opId: makeId(),
          delaId,
          actorId: userId,
          clientOpId: makeId(),
          opType: 'update_object',
          targetObjectId: existing.id,
          payload: { patch: draft },
          createdAt: new Date().toISOString(),
        };
        setHistory((h) =>
          pushUndoAction(h, {
            kind: 'update_object',
            objectId: existing.id,
            prevPatch,
            nextPatch: draft,
          }),
        );
        void commitOps([op]);
      }
      setEditingStickyId(null);
      setShowStickyModal(false);
      return;
    }

    const existingStickies = getVisibleCanvasObjects(canvasState).filter(
      (o) => o.type === 'sticky_note',
    ).length;
    const offset = (existingStickies % 4) * 0.055;
    const defaultWidth = 0.42;
    const defaultHeight = dela?.aspectRatio === '9:16' ? 0.24 : 0.34;
    const defaultRotation = [-3, 2, -2, 3][existingStickies % 4] ?? 0;

    const obj: StickyCanvasObject = {
      id: makeId(),
      type: 'sticky_note',
      authorId: userId,
      title: draft.title,
      content: draft.content,
      colorTheme: draft.colorTheme,
      backgroundColor: draft.backgroundColor,
      textColor: draft.textColor,
      fontFamily: draft.fontFamily,
      fontSize: draft.fontSize,
      align: draft.align,
      doodleStrokes: draft.doodleStrokes,
      imageAssetId: draft.imageAssetId,
      x: Number(Math.min(0.55, 0.14 + offset).toFixed(4)),
      y: Number(Math.min(0.58, 0.26 + offset).toFixed(4)),
      width: defaultWidth,
      height: defaultHeight,
      rotation: defaultRotation,
      pinned: draft.pinned,
      deleted: false,
    };

    const op: CanvasOp = {
      opId: makeId(),
      delaId,
      actorId: userId,
      clientOpId: makeId(),
      opType: 'add_object',
      targetObjectId: obj.id,
      payload: { object: obj },
      createdAt: new Date().toISOString(),
    };
    setHistory((h) => pushUndoAction(h, { kind: 'add_object', objectId: obj.id }));
    setTool('select');
    setSelectedId(obj.id);
    setShowStickyModal(false);
    void commitOps([op]);
  }

  function handlePatchSelectedObject(patch: Partial<CanvasObject>) {
    if (!canEdit || !selectedId) return;
    const existing = canvasState.objects[selectedId];
    if (!existing || existing.deleted) return;
    const prevPatch: Record<string, unknown> = {};
    for (const key of Object.keys(patch)) {
      // FE-05: Serialize absent nullable fields (e.g. `filter`) as `null` instead of `undefined`
      // so JSON.stringify preserves the key when sending Undo ops back to the server.
      const prevVal = (existing as unknown as Record<string, unknown>)[key];
      prevPatch[key] = prevVal === undefined ? null : prevVal;
    }
    const op: CanvasOp = {
      opId: makeId(),
      delaId,
      actorId: userId,
      clientOpId: makeId(),
      opType: 'update_object',
      targetObjectId: existing.id,
      payload: { patch },
      createdAt: new Date().toISOString(),
    };
    setHistory((h) =>
      pushUndoAction(h, {
        kind: 'update_object',
        objectId: existing.id,
        prevPatch: prevPatch as Partial<CanvasObject>,
        nextPatch: patch,
      }),
    );
    void commitOps([op]);
  }

  function handleDuplicateSelectedObject() {
    if (!canEdit || !selectedId) return;
    const existing = canvasState.objects[selectedId];
    if (!existing || existing.deleted) return;
    if (existing.type !== 'sticky_note' && existing.type !== 'image') return;
    const clone: CanvasObject = {
      ...existing,
      id: makeId(),
      authorId: userId,
      x: Number(Math.min(0.75, existing.x + 0.05).toFixed(4)),
      y: Number(Math.min(0.75, existing.y + 0.05).toFixed(4)),
    };
    const op: CanvasOp = {
      opId: makeId(),
      delaId,
      actorId: userId,
      clientOpId: makeId(),
      opType: 'add_object',
      targetObjectId: clone.id,
      payload: { object: clone },
      createdAt: new Date().toISOString(),
    };
    setHistory((h) => pushUndoAction(h, { kind: 'add_object', objectId: clone.id }));
    setSelectedId(clone.id);
    void commitOps([op]);
  }

  async function handleImageObjectUpload(e: React.ChangeEvent<HTMLInputElement>) {
    if (!canEdit) return;
    const file = e.target.files?.[0];
    if (!file) return;
    setBanner(null);
    try {
      const asset = await api.uploadAsset(file, 'sticker');
      const imgRatio =
        asset.width && asset.height && asset.height > 0
          ? asset.width / asset.height
          : 1;
      const widthNorm = 0.42;
      const heightNorm = Math.max(
        0.14,
        Math.min(0.55, (widthNorm * aspectNumber) / imgRatio),
      );
      const existingCount = getVisibleCanvasObjects(canvasState).filter(
        (o) => o.type === 'image',
      ).length;
      const offset = (existingCount % 4) * 0.04;

      const obj: ImageCanvasObject = {
        id: makeId(),
        type: 'image',
        authorId: userId,
        assetId: asset.id,
        fit: 'cover',
        borderRadius: 0.07,
        opacity: 1,
        x: Number(Math.min(0.55, 0.24 + offset).toFixed(4)),
        y: Number(Math.min(0.55, 0.28 + offset).toFixed(4)),
        width: Number(widthNorm.toFixed(4)),
        height: Number(heightNorm.toFixed(4)),
        rotation: 0,
        deleted: false,
      };
      const op: CanvasOp = {
        opId: makeId(),
        delaId,
        actorId: userId,
        clientOpId: makeId(),
        opType: 'add_object',
        targetObjectId: obj.id,
        payload: { object: obj },
        createdAt: new Date().toISOString(),
      };
      setHistory((h) => pushUndoAction(h, { kind: 'add_object', objectId: obj.id }));
      setTool('select');
      setSelectedId(obj.id);
      await commitOps([op]);
    } catch (err) {
      setBanner(err instanceof Error ? err.message : 'Image object upload failed');
    } finally {
      if (imageObjectInputRef.current) imageObjectInputRef.current.value = '';
    }
  }

  function commitTextDraftToCanvas(draft: TextDraft): {
    nextState: CanvasState;
    commitPromise: Promise<void>;
  } | null {
    if (!canEdit) return null;
    const trimmed = draft.content.trim();
    if (!trimmed) return null;
    const normalizedDraft: TextDraft = { ...draft, content: trimmed };

    if (editingTextId) {
      const existing = canvasState.objects[editingTextId];
      if (existing && existing.type === 'text') {
        const nextPatch: Partial<TextObject> = {
          content: normalizedDraft.content,
          color: normalizedDraft.color,
          backgroundColor: normalizedDraft.backgroundColor,
          fontFamily: normalizedDraft.fontFamily,
          fontSize: normalizedDraft.fontSize,
          align: normalizedDraft.align,
          x: normalizedDraft.x ?? existing.x,
          y: normalizedDraft.y ?? existing.y,
        };
        const prevPatch: Partial<TextObject> = {
          content: existing.content,
          color: existing.color,
          backgroundColor: existing.backgroundColor,
          fontFamily: existing.fontFamily,
          fontSize: existing.fontSize,
          align: existing.align,
          x: existing.x,
          y: existing.y,
        };
        const op: CanvasOp = {
          opId: makeId(),
          delaId,
          actorId: userId,
          clientOpId: makeId(),
          opType: 'update_object',
          targetObjectId: existing.id,
          payload: { patch: nextPatch },
          createdAt: new Date().toISOString(),
        };
        setHistory((h) =>
          pushUndoAction(h, {
            kind: 'update_object',
            objectId: existing.id,
            prevPatch,
            nextPatch,
          }),
        );
        closeTextEditor();
        const nextState = applyCanvasOp(canvasState, op);
        return { nextState, commitPromise: commitOps([op]) };
      }
      closeTextEditor();
      return null;
    }

    const obj: TextObject = {
      id: makeId(),
      type: 'text',
      authorId: userId,
      content: normalizedDraft.content,
      color: normalizedDraft.color,
      backgroundColor: normalizedDraft.backgroundColor,
      fontFamily: normalizedDraft.fontFamily,
      fontSize: normalizedDraft.fontSize,
      align: normalizedDraft.align,
      x: normalizedDraft.x ?? 0.5,
      y: normalizedDraft.y ?? 0.45,
      scale: 1,
      rotation: 0,
      deleted: false,
    };
    const op: CanvasOp = {
      opId: makeId(),
      delaId,
      actorId: userId,
      clientOpId: makeId(),
      opType: 'add_object',
      targetObjectId: obj.id,
      payload: { object: obj },
      createdAt: new Date().toISOString(),
    };
    setHistory((h) => pushUndoAction(h, { kind: 'add_object', objectId: obj.id }));
    setTool('select');
    setSelectedId(obj.id);
    closeTextEditor();
    const nextState = applyCanvasOp(canvasState, op);
    return { nextState, commitPromise: commitOps([op]) };
  }

  function handleConfirmText(draft: TextDraft) {
    commitTextDraftToCanvas(draft);
  }

  function placeEmojiOrSticker(kind: 'emoji' | 'sticker', value: string) {
    if (!canEdit) return;
    const trimmed = value.trim();
    if (!trimmed) return;
    const count = getVisibleCanvasObjects(canvasState).length;
    const jitter = ((count % 5) - 2) * 0.035;
    const obj: CanvasObject = {
      id: makeId(),
      type: kind,
      authorId: userId,
      value: trimmed,
      x: 0.5 + jitter,
      y: 0.5 + jitter,
      scale: 1,
      rotation: 0,
      deleted: false,
    };
    const op: CanvasOp = {
      opId: makeId(),
      delaId,
      actorId: userId,
      clientOpId: makeId(),
      opType: 'add_object',
      targetObjectId: obj.id,
      payload: { object: obj },
      createdAt: new Date().toISOString(),
    };
    setHistory((h) => pushUndoAction(h, { kind: 'add_object', objectId: obj.id }));
    setTool('select');
    setSelectedId(obj.id);
    void commitOps([op]);
  }

  async function uploadFileAsBackground(file: File) {
    if (!canEditWall) return;
    setBanner(null);

    try {
      const asset = await api.uploadAsset(file, 'wallpaper');
      const prevBgId = canvasState.backgroundAssetId;
      const prevCrop = canvasState.backgroundCrop;
      const prevBgColor = canvasState.backgroundColor ?? null;
      const prevFilter = canvasState.backgroundFilter ?? null;
      const visibleIds = getVisibleCanvasObjects(canvasState).map((o) => o.id);
      const now = new Date().toISOString();

      // DEL 6.3: Every new photo starts a 100% clean editing document —
      // zero leftover drawings, text, stickers, shapes, sticky notes, filters, or crops!
      const ops: CanvasOp[] = [
        ...visibleIds.map(
          (id): CanvasOp => ({
            opId: makeId(),
            delaId,
            actorId: userId,
            clientOpId: makeId(),
            opType: 'delete_object',
            targetObjectId: id,
            payload: {},
            createdAt: now,
          }),
        ),
        {
          opId: makeId(),
          delaId,
          actorId: userId,
          clientOpId: makeId(),
          opType: 'set_background',
          targetObjectId: null,
          payload: {
            backgroundAssetId: asset.id,
            backgroundCrop: null,
            backgroundColor: null,
            backgroundFilter: null,
          },
          createdAt: now,
        },
      ];

      setHistory((h) =>
        pushUndoAction(h, {
          kind: 'replace_with_fresh_photo',
          clearedObjectIds: visibleIds,
          prevBackgroundAssetId: prevBgId,
          prevBackgroundCrop: prevCrop,
          prevBackgroundFilter: prevFilter,
          prevBackgroundColor: prevBgColor,
          nextBackgroundAssetId: asset.id,
        }),
      );
      setSelectedId(null);
      setPreviewObj(null);
      setActivePanel(null);
      resetViewport();
      await commitOps(ops);
    } catch (err) {
      setBanner(err instanceof Error ? err.message : 'Photo upload failed');
    }
  }

  async function handlePhotoUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      await uploadFileAsBackground(file);
    } finally {
      if (photoInputRef.current) photoInputRef.current.value = '';
    }
  }

  function handleLoadFriendSharedWallpaper() {
    const sharedAssetId = friendWallpaper?.sharedWallpaper?.assetId;
    if (!canEditWall || !friendWallpaper?.sharingEnabled || !sharedAssetId) return;
    const prevBgId = canvasState.backgroundAssetId;
    const prevCrop = canvasState.backgroundCrop;
    const prevBgColor = canvasState.backgroundColor ?? null;
    const prevFilter = canvasState.backgroundFilter ?? null;
    // FE-04: Clear leftover edits from the previous photo with a single undoable replace action
    const clearedIds = getVisibleCanvasObjects(canvasState).map((o) => o.id);
    const now = new Date().toISOString();
    const ops: CanvasOp[] = clearedIds.map((objId) => ({
      opId: makeId(),
      delaId,
      actorId: userId,
      clientOpId: makeId(),
      opType: 'delete_object',
      targetObjectId: objId,
      payload: {},
      createdAt: now,
    }));
    ops.push({
      opId: makeId(),
      delaId,
      actorId: userId,
      clientOpId: makeId(),
      opType: 'set_background',
      targetObjectId: null,
      payload: {
        backgroundAssetId: sharedAssetId,
        backgroundCrop: null,
        backgroundColor: null,
        backgroundFilter: null,
      },
      createdAt: now,
    });
    setHistory((h) =>
      pushUndoAction(
        h,
        clearedIds.length > 0
          ? {
              kind: 'replace_with_fresh_photo',
              clearedObjectIds: clearedIds,
              prevBackgroundAssetId: prevBgId,
              prevBackgroundCrop: prevCrop,
              prevBackgroundColor: prevBgColor,
              prevBackgroundFilter: prevFilter,
              nextBackgroundAssetId: sharedAssetId,
            }
          : {
              kind: 'set_background',
              prevBackgroundAssetId: prevBgId,
              prevBackgroundCrop: prevCrop,
              prevBackgroundColor: prevBgColor,
              prevBackgroundFilter: prevFilter,
              nextBackgroundAssetId: sharedAssetId,
              nextBackgroundCrop: null,
              nextBackgroundColor: null,
              nextBackgroundFilter: null,
            },
      ),
    );
    setSelectedId(null);
    setPreviewObj(null);
    void commitOps(ops);
  }

  function handleApplyCrop(crop: BackgroundCrop | null) {
    if (!canEditWall) return;
    const prevBgId = canvasState.backgroundAssetId;
    const prevCrop = canvasState.backgroundCrop;
    const prevFilter = canvasState.backgroundFilter ?? null;
    const op: CanvasOp = {
      opId: makeId(),
      delaId,
      actorId: userId,
      clientOpId: makeId(),
      opType: 'set_background',
      targetObjectId: null,
      payload: {
        backgroundAssetId: prevBgId,
        backgroundCrop: crop,
        backgroundFilter: prevFilter,
      },
      createdAt: new Date().toISOString(),
    };
    setHistory((h) =>
      pushUndoAction(h, {
        kind: 'set_background',
        prevBackgroundAssetId: prevBgId,
        prevBackgroundCrop: prevCrop,
        prevBackgroundFilter: prevFilter,
        nextBackgroundAssetId: prevBgId,
        nextBackgroundCrop: crop,
        nextBackgroundFilter: prevFilter,
      }),
    );
    setShowCropModal(false);
    void commitOps([op]);
  }

  function handleQuickRotate90() {
    if (!canEditWall || !canvasState.backgroundAssetId) return;
    const cur = canvasState.backgroundCrop ?? {
      x: 0,
      y: 0,
      width: 1,
      height: 1,
      rotation: 0,
    };
    handleApplyCrop({
      ...cur,
      rotation: (cur.rotation + 90) % 360,
    });
  }

  function handleToggleMirror() {
    if (!canEditWall || !canvasState.backgroundAssetId) return;
    const cur = canvasState.backgroundCrop ?? {
      x: 0,
      y: 0,
      width: 1,
      height: 1,
      rotation: 0,
    };
    const nextFlip = !cur.flipX;
    if (nextFlip) {
      handleApplyCrop({ ...cur, flipX: true });
    } else {
      const { flipX: _removed, ...rest } = cur;
      const isIdentity =
        rest.x === 0 &&
        rest.y === 0 &&
        rest.width === 1 &&
        rest.height === 1 &&
        rest.rotation === 0;
      handleApplyCrop(isIdentity ? null : rest);
    }
  }

  function handleApplyBackgroundFilter(nextFilter: ImageFilterSettings | null) {
    if (!canEditWall || !canvasState.backgroundAssetId) return;
    const normalized =
      nextFilter && !isDefaultImageFilter(nextFilter) ? nextFilter : null;
    const prevBgId = canvasState.backgroundAssetId;
    const prevCrop = canvasState.backgroundCrop;
    const prevFilter = canvasState.backgroundFilter ?? null;
    const op: CanvasOp = {
      opId: makeId(),
      delaId,
      actorId: userId,
      clientOpId: makeId(),
      opType: 'set_background',
      targetObjectId: null,
      payload: {
        backgroundAssetId: prevBgId,
        backgroundCrop: prevCrop,
        backgroundFilter: normalized,
      },
      createdAt: new Date().toISOString(),
    };
    setHistory((h) =>
      pushUndoAction(h, {
        kind: 'set_background',
        prevBackgroundAssetId: prevBgId,
        prevBackgroundCrop: prevCrop,
        prevBackgroundFilter: prevFilter,
        nextBackgroundAssetId: prevBgId,
        nextBackgroundCrop: prevCrop,
        nextBackgroundFilter: normalized,
      }),
    );
    void commitOps([op]);
  }

  function handleReorderSelectedLayer(direction: 'forward' | 'backward') {
    if (!canEdit || !selectedId) return;
    const visible = getVisibleCanvasObjects(canvasState);
    const idx = visible.findIndex((o) => o.id === selectedId);
    if (idx < 0) return;
    const targetIdx = direction === 'forward' ? idx + 1 : idx - 1;
    if (targetIdx < 0 || targetIdx >= visible.length) return;

    const currentObj = visible[idx]!;
    const neighborObj = visible[targetIdx]!;
    // FE-02: Compute effective zIndex from full `objectOrder` (NOT filtered `visible` index),
    // and ensure prevPatch always holds a concrete integer (never `undefined` dropped by JSON)
    // so Forward/Back & Undo stay 100% consistent after erasing/deleting objects!
    const effectiveZ = (obj: CanvasObject): number => {
      if (typeof obj.zIndex === 'number') return obj.zIndex;
      const ord = canvasState.objectOrder.indexOf(obj.id);
      return ord >= 0 ? ord : 0;
    };
    const currentZ = effectiveZ(currentObj);
    const neighborZ = effectiveZ(neighborObj);
    const nextZ =
      direction === 'forward'
        ? Math.max(currentZ + 1, neighborZ + 1)
        : Math.min(currentZ - 1, neighborZ - 1);

    const prevPatch: Partial<CanvasObject> = { zIndex: currentZ };
    const nextPatch: Partial<CanvasObject> = { zIndex: nextZ };
    const now = new Date().toISOString();
    const ops: CanvasOp[] = [];
    // If neighbor has no explicit zIndex yet, anchor it explicitly so its relative order never drifts
    if (typeof neighborObj.zIndex !== 'number') {
      ops.push({
        opId: makeId(),
        delaId,
        actorId: userId,
        clientOpId: makeId(),
        opType: 'update_object',
        targetObjectId: neighborObj.id,
        payload: { patch: { zIndex: neighborZ } },
        createdAt: now,
      });
    }
    ops.push({
      opId: makeId(),
      delaId,
      actorId: userId,
      clientOpId: makeId(),
      opType: 'update_object',
      targetObjectId: currentObj.id,
      payload: { patch: nextPatch },
      createdAt: now,
    });
    setHistory((h) =>
      pushUndoAction(h, {
        kind: 'update_object',
        objectId: currentObj.id,
        prevPatch,
        nextPatch,
      }),
    );
    void commitOps(ops);
  }

  function handleSetBlankBackgroundColor(nextColor: '#000000' | '#ffffff') {
    if (!canEditWall) return;
    const prevBgId = canvasState.backgroundAssetId;
    const prevCrop = canvasState.backgroundCrop;
    const prevBgColor = canvasState.backgroundColor ?? null;
    const prevFilter = canvasState.backgroundFilter ?? null;
    const op: CanvasOp = {
      opId: makeId(),
      delaId,
      actorId: userId,
      clientOpId: makeId(),
      opType: 'set_background',
      targetObjectId: null,
      payload: {
        backgroundAssetId: null,
        backgroundCrop: null,
        backgroundColor: nextColor,
        backgroundFilter: null,
      },
      createdAt: new Date().toISOString(),
    };
    setHistory((h) =>
      pushUndoAction(h, {
        kind: 'set_background',
        prevBackgroundAssetId: prevBgId,
        prevBackgroundCrop: prevCrop,
        prevBackgroundColor: prevBgColor,
        prevBackgroundFilter: prevFilter,
        nextBackgroundAssetId: null,
        nextBackgroundCrop: null,
        nextBackgroundColor: nextColor,
        nextBackgroundFilter: null,
      }),
    );
    // Auto-select high-contrast pen color (user can still pick any color manually afterwards)
    setColor(nextColor === '#000000' ? '#ffffff' : '#141517');
    void commitOps([op]);
  }

  function handleToggleMonochromeBackground() {
    if (!canEditWall) return;
    const isCurrentlyBlack =
      !canvasState.backgroundAssetId && canvasState.backgroundColor === '#000000';
    handleSetBlankBackgroundColor(isCurrentlyBlack ? '#ffffff' : '#000000');
  }

  function handleConfirmClearAll() {
    if (!canEdit) return;
    const visibleIds = getVisibleCanvasObjects(canvasState).map((o) => o.id);
    const hadFilter = Boolean(
      canvasState.backgroundFilter && !isDefaultImageFilter(canvasState.backgroundFilter),
    );
    const hadCrop = Boolean(canvasState.backgroundCrop);
    // FE-12: Only emit set_background when collaborator has wallpaper permission (`canEditWall`)
    const resetBackground = canEditWall && (hadFilter || hadCrop);
    if (visibleIds.length === 0 && !resetBackground) {
      setShowClearAllConfirm(false);
      return;
    }

    const now = new Date().toISOString();
    const ops: CanvasOp[] = visibleIds.map((id) => ({
      opId: makeId(),
      delaId,
      actorId: userId,
      clientOpId: makeId(),
      opType: 'delete_object',
      targetObjectId: id,
      payload: {},
      createdAt: now,
    }));

    if (resetBackground) {
      ops.push({
        opId: makeId(),
        delaId,
        actorId: userId,
        clientOpId: makeId(),
        opType: 'set_background',
        targetObjectId: null,
        payload: {
          backgroundAssetId: canvasState.backgroundAssetId,
          backgroundCrop: null,
          backgroundFilter: null,
          backgroundColor: canvasState.backgroundColor ?? null,
        },
        createdAt: now,
      });
    }

    setHistory((h) =>
      pushUndoAction(
        h,
        resetBackground
          ? {
              kind: 'clear_all_edits',
              objectIds: visibleIds,
              backgroundAssetId: canvasState.backgroundAssetId,
              prevBackgroundCrop: canvasState.backgroundCrop,
              prevBackgroundFilter: canvasState.backgroundFilter ?? null,
              prevBackgroundColor: canvasState.backgroundColor ?? null,
            }
          : {
              kind: 'clear_objects',
              objectIds: visibleIds,
            },
      ),
    );
    setSelectedId(null);
    setPreviewObj(null);
    setActivePanel(null);
    setShowClearAllConfirm(false);
    void commitOps(ops);
  }

  async function handleMetadataUpdate(patch: {
    title?: string;
    aspectRatio?: CanvasAspectRatio;
  }) {
    if (!dela || !isOwner) return;
    try {
      const updated = await api.updateDela(dela.id, patch);
      setDela((prev) => (prev ? { ...prev, ...updated } : prev));
    } catch (err) {
      setBanner(err instanceof Error ? err.message : 'Failed to update settings');
    }
  }

  function formatSendDelaStatus(res: SendDelaResult): {
    tone: 'success' | 'info' | 'error';
    text: string;
  } {
    switch (res.status) {
      case 'sent':
      case 'queued_offline':
        // Server accepted & durably stored the delivery (live or offline auto-delivery on reconnect)
        return {
          tone: 'success',
          text: 'Dela sent!',
        };
      case 'paused':
        return {
          tone: 'info',
          text: `${res.recipientDisplayName} has paused updates.`,
        };
      case 'revoked':
        return {
          tone: 'info',
          text: `${res.recipientDisplayName} has revoked wallpaper updates.`,
        };
      case 'no_device':
        return {
          tone: 'error',
          text: `No Dela device signed in for ${res.recipientDisplayName}.`,
        };
    }
  }

  async function flushPendingOpsForDela(targetDelaId: string) {
    const queued = pruneInvalidPendingOps(targetDelaId);
    if (queued.length > 0) {
      for (let i = 0; i < queued.length; i += 50) {
        const chunk = queued.slice(i, i + 50);
        const res = await api.appendOps(targetDelaId, chunk);
        acknowledgePendingOps(
          targetDelaId,
          chunk.map((q) => q.clientOpId),
        );
        lastSeqRef.current = Math.max(lastSeqRef.current, res.currentSeq);
      }
    }
  }

  async function sendDelaToRecipient(targetRecipient: PublicUserProfile) {
    if (!dela || sendingDelaRef.current) return;
    sendingDelaRef.current = true;
    setSendingDela(true);
    setBanner(null);
    setWallNotice(null);
    setSendStatus(null);
    try {
      // Auto-commit any in-progress live text caption so users who tap "Skicka Dela"
      // directly after typing never send a blank/missing caption.
      if (showTextModal && liveTextDraft && liveTextDraft.content.trim().length > 0) {
        const committed = commitTextDraftToCanvas(liveTextDraft);
        if (committed) {
          await committed.commitPromise;
        }
      }
      // Flush any valid locally queued offline drawing ops in chunks <= 50 before sending
      await flushPendingOpsForDela(dela.id);

      const result = await api.sendDela(dela.id, targetRecipient.id);
      setSendStatus(formatSendDelaStatus(result));
      setShowSendToFriendModal(false);
    } catch (err) {
      setSendStatus({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Failed to send Dela',
      });
    } finally {
      sendingDelaRef.current = false;
      setSendingDela(false);
    }
  }

  async function handleSendDela() {
    if (!resolvedRecipient) return;
    await sendDelaToRecipient(resolvedRecipient);
  }

  async function handleApplyAsWallpaper() {
    if (!dela || !isNativeDesktop) return;
    setApplyingWall(true);
    setBanner(null);
    setWallNotice(null);
    setSendStatus(null);
    try {
      let effectiveCanvasState = canvasState;
      if (showTextModal && liveTextDraft && liveTextDraft.content.trim().length > 0) {
        const committed = commitTextDraftToCanvas(liveTextDraft);
        if (committed) {
          effectiveCanvasState = committed.nextState;
          await committed.commitPromise;
        }
      }
      const caps = await getPlatformCapabilities();
      if (caps.os === 'android') {
        // FE-09: Flush unsynced local ops BEFORE fetching server surface for Android wallpaper!
        await flushPendingOpsForDela(dela.id);
        const wallSurface = await api.getDelaSurface(dela.id, 'android_wallpaper');
        const res = await applyAndroidWallpaperSurface({
          delaId: dela.id,
          target: 'both',
          surface: wallSurface,
          isPermanentOriginal: isPersonalDela,
        });
        const widgetSurface = await api
          .getDelaSurface(dela.id, 'android_sticky_widget')
          .catch(() => null);
        if (widgetSurface) {
          await refreshAndroidStickyWidget({
            delaId: dela.id,
            surface: widgetSurface,
          }).catch(() => {});
        }
        setWallNotice(`Updated your wallpaper (${res.method}).`);
        return;
      }

      const cfg = await getNativeConfig();
      const blob = await exportCanvasToPngBlob(
        effectiveCanvasState,
        dela.aspectRatio,
        bgImageEl,
        assetImages,
      );
      const res = await applyDesktopWallpaper({
        pngBlob: blob,
        delaId: dela.id,
        seq: Math.max(effectiveCanvasState.lastSeq, dela.currentSeq),
        monitorId: cfg.monitorId,
        fit: cfg.wallpaperFit,
      });
      setWallNotice(`Updated your desktop wallpaper (${res.method}).`);
    } catch (err) {
      setBanner(err instanceof Error ? err.message : 'Failed to apply wallpaper');
    } finally {
      setApplyingWall(false);
    }
  }

  async function handleExportPng() {
    if (!dela) return;
    setExporting(true);
    setBanner(null);
    setWallNotice(null);
    try {
      let effectiveCanvasState = canvasState;
      if (showTextModal && liveTextDraft && liveTextDraft.content.trim().length > 0) {
        const committed = commitTextDraftToCanvas(liveTextDraft);
        if (committed) {
          effectiveCanvasState = committed.nextState;
          await committed.commitPromise;
        }
      }
      const blob = await exportCanvasToPngBlob(
        effectiveCanvasState,
        dela.aspectRatio,
        bgImageEl,
        assetImages,
      );
      const safeName =
        dela.title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '') || 'dela';
      // FE-01: Use native gallery/Pictures save on Android (MediaStore) and Windows Tauri,
      // falling back to browser download on web, with clear user feedback.
      const saved = await saveImageToGalleryOrPictures({
        blob,
        fileName: `${safeName}.png`,
        os: capabilities?.os,
      });
      const destLabel =
        saved.path ??
        (saved.method === 'android-mediastore'
          ? 'Gallery (Pictures/Dela)'
          : saved.fileName ?? 'Downloads');
      setWallNotice(`Saved HD PNG to ${destLabel}.`);
    } catch (err) {
      setBanner(err instanceof Error ? err.message : 'PNG export failed');
    } finally {
      setExporting(false);
    }
  }

  const selectedObject = useMemo(() => {
    if (!selectedId) return null;
    const obj = canvasState.objects[selectedId];
    return obj && !obj.deleted ? obj : null;
  }, [canvasState, selectedId]);

  const editingStickyDraft: StickyCanvasDraft | undefined = useMemo(() => {
    if (!editingStickyId) return undefined;
    const obj = canvasState.objects[editingStickyId];
    if (!obj || obj.type !== 'sticky_note') return undefined;
    return {
      title: obj.title,
      content: obj.content,
      colorTheme: obj.colorTheme,
      backgroundColor: obj.backgroundColor,
      textColor: obj.textColor,
      fontFamily: obj.fontFamily,
      fontSize: obj.fontSize,
      align: obj.align,
      doodleStrokes: obj.doodleStrokes,
      imageAssetId: obj.imageAssetId,
      pinned: obj.pinned,
    };
  }, [editingStickyId, canvasState]);

  const visibleObjects = useMemo(
    () => getVisibleCanvasObjects(canvasState),
    [canvasState],
  );

  const hasClearableEdits =
    visibleObjects.length > 0 ||
    Boolean(
      canvasState.backgroundFilter && !isDefaultImageFilter(canvasState.backgroundFilter),
    ) ||
    Boolean(canvasState.backgroundCrop);

  function describeLayer(obj: CanvasObject): string {
    switch (obj.type) {
      case 'text': {
        const snippet = obj.content.trim().slice(0, 18);
        return snippet ? `Text · ${snippet}` : 'Text';
      }
      case 'sticky_note': {
        const snippet = (obj.title || obj.content).trim().slice(0, 18);
        return snippet ? `Note · ${snippet}` : 'Sticky Note';
      }
      case 'emoji':
        return `Emoji · ${obj.value}`;
      case 'sticker':
        return 'Sticker';
      case 'shape':
        return `Shape · ${obj.shapeKind}`;
      case 'image':
        return 'Image Overlay';
      case 'stroke':
        return `Stroke · ${obj.brush}`;
    }
  }

  function togglePanel(panel: StudioPanel, nextTool?: StudioTool) {
    if (nextTool) setTool(nextTool);
    setActivePanel((prev) => (prev === panel ? null : panel));
  }

  if (loading || !dela) {
    return (
      <div className="dela-card canvas-stage-placeholder">
        <p style={{ margin: 0 }}>Loading creative studio…</p>
      </div>
    );
  }

  const isBlackCanvas =
    !canvasState.backgroundAssetId && canvasState.backgroundColor === '#000000';
  const canReloadFriendWall = Boolean(
    resolvedRecipient &&
      !isPersonalDela &&
      canEditWall &&
      friendWallpaper?.sharingEnabled &&
      friendWallpaper.sharedWallpaper?.assetId &&
      canvasState.backgroundAssetId !== friendWallpaper.sharedWallpaper.assetId,
  );

  return (
    <div
      className="studio-root"
      data-keyboard-open={keyboardOpen ? 'true' : 'false'}
      style={
        effectiveHeightPx
          ? { height: `${effectiveHeightPx}px`, maxHeight: `${effectiveHeightPx}px` }
          : undefined
      }
    >
      <input
        ref={photoInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        hidden
        onChange={handlePhotoUpload}
      />
      <input
        ref={imageObjectInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        hidden
        onChange={handleImageObjectUpload}
      />

      {/* Discreet auto-dismissing toast (e.g. "Dela sent!") */}
      {sendStatus && (
        <div
          className={`studio-toast studio-toast--${sendStatus.tone}`}
          role={sendStatus.tone === 'error' ? 'alert' : 'status'}
          aria-live="polite"
        >
          {sendStatus.tone === 'success' && <Check size={14} />}
          <span>{sendStatus.text}</span>
        </div>
      )}

      {/* Minimal Top Studio Bar: Back + Compact Utilities + Always-Visible Skicka Dela CTA */}
      <div className="dela-card studio-topbar">
        <div className="studio-topbar__left">
          <button
            type="button"
            className="studio-icon-btn"
            onClick={onBack}
            aria-label="Back to Delas"
          >
            <ArrowLeft size={17} />
          </button>

          {/* Show editable title ONLY on multi-user group canvases — NEVER show "My Dela" naming editor on personal canvas or clutter a friend's photo */}
          {!isPersonalDela && !resolvedRecipient && (
            <input
              className="studio-title-input"
              aria-label="Dela title"
              value={titleDraft}
              maxLength={64}
              readOnly={!isOwner}
              onChange={(e) => setTitleDraft(e.target.value)}
              onBlur={() => {
                const trimmed = titleDraft.trim();
                if (isOwner && trimmed && trimmed !== dela.title) {
                  void handleMetadataUpdate({ title: trimmed });
                } else {
                  setTitleDraft(dela.title);
                }
              }}
            />
          )}

          {!canEdit && (
            <span className="dela-badge dela-badge--amber">
              <Eye size={12} /> View Only
            </span>
          )}
        </div>

        <div className="studio-topbar__utility">
          {canEditWall && (
            <>
              <button
                type="button"
                className="studio-icon-btn"
                onClick={() => photoInputRef.current?.click()}
                title="Upload photo"
                aria-label="Upload photo"
              >
                <Upload size={16} />
              </button>

              <button
                type="button"
                className="studio-icon-btn"
                onClick={() => {
                  setActivePanel(null);
                  setShowCameraModal(true);
                }}
                title="Camera"
                aria-label="Open Studio camera"
              >
                <Camera size={16} />
              </button>

              {canReloadFriendWall && resolvedRecipient && (
                <button
                  type="button"
                  className="studio-icon-btn"
                  onClick={handleLoadFriendSharedWallpaper}
                  title={`Load ${resolvedRecipient.displayName}'s wallpaper`}
                  aria-label={`Load ${resolvedRecipient.displayName}'s wallpaper`}
                >
                  <ImageIcon size={16} />
                </button>
              )}
            </>
          )}

          <button
            type="button"
            className="studio-icon-btn"
            disabled={exporting}
            onClick={() => void handleExportPng()}
            title="Download PNG"
            aria-label="Download PNG"
          >
            <Download size={16} />
          </button>

          {isOwner && !resolvedRecipient && !isPersonalDela && (
            <button
              type="button"
              className="studio-icon-btn"
              onClick={() => setShowShareModal(true)}
              title="Share"
              aria-label="Share"
            >
              <Share2 size={16} />
            </button>
          )}
        </div>

        {/* Always-Visible Primary Action (never clipped or hidden by scroll/overflow on mobile) */}
        <div className="studio-topbar__cta">
          {resolvedRecipient && !isPersonalDela && canEdit && (
            <button
              type="button"
              className="dela-button dela-button--primary studio-send-btn"
              disabled={sendingDela}
              onClick={() => void handleSendDela()}
              aria-label="Skicka Dela"
              title={`Skicka Dela till ${resolvedRecipient.displayName}`}
            >
              <Send size={14} />
              <span>{sendingDela ? 'Skickar…' : 'Skicka Dela'}</span>
            </button>
          )}

          {isPersonalDela && (
            <div
              role="group"
              aria-label="Wallpaper actions"
              style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
            >
              {isNativeDesktop && (
                <button
                  type="button"
                  className="dela-button dela-button--primary studio-send-btn"
                  disabled={applyingWall || sendingDela}
                  onClick={() => void handleApplyAsWallpaper()}
                  aria-label="Set My Wallpaper"
                  title="Apply to this device's wallpaper"
                >
                  <Monitor size={13} /> {applyingWall ? 'Applying…' : 'Set Wallpaper'}
                </button>
              )}
              {canEdit && (
                <button
                  type="button"
                  className={
                    isNativeDesktop
                      ? 'dela-button dela-button--secondary studio-send-btn'
                      : 'dela-button dela-button--primary studio-send-btn'
                  }
                  disabled={sendingDela || applyingWall}
                  onClick={() => setShowSendToFriendModal(true)}
                  aria-label="Send to Friend"
                  title="Send to a friend"
                >
                  <Send size={13} /> Send
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {wallNotice && (
        <div className="dela-alert dela-alert--success" role="status">
          {wallNotice}
        </div>
      )}

      {banner && (
        <div className="dela-alert dela-alert--error" role="alert">
          {banner}
        </div>
      )}

      {/* Main Workspace: Full-Focus Photo Stage + Compact Floating Submenu + Horizontal Swipeable Bottom Toolbar */}
      <div className="studio-body">
        {/* Full-Focus Centered Canvas Stage with Instagram-style Multitouch Pinch-to-Zoom & 2-Finger Pan */}
        <div ref={stageRef} className="studio-stage">
          <div
            ref={anchorRef}
            className="studio-canvas-anchor"
            style={{ width: stageSize.w, height: stageSize.h }}
          >
            <div
              className="studio-canvas-frame"
              data-zoom={viewport.zoom.toFixed(2)}
              style={{
                transform: `translate3d(${viewport.panX}px, ${viewport.panY}px, 0) scale(${viewport.zoom})`,
                transformOrigin: '0 0',
              }}
            >
              <canvas
                ref={canvasRef}
                aria-label="Interactive Dela drawing canvas"
                data-live-text-content={liveTextPreviewObject?.content ?? ''}
                data-live-text-font={liveTextPreviewObject?.fontFamily ?? ''}
                data-live-text-color={liveTextPreviewObject?.color ?? ''}
                data-live-text-size={
                  liveTextPreviewObject ? liveTextPreviewObject.fontSize.toFixed(3) : ''
                }
                data-live-text-align={liveTextPreviewObject?.align ?? ''}
                data-live-text-pos={
                  liveTextPreviewObject
                    ? `${liveTextPreviewObject.x.toFixed(3)},${liveTextPreviewObject.y.toFixed(3)}`
                    : ''
                }
                style={{
                  cursor: !canEdit
                    ? 'default'
                    : showTextModal
                      ? 'grab'
                      : tool === 'draw' || tool === 'shape'
                        ? 'crosshair'
                        : tool === 'eraser'
                          ? 'cell'
                          : 'default',
                }}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onPointerCancel={handlePointerUp}
                onDoubleClick={handleCanvasDoubleClick}
              />

              {/* Floating Remote Collaborator Cursors */}
              {Object.values(remoteCursors).map((cursor) => (
                <div
                  key={cursor.userId}
                  className="remote-cursor"
                  style={{
                    left: `${cursor.x * 100}%`,
                    top: `${cursor.y * 100}%`,
                  }}
                >
                  <div className="remote-cursor__dot" />
                  <div className="remote-cursor__label">{cursor.displayName}</div>
                </div>
              ))}
            </div>
          </div>

          {/* Discreet Reset Zoom Pill (visible ONLY while zoomed in > 1x) */}
          {isViewportZoomed(viewport) && (
            <button
              type="button"
              className="studio-zoom-reset"
              onClick={resetViewport}
              aria-label="Reset zoom"
              title="Reset zoom and position (1×)"
            >
              <RotateCcw size={13} />
              <span>{viewport.zoom.toFixed(1)}×</span>
            </button>
          )}

          {/* Compact Non-Obstructing Floating Submenu Strip directly above Bottom Toolbar (CLOSED by default) */}
          {canEdit && activePanel && (
            <aside
              className={`studio-subbar${
                activePanel === 'stickers' ? ' studio-subbar--tall' : ''
              }`}
              aria-label="Tool submenu"
            >
              <div className="studio-subbar__head">
                <span className="studio-subbar__title">
                  {activePanel === 'filter'
                    ? 'Filters'
                    : activePanel === 'draw'
                      ? 'Draw'
                      : activePanel === 'text'
                        ? 'Text & Notes'
                        : activePanel === 'shape'
                          ? 'Shapes'
                          : activePanel === 'stickers'
                            ? 'Stickers & Emojis'
                            : activePanel === 'crop'
                              ? 'Crop & Transform'
                              : 'Layers'}
                </span>
                <button
                  type="button"
                  className="studio-subbar__close"
                  onClick={() => setActivePanel(null)}
                  aria-label="Close tool panel"
                >
                  <X size={14} />
                </button>
              </div>

              {activePanel === 'filter' && (
                !canvasState.backgroundAssetId ? (
                  <div className="studio-subbar__row">
                    <span className="studio-subbar__hint">
                      Add a photo to use filters and Fisheye.
                    </span>
                    <button
                      type="button"
                      className="studio-chip"
                      onClick={() => photoInputRef.current?.click()}
                    >
                      <Upload size={12} /> Upload
                    </button>
                    <button
                      type="button"
                      className="studio-chip studio-chip--primary"
                      onClick={() => {
                        setActivePanel(null);
                        setShowCameraModal(true);
                      }}
                    >
                      <Camera size={12} /> Camera
                    </button>
                  </div>
                ) : (
                  (() => {
                    const activeFilter: ImageFilterSettings =
                      canvasState.backgroundFilter ?? DEFAULT_IMAGE_FILTER;
                    const updateFilter = (patch: Partial<ImageFilterSettings>) =>
                      handleApplyBackgroundFilter({ ...activeFilter, ...patch });
                    return (
                      <div className="studio-subbar__stack">
                        <div
                          className="studio-subbar__scroll-row"
                          role="group"
                          aria-label="Filter presets"
                        >
                          {IMAGE_FILTER_PRESETS.map((preset) => (
                            <button
                              key={preset.id}
                              type="button"
                              className="studio-chip"
                              aria-pressed={activeFilter.preset === preset.id}
                              onClick={() => {
                                if (preset.id === 'fisheye') {
                                  const curFish = getEffectiveFisheyeStrength(activeFilter);
                                  updateFilter({
                                    preset: 'fisheye',
                                    fisheye: curFish > 0.01 ? curFish : 0.65,
                                  });
                                } else if (preset.id === 'none') {
                                  updateFilter({ preset: 'none', fisheye: 0 });
                                } else {
                                  updateFilter({ preset: preset.id });
                                }
                              }}
                            >
                              {preset.label}
                            </button>
                          ))}
                          <button
                            type="button"
                            className="studio-chip"
                            disabled={isDefaultImageFilter(activeFilter)}
                            onClick={() => handleApplyBackgroundFilter(null)}
                          >
                            Reset Filter
                          </button>
                        </div>

                        <div className="studio-subbar__slider-strip">
                          <div className="studio-mini-slider">
                            <label htmlFor="bg-filter-fisheye">
                              Fisheye ({Math.round(getEffectiveFisheyeStrength(activeFilter) * 100)}%)
                            </label>
                            <input
                              id="bg-filter-fisheye"
                              type="range"
                              min={0}
                              max={1}
                              step={0.05}
                              value={getEffectiveFisheyeStrength(activeFilter)}
                              onChange={(e) => {
                                const val = Number(e.target.value);
                                updateFilter({
                                  fisheye: val,
                                  preset:
                                    val > 0 && activeFilter.preset === 'none'
                                      ? 'fisheye'
                                      : val === 0 && activeFilter.preset === 'fisheye'
                                        ? 'none'
                                        : activeFilter.preset,
                                });
                              }}
                            />
                          </div>

                          <div className="studio-mini-slider">
                            <label htmlFor="bg-filter-brightness">
                              Brightness {Math.round(activeFilter.brightness * 100)}%
                            </label>
                            <input
                              id="bg-filter-brightness"
                              type="range"
                              min={0.5}
                              max={1.5}
                              step={0.05}
                              value={activeFilter.brightness}
                              onChange={(e) =>
                                updateFilter({ brightness: Number(e.target.value) })
                              }
                            />
                          </div>

                          <div className="studio-mini-slider">
                            <label htmlFor="bg-filter-contrast">
                              Contrast {Math.round(activeFilter.contrast * 100)}%
                            </label>
                            <input
                              id="bg-filter-contrast"
                              type="range"
                              min={0.5}
                              max={1.5}
                              step={0.05}
                              value={activeFilter.contrast}
                              onChange={(e) =>
                                updateFilter({ contrast: Number(e.target.value) })
                              }
                            />
                          </div>

                          <div className="studio-mini-slider">
                            <label htmlFor="bg-filter-saturation">
                              Saturation {Math.round(activeFilter.saturation * 100)}%
                            </label>
                            <input
                              id="bg-filter-saturation"
                              type="range"
                              min={0}
                              max={2}
                              step={0.05}
                              value={activeFilter.saturation}
                              onChange={(e) =>
                                updateFilter({ saturation: Number(e.target.value) })
                              }
                            />
                          </div>

                          <div className="studio-mini-slider">
                            <label htmlFor="bg-filter-warmth">
                              Tone{' '}
                              {activeFilter.warmth > 0
                                ? `+${Math.round(activeFilter.warmth * 100)}`
                                : Math.round(activeFilter.warmth * 100)}
                            </label>
                            <input
                              id="bg-filter-warmth"
                              type="range"
                              min={-1}
                              max={1}
                              step={0.05}
                              value={activeFilter.warmth}
                              onChange={(e) =>
                                updateFilter({ warmth: Number(e.target.value) })
                              }
                            />
                          </div>
                        </div>
                      </div>
                    );
                  })()
                )
              )}

              {activePanel === 'draw' && (
                <div className="studio-subbar__stack">
                  <div className="studio-subbar__scroll-row">
                    <button
                      type="button"
                      className="studio-chip"
                      aria-pressed={tool === 'draw'}
                      onClick={() => setTool('draw')}
                    >
                      <Brush size={12} /> Brush
                    </button>
                    <button
                      type="button"
                      className="studio-chip"
                      aria-pressed={tool === 'eraser'}
                      aria-label="Eraser tool"
                      onClick={() => setTool('eraser')}
                    >
                      <Eraser size={12} /> Eraser
                    </button>
                    {tool === 'draw' &&
                      BRUSH_OPTIONS.map((b) => (
                        <button
                          key={b.id}
                          type="button"
                          className="studio-chip"
                          aria-pressed={brush === b.id}
                          onClick={() => setBrush(b.id)}
                        >
                          {b.label}
                        </button>
                      ))}
                  </div>

                  {tool === 'eraser' ? (
                    <span className="studio-subbar__hint">
                      Tap or drag over strokes to erase.
                    </span>
                  ) : (
                    <>
                      <div className="studio-subbar__scroll-row">
                        {COLOR_PALETTE.map((swatch) => (
                          <button
                            key={swatch}
                            type="button"
                            className="swatch-btn swatch-btn--sm"
                            style={{ background: swatch }}
                            aria-label={`Brush color ${swatch}`}
                            aria-pressed={color === swatch}
                            onClick={() => setColor(swatch)}
                          />
                        ))}
                        <input
                          type="color"
                          aria-label="Custom brush color"
                          value={color}
                          onChange={(e) => setColor(e.target.value)}
                          className="studio-color-input"
                        />
                      </div>

                      <div className="studio-subbar__slider-strip">
                        <div className="studio-mini-slider">
                          <label htmlFor="brush-thickness">
                            Thickness ({Math.round(brushSize * 1000)})
                          </label>
                          <input
                            id="brush-thickness"
                            type="range"
                            min={0.004}
                            max={0.05}
                            step={0.002}
                            value={brushSize}
                            onChange={(e) => setBrushSize(Number(e.target.value))}
                          />
                        </div>

                        <div className="studio-mini-slider">
                          <label htmlFor="brush-opacity">
                            Opacity ({Math.round(brushOpacity * 100)}%)
                          </label>
                          <input
                            id="brush-opacity"
                            type="range"
                            min={0.15}
                            max={1}
                            step={0.05}
                            value={brushOpacity}
                            onChange={(e) => setBrushOpacity(Number(e.target.value))}
                          />
                        </div>
                      </div>
                    </>
                  )}
                </div>
              )}

              {activePanel === 'text' && (
                <div className="studio-subbar__row">
                  <button
                    type="button"
                    className="studio-chip studio-chip--primary"
                    aria-label="Add text"
                    onClick={() => openTextEditor(null)}
                  >
                    <Type size={13} /> Add Text
                  </button>
                  <button
                    type="button"
                    className="studio-chip"
                    aria-label="Add sticky note"
                    onClick={() => {
                      setEditingStickyId(null);
                      setActivePanel(null);
                      setShowStickyModal(true);
                    }}
                  >
                    <StickyNote size={13} /> Add Sticky Note
                  </button>
                </div>
              )}

              {activePanel === 'shape' && (
                <div className="studio-subbar__stack">
                  <div className="studio-subbar__scroll-row">
                    {SHAPE_OPTIONS.map((s) => (
                      <button
                        key={s.id}
                        type="button"
                        className="studio-chip"
                        aria-pressed={shapeKind === s.id}
                        onClick={() => setShapeKind(s.id)}
                      >
                        {s.icon} {s.label}
                      </button>
                    ))}
                    {(shapeKind === 'rect' || shapeKind === 'ellipse') &&
                      (['none', 'soft', 'solid'] as const).map((f) => (
                        <button
                          key={f}
                          type="button"
                          className="studio-chip"
                          aria-pressed={shapeFill === f}
                          onClick={() => setShapeFill(f)}
                        >
                          {f[0]!.toUpperCase() + f.slice(1)}
                        </button>
                      ))}
                  </div>

                  <div className="studio-subbar__scroll-row">
                    {COLOR_PALETTE.map((swatch) => (
                      <button
                        key={swatch}
                        type="button"
                        className="swatch-btn swatch-btn--sm"
                        style={{ background: swatch }}
                        aria-label={`Shape color ${swatch}`}
                        aria-pressed={color === swatch}
                        onClick={() => setColor(swatch)}
                      />
                    ))}
                    <div className="studio-mini-slider" style={{ minWidth: 120 }}>
                      <label htmlFor="shape-stroke">
                        Width ({Math.round(brushSize * 1000)})
                      </label>
                      <input
                        id="shape-stroke"
                        type="range"
                        min={0.004}
                        max={0.04}
                        step={0.002}
                        value={brushSize}
                        onChange={(e) => setBrushSize(Number(e.target.value))}
                      />
                    </div>
                  </div>
                </div>
              )}

              {activePanel === 'stickers' && (
                <div className="studio-subbar__stack">
                  <div className="studio-subbar__scroll-row">
                    <button
                      type="button"
                      className="studio-chip studio-chip--primary"
                      aria-label="Add image object"
                      onClick={() => {
                        setActivePanel(null);
                        imageObjectInputRef.current?.click();
                      }}
                    >
                      <ImagePlus size={13} /> Overlay Photo
                    </button>
                    {STICKER_PRESETS.map((st) => (
                      <button
                        key={st.key}
                        type="button"
                        className="sticker-chip sticker-chip--inline"
                        style={{
                          background: st.bg,
                          color: st.fg,
                          borderColor: st.border,
                        }}
                        onClick={() => {
                          placeEmojiOrSticker('sticker', st.key);
                          setActivePanel(null);
                        }}
                      >
                        {st.emoji} {st.label}
                      </button>
                    ))}
                  </div>

                  <EmojiPickerPanel
                    onSelect={(emoji) => {
                      placeEmojiOrSticker('emoji', emoji);
                      setActivePanel(null);
                    }}
                  />
                </div>
              )}

              {activePanel === 'crop' && (
                !canvasState.backgroundAssetId ? (
                  <div className="studio-subbar__row">
                    <span className="studio-subbar__hint">Add a photo to crop or rotate</span>
                    <button
                      type="button"
                      className="studio-chip"
                      onClick={() => photoInputRef.current?.click()}
                    >
                      <Upload size={12} /> Upload Photo
                    </button>
                  </div>
                ) : (
                  <div className="studio-subbar__scroll-row">
                    {bgObjectUrl && (
                      <button
                        type="button"
                        className="studio-chip studio-chip--primary"
                        onClick={() => {
                          setActivePanel(null);
                          setShowCropModal(true);
                        }}
                      >
                        <Crop size={13} /> Crop Frame
                      </button>
                    )}
                    <button
                      type="button"
                      className="studio-chip"
                      onClick={handleQuickRotate90}
                    >
                      <RotateCw size={13} /> Rotate 90°
                    </button>
                    <button
                      type="button"
                      className="studio-chip"
                      aria-pressed={Boolean(canvasState.backgroundCrop?.flipX)}
                      onClick={handleToggleMirror}
                    >
                      <FlipHorizontal2 size={13} /> Mirror
                    </button>
                    {canvasState.backgroundCrop && (
                      <button
                        type="button"
                        className="studio-chip"
                        onClick={() => handleApplyCrop(null)}
                      >
                        Reset Transform
                      </button>
                    )}
                  </div>
                )
              )}

              {activePanel === 'layers' && (
                <div className="studio-subbar__stack">
                  {visibleObjects.length === 0 ? (
                    <span className="studio-subbar__hint">
                      No layers yet. Draw or add text, shapes, or stickers.
                    </span>
                  ) : (
                    <div
                      className="studio-subbar__scroll-row"
                      role="list"
                      aria-label="Canvas layers"
                    >
                      {[...visibleObjects].reverse().map((obj) => (
                        <button
                          key={obj.id}
                          type="button"
                          role="listitem"
                          className={`studio-chip${
                            selectedId === obj.id ? ' studio-chip--primary' : ''
                          }`}
                          onClick={() => {
                            setTool('select');
                            setSelectedId(obj.id);
                          }}
                        >
                          {describeLayer(obj)}
                        </button>
                      ))}
                    </div>
                  )}

                  {selectedObject && (
                    <div className="studio-subbar__scroll-row">
                      {selectedObject.type === 'text' && (
                        <button
                          type="button"
                          className="studio-chip"
                          onClick={() => openTextEditor(selectedObject)}
                        >
                          Edit Text
                        </button>
                      )}

                      {selectedObject.type === 'sticky_note' && (
                        <>
                          <button
                            type="button"
                            className="studio-chip"
                            onClick={() => {
                              setEditingStickyId(selectedObject.id);
                              setActivePanel(null);
                              setShowStickyModal(true);
                            }}
                          >
                            Edit Sticky Note
                          </button>
                          {(
                            [
                              'cream',
                              'sky',
                              'rose',
                              'mint',
                              'lavender',
                              'charcoal',
                            ] as StickyColorTheme[]
                          ).map((k) => {
                            const t = STICKY_THEME_PALETTE[k];
                            return (
                              <button
                                key={k}
                                type="button"
                                aria-label={`Sticky theme ${t.label}`}
                                aria-pressed={selectedObject.colorTheme === k}
                                onClick={() =>
                                  handlePatchSelectedObject({ colorTheme: k })
                                }
                                style={{
                                  width: 22,
                                  height: 22,
                                  borderRadius: 6,
                                  flexShrink: 0,
                                  background: t.bg,
                                  border:
                                    selectedObject.colorTheme === k
                                      ? '2px solid var(--accent)'
                                      : `1px solid ${t.border}`,
                                  cursor: 'pointer',
                                }}
                              />
                            );
                          })}
                          <button
                            type="button"
                            className="studio-chip"
                            aria-label="Duplicate Note"
                            onClick={handleDuplicateSelectedObject}
                          >
                            <Copy size={12} /> Duplicate
                          </button>
                        </>
                      )}

                      {selectedObject.type === 'image' && (
                        <>
                          {(['cover', 'contain'] as const).map((fitMode) => (
                            <button
                              key={fitMode}
                              type="button"
                              className="studio-chip"
                              aria-pressed={selectedObject.fit === fitMode}
                              onClick={() =>
                                handlePatchSelectedObject({ fit: fitMode })
                              }
                            >
                              {fitMode === 'cover' ? 'Fill Frame' : 'Fit Whole'}
                            </button>
                          ))}
                          <div className="studio-mini-slider" style={{ minWidth: 108 }}>
                            <label htmlFor="image-obj-radius">
                              Radius {Math.round(selectedObject.borderRadius * 100)}%
                            </label>
                            <input
                              id="image-obj-radius"
                              type="range"
                              min={0}
                              max={0.5}
                              step={0.02}
                              value={selectedObject.borderRadius}
                              onChange={(e) =>
                                handlePatchSelectedObject({
                                  borderRadius: Number(e.target.value),
                                })
                              }
                            />
                          </div>
                          <div className="studio-mini-slider" style={{ minWidth: 108 }}>
                            <label htmlFor="image-obj-opacity">
                              Opacity {Math.round(selectedObject.opacity * 100)}%
                            </label>
                            <input
                              id="image-obj-opacity"
                              type="range"
                              min={0.2}
                              max={1}
                              step={0.05}
                              value={selectedObject.opacity}
                              onChange={(e) =>
                                handlePatchSelectedObject({
                                  opacity: Number(e.target.value),
                                })
                              }
                            />
                          </div>
                          {IMAGE_FILTER_PRESETS.map((preset) => {
                            const currentFilter =
                              selectedObject.filter ?? DEFAULT_IMAGE_FILTER;
                            return (
                              <button
                                key={preset.id}
                                type="button"
                                className="studio-chip"
                                aria-pressed={currentFilter.preset === preset.id}
                                onClick={() => {
                                  const curFish =
                                    getEffectiveFisheyeStrength(currentFilter);
                                  const next: ImageFilterSettings = {
                                    ...currentFilter,
                                    preset: preset.id as ImageFilterPreset,
                                    ...(preset.id === 'fisheye'
                                      ? { fisheye: curFish > 0.01 ? curFish : 0.65 }
                                      : preset.id === 'none'
                                        ? { fisheye: 0 }
                                        : {}),
                                  };
                                  handlePatchSelectedObject({
                                    filter: isDefaultImageFilter(next) ? null : next,
                                  });
                                }}
                              >
                                {preset.label}
                              </button>
                            );
                          })}
                          <button
                            type="button"
                            className="studio-chip"
                            aria-label="Duplicate Image"
                            onClick={handleDuplicateSelectedObject}
                          >
                            <Copy size={12} /> Duplicate
                          </button>
                        </>
                      )}

                      <button
                        type="button"
                        className="studio-chip"
                        onClick={() => handleReorderSelectedLayer('forward')}
                      >
                        <ArrowUp size={12} /> Forward
                      </button>
                      <button
                        type="button"
                        className="studio-chip"
                        onClick={() => handleReorderSelectedLayer('backward')}
                      >
                        <ArrowDown size={12} /> Back
                      </button>
                      <button
                        type="button"
                        className="studio-chip studio-chip--danger"
                        onClick={() => deleteObjectById(selectedObject.id)}
                      >
                        <Trash2 size={12} /> Remove
                      </button>
                    </div>
                  )}
                </div>
              )}
            </aside>
          )}
        </div>

        {/* Compact Instagram-Style Live Text Dock OR Horizontally Swipeable Bottom Toolbar (Never covers the photo) */}
        {canEdit && showTextModal && liveTextDraft ? (
          <TextComposerModal
            draft={liveTextDraft}
            isEditingExisting={Boolean(editingTextId)}
            keyboardOpen={keyboardOpen}
            onChange={setLiveTextDraft}
            onConfirm={handleConfirmText}
            onCancel={closeTextEditor}
          />
        ) : canEdit ? (
          <nav
            className="dela-card studio-bottom-bar"
            role="toolbar"
            aria-label="Studio tools"
            aria-orientation="horizontal"
          >
            <button
              type="button"
              className="studio-dock__btn"
              aria-pressed={tool === 'draw' || tool === 'eraser'}
              aria-expanded={activePanel === 'draw'}
              onClick={() => togglePanel('draw', tool === 'eraser' ? 'eraser' : 'draw')}
              title="Rita & Penslar"
              aria-label="Draw tool"
            >
              <Brush size={18} />
            </button>

            <button
              type="button"
              className="studio-dock__btn"
              aria-expanded={activePanel === 'filter'}
              disabled={!canEditWall}
              onClick={() => togglePanel('filter')}
              title="Filter & Fisheye"
              aria-label="Filters"
            >
              <SlidersHorizontal size={18} />
            </button>

            <button
              type="button"
              className="studio-dock__btn"
              aria-expanded={activePanel === 'text'}
              onClick={() => togglePanel('text')}
              title="Text & Sticky Notes"
              aria-label="Text tool"
            >
              <Type size={18} />
            </button>

            <button
              type="button"
              className="studio-dock__btn"
              aria-pressed={tool === 'shape'}
              aria-expanded={activePanel === 'shape'}
              onClick={() => togglePanel('shape', 'shape')}
              title="Former & Pilar"
              aria-label="Shape tool"
            >
              <ArrowUpRight size={18} />
            </button>

            <button
              type="button"
              className="studio-dock__btn"
              aria-expanded={activePanel === 'stickers'}
              onClick={() => togglePanel('stickers', 'emoji')}
              title="Klistermärken & Emojis"
              aria-label="Emoji and stickers tool"
            >
              <Smile size={18} />
            </button>

            <button
              type="button"
              className="studio-dock__btn"
              aria-expanded={activePanel === 'crop'}
              disabled={!canEditWall}
              onClick={() => togglePanel('crop')}
              title="Beskär, Rotera & Spegla"
              aria-label="Crop and transform"
            >
              <Crop size={18} />
            </button>

            <button
              type="button"
              className="studio-dock__btn"
              aria-expanded={activePanel === 'layers'}
              onClick={() => togglePanel('layers', 'select')}
              title="Lager & Markering"
              aria-label="Layers"
            >
              <Layers size={18} />
            </button>

            <button
              type="button"
              className="studio-dock__btn"
              aria-pressed={tool === 'select' && activePanel === null}
              onClick={() => {
                setTool('select');
                setActivePanel(null);
              }}
              title="Markera & Flytta"
              aria-label="Select tool"
            >
              <MousePointer2 size={18} />
            </button>

            <div className="studio-bottom-bar__divider" aria-hidden="true" />

            <button
              type="button"
              className="studio-dock__btn"
              disabled={!canUndo(history)}
              onClick={handleUndo}
              title="Ångra (Ctrl+Z)"
              aria-label="Undo"
            >
              <Undo2 size={18} />
            </button>

            <button
              type="button"
              className="studio-dock__btn"
              disabled={!canRedo(history)}
              onClick={handleRedo}
              title="Gör om (Ctrl+Y)"
              aria-label="Redo"
            >
              <Redo2 size={18} />
            </button>

            {canEditWall && (
              <button
                type="button"
                className="studio-dock__btn"
                onClick={handleToggleMonochromeBackground}
                aria-label={
                  isBlackCanvas
                    ? 'Switch to white background'
                    : 'Switch to black background'
                }
                title={
                  isBlackCanvas
                    ? 'Switch to white background'
                    : 'Switch to black background'
                }
              >
                <span
                  className="studio-bw-toggle__dot"
                  style={{
                    background: isBlackCanvas ? '#ffffff' : '#000000',
                  }}
                />
              </button>
            )}

            <button
              type="button"
              className="studio-dock__btn studio-dock__btn--danger"
              disabled={!hasClearableEdits}
              onClick={() => {
                setActivePanel(null);
                setShowClearAllConfirm(true);
              }}
              title="Rensa allt"
              aria-label="Clear all edits"
            >
              <Trash2 size={18} />
            </button>
          </nav>
        ) : null}
      </div>

      {/* Discreet Clear All Confirmation Modal (Undoable!) */}
      {showClearAllConfirm && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Clear all edits"
        >
          <div className="dela-card modal-card" style={{ maxWidth: 340, padding: 20 }}>
            <h3 style={{ margin: '0 0 8px', fontSize: 16 }}>Clear all edits?</h3>
            <p
              style={{
                margin: '0 0 18px',
                fontSize: 13,
                color: 'var(--text-secondary)',
                lineHeight: 1.45,
              }}
            >
              Removes all drawings, text, stickers, shapes, filters, and crops. Your
              photo stays intact and can be undone.
            </p>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button
                type="button"
                className="dela-button dela-button--secondary"
                style={{ height: 36 }}
                onClick={() => setShowClearAllConfirm(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="dela-button dela-button--danger"
                style={{ height: 36 }}
                onClick={handleConfirmClearAll}
              >
                Clear All
              </button>
            </div>
          </div>
        </div>
      )}

      {showStickyModal && (
        <StickyNoteComposerModal
          authorId={userId}
          initial={editingStickyDraft}
          onConfirm={handleConfirmStickyNote}
          onCancel={() => {
            setShowStickyModal(false);
            setEditingStickyId(null);
          }}
        />
      )}

      {showCropModal && bgObjectUrl && (
        <CropOverlay
          imageSrc={bgObjectUrl}
          initialCrop={canvasState.backgroundCrop}
          onApply={handleApplyCrop}
          onCancel={() => setShowCropModal(false)}
        />
      )}

      {showCameraModal && (
        <CameraCaptureModal
          os={capabilities?.os}
          onUsePhoto={(file) => {
            setShowCameraModal(false);
            void uploadFileAsBackground(file);
          }}
          onFallbackUpload={() => photoInputRef.current?.click()}
          onCancel={() => setShowCameraModal(false)}
        />
      )}

      {showSendToFriendModal && (
        <SendToFriendModal
          sending={sendingDela}
          onConfirmSend={sendDelaToRecipient}
          onClose={() => setShowSendToFriendModal(false)}
        />
      )}

      {showShareModal && (
        <ShareDelaModal
          delaId={dela.id}
          delaTitle={dela.title}
          onClose={() => setShowShareModal(false)}
        />
      )}
    </div>
  );
}
