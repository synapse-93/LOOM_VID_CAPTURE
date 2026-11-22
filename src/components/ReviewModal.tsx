import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Download,
  RotateCcw,
  ChevronDown,
  ChevronUp,
  Upload,
  Check,
  Copy,
  AlertTriangle,
  CheckCircle,
} from 'lucide-react';
import { RecorderResult, formatDurationMMSS } from '../lib/cameraRecorder';

export interface CaptureAudit {
  usableSharpFrames: number;
  avgSharpness: number;
  avgTexture: number;
  orientationFlipped: boolean;
}

interface ReviewModalProps {
  result: RecorderResult;
  audit: CaptureAudit;
  onNewRecording: () => void;
}

const WORKER_URL_KEY = 'loom_worker_url';

function normalizeUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

export const ReviewModal: React.FC<ReviewModalProps> = ({
  result,
  audit,
  onNewRecording,
}) => {
  const objectUrl = useMemo(() => URL.createObjectURL(result.blob), [result.blob]);

  // Revoke object URL immediately when modal unmounts or result changes to free mobile RAM
  useEffect(() => {
    return () => {
      URL.revokeObjectURL(objectUrl);
    };
  }, [objectUrl]);

  // Collapsible Direct GPU Worker Upload Drawer
  const [uploadOpen, setUploadOpen] = useState(false);
  const [workerUrl, setWorkerUrl] = useState<string>(() => {
    if (typeof window === 'undefined') return '';
    try {
      return normalizeUrl(window.localStorage.getItem(WORKER_URL_KEY) || '');
    } catch {
      return '';
    }
  });
  const [targetLengthMm, setTargetLengthMm] = useState<string>('200');
  const [uploadState, setUploadState] = useState<'IDLE' | 'UPLOADING' | 'DONE' | 'ERROR'>('IDLE');
  const [uploadProgress, setUploadProgress] = useState<number>(0);
  const [uploadedJobId, setUploadedJobId] = useState<string>('');
  const [uploadError, setUploadError] = useState<string>('');
  const [copiedJobId, setCopiedJobId] = useState(false);
  const xhrRef = useRef<XMLHttpRequest | null>(null);

  useEffect(() => {
    return () => {
      if (xhrRef.current) {
        xhrRef.current.abort();
        xhrRef.current = null;
      }
    };
  }, []);

  const sizeMb = (result.sizeBytes / (1024 * 1024)).toFixed(1);
  const extUpper = result.extension.toUpperCase();

  // Quality Verdict Evaluation
  const isCriticalFail =
    audit.usableSharpFrames < 15 || audit.avgSharpness < 35 || result.durationSec < 4;
  const isPass =
    !isCriticalFail &&
    !audit.orientationFlipped &&
    audit.usableSharpFrames >= 40 &&
    audit.avgSharpness >= 45;

  const verdictLabel = isPass ? 'PASS' : 'RETAKE ADVISED';
  const verdictColor = isPass ? '#10B981' : isCriticalFail ? '#EF4444' : '#F59E0B';

  let verdictReason =
    audit.usableSharpFrames >= 75
      ? '75+ clean keyframes banked for COLMAP + 2DGS.'
      : 'Clean scan ready for LOOM frame extraction.';

  if (!isPass) {
    if (audit.orientationFlipped) {
      verdictReason = 'Phone orientation changed mid-recording.';
    } else if (audit.avgSharpness < 45) {
      verdictReason = 'High motion blur detected — orbit slower.';
    } else if (audit.usableSharpFrames < 40) {
      verdictReason = `Only ${audit.usableSharpFrames} sharp frames banked (target 75+).`;
    } else {
      verdictReason = 'Recording too short for full 360° coverage.';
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

  const handleNewRecording = () => {
    if (xhrRef.current) {
      xhrRef.current.abort();
      xhrRef.current = null;
    }
    URL.revokeObjectURL(objectUrl);
    onNewRecording();
  };

  const handleDirectUpload = () => {
    const cleanUrl = normalizeUrl(workerUrl);
    if (!cleanUrl) {
      setUploadError('Enter a valid LOOM GPU worker URL.');
      setUploadState('ERROR');
      return;
    }

    try {
      window.localStorage.setItem(WORKER_URL_KEY, cleanUrl);
    } catch {
      // Ignore storage error
    }
    setWorkerUrl(cleanUrl);
    setUploadError('');
    setUploadedJobId('');
    setUploadProgress(0);
    setUploadState('UPLOADING');

    const formData = new FormData();
    formData.append('file', result.blob, result.filename);
    formData.append('target_length_mm', String(Math.max(10, Number(targetLengthMm) || 200)));
    formData.append('turbo', 'false');

    const xhr = new XMLHttpRequest();
    xhrRef.current = xhr;

    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable && evt.total > 0) {
        setUploadProgress(Math.round((evt.loaded / evt.total) * 100));
      }
    };

    xhr.onload = () => {
      xhrRef.current = null;
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const parsed = JSON.parse(xhr.responseText) as { job_id?: string; id?: string };
          setUploadedJobId(parsed.job_id || parsed.id || 'QUEUED');
        } catch {
          setUploadedJobId('QUEUED');
        }
        setUploadProgress(100);
        setUploadState('DONE');
      } else {
        setUploadError(`HTTP ${xhr.status}: ${xhr.statusText || 'Worker rejected upload.'}`);
        setUploadState('ERROR');
      }
    };

    xhr.onerror = () => {
      xhrRef.current = null;
      setUploadError('Network error — verify worker tunnel URL and CORS.');
      setUploadState('ERROR');
    };

    xhr.open('POST', `${cleanUrl}/api/reconstruct`, true);
    xhr.send(formData);
  };

  const handleCopyJobId = () => {
    if (!uploadedJobId) return;
    navigator.clipboard.writeText(uploadedJobId).catch(() => {});
    setCopiedJobId(true);
    setTimeout(() => setCopiedJobId(false), 1800);
  };

  return (
    <div className="fixed inset-0 z-50 bg-[#0C0D0F] flex flex-col safe-area-shell overflow-hidden">
      {/* Review Header */}
      <div className="h-[44px] bg-[#131518] border-b border-[#262930] px-3 flex items-center justify-between shrink-0">
        <div className="flex items-center gap-2 font-mono text-xs">
          <span className="text-[#ECEEF2] font-medium tracking-wider">CAPTURE REVIEW</span>
          <span className="text-[#8A909E] text-[10px] truncate max-w-[150px]">
            {result.filename}
          </span>
        </div>
        <span
          className="px-2 py-0.5 rounded border font-mono text-[10px] font-semibold tracking-wider"
          style={{
            color: verdictColor,
            borderColor: verdictColor,
            backgroundColor: '#0C0D0F',
          }}
        >
          {verdictLabel}
        </span>
      </div>

      {/* Scrollable Review Body */}
      <div className="flex-1 overflow-y-auto px-3 py-3 space-y-3 max-w-xl w-full mx-auto">
        {/* Video Playback Preview */}
        <div className="w-full bg-[#08090A] border border-[#262930] rounded overflow-hidden">
          <video
            src={objectUrl}
            controls
            playsInline
            preload="metadata"
            className="w-full max-h-[36dvh] object-contain bg-[#08090A] block"
          />
        </div>

        {/* Verdict Diagnostic Strip */}
        <div className="bg-[#131518] border border-[#262930] rounded px-3 py-2 flex items-center gap-2 font-mono text-[11px]">
          {isPass ? (
            <CheckCircle className="w-4 h-4 shrink-0 text-[#10B981]" />
          ) : (
            <AlertTriangle
              className="w-4 h-4 shrink-0"
              style={{ color: verdictColor }}
            />
          )}
          <span className="text-[#ECEEF2] leading-snug">{verdictReason}</span>
        </div>

        {/* Scan Audit Telemetry Grid */}
        <div className="grid grid-cols-3 gap-1.5 font-mono">
          <div className="bg-[#131518] border border-[#262930] rounded p-2">
            <span className="text-[10px] text-[#8A909E] block uppercase">DURATION</span>
            <span className="text-sm font-medium text-[#ECEEF2] tabular-nums">
              {formatDurationMMSS(result.durationSec)}
            </span>
          </div>

          <div className="bg-[#131518] border border-[#262930] rounded p-2">
            <span className="text-[10px] text-[#8A909E] block uppercase">FILE SIZE</span>
            <span className="text-sm font-medium text-[#ECEEF2] tabular-nums">
              {sizeMb} MB
            </span>
          </div>

          <div className="bg-[#131518] border border-[#262930] rounded p-2">
            <span className="text-[10px] text-[#8A909E] block uppercase">SHARP FRAMES</span>
            <span
              className="text-sm font-medium tabular-nums"
              style={{
                color:
                  audit.usableSharpFrames >= 75
                    ? '#10B981'
                    : audit.usableSharpFrames >= 40
                    ? '#ECEEF2'
                    : '#F59E0B',
              }}
            >
              {audit.usableSharpFrames} FR
            </span>
          </div>

          <div className="bg-[#131518] border border-[#262930] rounded p-2 col-span-1">
            <span className="text-[10px] text-[#8A909E] block uppercase">AVG SHARP</span>
            <span className="text-sm font-medium text-[#ECEEF2] tabular-nums">
              {audit.avgSharpness}/100
            </span>
          </div>

          <div className="bg-[#131518] border border-[#262930] rounded p-2 col-span-1">
            <span className="text-[10px] text-[#8A909E] block uppercase">AVG TEX</span>
            <span className="text-sm font-medium text-[#ECEEF2] tabular-nums">
              {audit.avgTexture}%
            </span>
          </div>

          <div className="bg-[#131518] border border-[#262930] rounded p-2 col-span-1">
            <span className="text-[10px] text-[#8A909E] block uppercase">FORMAT</span>
            <span className="text-sm font-medium text-[#ECEEF2]">.{extUpper}</span>
          </div>
        </div>

        {/* Collapsible Direct Upload to GPU Worker Drawer */}
        <div className="bg-[#131518] border border-[#262930] rounded overflow-hidden font-mono">
          <button
            type="button"
            onClick={() => setUploadOpen((v) => !v)}
            className="w-full px-3 py-2.5 flex items-center justify-between text-xs text-[#ECEEF2] hover:bg-[#1A1D21] transition"
          >
            <span className="flex items-center gap-2 tracking-wider text-[11px]">
              <Upload className="w-3.5 h-3.5 text-[#8A909E]" />
              DIRECT UPLOAD TO GPU WORKER
            </span>
            {uploadOpen ? (
              <ChevronUp className="w-4 h-4 text-[#8A909E]" />
            ) : (
              <ChevronDown className="w-4 h-4 text-[#8A909E]" />
            )}
          </button>

          {uploadOpen && (
            <div className="px-3 pb-3 pt-1 border-t border-[#262930] space-y-2.5 text-xs">
              <div>
                <label className="text-[10px] text-[#8A909E] uppercase tracking-wider block mb-1">
                  WORKER TUNNEL URL (LOCALSTORAGE)
                </label>
                <input
                  type="url"
                  value={workerUrl}
                  onChange={(e) => setWorkerUrl(e.target.value)}
                  placeholder="https://xxxx.trycloudflare.com"
                  className="w-full bg-[#0C0D0F] border border-[#262930] rounded px-2.5 py-2 text-xs text-[#ECEEF2] placeholder-[#8A909E]/60 focus:outline-none focus:border-[#ECEEF2] select-text"
                />
              </div>

              <div className="flex items-end gap-2">
                <div className="w-28">
                  <label className="text-[10px] text-[#8A909E] uppercase tracking-wider block mb-1">
                    TARGET MM
                  </label>
                  <input
                    type="number"
                    min={10}
                    max={2000}
                    value={targetLengthMm}
                    onChange={(e) => setTargetLengthMm(e.target.value)}
                    className="w-full bg-[#0C0D0F] border border-[#262930] rounded px-2.5 py-2 text-xs text-[#ECEEF2] tabular-nums focus:outline-none focus:border-[#ECEEF2] select-text"
                  />
                </div>

                <button
                  type="button"
                  disabled={uploadState === 'UPLOADING'}
                  onClick={handleDirectUpload}
                  className={`flex-1 h-[34px] rounded border border-[#262930] bg-[#1A1D21] hover:bg-[#262930] text-[#ECEEF2] text-[11px] font-medium transition flex items-center justify-center gap-1.5 ${
                    uploadState === 'UPLOADING' ? 'opacity-60 cursor-not-allowed' : ''
                  }`}
                >
                  <Upload className="w-3.5 h-3.5" />
                  {uploadState === 'UPLOADING'
                    ? `UPLOADING ${uploadProgress}%`
                    : 'POST /api/reconstruct'}
                </button>
              </div>

              {uploadState === 'UPLOADING' && (
                <div className="w-full h-1.5 bg-[#0C0D0F] border border-[#262930] rounded overflow-hidden">
                  <div
                    className="h-full bg-[#10B981] transition-all duration-150"
                    style={{ width: `${uploadProgress}%` }}
                  />
                </div>
              )}

              {uploadState === 'DONE' && uploadedJobId && (
                <div className="bg-[#0C0D0F] border border-[#10B981] rounded px-2.5 py-2 flex items-center justify-between gap-2 text-[11px]">
                  <span className="text-[#10B981] truncate">
                    JOB QUEUED: <strong className="text-[#ECEEF2]">{uploadedJobId}</strong>
                  </span>
                  <button
                    type="button"
                    onClick={handleCopyJobId}
                    className="px-2 py-0.5 rounded bg-[#1A1D21] border border-[#262930] text-[#ECEEF2] text-[10px] flex items-center gap-1 shrink-0"
                  >
                    {copiedJobId ? (
                      <Check className="w-3 h-3 text-[#10B981]" />
                    ) : (
                      <Copy className="w-3 h-3" />
                    )}
                    {copiedJobId ? 'COPIED' : 'COPY'}
                  </button>
                </div>
              )}

              {uploadState === 'ERROR' && uploadError && (
                <div className="bg-[#0C0D0F] border border-[#EF4444] rounded px-2.5 py-1.5 text-[11px] text-[#EF4444]">
                  {uploadError}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Bottom Sticky Export Action Bar */}
      <div className="bg-[#131518] border-t border-[#262930] px-3 py-3 space-y-2 shrink-0">
        <div className="max-w-xl mx-auto flex flex-col gap-2">
          <button
            type="button"
            onClick={handleDownload}
            className="h-12 w-full rounded bg-[#ECEEF2] hover:bg-white text-[#0C0D0F] font-mono text-sm font-medium transition flex items-center justify-center gap-2"
          >
            <Download className="w-4 h-4" />
            DOWNLOAD VIDEO (.{extUpper})
          </button>

          <button
            type="button"
            onClick={handleNewRecording}
            className="h-10 w-full rounded bg-[#1A1D21] hover:bg-[#262930] border border-[#262930] text-[#ECEEF2] font-mono text-xs font-medium transition flex items-center justify-center gap-2"
          >
            <RotateCcw className="w-3.5 h-3.5 text-[#8A909E]" />
            NEW RECORDING
          </button>
        </div>
      </div>
    </div>
  );
};
