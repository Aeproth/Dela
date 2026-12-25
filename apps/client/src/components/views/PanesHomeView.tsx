import React, { useEffect, useRef, useState } from 'react';
import {
  Image as ImageIcon,
  Layers,
  Plus,
  Trash2,
} from 'lucide-react';
import type {
  CanvasAspectRatio,
  PaneSummary,
  PlatformCapabilities,
  UserProfile,
  WallpaperTarget,
} from '@pane/shared';
import { api } from '../../lib/api.js';
import { BackPriority, useBackHandler } from '../../lib/navigation-back.js';
import { useAuthenticatedImage } from '../../lib/use-auth-image.js';
import { PaneStudioView } from '../studio/PaneStudioView.js';

interface PanesHomeViewProps {
  user: UserProfile;
  capabilities: PlatformCapabilities | null;
  initialPaneId?: string | null;
  onConsumeInitialPane?: () => void;
  onOpenPane?: (paneId: string) => void;
  onOpenProfile: () => void;
}

const TARGET_LABELS: Record<WallpaperTarget, string> = {
  none: 'Blank Canvas',
  home: 'Home Screen',
  lock: 'Lock Screen',
  desktop: 'Desktop',
  both: 'Home & Lock',
};

function PaneCardTile({
  pane,
  onOpen,
  onDelete,
}: {
  pane: PaneSummary;
  onOpen: () => void;
  onDelete: (e: React.MouseEvent) => void;
}) {
  const thumbUrl = useAuthenticatedImage(pane.backgroundUrl);

  return (
    <article
      className="pane-card pane-tile"
      onClick={onOpen}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpen();
        }
      }}
    >
      <div className="pane-tile__preview">
        {thumbUrl ? (
          <img src={thumbUrl} alt={pane.title} />
        ) : (
          <div style={{ textAlign: 'center', color: 'var(--text-tertiary)' }}>
            <Layers size={28} strokeWidth={1.5} />
            <div style={{ fontSize: 12, marginTop: 6 }}>{pane.aspectRatio}</div>
          </div>
        )}
      </div>

      <div className="pane-tile__meta">
        <div style={{ minWidth: 0, flex: 1 }}>
          <div className="pane-tile__title">{pane.title}</div>
          <div className="pane-tile__sub">
            {TARGET_LABELS[pane.wallpaperTarget]} · {pane.aspectRatio}
          </div>
        </div>

        {pane.role === 'owner' && (
          <button
            type="button"
            className="studio-icon-btn"
            style={{ width: 32, height: 32, minWidth: 32, padding: 0 }}
            onClick={onDelete}
            title="Delete pane"
            aria-label={`Delete ${pane.title}`}
          >
            <Trash2 size={15} />
          </button>
        )}
      </div>
    </article>
  );
}

export function PanesHomeView({
  user,
  capabilities,
  initialPaneId,
  onConsumeInitialPane,
  onOpenPane,
  onOpenProfile,
}: PanesHomeViewProps) {
  const [panes, setPanes] = useState<PaneSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activePaneId, setActivePaneId] = useState<string | null>(
    initialPaneId ?? null,
  );
  const [showNewModal, setShowNewModal] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newAspect, setNewAspect] = useState<CanvasAspectRatio>('9:16');
  const [newTarget, setNewTarget] = useState<WallpaperTarget>('none');
  const uploadInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (initialPaneId) {
      setActivePaneId(initialPaneId);
      onConsumeInitialPane?.();
    }
  }, [initialPaneId, onConsumeInitialPane]);

  useBackHandler(showNewModal, BackPriority.MODAL, () => setShowNewModal(false));

  async function refreshList() {
    try {
      const list = await api.listPanes();
      setPanes(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load panes');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refreshList();
  }, []);

  function openPane(paneId: string) {
    if (onOpenPane) {
      onOpenPane(paneId);
    } else {
      setActivePaneId(paneId);
    }
  }

  async function handleCreateBlank(e: React.FormEvent) {
    e.preventDefault();
    setCreating(true);
    setError(null);
    try {
      const created = await api.createPane({
        title: newTitle.trim() || 'Untitled Canvas',
        kind: 'blank',
        aspectRatio: newAspect,
        wallpaperTarget: newTarget,
      });
      setShowNewModal(false);
      setNewTitle('');
      setPanes((prev) => [created, ...prev]);
      openPane(created.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create pane');
    } finally {
      setCreating(false);
    }
  }

  async function handleCreateFromPhoto(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setCreating(true);
    setError(null);
    try {
      const asset = await api.uploadAsset(file, 'wallpaper');
      const inferredAspect: CanvasAspectRatio =
        asset.width && asset.height && asset.width > asset.height ? '16:9' : '9:16';
      const inferredTarget: WallpaperTarget =
        inferredAspect === '16:9' ? 'desktop' : 'lock';
      const cleanName = file.name.replace(/\.[^.]+$/, '').slice(0, 48) || 'Photo Pane';
      const created = await api.createPane({
        title: cleanName,
        kind: 'wallpaper',
        aspectRatio: inferredAspect,
        wallpaperTarget: inferredTarget,
        backgroundAssetId: asset.id,
      });
      setPanes((prev) => [created, ...prev]);
      openPane(created.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to upload photo');
    } finally {
      setCreating(false);
      if (uploadInputRef.current) uploadInputRef.current.value = '';
    }
  }

  async function handleDeletePane(paneId: string, e: React.MouseEvent) {
    e.stopPropagation();
    try {
      await api.deletePane(paneId);
      setPanes((prev) => prev.filter((p) => p.id !== paneId));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete pane');
    }
  }

  if (activePaneId) {
    return (
      <PaneStudioView
        paneId={activePaneId}
        userId={user.id}
        capabilities={capabilities}
        onBack={() => {
          setActivePaneId(null);
          void refreshList();
        }}
      />
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <input
        ref={uploadInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        hidden
        onChange={handleCreateFromPhoto}
      />

      <div className="panes-header-bar">
        <div>
          <h3 style={{ margin: '0 0 4px', fontSize: 18 }}>Your Panes</h3>
          <p style={{ margin: 0, fontSize: 13, color: 'var(--text-secondary)' }}>
            Draw on a photograph or open a blank canvas. Everything saves as an
            operation log ready for real-time collaboration.
          </p>
        </div>

        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="pane-button pane-button--secondary"
            disabled={creating}
            onClick={() => uploadInputRef.current?.click()}
          >
            <ImageIcon size={16} /> Upload Photo
          </button>
          <button
            type="button"
            className="pane-button pane-button--primary"
            disabled={creating}
            onClick={() => setShowNewModal(true)}
          >
            <Plus size={16} /> New Blank Canvas
          </button>
        </div>
      </div>

      {error && (
        <div className="pane-alert pane-alert--error" role="alert">
          {error}
        </div>
      )}

      {loading ? (
        <section className="pane-card canvas-stage-placeholder" style={{ minHeight: 320 }}>
          <p style={{ margin: 0 }}>Loading your Panes…</p>
        </section>
      ) : panes.length === 0 ? (
        <section className="pane-card canvas-stage-placeholder" style={{ minHeight: 380 }}>
          <div
            style={{
              width: 56,
              height: 56,
              borderRadius: 18,
              background: 'var(--accent-soft)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <Layers size={26} strokeWidth={1.7} />
          </div>
          <h3>Create your first Pane</h3>
          <p>
            Start with a clean blank canvas or upload a photograph to draw, add text,
            emojis, stickers, shapes, crop, and export high-resolution wallpapers.
          </p>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', justifyContent: 'center' }}>
            <button
              type="button"
              className="pane-button pane-button--primary"
              onClick={() => uploadInputRef.current?.click()}
            >
              <ImageIcon size={16} /> Upload Photo
            </button>
            <button
              type="button"
              className="pane-button pane-button--secondary"
              onClick={() => setShowNewModal(true)}
            >
              <Plus size={16} /> Blank Canvas
            </button>
          </div>
        </section>
      ) : (
        <div className="panes-grid">
          {panes.map((pane) => (
            <PaneCardTile
              key={pane.id}
              pane={pane}
              onOpen={() => openPane(pane.id)}
              onDelete={(e) => void handleDeletePane(pane.id, e)}
            />
          ))}
        </div>
      )}

      {capabilities?.wallpaperLimitationNote && (
        <section className="pane-card" style={{ padding: '16px 20px' }}>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 14,
              flexWrap: 'wrap',
            }}
          >
            <div style={{ fontSize: 13, color: 'var(--text-secondary)', maxWidth: 680 }}>
              <strong style={{ color: 'var(--text-primary)' }}>Platform Notice:</strong>{' '}
              {capabilities.wallpaperLimitationNote}
            </div>
            <button
              type="button"
              className="pane-button pane-button--secondary"
              style={{ height: 34, fontSize: 13 }}
              onClick={onOpenProfile}
            >
              Device Capabilities
            </button>
          </div>
        </section>
      )}

      {showNewModal && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="New Blank Canvas"
        >
          <form className="pane-card modal-card" onSubmit={handleCreateBlank}>
            <h3 style={{ margin: '0 0 16px', fontSize: 18 }}>New Blank Canvas</h3>

            <div className="auth-form">
              <div className="pane-field">
                <label htmlFor="new-pane-title">Title</label>
                <input
                  id="new-pane-title"
                  className="pane-input"
                  placeholder="e.g. Weekend Doodles"
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  maxLength={64}
                  autoFocus
                />
              </div>

              <div className="pane-field">
                <label htmlFor="new-pane-aspect">Canvas Ratio</label>
                <select
                  id="new-pane-aspect"
                  className="pane-input"
                  value={newAspect}
                  onChange={(e) => setNewAspect(e.target.value as CanvasAspectRatio)}
                >
                  <option value="9:16">9:16 Phone (1080×1920)</option>
                  <option value="16:9">16:9 Desktop (1920×1080)</option>
                  <option value="4:5">4:5 Portrait (1080×1350)</option>
                  <option value="3:4">3:4 Frame (1200×1600)</option>
                  <option value="1:1">1:1 Square (1440×1440)</option>
                </select>
              </div>

              <div className="pane-field">
                <label htmlFor="new-pane-target">Intended Wallpaper Target</label>
                <select
                  id="new-pane-target"
                  className="pane-input"
                  value={newTarget}
                  onChange={(e) => setNewTarget(e.target.value as WallpaperTarget)}
                >
                  <option value="none">Canvas Only (No Wallpaper)</option>
                  <option value="home">Home Screen</option>
                  <option value="lock">Lock Screen</option>
                  <option value="desktop">Desktop Wallpaper</option>
                  <option value="both">Home &amp; Lock Screen</option>
                </select>
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 8 }}>
                <button
                  type="button"
                  className="pane-button pane-button--secondary"
                  onClick={() => setShowNewModal(false)}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="pane-button pane-button--primary"
                  disabled={creating}
                >
                  {creating ? 'Creating…' : 'Create Canvas'}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
