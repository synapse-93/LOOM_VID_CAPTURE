import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Download,
  RotateCcw,
  Upload,
  AlertTriangle,
  CheckCircle,
  XCircle,
} from 'lucide-react';
import { RecorderResult, formatDurationMMSS } from '../lib/cameraRecorder';
import { UploadHandle, uploadReconstruction } from '../lib/api';

export interface CaptureAudit {
  sharpFramesBanked: number;
  totalSampledFrames: number;
  blurFrameCount: number;
  glareFrameCount: number;
  plainTableFrameCount: number;
  blurRatePct: number;
  glareRatePct: number;
  plainTableRatePct: number;
  ring1Count: number;
  ring2Count: number;
  ring1Sectors: boolean[];
  ring2Sectors: boolean[];
  sensorsAvailable: boolean;
  orientationFlipped: boolean;
}

type VerdictTier = 'READY' | 'RISKY' | 'RETAKE';

interface ScanVerdict {
  tier: VerdictTier;
  label: string;
  color: string;
  reason: string;
}

interface ReviewModalProps {
  result: RecorderResult;
  audit: CaptureAudit;
  apiBaseUrl: string;
  workerOnline: boolean;
  targetLengthMm: number;
  onTargetLengthChange: (mm: number) => void;
  onJobCreated: (jobId: string) => void;
  onRetake: () => void;
}

const SCALE_PRESETS = [
  { label: 'Cube 57', mm: 57 },
  { label: 'Bottle 120', mm: 120 },
  { label: 'Box 200', mm: 200 },
] as const;

function evaluateScanVerdict(audit: CaptureAudit): ScanVerdict {
  const {
    sharpFramesBanked,
    blurRatePct,
    glareRatePct,
    plainTableRatePct,
    ring1Count,
    ring2Count,
    sensorsAvailable,
    orientationFlipped,
  } = audit;

  // Tier 3: RETAKE REQUIRED (#EF4444)
  if (sharpFramesBanked < 60 || blurRatePct > 45) {
    const reason =
      blurRatePct > 45
        ? `Severe motion blur (${blurRatePct}% blurred) — orbit slower to prevent SfM splits.`
        : `Only ${sharpFramesBanked} / 130 sharp frames banked — too few keyframes for reconstruction.`;
    return {
      tier: 'RETAKE',
      label: 'RETAKE REQUIRED',
      color: '#EF4444',
      reason,
    };
  }

  // Tier 1: READY TO BUILD (#10B981)
  const sensorsPass = !sensorsAvailable || (ring1Count >= 9 && ring2Count >= 3);
  const isReady =
    sharpFramesBanked >= 100 &&
    blurRatePct <= 25 &&
    glareRatePct <= 20 &&
    sensorsPass &&
    !orientationFlipped;

  if (isReady) {
    return {
      tier: 'READY',
      label: 'READY TO BUILD',
      color: '#10B981',
      reason:
        sharpFramesBanked >= 130
          ? 'Full sharp keyframe bank and clean lighting — ready for single-model SfM + 2DGS.'
          : 'Strong orbit coverage and sharp frames — ready for LOOM 3D reconstruction.',
    };
  }

  // Tier 2: RISKY SCAN (#F59E0B) — exact 1-line reason
  let reason = 'Borderline scan quality — retake recommended for cleaner geometry.';
  if (orientationFlipped) {
    reason = 'Phone orientation rotated mid-scan — COLMAP requires fixed aspect ratio.';
  } else if (sensorsAvailable && ring2Count < 3) {
    reason = 'Top cap under-scanned — may cap with a dome or top void.';
  } else if (sensorsAvailable && ring1Count < 9) {
    reason = `Side orbit incomplete (${ring1Count}/12 sectors) — back wall may split or drop.`;
  } else if (glareRatePct > 20) {
    reason = `High glare (${glareRatePct}% of frames) — may cause specular crinkling.`;
  } else if (blurRatePct > 25) {
    reason = `Elevated motion blur (${blurRatePct}% of frames) — edges may soften.`;
  } else if (plainTableRatePct > 40) {
    reason = 'Plain background detected — place a printed sheet under object to anchor poses.';
  } else if (sharpFramesBanked < 100) {
    reason = `Borderline sharp frames (${sharpFramesBanked} / 130) — longer orbit improves detail.`;
  }

  return {
    tier: 'RISKY',
    label: 'RISKY SCAN',
    color: '#F59E0B',
    reason,
  };
}

export const ReviewModal: React.FC<ReviewModalProps> = ({
  result,
  audit,
  apiBaseUrl,
  workerOnline,
  targetLengthMm,
  onTargetLengthChange,
  onJobCreated,
  onRetake,
}) => {
  const objectUrl = useMemo(() => URL.createObjectURL(result.blob), [result.blob]);

  useEffect(() => {
    return () => {
      URL.revokeObjectURL(objectUrl);
    };
  }, [objectUrl]);

  const [turbo, setTurbo] = useState(false);
  const [uploadState, setUploadState] = useState<'IDLE' | 'UPLOADING' | 'ERROR'>('IDLE');
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadError, setUploadError] = useState('');
  const uploadHandleRef = useRef<UploadHandle | null>(null);

  useEffect(() => {
    return () => {
      if (uploadHandleRef.current) {
        uploadHandleRef.current.abort();
        uploadHandleRef.current = null;
      }
    };
  }, []);

  const sizeMb = (result.sizeBytes / (1024 * 1024)).toFixed(1);
  const extUpper = result.extension.toUpperCase();
  const verdict = useMemo(() => evaluateScanVerdict(audit), [audit]);

  const sharpColor =
    audit.sharpFramesBanked >= 110
      ? '#10B981'
      : audit.sharpFramesBanked >= 70
      ? '#F59E0B'
      : '#EF4444';

  const ring1Color = !audit.sensorsAvailable
    ? '#8A909E'
    : audit.ring1Count >= 9
    ? '#10B981'
    : audit.ring1Count >= 6
    ? '#F59E0B'
    : '#EF4444';

  const ring2Warn = audit.sensorsAvailable && audit.ring2Count < 3;
  const ring2Color = !audit.sensorsAvailable
    ? '#8A909E'
    : audit.ring2Count >= 3
    ? '#10B981'
    : '#F59E0B';

  const glareBlurColor =
    audit.blurRatePct > 45
      ? '#EF4444'
      : audit.blurRatePct > 25 || audit.glareRatePct > 20
      ? '#F59E0B'
      : '#10B981';

  const handleDownload = () => {
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = result.filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  const handleRetake = () => {
    if (uploadHandleRef.current) {
      uploadHandleRef.current.abort();
      uploadHandleRef.current = null;
    }
    URL.revokeObjectURL(objectUrl);
    onRetake();
  };

  const handleSendToWorker = async () => {
    if (uploadState === 'UPLOADING') return;
    setUploadError('');
    setUploadProgress(0);
    setUploadState('UPLOADING');

    const handle = uploadReconstruction(apiBaseUrl, {
      file: result.blob,
      filename: result.filename,
      targetLengthMm: Math.max(5, targetLengthMm || 120),
      turbo,
      onProgress: (pct) => setUploadProgress(pct),
    });
    uploadHandleRef.current = handle;

    try {
      const created = await handle.promise;
      uploadHandleRef.current = null;
      URL.revokeObjectURL(objectUrl);
      onJobCreated(created.job_id);
    } catch (err: unknown) {
      uploadHandleRef.current = null;
      const msg = err instanceof Error ? err.message : 'Upload failed.';
      setUploadError(msg);
      setUploadState('ERROR');
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-[#0C0D0F] flex flex-col safe-area-shell overflow-hidden">
      {/* Header */}
      <div className="h-[48px] bg-[#131518] border-b border-[#262930] px-3 flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 font-mono text-xs min-w-0">
          <span className="text-[#ECEEF2] font-medium tracking-wider shrink-0">
            SCAN QUALITY GATE
          </span>
          <span className="text-[#8A909E] text-[10px] truncate tabular-nums">
            {formatDurationMMSS(result.durationSec)} · {sizeMb} MB · .{extUpper}
          </span>
        </div>
        <span
          className="px-2 py-0.5 rounded border font-mono text-[10px] font-semibold tracking-wider shrink-0"
          style={{
            color: verdict.color,
            borderColor: verdict.color,
            backgroundColor: '#0C0D0F',
          }}
        >
          {verdict.label}
        </span>
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto px-3 py-3 space-y-3 max-w-xl w-full mx-auto">
        <div className="w-full bg-[#0C0D0F] border border-[#262930] rounded overflow-hidden">
          <video
            src={objectUrl}
            controls
            playsInline
            preload="metadata"
            className="w-full max-h-[30dvh] object-contain bg-[#0C0D0F] block"
          />
        </div>

        {/* Verdict Banner */}
        <div
          className="bg-[#131518] border rounded px-3 py-2 flex items-center gap-2 font-mono text-[11px]"
          style={{ borderColor: verdict.color }}
        >
          {verdict.tier === 'READY' ? (
            <CheckCircle className="w-4 h-4 shrink-0 text-[#10B981]" />
          ) : verdict.tier === 'RETAKE' ? (
            <XCircle className="w-4 h-4 shrink-0 text-[#EF4444]" />
          ) : (
            <AlertTriangle className="w-4 h-4 shrink-0 text-[#F59E0B]" />
          )}
          <span className="text-[#ECEEF2] leading-snug">{verdict.reason}</span>
        </div>

        {/* 2x2 Scan Quality Scorecard */}
        <div className="grid grid-cols-2 gap-2 font-mono">
          <div className="bg-[#131518] border border-[#262930] rounded p-2.5">
            <span className="text-[10px] text-[#8A909E] block uppercase tracking-wider">
              SHARP FRAMES
            </span>
            <span
              className="text-base font-semibold tabular-nums block mt-0.5"
              style={{ color: sharpColor }}
            >
              {audit.sharpFramesBanked} / 130
            </span>
          </div>

          <div className="bg-[#131518] border border-[#262930] rounded p-2.5">
            <span className="text-[10px] text-[#8A909E] block uppercase tracking-wider">
              SIDE ORBIT (RING 1)
            </span>
            <span
              className="text-base font-semibold tabular-nums block mt-0.5"
              style={{ color: ring1Color }}
            >
              {audit.sensorsAvailable ? `${audit.ring1Count} / 12` : 'MANUAL'}
            </span>
          </div>

          <div className="bg-[#131518] border border-[#262930] rounded p-2.5">
            <span className="text-[10px] text-[#8A909E] block uppercase tracking-wider">
              TOP CAP (RING 2)
            </span>
            <span
              className="text-base font-semibold tabular-nums block mt-0.5"
              style={{ color: ring2Color }}
            >
              {audit.sensorsAvailable ? `${audit.ring2Count} / 6` : 'MANUAL'}
            </span>
            {ring2Warn && (
              <span className="text-[9px] text-[#F59E0B] font-semibold block mt-0.5 leading-tight">
                POSSIBLE TOP DOME/VOID
              </span>
            )}
          </div>

          <div className="bg-[#131518] border border-[#262930] rounded p-2.5">
            <span className="text-[10px] text-[#8A909E] block uppercase tracking-wider">
              GLARE / BLUR
            </span>
            <span
              className="text-sm font-semibold tabular-nums block mt-1"
              style={{ color: glareBlurColor }}
            >
              {audit.glareRatePct}% glare · {audit.blurRatePct}% blur
            </span>
          </div>
        </div>

        {/* Scale & Build Mode Controls */}
        <div className="bg-[#131518] border border-[#262930] rounded p-3 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div>
              <label className="font-mono text-[10px] text-[#8A909E] uppercase tracking-wider block">
                LONGEST SIDE (MM)
              </label>
              <span className="text-[11px] text-[#8A909E]">
                1:1 real-world scale for the exported .STL
              </span>
            </div>
            <input
              type="number"
              min={5}
              max={2000}
              step="1"
              value={targetLengthMm}
              onChange={(e) => onTargetLengthChange(Math.max(5, Number(e.target.value) || 120))}
              className="w-24 bg-[#0C0D0F] border border-[#262930] rounded px-2.5 py-1.5 font-mono text-sm text-[#ECEEF2] tabular-nums text-right focus:outline-none focus:border-[#ECEEF2] select-text"
            />
          </div>

          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-1.5">
              {SCALE_PRESETS.map((preset) => (
                <button
                  key={preset.mm}
                  type="button"
                  onClick={() => onTargetLengthChange(preset.mm)}
                  className={`px-2 py-1 rounded border font-mono text-[10px] tabular-nums ${
                    targetLengthMm === preset.mm
                      ? 'bg-[#1A1D21] border-[#ECEEF2] text-[#ECEEF2]'
                      : 'bg-[#0C0D0F] border-[#262930] text-[#8A909E] hover:text-[#ECEEF2]'
                  }`}
                >
                  {preset.label}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => setTurbo((v) => !v)}
              className={`px-2.5 py-1 rounded border font-mono text-[10px] ${
                turbo
                  ? 'bg-[#1A1D21] border-[#F59E0B] text-[#F59E0B]'
                  : 'bg-[#0C0D0F] border-[#262930] text-[#8A909E] hover:text-[#ECEEF2]'
              }`}
            >
              {turbo ? 'TURBO: 68F / 3500' : 'STD: 130F / 7000'}
            </button>
          </div>

          {uploadState === 'UPLOADING' && (
            <div className="space-y-1">
              <div className="flex justify-between font-mono text-[10px] text-[#8A909E] tabular-nums">
                <span>UPLOADING TO {apiBaseUrl}</span>
                <span className="text-[#10B981]">{uploadProgress}%</span>
              </div>
              <div className="w-full h-1.5 bg-[#0C0D0F] border border-[#262930] rounded overflow-hidden">
                <div
                  className="h-full bg-[#10B981] transition-all duration-150"
                  style={{ width: `${uploadProgress}%` }}
                />
              </div>
            </div>
          )}

          {uploadState === 'ERROR' && uploadError && (
            <div className="bg-[#0C0D0F] border border-[#EF4444] rounded px-2.5 py-2 font-mono text-[11px] text-[#EF4444]">
              {uploadError}
            </div>
          )}
        </div>
      </div>

      {/* Bottom Action Bar — Verdict-Gated CTA Hierarchy */}
      <div className="bg-[#131518] border-t border-[#262930] px-3 py-3 shrink-0">
        <div className="max-w-xl mx-auto space-y-2">
          {verdict.tier === 'READY' && (
            <>
              <button
                type="button"
                disabled={uploadState === 'UPLOADING'}
                onClick={() => void handleSendToWorker()}
                className="h-12 w-full rounded bg-[#10B981] hover:bg-[#10B981]/90 text-[#0C0D0F] font-mono text-sm font-semibold flex items-center justify-center gap-2 disabled:opacity-50"
              >
                <Upload className="w-4 h-4" />
                <span>
                  {uploadState === 'UPLOADING'
                    ? `UPLOADING (${uploadProgress}%)`
                    : workerOnline
                    ? 'SEND TO GPU WORKER'
                    : 'SEND TO GPU WORKER (CHECK ENDPOINT)'}
                </span>
              </button>

              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={handleDownload}
                  className="h-10 rounded bg-[#1A1D21] hover:bg-[#262930] border border-[#262930] text-[#ECEEF2] font-mono text-xs font-medium flex items-center justify-center gap-1.5"
                >
                  <Download className="w-3.5 h-3.5 text-[#8A909E]" />
                  <span>DOWNLOAD .{extUpper}</span>
                </button>

                <button
                  type="button"
                  onClick={handleRetake}
                  className="h-10 rounded bg-[#1A1D21] hover:bg-[#262930] border border-[#262930] text-[#ECEEF2] font-mono text-xs font-medium flex items-center justify-center gap-1.5"
                >
                  <RotateCcw className="w-3.5 h-3.5 text-[#8A909E]" />
                  <span>RETAKE</span>
                </button>
              </div>
            </>
          )}

          {verdict.tier === 'RISKY' && (
            <>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={handleRetake}
                  className="h-12 rounded bg-[#ECEEF2] hover:bg-white text-[#0C0D0F] font-mono text-sm font-semibold flex items-center justify-center gap-1.5"
                >
                  <RotateCcw className="w-4 h-4" />
                  <span>RETAKE</span>
                </button>

                <button
                  type="button"
                  disabled={uploadState === 'UPLOADING'}
                  onClick={() => void handleSendToWorker()}
                  className="h-12 rounded bg-[#1A1D21] hover:bg-[#262930] border border-[#F59E0B] text-[#F59E0B] font-mono text-sm font-semibold flex items-center justify-center gap-1.5 disabled:opacity-50"
                >
                  <Upload className="w-4 h-4" />
                  <span>
                    {uploadState === 'UPLOADING' ? `UPLOADING (${uploadProgress}%)` : 'BUILD ANYWAY'}
                  </span>
                </button>
              </div>

              <button
                type="button"
                onClick={handleDownload}
                className="h-9 w-full rounded bg-[#1A1D21] hover:bg-[#262930] border border-[#262930] text-[#8A909E] hover:text-[#ECEEF2] font-mono text-xs font-medium flex items-center justify-center gap-1.5"
              >
                <Download className="w-3.5 h-3.5" />
                <span>DOWNLOAD .{extUpper}</span>
              </button>
            </>
          )}

          {verdict.tier === 'RETAKE' && (
            <>
              <button
                type="button"
                onClick={handleRetake}
                className="h-12 w-full rounded bg-[#ECEEF2] hover:bg-white text-[#0C0D0F] font-mono text-sm font-semibold flex items-center justify-center gap-2"
              >
                <RotateCcw className="w-4 h-4" />
                <span>RETAKE</span>
              </button>

              <div className="flex items-center justify-between gap-2 pt-0.5">
                <button
                  type="button"
                  onClick={handleDownload}
                  className="h-9 px-3 rounded bg-[#1A1D21] hover:bg-[#262930] border border-[#262930] text-[#8A909E] hover:text-[#ECEEF2] font-mono text-[11px] flex items-center gap-1.5"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>DOWNLOAD .{extUpper}</span>
                </button>

                <button
                  type="button"
                  disabled={uploadState === 'UPLOADING'}
                  onClick={() => void handleSendToWorker()}
                  className="px-2 py-1.5 font-mono text-[11px] text-[#8A909E] hover:text-[#ECEEF2] underline underline-offset-2 disabled:opacity-50"
                >
                  {uploadState === 'UPLOADING'
                    ? `Uploading (${uploadProgress}%)...`
                    : 'Upload Anyway'}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
