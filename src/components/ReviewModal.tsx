import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Download,
  RotateCcw,
  Upload,
  AlertTriangle,
  CheckCircle,
} from 'lucide-react';
import { RecorderResult, formatDurationMMSS } from '../lib/cameraRecorder';
import { UploadHandle, uploadReconstruction } from '../lib/api';

export interface CaptureAudit {
  usableSharpFrames: number;
  avgSharpness: number;
  avgTexture: number;
  avgGlareRatio: number;
  orientationFlipped: boolean;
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
  const glarePct = Math.round(audit.avgGlareRatio * 100);

  // Verdict based on banked sharp frames + glare + orientation
  const isCriticalFail =
    audit.usableSharpFrames < 25 || audit.avgSharpness < 35 || result.durationSec < 5;
  const highGlare = audit.avgGlareRatio > 0.16;
  const isPass =
    !isCriticalFail &&
    !audit.orientationFlipped &&
    !highGlare &&
    audit.usableSharpFrames >= 65 &&
    audit.avgSharpness >= 45;

  const verdictLabel = isPass ? 'PASS' : 'RETAKE ADVISED';
  const verdictColor = isPass ? '#10B981' : isCriticalFail ? '#EF4444' : '#F59E0B';

  let verdictReason =
    audit.usableSharpFrames >= 130
      ? '130+ sharp keyframes banked — ideal for 100% single-model SfM + 2DGS.'
      : 'Clean capture ready for LOOM 130-frame reconstruction.';

  if (!isPass) {
    if (audit.orientationFlipped) {
      verdictReason = 'Phone orientation rotated mid-scan — COLMAP requires fixed aspect ratio.';
    } else if (highGlare) {
      verdictReason = `High specular glare (${glarePct}%) — diffuse room light and turn flash off.`;
    } else if (audit.avgSharpness < 45) {
      verdictReason = 'Motion blur detected — orbit slower for crisp 90° corner turns.';
    } else if (audit.usableSharpFrames < 65) {
      verdictReason = `Only ${audit.usableSharpFrames} / 130 sharp frames banked — orbit 2 full rings slowly.`;
    } else {
      verdictReason = 'Capture too short for full 360° coverage.';
    }
  }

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
      <div className="h-[48px] bg-[#131518] border-b border-[#262930] px-3 flex items-center justify-between shrink-0">
        <div className="flex items-center gap-2 font-mono text-xs min-w-0">
          <span className="text-[#ECEEF2] font-medium tracking-wider shrink-0">SCAN REVIEW</span>
          <span className="text-[#8A909E] text-[10px] truncate">{result.filename}</span>
        </div>
        <span
          className="px-2 py-0.5 rounded border font-mono text-[10px] font-semibold tracking-wider shrink-0"
          style={{
            color: verdictColor,
            borderColor: verdictColor,
            backgroundColor: '#0C0D0F',
          }}
        >
          {verdictLabel}
        </span>
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto px-3 py-3 space-y-3 max-w-xl w-full mx-auto">
        <div className="w-full bg-[#08090A] border border-[#262930] rounded overflow-hidden">
          <video
            src={objectUrl}
            controls
            playsInline
            preload="metadata"
            className="w-full max-h-[34dvh] object-contain bg-[#08090A] block"
          />
        </div>

        {/* Verdict Banner */}
        <div className="bg-[#131518] border border-[#262930] rounded px-3 py-2 flex items-center gap-2 font-mono text-[11px]">
          {isPass ? (
            <CheckCircle className="w-4 h-4 shrink-0 text-[#10B981]" />
          ) : (
            <AlertTriangle className="w-4 h-4 shrink-0" style={{ color: verdictColor }} />
          )}
          <span className="text-[#ECEEF2] leading-snug">{verdictReason}</span>
        </div>

        {/* Telemetry Grid */}
        <div className="grid grid-cols-3 gap-1.5 font-mono">
          <div className="bg-[#131518] border border-[#262930] rounded p-2">
            <span className="text-[10px] text-[#8A909E] block uppercase">DURATION</span>
            <span className="text-sm font-medium text-[#ECEEF2] tabular-nums">
              {formatDurationMMSS(result.durationSec)}
            </span>
          </div>
          <div className="bg-[#131518] border border-[#262930] rounded p-2">
            <span className="text-[10px] text-[#8A909E] block uppercase">FILE SIZE</span>
            <span className="text-sm font-medium text-[#ECEEF2] tabular-nums">{sizeMb} MB</span>
          </div>
          <div className="bg-[#131518] border border-[#262930] rounded p-2">
            <span className="text-[10px] text-[#8A909E] block uppercase">SHARP FRAMES</span>
            <span
              className="text-sm font-medium tabular-nums"
              style={{
                color:
                  audit.usableSharpFrames >= 130
                    ? '#10B981'
                    : audit.usableSharpFrames >= 65
                    ? '#ECEEF2'
                    : '#F59E0B',
              }}
            >
              {audit.usableSharpFrames} / 130
            </span>
          </div>
          <div className="bg-[#131518] border border-[#262930] rounded p-2">
            <span className="text-[10px] text-[#8A909E] block uppercase">AVG SHARP</span>
            <span className="text-sm font-medium text-[#ECEEF2] tabular-nums">
              {audit.avgSharpness}/100
            </span>
          </div>
          <div className="bg-[#131518] border border-[#262930] rounded p-2">
            <span className="text-[10px] text-[#8A909E] block uppercase">AVG GLARE</span>
            <span
              className="text-sm font-medium tabular-nums"
              style={{ color: highGlare ? '#F59E0B' : '#10B981' }}
            >
              {glarePct}%
            </span>
          </div>
          <div className="bg-[#131518] border border-[#262930] rounded p-2">
            <span className="text-[10px] text-[#8A909E] block uppercase">FORMAT</span>
            <span className="text-sm font-medium text-[#ECEEF2]">.{extUpper}</span>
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

      {/* Bottom Action Bar */}
      <div className="bg-[#131518] border-t border-[#262930] px-3 py-3 shrink-0">
        <div className="max-w-xl mx-auto space-y-2">
          <button
            type="button"
            disabled={uploadState === 'UPLOADING'}
            onClick={() => void handleSendToWorker()}
            className="h-12 w-full rounded bg-[#ECEEF2] hover:bg-white text-[#0C0D0F] font-mono text-sm font-semibold flex items-center justify-center gap-2 disabled:opacity-50"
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
        </div>
      </div>
    </div>
  );
};
