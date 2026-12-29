import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Camera,
  Check,
  RefreshCw,
  RotateCcw,
  Upload,
  X,
  Zap,
  ZapOff,
} from 'lucide-react';
import type { TargetOS } from '@dela/shared';
import {
  captureAndroidCameraPhoto,
  isTauriRuntime,
} from '../../lib/platform.js';

interface CameraCaptureModalProps {
  os?: TargetOS;
  onUsePhoto: (file: File) => void;
  onFallbackUpload?: () => void;
  onCancel: () => void;
}

function base64ToFile(base64: string, mimeType: string, name: string): File {
  const clean = base64.includes('base64,') ? base64.split('base64,')[1]! : base64;
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new File([bytes], name, { type: mimeType || 'image/jpeg' });
}

function formatErrorMessage(err: unknown, fallback: string): string {
  if (typeof err === 'string' && err.trim().length > 0) return err.trim();
  if (err instanceof Error && err.message.trim().length > 0) return err.message.trim();
  return fallback;
}

export function CameraCaptureModal({
  os = 'web',
  onUsePhoto,
  onFallbackUpload,
  onCancel,
}: CameraCaptureModalProps) {
  const isAndroidNative = isTauriRuntime() && os === 'android';

  // Rear camera is always the default when opening Camera
  const [facing, setFacing] = useState<'environment' | 'user'>('environment');
  const [torchOn, setTorchOn] = useState(false);
  const [torchSupported, setTorchSupported] = useState(false);
  const [videoDevices, setVideoDevices] = useState<MediaDeviceInfo[]>([]);
  const [activeDeviceId, setActiveDeviceId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [capturedPhoto, setCapturedPhoto] = useState<{
    file: File;
    previewUrl: string;
  } | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const currentTrackDeviceIdRef = useRef<string | null>(null);
  const androidLaunchStartedRef = useRef(false);
  const mountedRef = useRef(true);
  const capturedUrlRef = useRef<string | null>(null);

  const clearCapturedPhoto = useCallback(() => {
    if (capturedUrlRef.current) {
      URL.revokeObjectURL(capturedUrlRef.current);
      capturedUrlRef.current = null;
    }
    setCapturedPhoto(null);
  }, []);

  const stopStream = useCallback(() => {
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          // Non-fatal track cleanup
        }
      }
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopStream();
      if (capturedUrlRef.current) {
        URL.revokeObjectURL(capturedUrlRef.current);
        capturedUrlRef.current = null;
      }
    };
  }, [stopStream]);

  // Android native: launch rear camera DIRECTLY on open (no pre-menu, no verbose notice)
  const launchAndroidDirect = useCallback(async () => {
    setError(null);
    setLoading(true);
    try {
      const res = await captureAndroidCameraPhoto('back');
      if (!mountedRef.current) return;

      if (res.status === 'captured' && res.base64) {
        const file = base64ToFile(
          res.base64,
          res.mimeType || 'image/jpeg',
          `dela-camera-${Date.now()}.jpg`,
        );
        onUsePhoto(file);
        return;
      }

      if (res.status === 'cancelled') {
        onCancel();
        return;
      }

      if (res.status === 'permission_denied') {
        setError(
          res.message || 'Camera permission denied. Allow Camera in Android Settings.',
        );
      } else if (res.status === 'no_camera') {
        setError(res.message || 'No camera available on this device.');
      } else {
        setError(res.message || 'Camera is unavailable.');
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setError(formatErrorMessage(err, 'Camera capture failed.'));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [onCancel, onUsePhoto]);

  useEffect(() => {
    if (!isAndroidNative || androidLaunchStartedRef.current) return;
    androidLaunchStartedRef.current = true;
    void launchAndroidDirect();
  }, [isAndroidNative, launchAndroidDirect]);

  const startWebCamera = useCallback(
    async (nextFacing: 'environment' | 'user', preferredDeviceId?: string | null) => {
      if (isAndroidNative) return;
      stopStream();
      setError(null);
      setLoading(true);
      setTorchOn(false);
      setTorchSupported(false);

      if (
        typeof navigator === 'undefined' ||
        !navigator.mediaDevices ||
        typeof navigator.mediaDevices.getUserMedia !== 'function'
      ) {
        setLoading(false);
        setError('Camera unavailable. Choose a photo from files instead.');
        return;
      }

      try {
        const videoConstraints: MediaTrackConstraints = preferredDeviceId
          ? {
              deviceId: { exact: preferredDeviceId },
              width: { ideal: 1920 },
              height: { ideal: 1080 },
            }
          : {
              facingMode: { ideal: nextFacing },
              width: { ideal: 1920 },
              height: { ideal: 1080 },
            };

        const stream = await navigator.mediaDevices.getUserMedia({
          video: videoConstraints,
          audio: false,
        });
        if (!mountedRef.current) {
          for (const t of stream.getTracks()) t.stop();
          return;
        }
        streamRef.current = stream;

        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play().catch(() => {});
        }

        const track = stream.getVideoTracks()[0];
        const trackDeviceId =
          track && typeof track.getSettings === 'function'
            ? track.getSettings().deviceId ?? null
            : null;
        currentTrackDeviceIdRef.current = trackDeviceId ?? preferredDeviceId ?? null;
        if (track && typeof track.getCapabilities === 'function') {
          const caps = track.getCapabilities() as MediaTrackCapabilities & {
            torch?: boolean;
          };
          setTorchSupported(Boolean(caps.torch));
        }

        if (typeof navigator.mediaDevices.enumerateDevices === 'function') {
          const all = await navigator.mediaDevices.enumerateDevices().catch(() => []);
          const cams = all.filter((d) => d.kind === 'videoinput');
          setVideoDevices(cams);
        }
      } catch (err) {
        if (!mountedRef.current) return;
        const name = (err as { name?: string })?.name ?? '';
        if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
          setError('Camera permission was denied.');
        } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
          setError('No camera detected on this device.');
        } else {
          setError(formatErrorMessage(err, 'Unable to start camera.'));
        }
      } finally {
        if (mountedRef.current) setLoading(false);
      }
    },
    [isAndroidNative, stopStream],
  );

  useEffect(() => {
    if (isAndroidNative) return;
    void startWebCamera(facing, activeDeviceId);
  }, [isAndroidNative, facing, activeDeviceId, startWebCamera]);

  async function handleToggleTorch() {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track || !torchSupported) return;
    const next = !torchOn;
    try {
      await track.applyConstraints({
        advanced: [{ torch: next } as MediaTrackConstraintSet],
      });
      setTorchOn(next);
    } catch {
      setTorchSupported(false);
    }
  }

  function handleSwitchWebCamera() {
    if (videoDevices.length > 1) {
      const effectiveId = activeDeviceId ?? currentTrackDeviceIdRef.current;
      const currentIdx = effectiveId
        ? videoDevices.findIndex((d) => d.deviceId === effectiveId)
        : 0;
      const nextIdx =
        currentIdx >= 0 ? (currentIdx + 1) % videoDevices.length : 1;
      const nextDev = videoDevices[nextIdx]!;
      setActiveDeviceId(nextDev.deviceId);
    } else {
      setActiveDeviceId(null);
      setFacing((prev) => (prev === 'environment' ? 'user' : 'environment'));
    }
  }

  async function handleWebShutter() {
    const video = videoRef.current;
    if (!video) return;
    const vw = video.videoWidth || 1280;
    const vh = video.videoHeight || 720;
    const maxEdge = 1600;
    const scale = Math.min(1, maxEdge / Math.max(vw, vh));
    const outW = Math.max(1, Math.round(vw * scale));
    const outH = Math.max(1, Math.round(vh * scale));

    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      setError('Could not capture photo.');
      return;
    }

    if (facing === 'user' && !activeDeviceId) {
      ctx.translate(outW, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(video, 0, 0, outW, outH);

    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', 0.9),
    );
    if (!blob) {
      setError('Could not encode captured photo.');
      return;
    }

    stopStream();
    const file = new File([blob], `dela-camera-${Date.now()}.jpg`, {
      type: 'image/jpeg',
    });
    const previewUrl = URL.createObjectURL(file);
    if (capturedUrlRef.current) {
      URL.revokeObjectURL(capturedUrlRef.current);
    }
    capturedUrlRef.current = previewUrl;
    setCapturedPhoto({ file, previewUrl });
  }

  function handleRetakeWebPhoto() {
    clearCapturedPhoto();
    void startWebCamera(facing, activeDeviceId);
  }

  function handleConfirmWebPhoto() {
    if (!capturedPhoto) return;
    const file = capturedPhoto.file;
    clearCapturedPhoto();
    onUsePhoto(file);
  }

  // While native Android Camera2 activity is launching/open, render only minimal error/fallback UI if needed
  if (isAndroidNative && !error) {
    return (
      <div
        className="modal-backdrop"
        role="dialog"
        aria-modal="true"
        aria-label="Camera"
      >
        <div
          className="dela-card modal-card"
          style={{
            maxWidth: 280,
            textAlign: 'center',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 12,
          }}
        >
          <Camera size={22} />
          <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
            {loading ? 'Opening camera…' : 'Preparing photo…'}
          </div>
          <button
            type="button"
            className="dela-button dela-button--ghost minimal-sm-btn"
            onClick={onCancel}
          >
            Cancel
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Camera"
    >
      <div
        className="dela-card modal-card"
        style={{
          maxWidth: 500,
          width: '94vw',
          padding: 16,
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 8,
              fontSize: 14,
              fontWeight: 600,
            }}
          >
            <Camera size={16} /> Camera
          </span>
          <button
            type="button"
            className="studio-icon-btn"
            aria-label="Close camera"
            onClick={() => {
              stopStream();
              onCancel();
            }}
          >
            <X size={16} />
          </button>
        </div>

        {error && (
          <div className="dela-alert dela-alert--error" role="alert">
            {error}
          </div>
        )}

        {isAndroidNative ? (
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
            {onFallbackUpload && (
              <button
                type="button"
                className="dela-button dela-button--secondary"
                onClick={() => {
                  onCancel();
                  onFallbackUpload();
                }}
              >
                <Upload size={14} /> Upload Photo
              </button>
            )}
            <button
              type="button"
              className="dela-button dela-button--primary"
              disabled={loading}
              onClick={() => void launchAndroidDirect()}
            >
              <Camera size={14} /> Retry
            </button>
          </div>
        ) : (
          <>
            <div
              style={{
                position: 'relative',
                borderRadius: 16,
                overflow: 'hidden',
                background: '#08090c',
                minHeight: 280,
                maxHeight: '56vh',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              {capturedPhoto ? (
                <img
                  src={capturedPhoto.previewUrl}
                  alt="Captured photo preview"
                  style={{
                    width: '100%',
                    maxHeight: '56vh',
                    objectFit: 'contain',
                    display: 'block',
                  }}
                />
              ) : (
                <video
                  ref={videoRef}
                  playsInline
                  muted
                  autoPlay
                  style={{
                    width: '100%',
                    maxHeight: '56vh',
                    objectFit: 'cover',
                    transform:
                      facing === 'user' && !activeDeviceId ? 'scaleX(-1)' : undefined,
                    display: error ? 'none' : 'block',
                  }}
                />
              )}
              {!capturedPhoto && loading && !error && (
                <div
                  style={{
                    position: 'absolute',
                    inset: 0,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: '#fff',
                    fontSize: 13,
                    background: 'rgba(0,0,0,0.45)',
                  }}
                >
                  Starting camera…
                </div>
              )}
              {!capturedPhoto && !error && !loading && (
                <div
                  style={{
                    position: 'absolute',
                    bottom: 14,
                    left: 0,
                    right: 0,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 20,
                  }}
                >
                  {torchSupported && (
                    <button
                      type="button"
                      className="minimal-icon-btn"
                      onClick={() => void handleToggleTorch()}
                      aria-label="Toggle flash"
                      aria-pressed={torchOn}
                      style={{
                        background: torchOn ? 'var(--accent)' : 'rgba(14,15,18,0.72)',
                        color: '#fff',
                        borderColor: 'rgba(255,255,255,0.2)',
                      }}
                    >
                      {torchOn ? <Zap size={16} /> : <ZapOff size={16} />}
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label="Capture photo"
                    onClick={() => void handleWebShutter()}
                    style={{
                      width: 62,
                      height: 62,
                      borderRadius: '50%',
                      border: '3px solid #fff',
                      background: 'rgba(255,255,255,0.18)',
                      padding: 5,
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    <span
                      style={{
                        width: '100%',
                        height: '100%',
                        borderRadius: '50%',
                        background: '#fff',
                        display: 'block',
                      }}
                    />
                  </button>
                  <button
                    type="button"
                    className="minimal-icon-btn"
                    onClick={handleSwitchWebCamera}
                    aria-label="Switch camera"
                    title="Switch camera"
                    style={{
                      background: 'rgba(14,15,18,0.72)',
                      color: '#fff',
                      borderColor: 'rgba(255,255,255,0.2)',
                    }}
                  >
                    <RefreshCw size={16} />
                  </button>
                </div>
              )}
            </div>

            {capturedPhoto && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                }}
              >
                <button
                  type="button"
                  className="dela-button dela-button--secondary"
                  style={{ height: 38 }}
                  onClick={handleRetakeWebPhoto}
                >
                  <RotateCcw size={14} /> Retake
                </button>
                <button
                  type="button"
                  className="dela-button dela-button--primary"
                  style={{ height: 38 }}
                  onClick={handleConfirmWebPhoto}
                >
                  <Check size={15} /> Use Photo
                </button>
              </div>
            )}

            {error && (
              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                {onFallbackUpload && (
                  <button
                    type="button"
                    className="dela-button dela-button--primary"
                    onClick={() => {
                      stopStream();
                      onCancel();
                      onFallbackUpload();
                    }}
                  >
                    <Upload size={14} /> Upload Photo
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
