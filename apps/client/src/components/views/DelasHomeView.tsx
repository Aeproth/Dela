import React, { useEffect, useRef, useState } from 'react';
import {
  Image as ImageIcon,
  Layers,
  Plus,
  Trash2,
} from 'lucide-react';
import type {
  CanvasAspectRatio,
  DelaSummary,
  PlatformCapabilities,
  UserProfile,
  WallpaperTarget,
} from '@dela/shared';
import { api } from '../../lib/api.js';
import { BackPriority, useBackHandler } from '../../lib/navigation-back.js';
import { useAuthenticatedImage } from '../../lib/use-auth-image.js';
import { DelaStudioView } from '../studio/DelaStudioView.js';

interface DelasHomeViewProps {
  user: UserProfile;
  capabilities: PlatformCapabilities | null;
  initialDelaId?: string | null;
  onConsumeInitialDela?: () => void;
  onOpenDela?: (delaId: string) => void;
  onOpenProfile: () => void;
}

const TARGET_LABELS: Record<WallpaperTarget, string> = {
  none: 'Blank Canvas',
  home: 'Home Screen',
  lock: 'Lock Screen',
  desktop: 'Desktop',
  both: 'Home & Lock',
};

function DelaCardTile({
  dela,
  onOpen,
  onDelete,
}: {
  dela: DelaSummary;
  onOpen: () => void;
  onDelete: (e: React.MouseEvent) => void;
}) {
  const thumbUrl = useAuthenticatedImage(dela.backgroundUrl);

  return (
    <article
      className="dela-card dela-tile"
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
      <div className="dela-tile__preview">
        {thumbUrl ? (
          <img src={thumbUrl} alt={dela.title} />
        ) : (
          <div style={{ textAlign: 'center', color: 'var(--text-tertiary)' }}>
            <Layers size={28} strokeWidth={1.5} />
            <div style={{ fontSize: 12, marginTop: 6 }}>{dela.aspectRatio}</div>
          </div>
        )}
      </div>

      <div className="dela-tile__meta">
        <div style={{ minWidth: 0, flex: 1 }}>
          <div className="dela-tile__title">{dela.title}</div>
          <div className="dela-tile__sub">
            {TARGET_LABELS[dela.wallpaperTarget]} · {dela.aspectRatio}
          </div>
        </div>

        {dela.role === 'owner' && (
          <button
            type="button"
            className="studio-icon-btn"
            style={{ width: 32, height: 32, minWidth: 32, padding: 0 }}
            onClick={onDelete}
            title="Delete dela"
            aria-label={`Delete ${dela.title}`}
          >
            <Trash2 size={15} />
          </button>
        )}
      </div>
    </article>
  );
}

export function DelasHomeView({
  user,
  capabilities,
  initialDelaId,
  onConsumeInitialDela,
  onOpenDela,
  onOpenProfile,
}: DelasHomeViewProps) {
  const [delas, setDelas] = useState<DelaSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeDelaId, setActiveDelaId] = useState<string | null>(
    initialDelaId ?? null,
  );
  const [showNewModal, setShowNewModal] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newAspect, setNewAspect] = useState<CanvasAspectRatio>('9:16');
  const [newTarget, setNewTarget] = useState<WallpaperTarget>('none');
  const uploadInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (initialDelaId) {
      setActiveDelaId(initialDelaId);
      onConsumeInitialDela?.();
    }
  }, [initialDelaId, onConsumeInitialDela]);

  useBackHandler(showNewModal, BackPriority.MODAL, () => setShowNewModal(false));

  async function refreshList() {
    try {
      const list = await api.listDelas();
      setDelas(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load delas');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refreshList();
  }, []);

  function openDela(delaId: string) {
    if (onOpenDela) {
      onOpenDela(delaId);
    } else {
      setActiveDelaId(delaId);
    }
  }

  async function handleCreateBlank(e: React.FormEvent) {
    e.preventDefault();
    setCreating(true);
    setError(null);
    try {
      const created = await api.createDela({
        title: newTitle.trim() || 'Untitled Canvas',
        kind: 'blank',
        aspectRatio: newAspect,
        wallpaperTarget: newTarget,
      });
      setShowNewModal(false);
      setNewTitle('');
      setDelas((prev) => [created, ...prev]);
      openDela(created.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create dela');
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
      const cleanName = file.name.replace(/\.[^.]+$/, '').slice(0, 48) || 'Photo Dela';
      const created = await api.createDela({
        title: cleanName,
        kind: 'wallpaper',
        aspectRatio: inferredAspect,
        wallpaperTarget: inferredTarget,
        backgroundAssetId: asset.id,
      });
      setDelas((prev) => [created, ...prev]);
      openDela(created.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to upload photo');
    } finally {
      setCreating(false);
      if (uploadInputRef.current) uploadInputRef.current.value = '';
    }
  }

  async function handleDeleteDela(delaId: string, e: React.MouseEvent) {
    e.stopPropagation();
    try {
      await api.deleteDela(delaId);
      setDelas((prev) => prev.filter((p) => p.id !== delaId));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete dela');
    }
  }

  if (activeDelaId) {
    return (
      <DelaStudioView
        delaId={activeDelaId}
        userId={user.id}
        capabilities={capabilities}
        onBack={() => {
          setActiveDelaId(null);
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

      <div className="delas-header-bar">
        <div>
          <h3 style={{ margin: '0 0 4px', fontSize: 18 }}>Your Delas</h3>
          <p style={{ margin: 0, fontSize: 13, color: 'var(--text-secondary)' }}>
            Draw on a photograph or open a blank canvas. Everything saves as an
            operation log ready for real-time collaboration.
          </p>
        </div>

        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="dela-button dela-button--secondary"
            disabled={creating}
            onClick={() => uploadInputRef.current?.click()}
          >
            <ImageIcon size={16} /> Upload Photo
          </button>
          <button
            type="button"
            className="dela-button dela-button--primary"
            disabled={creating}
            onClick={() => setShowNewModal(true)}
          >
            <Plus size={16} /> New Blank Canvas
          </button>
        </div>
      </div>

      {error && (
        <div className="dela-alert dela-alert--error" role="alert">
          {error}
        </div>
      )}

      {loading ? (
        <section className="dela-card canvas-stage-placeholder" style={{ minHeight: 320 }}>
          <p style={{ margin: 0 }}>Loading your Delas…</p>
        </section>
      ) : delas.length === 0 ? (
        <section className="dela-card canvas-stage-placeholder" style={{ minHeight: 380 }}>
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
          <h3>Create your first Dela</h3>
          <p>
            Start with a clean blank canvas or upload a photograph to draw, add text,
            emojis, stickers, shapes, crop, and export high-resolution wallpapers.
          </p>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', justifyContent: 'center' }}>
            <button
              type="button"
              className="dela-button dela-button--primary"
              onClick={() => uploadInputRef.current?.click()}
            >
              <ImageIcon size={16} /> Upload Photo
            </button>
            <button
              type="button"
              className="dela-button dela-button--secondary"
              onClick={() => setShowNewModal(true)}
            >
              <Plus size={16} /> Blank Canvas
            </button>
          </div>
        </section>
      ) : (
        <div className="delas-grid">
          {delas.map((dela) => (
            <DelaCardTile
              key={dela.id}
              dela={dela}
              onOpen={() => openDela(dela.id)}
              onDelete={(e) => void handleDeleteDela(dela.id, e)}
            />
          ))}
        </div>
      )}

      {capabilities?.wallpaperLimitationNote && (
        <section className="dela-card" style={{ padding: '16px 20px' }}>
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
              className="dela-button dela-button--secondary"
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
          <form className="dela-card modal-card" onSubmit={handleCreateBlank}>
            <h3 style={{ margin: '0 0 16px', fontSize: 18 }}>New Blank Canvas</h3>

            <div className="auth-form">
              <div className="dela-field">
                <label htmlFor="new-dela-title">Title</label>
                <input
                  id="new-dela-title"
                  className="dela-input"
                  placeholder="e.g. Weekend Doodles"
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  maxLength={64}
                  autoFocus
                />
              </div>

              <div className="dela-field">
                <label htmlFor="new-dela-aspect">Canvas Ratio</label>
                <select
                  id="new-dela-aspect"
                  className="dela-input"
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

              <div className="dela-field">
                <label htmlFor="new-dela-target">Intended Wallpaper Target</label>
                <select
                  id="new-dela-target"
                  className="dela-input"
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
                  className="dela-button dela-button--secondary"
                  onClick={() => setShowNewModal(false)}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="dela-button dela-button--primary"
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
