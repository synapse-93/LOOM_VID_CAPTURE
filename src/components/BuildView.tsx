import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Upload,
  Play,
  Square,
  RefreshCw,
  ChevronDown,
  ChevronUp,
  Download,
  Box,
  Check,
  AlertTriangle,
  Trash2,
  Terminal,
  X,
  ArrowDownToLine,
  Clock,
} from 'lucide-react';
import {
  JobSummary,
  NormalizedManifest,
  PIPELINE_STEPS,
  UploadHandle,
  cancelOrDeleteJob,
  fetchJob,
  fetchJobs,
  fetchManifest,
  getStlDownloadUrl,
  inferActiveStepIndex,
  normalizeManifest,
  subscribeJobStream,
  uploadReconstruction,
} from '../lib/api';

interface BuildViewProps {
  apiBaseUrl: string;
  workerOnline: boolean;
  targetLengthMm: number;
  onTargetLengthChange: (mm: number) => void;
  activeJobId: string | null;
  onSelectJob: (jobId: string | null, manifest?: NormalizedManifest | null) => void;
  onInspectJob: (jobId: string, manifest?: NormalizedManifest | null) => void;
  onOpenWorkerModal: () => void;
}

const SCALE_PRESETS = [
  { mm: 57, name: 'Cube' },
  { mm: 120, name: 'Bottle' },
  { mm: 200, name: 'Box' },
] as const;

const STAGE_SHORT_LABELS: Record<string, string> = {
  frames: 'FRAMES',
  sfm: 'SFM',
  undistort: 'UNDISTORT',
  mask: 'MASK',
  visual_hull: 'VISUAL HULL',
  '2dgs': '2DGS',
  tsdf: 'TSDF',
  export: 'STL EXPORT',
};

const MAX_LOG_LINES = 500;

function formatStatusColor(status: JobSummary['status']): string {
  switch (status) {
    case 'COMPLETED':
      return '#10B981';
    case 'RUNNING':
    case 'QUEUED':
      return '#F97316';
    case 'FAILED':
    case 'CANCELLED':
      return '#EF4444';
  }
}

function formatElapsedMMSS(totalSec: number): string {
  const safe = Math.max(0, Math.floor(totalSec));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatShortTimestamp(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function classifyLogLine(line: string): { prefix: string | null; color: string; body: string } {
  const bracketMatch = line.match(/^(\[(?:SFM|COLMAP|MASK|2DGS|TSDF|EXPORT|FRAMES|UNDISTORT|HULL|STL|ERROR|WARN)[^\]]*\])\s*(.*)$/i);
  if (bracketMatch) {
    const rawTag = bracketMatch[1].toUpperCase();
    const body = bracketMatch[2];
    if (rawTag.includes('ERROR') || rawTag.includes('FAIL')) {
      return { prefix: rawTag, color: '#EF4444', body };
    }
    if (rawTag.includes('SFM') || rawTag.includes('COLMAP')) {
      return { prefix: rawTag, color: '#F97316', body };
    }
    if (rawTag.includes('MASK') || rawTag.includes('WARN')) {
      return { prefix: rawTag, color: '#F59E0B', body };
    }
    if (rawTag.includes('2DGS') || rawTag.includes('EXPORT') || rawTag.includes('STL')) {
      return { prefix: rawTag, color: '#10B981', body };
    }
    return { prefix: rawTag, color: '#ECEEF2', body };
  }

  const lower = line.toLowerCase();
  if (lower.includes('error') || lower.includes('traceback') || lower.includes('failed')) {
    return { prefix: '[ERR]', color: '#EF4444', body: line };
  }
  if (lower.includes('sfm') || lower.includes('colmap') || lower.includes('sift') || lower.includes('mapper')) {
    return { prefix: '[SFM]', color: '#F97316', body: line };
  }
  if (lower.includes('mask') || lower.includes('rembg') || lower.includes('sam')) {
    return { prefix: '[MASK]', color: '#F59E0B', body: line };
  }
  if (lower.includes('2dgs') || lower.includes('gauss') || lower.includes('splat')) {
    return { prefix: '[2DGS]', color: '#10B981', body: line };
  }
  if (lower.includes('tsdf') || lower.includes('marching')) {
    return { prefix: '[TSDF]', color: '#ECEEF2', body: line };
  }
  if (lower.includes('export') || lower.includes('stl') || lower.includes('watertight')) {
    return { prefix: '[EXPORT]', color: '#10B981', body: line };
  }
  return { prefix: null, color: '#8A909E', body: line };
}

export const BuildView: React.FC<BuildViewProps> = ({
  apiBaseUrl,
  workerOnline,
  targetLengthMm,
  onTargetLengthChange,
  activeJobId,
  onSelectJob,
  onInspectJob,
  onOpenWorkerModal,
}) => {
  // Upload form state
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [turboMode, setTurboMode] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadPct, setUploadPct] = useState(0);
  const [uploadError, setUploadError] = useState<string | null>(null);

  // Active job tracking state
  const [activeJob, setActiveJob] = useState<JobSummary | null>(null);
  const [activeManifest, setActiveManifest] = useState<NormalizedManifest | null>(null);
  const [logLines, setLogLines] = useState<string[]>([]);
  const [consoleExpanded, setConsoleExpanded] = useState(true);
  const [autoScroll, setAutoScroll] = useState(true);
  const [streamMode, setStreamMode] = useState<'IDLE' | 'SSE' | 'POLL'>('IDLE');
  const [cancelling, setCancelling] = useState(false);
  const [jobActionError, setJobActionError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  // Recent jobs state
  const [recentJobs, setRecentJobs] = useState<JobSummary[]>([]);
  const [loadingJobs, setLoadingJobs] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploadHandleRef = useRef<UploadHandle | null>(null);
  const logEndRef = useRef<HTMLDivElement>(null);

  // Cancel active upload XHR on unmount
  useEffect(() => {
    return () => {
      if (uploadHandleRef.current) {
        uploadHandleRef.current.abort();
        uploadHandleRef.current = null;
      }
    };
  }, []);

  // Live 1s clock while active job is running or queued
  const isJobRunning = activeJob?.status === 'QUEUED' || activeJob?.status === 'RUNNING';
  useEffect(() => {
    if (!isJobRunning) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isJobRunning]);

  // Auto-scroll console stream when enabled
  useEffect(() => {
    if (consoleExpanded && autoScroll && logEndRef.current) {
      logEndRef.current.scrollIntoView({ block: 'end' });
    }
  }, [logLines, consoleExpanded, autoScroll]);

  // Load recent jobs list
  const refreshJobs = useCallback(
    async (signal?: AbortSignal) => {
      setLoadingJobs(true);
      try {
        const list = await fetchJobs(apiBaseUrl, signal);
        setRecentJobs(list);
      } catch {
        // Ignore offline/abort errors; header telemetry communicates offline state
      } finally {
        setLoadingJobs(false);
      }
    },
    [apiBaseUrl]
  );

  useEffect(() => {
    const controller = new AbortController();
    void refreshJobs(controller.signal);
    return () => controller.abort();
  }, [refreshJobs]);

  // Fetch manifest helper for completed jobs
  const loadCompletedManifest = useCallback(
    async (jobId: string, fallbackRaw: JobSummary['manifest'], signal?: AbortSignal) => {
      const inline = normalizeManifest(fallbackRaw);
      if (inline) {
        setActiveManifest(inline);
      }
      try {
        const fetched = await fetchManifest(apiBaseUrl, jobId, signal);
        if (fetched) {
          setActiveManifest(fetched);
        }
      } catch {
        // Keep inline manifest if endpoint fails
      }
    },
    [apiBaseUrl]
  );

  // Track activeJobId via initial GET + SSE stream with automatic polling fallback
  useEffect(() => {
    if (!activeJobId) {
      setActiveJob(null);
      setActiveManifest(null);
      setLogLines([]);
      setStreamMode('IDLE');
      setJobActionError(null);
      return;
    }

    const controller = new AbortController();
    let cancelled = false;
    let closeSse: (() => void) | null = null;
    let pollTimer: number | null = null;

    setLogLines([]);
    setActiveManifest(null);
    setJobActionError(null);

    const stopPolling = () => {
      if (pollTimer !== null) {
        window.clearInterval(pollTimer);
        pollTimer = null;
      }
    };

    const startFallbackPolling = () => {
      if (cancelled || pollTimer !== null) return;
      setStreamMode('POLL');
      pollTimer = window.setInterval(async () => {
        try {
          const latest = await fetchJob(apiBaseUrl, activeJobId, controller.signal);
          if (cancelled) return;
          setActiveJob(latest);
          if (
            latest.status === 'COMPLETED' ||
            latest.status === 'FAILED' ||
            latest.status === 'CANCELLED'
          ) {
            stopPolling();
            setStreamMode('IDLE');
            if (latest.status === 'COMPLETED') {
              void loadCompletedManifest(latest.job_id, latest.manifest, controller.signal);
            }
            void refreshJobs();
          }
        } catch {
          // Keep polling until cancelled or unmounted
        }
      }, 3000);
    };

    const connectSse = () => {
      if (cancelled) return;
      setStreamMode('SSE');
      closeSse = subscribeJobStream(apiBaseUrl, activeJobId, {
        onLog: (_seq, line) => {
          if (cancelled) return;
          setLogLines((prev) => {
            const next =
              prev.length >= MAX_LOG_LINES
                ? prev.slice(prev.length - MAX_LOG_LINES + 1)
                : prev;
            return [...next, line];
          });
        },
        onProgress: (payload) => {
          if (cancelled) return;
          setActiveJob((prev) =>
            prev
              ? {
                  ...prev,
                  status: payload.status,
                  progress: payload.progress,
                  current_stage: payload.stage,
                }
              : prev
          );
        },
        onDone: (summary) => {
          if (cancelled) return;
          setActiveJob(summary);
          setStreamMode('IDLE');
          stopPolling();
          if (summary.status === 'COMPLETED') {
            void loadCompletedManifest(summary.job_id, summary.manifest, controller.signal);
          }
          void refreshJobs();
        },
        onError: () => {
          if (cancelled) return;
          startFallbackPolling();
        },
      });
    };

    const init = async () => {
      try {
        const job = await fetchJob(apiBaseUrl, activeJobId, controller.signal);
        if (cancelled) return;
        setActiveJob(job);

        if (job.status === 'COMPLETED') {
          setStreamMode('IDLE');
          void loadCompletedManifest(job.job_id, job.manifest, controller.signal);
        } else if (job.status === 'QUEUED' || job.status === 'RUNNING') {
          connectSse();
        } else {
          setStreamMode('IDLE');
        }
      } catch (err: unknown) {
        if (cancelled) return;
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setJobActionError(err instanceof Error ? err.message : 'Unable to load job details.');
      }
    };

    void init();

    return () => {
      cancelled = true;
      controller.abort();
      if (closeSse) {
        closeSse();
        closeSse = null;
      }
      stopPolling();
    };
  }, [activeJobId, apiBaseUrl, loadCompletedManifest, refreshJobs]);

  const acceptFile = (file: File | null) => {
    if (!file) return;
    const lower = file.name.toLowerCase();
    if (!lower.endsWith('.mp4') && !lower.endsWith('.mov') && !lower.endsWith('.webm')) {
      setUploadError('Unsupported video format. Select .mp4, .mov, or .webm.');
      return;
    }
    setUploadError(null);
    setSelectedFile(file);
  };

  const handleClearFile = (e: React.MouseEvent) => {
    e.stopPropagation();
    setSelectedFile(null);
    setUploadError(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    const file = e.dataTransfer.files?.[0] ?? null;
    acceptFile(file);
  };

  const handleStartBuild = async () => {
    if (!selectedFile || uploading) return;

    setUploading(true);
    setUploadPct(0);
    setUploadError(null);

    const handle = uploadReconstruction(apiBaseUrl, {
      file: selectedFile,
      filename: selectedFile.name,
      targetLengthMm,
      turbo: turboMode,
      onProgress: (pct) => setUploadPct(pct),
    });
    uploadHandleRef.current = handle;

    try {
      const created = await handle.promise;
      uploadHandleRef.current = null;
      setUploading(false);
      setSelectedFile(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
      setUploadPct(0);
      onSelectJob(created.job_id, null);
      void refreshJobs();
    } catch (err: unknown) {
      uploadHandleRef.current = null;
      setUploading(false);
      setUploadError(err instanceof Error ? err.message : 'Upload failed.');
    }
  };

  const handleAbortUpload = () => {
    if (uploadHandleRef.current) {
      uploadHandleRef.current.abort();
      uploadHandleRef.current = null;
    }
    setUploading(false);
    setUploadPct(0);
  };

  const handleCancelActiveJob = async () => {
    if (!activeJobId || cancelling) return;
    setCancelling(true);
    setJobActionError(null);
    try {
      const updated = await cancelOrDeleteJob(apiBaseUrl, activeJobId);
      setActiveJob(updated);
      void refreshJobs();
    } catch (err: unknown) {
      setJobActionError(err instanceof Error ? err.message : 'Failed to cancel job.');
    } finally {
      setCancelling(false);
    }
  };

  const handleDeleteRecentJob = async (e: React.MouseEvent, jobId: string) => {
    e.stopPropagation();
    try {
      await cancelOrDeleteJob(apiBaseUrl, jobId);
      if (activeJobId === jobId) {
        onSelectJob(null, null);
      }
      void refreshJobs();
    } catch {
      // Ignore delete error
    }
  };

  const activeStepIdx = activeJob
    ? inferActiveStepIndex(activeJob.progress, activeJob.current_stage, activeJob.status)
    : -1;

  // Compute elapsed seconds for active job header
  let elapsedSeconds = 0;
  if (activeJob) {
    const startTs = Date.parse(activeJob.started_at || activeJob.created_at);
    const endTs = activeJob.completed_at ? Date.parse(activeJob.completed_at) : nowMs;
    if (!Number.isNaN(startTs) && !Number.isNaN(endTs)) {
      elapsedSeconds = Math.max(0, (endTs - startTs) / 1000);
    }
  }

  const bracketColor = isDragging ? 'border-[#F97316]' : 'border-[#3B404C]';

  return (
    <div className="h-full w-full grid grid-cols-1 lg:grid-cols-[400px_1fr] overflow-y-auto lg:overflow-hidden bg-[#0C0D0F]">
      {/* LEFT CONTROL RAIL */}
      <aside className="bg-[#131518] border-b lg:border-b-0 lg:border-r border-[#262930] p-4 sm:p-5 lg:overflow-y-auto flex flex-col gap-5 shrink-0">
        {/* Rail Title Strip */}
        <div className="flex items-center justify-between border-b border-[#262930] pb-3">
          <div>
            <div className="font-mono text-[10px] text-[#8A909E] uppercase tracking-[0.18em]">
              01 // INPUT &amp; PARAMETERS
            </div>
            <h2 className="font-mono text-sm font-semibold text-[#ECEEF2] tracking-wider mt-0.5">
              RECONSTRUCTION DECK
            </h2>
          </div>
          {!workerOnline && (
            <button
              type="button"
              onClick={onOpenWorkerModal}
              className="px-2 py-1 rounded bg-[#0C0D0F] border border-[#EF4444] font-mono text-[10px] text-[#EF4444] hover:bg-[#1A1D21] transition-colors duration-150 active:scale-[0.98]"
            >
              OFFLINE
            </button>
          )}
        </div>

        {/* Industrial Corner-Bracket Dropzone */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between font-mono text-[10px] text-[#8A909E] uppercase tracking-widest">
            <span>SOURCE FOOTAGE</span>
            <span>.MP4 / .MOV / .WEBM</span>
          </div>
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={handleDrop}
            onClick={() => !uploading && fileInputRef.current?.click()}
            className={`relative bg-[#0C0D0F] border p-5 cursor-pointer transition-colors duration-150 ${
              isDragging
                ? 'border-[#F97316] bg-[#1A1D21]'
                : selectedFile
                ? 'border-[#3B404C] hover:border-[#ECEEF2]/40'
                : 'border-[#262930] hover:border-[#3B404C]'
            }`}
          >
            {/* 4 Corner L-Brackets */}
            <span
              className={`pointer-events-none absolute top-0 left-0 w-3 h-3 border-t-2 border-l-2 transition-colors duration-150 ${bracketColor}`}
            />
            <span
              className={`pointer-events-none absolute top-0 right-0 w-3 h-3 border-t-2 border-r-2 transition-colors duration-150 ${bracketColor}`}
            />
            <span
              className={`pointer-events-none absolute bottom-0 left-0 w-3 h-3 border-b-2 border-l-2 transition-colors duration-150 ${bracketColor}`}
            />
            <span
              className={`pointer-events-none absolute bottom-0 right-0 w-3 h-3 border-b-2 border-r-2 transition-colors duration-150 ${bracketColor}`}
            />

            <input
              ref={fileInputRef}
              type="file"
              accept=".mp4,.mov,.webm,video/mp4,video/quicktime,video/webm"
              className="hidden"
              onChange={(e) => acceptFile(e.target.files?.[0] ?? null)}
            />

            {selectedFile ? (
              <div className="flex items-center justify-between gap-2.5">
                <div className="min-w-0 flex-1">
                  <div className="font-mono text-[10px] text-[#10B981] uppercase tracking-wider">
                    STAGED MEDIA
                  </div>
                  <div className="font-mono text-xs text-[#ECEEF2] font-medium truncate mt-0.5">
                    {selectedFile.name}
                  </div>
                  <div className="font-mono text-[11px] text-[#8A909E] tabular-nums mt-0.5">
                    {(selectedFile.size / (1024 * 1024)).toFixed(2)} MB
                  </div>
                </div>
                {!uploading && (
                  <button
                    type="button"
                    onClick={handleClearFile}
                    className="h-7 px-2 rounded bg-[#131518] border border-[#262930] hover:border-[#EF4444] text-[#8A909E] hover:text-[#EF4444] font-mono text-[10px] flex items-center gap-1 shrink-0 transition-colors duration-150 active:scale-[0.98]"
                    title="Clear selected file"
                  >
                    <X className="w-3 h-3" />
                    CLEAR
                  </button>
                )}
              </div>
            ) : (
              <div className="text-center py-2 space-y-1.5">
                <Upload
                  className={`w-5 h-5 mx-auto transition-colors duration-150 ${
                    isDragging ? 'text-[#F97316]' : 'text-[#8A909E]'
                  }`}
                />
                <div className="font-mono text-xs font-medium text-[#ECEEF2] tracking-wider">
                  {isDragging ? 'RELEASE TO STAGE VIDEO' : 'DROP ORBIT VIDEO OR BROWSE'}
                </div>
                <div className="font-mono text-[10px] text-[#8A909E]">
                  2-RING 360° CAPTURE · 1080P RECOMMENDED
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Metric Scale Control (Longest Side) */}
        <div className="space-y-2.5">
          <div className="flex items-center justify-between font-mono text-[10px] text-[#8A909E] uppercase tracking-widest">
            <label htmlFor="loom-scale-mm">METRIC SCALE · LONGEST SIDE</label>
            <span className="text-[#ECEEF2] tabular-nums">1:1 PRINT CALIBRATION</span>
          </div>

          <div className="flex items-center bg-[#0C0D0F] border border-[#262930] focus-within:border-[#F97316] rounded px-3 py-2 transition-colors duration-150">
            <input
              id="loom-scale-mm"
              type="number"
              min={5}
              max={2000}
              step="1"
              disabled={uploading}
              value={targetLengthMm}
              onChange={(e) => onTargetLengthChange(Math.max(5, Number(e.target.value) || 120))}
              className="w-full bg-transparent font-mono text-2xl font-semibold text-[#ECEEF2] tabular-nums focus:outline-none select-text"
            />
            <span className="font-mono text-xs font-medium text-[#8A909E] tracking-widest pl-2 border-l border-[#262930]">
              mm
            </span>
          </div>

          <div className="grid grid-cols-3 gap-1.5">
            {SCALE_PRESETS.map((p) => {
              const active = targetLengthMm === p.mm;
              return (
                <button
                  key={p.mm}
                  type="button"
                  disabled={uploading}
                  onClick={() => onTargetLengthChange(p.mm)}
                  className={`py-2 px-2 rounded border font-mono text-[11px] tabular-nums flex items-center justify-center gap-1.5 transition-colors duration-150 active:scale-[0.98] ${
                    active
                      ? 'bg-[#1A1D21] border-[#F97316] text-[#ECEEF2] font-semibold'
                      : 'bg-[#0C0D0F] border-[#262930] text-[#8A909E] hover:text-[#ECEEF2] hover:border-[#3B404C]'
                  }`}
                >
                  <span>{p.mm}</span>
                  <span className={active ? 'text-[#F97316] text-[10px]' : 'text-[#8A909E] text-[10px]'}>
                    {p.name}
                  </span>
                </button>
              );
            })}
          </div>

          <p className="text-[11px] text-[#8A909E] leading-snug">
            Scales the exported watertight mesh so its longest axis matches this dimension in mm.
          </p>
        </div>

        {/* 2-Way Hardware Rocker: Pipeline Mode */}
        <div className="space-y-2">
          <div className="font-mono text-[10px] text-[#8A909E] uppercase tracking-widest">
            PIPELINE MODE
          </div>
          <div className="bg-[#0C0D0F] border border-[#262930] rounded p-1 grid grid-cols-2 gap-1">
            <button
              type="button"
              disabled={uploading}
              onClick={() => setTurboMode(false)}
              className={`p-2.5 rounded border text-left font-mono transition-colors duration-150 active:scale-[0.98] ${
                !turboMode
                  ? 'bg-[#1A1D21] border-[#3B404C] text-[#ECEEF2]'
                  : 'bg-transparent border-transparent text-[#8A909E] hover:text-[#ECEEF2]'
              }`}
            >
              <div className="flex items-center justify-between gap-1">
                <span className="text-[11px] font-semibold tracking-wider">STANDARD · 130f</span>
                <span
                  className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                    !turboMode ? 'bg-[#F97316]' : 'bg-[#262930]'
                  }`}
                />
              </div>
              <div className="text-[10px] text-[#8A909E] mt-1 tabular-nums">7000 2DGS steps</div>
            </button>

            <button
              type="button"
              disabled={uploading}
              onClick={() => setTurboMode(true)}
              className={`p-2.5 rounded border text-left font-mono transition-colors duration-150 active:scale-[0.98] ${
                turboMode
                  ? 'bg-[#1A1D21] border-[#3B404C] text-[#ECEEF2]'
                  : 'bg-transparent border-transparent text-[#8A909E] hover:text-[#ECEEF2]'
              }`}
            >
              <div className="flex items-center justify-between gap-1">
                <span className="text-[11px] font-semibold tracking-wider">TURBO · 68f</span>
                <span
                  className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                    turboMode ? 'bg-[#F97316]' : 'bg-[#262930]'
                  }`}
                />
              </div>
              <div className="text-[10px] text-[#8A909E] mt-1 tabular-nums">3500 2DGS steps</div>
            </button>
          </div>
        </div>

        {/* Upload Error Callout */}
        {uploadError && (
          <div className="bg-[#0C0D0F] border border-[#EF4444] rounded px-3 py-2 font-mono text-[11px] text-[#EF4444] flex items-start gap-2">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
            <span>{uploadError}</span>
          </div>
        )}

        {/* Primary Trigger with Inline Upload Progress Bar (#F97316 fill) */}
        <div className="mt-auto pt-2 space-y-2">
          {uploading ? (
            <div className="space-y-2">
              <div className="relative h-12 w-full rounded bg-[#0C0D0F] border border-[#F97316] overflow-hidden flex items-center justify-between px-3 font-mono text-xs">
                <div
                  className="absolute inset-y-0 left-0 bg-[#F97316]/25 transition-all duration-150"
                  style={{ width: `${uploadPct}%` }}
                />
                <div
                  className="absolute bottom-0 left-0 h-1 bg-[#F97316] transition-all duration-150"
                  style={{ width: `${uploadPct}%` }}
                />
                <span className="relative z-10 text-[#ECEEF2] font-semibold tracking-wider">
                  UPLOADING VIDEO...
                </span>
                <span className="relative z-10 text-[#F97316] font-semibold tabular-nums">
                  {uploadPct}%
                </span>
              </div>
              <button
                type="button"
                onClick={handleAbortUpload}
                className="h-9 w-full rounded bg-[#1A1D21] border border-[#EF4444] text-[#EF4444] hover:bg-[#0C0D0F] font-mono text-[11px] font-semibold flex items-center justify-center gap-1.5 transition-colors duration-150 active:scale-[0.98]"
              >
                <Square className="w-3 h-3" />
                ABORT UPLOAD
              </button>
            </div>
          ) : (
            <button
              type="button"
              disabled={!selectedFile || !workerOnline}
              onClick={() => void handleStartBuild()}
              className="h-12 w-full rounded bg-[#ECEEF2] hover:bg-white text-[#0C0D0F] font-mono text-xs font-semibold tracking-wider flex items-center justify-center gap-2 transition-colors duration-150 active:scale-[0.98] disabled:opacity-35 disabled:cursor-not-allowed"
            >
              <Play className="w-3.5 h-3.5 fill-current" />
              <span>START 3D RECONSTRUCTION</span>
            </button>
          )}
        </div>
      </aside>

      {/* RIGHT TELEMETRY STAGE */}
      <main className="bg-[#0C0D0F] cad-grid-bg p-4 sm:p-5 flex flex-col gap-4 lg:overflow-y-auto min-w-0">
        {/* Active Job Telemetry Block */}
        <section className="bg-[#131518] border border-[#262930] rounded p-4 space-y-4">
          {!activeJob ? (
            <div className="relative bg-[#0C0D0F] border border-[#262930] rounded p-6 sm:p-8 text-center space-y-2.5">
              <span className="pointer-events-none absolute top-0 left-0 w-3 h-3 border-t-2 border-l-2 border-[#3B404C]" />
              <span className="pointer-events-none absolute top-0 right-0 w-3 h-3 border-t-2 border-r-2 border-[#3B404C]" />
              <span className="pointer-events-none absolute bottom-0 left-0 w-3 h-3 border-b-2 border-l-2 border-[#3B404C]" />
              <span className="pointer-events-none absolute bottom-0 right-0 w-3 h-3 border-b-2 border-r-2 border-[#3B404C]" />
              <div className="font-mono text-[10px] text-[#F97316] uppercase tracking-[0.2em]">
                02 // PIPELINE TELEMETRY STAGE
              </div>
              <div className="font-mono text-sm font-semibold text-[#ECEEF2] tracking-wider">
                WORKBENCH IDLE — AWAITING CAPTURE
              </div>
              <p className="text-xs text-[#8A909E] max-w-md mx-auto leading-relaxed">
                Stage an orbit video in the left control rail, capture directly from{' '}
                <span className="font-mono text-[#ECEEF2]">01 CAPTURE</span>, or select any recent build below to inspect its 8-stage SfM + 2DGS telemetry.
              </p>
            </div>
          ) : (
            <>
              {/* Active Job Header: Job ID, Elapsed MM:SS, Large % Readout, CANCEL */}
              <div className="flex items-start justify-between gap-3 border-b border-[#262930] pb-3.5 flex-wrap sm:flex-nowrap">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex items-center gap-2 font-mono text-[10px] tracking-wider flex-wrap">
                    <span className="text-[#8A909E] uppercase">JOB</span>
                    <span className="text-[#ECEEF2] bg-[#0C0D0F] border border-[#262930] px-1.5 py-0.5 rounded tabular-nums">
                      {activeJob.job_id}
                    </span>
                    <span
                      className="px-1.5 py-0.5 rounded bg-[#0C0D0F] border font-semibold"
                      style={{
                        borderColor: formatStatusColor(activeJob.status),
                        color: formatStatusColor(activeJob.status),
                      }}
                    >
                      {activeJob.status}
                    </span>
                    {streamMode !== 'IDLE' && (
                      <span className="px-1.5 py-0.5 rounded bg-[#0C0D0F] border border-[#262930] text-[#8A909E]">
                        {streamMode}
                      </span>
                    )}
                  </div>

                  <h3 className="font-mono text-sm font-semibold text-[#ECEEF2] truncate">
                    {activeJob.filename}
                  </h3>

                  <div className="flex items-center gap-3 font-mono text-[11px] text-[#8A909E] tabular-nums">
                    <span className="inline-flex items-center gap-1">
                      <Clock className="w-3 h-3 text-[#F97316]" />
                      {formatElapsedMMSS(elapsedSeconds)}
                    </span>
                    <span className="text-[#262930]">|</span>
                    <span>{activeJob.target_length_mm} mm</span>
                    <span className="text-[#262930]">|</span>
                    <span>{activeJob.turbo ? 'TURBO 68f' : 'STD 130f'}</span>
                  </div>
                </div>

                <div className="flex items-center gap-3 shrink-0">
                  <div className="text-right font-mono tabular-nums">
                    <div
                      className="text-2xl sm:text-3xl font-semibold leading-none"
                      style={{ color: formatStatusColor(activeJob.status) }}
                    >
                      {Math.round(activeJob.progress)}
                      <span className="text-sm text-[#8A909E] ml-0.5">%</span>
                    </div>
                    <div className="text-[10px] text-[#8A909E] mt-1 max-w-[160px] truncate">
                      {activeJob.current_stage || 'QUEUED'}
                    </div>
                  </div>

                  {isJobRunning && (
                    <button
                      type="button"
                      disabled={cancelling}
                      onClick={() => void handleCancelActiveJob()}
                      className="h-9 px-3 rounded bg-[#0C0D0F] border border-[#EF4444] text-[#EF4444] hover:bg-[#1A1D21] font-mono text-[11px] font-semibold flex items-center gap-1.5 transition-colors duration-150 active:scale-[0.98] disabled:opacity-50"
                    >
                      <Square className="w-3 h-3" />
                      <span>{cancelling ? 'STOPPING' : 'CANCEL'}</span>
                    </button>
                  )}
                </div>
              </div>

              {/* Precision Master Progress Bar */}
              <div className="h-1.5 w-full bg-[#0C0D0F] border border-[#262930] overflow-hidden">
                <div
                  className="h-full transition-all duration-300"
                  style={{
                    width: `${Math.min(100, Math.max(0, activeJob.progress))}%`,
                    backgroundColor: formatStatusColor(activeJob.status),
                  }}
                />
              </div>

              {/* 8-Stage Pipeline Matrix (2x4 grid on xl) */}
              <div className="grid grid-cols-2 xl:grid-cols-4 gap-2">
                {PIPELINE_STEPS.map((step, idx) => {
                  const isDone =
                    activeJob.status === 'COMPLETED' ||
                    (activeStepIdx > idx && activeJob.status !== 'FAILED');
                  const isActive =
                    activeStepIdx === idx &&
                    (activeJob.status === 'RUNNING' || activeJob.status === 'QUEUED');
                  const isFailedHere = activeJob.status === 'FAILED' && activeStepIdx === idx;

                  let borderClass = 'border-[#262930]';
                  let bgClass = 'bg-[#0C0D0F]';
                  let labelColor = '#8A909E';
                  let stateTag = 'PENDING';
                  let stateColor = '#8A909E';

                  if (isDone) {
                    borderClass = 'border-[#10B981]';
                    labelColor = '#ECEEF2';
                    stateTag = 'DONE';
                    stateColor = '#10B981';
                  } else if (isActive) {
                    borderClass = 'border-[#F97316]';
                    bgClass = 'bg-[#1A1D21]';
                    labelColor = '#ECEEF2';
                    stateTag = 'ACTIVE';
                    stateColor = '#F97316';
                  } else if (isFailedHere) {
                    borderClass = 'border-[#EF4444]';
                    labelColor = '#EF4444';
                    stateTag = 'FAIL';
                    stateColor = '#EF4444';
                  }

                  const shortLabel = STAGE_SHORT_LABELS[step.key] ?? step.label.toUpperCase();

                  return (
                    <div
                      key={step.key}
                      className={`p-2.5 rounded border font-mono transition-colors duration-150 ${bgClass} ${borderClass}`}
                    >
                      <div className="flex items-center justify-between text-[10px]">
                        <span className="text-[#8A909E] tabular-nums">
                          {String(step.id).padStart(2, '0')}
                        </span>
                        <span
                          className="inline-flex items-center gap-1 text-[9px] font-semibold tracking-wider"
                          style={{ color: stateColor }}
                        >
                          {isDone ? (
                            <Check className="w-3 h-3 text-[#10B981]" />
                          ) : isActive ? (
                            <span className="w-1.5 h-1.5 rounded-full bg-[#F97316] animate-pulse" />
                          ) : isFailedHere ? (
                            <AlertTriangle className="w-3 h-3 text-[#EF4444]" />
                          ) : null}
                          {stateTag}
                        </span>
                      </div>
                      <div
                        className="text-[11px] font-semibold mt-1.5 tracking-wider truncate"
                        style={{ color: labelColor }}
                      >
                        {shortLabel}
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Error Callout */}
              {(activeJob.error || jobActionError) && (
                <div className="bg-[#0C0D0F] border border-[#EF4444] rounded p-3 font-mono text-xs text-[#EF4444] flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span className="break-words">{activeJob.error || jobActionError}</span>
                </div>
              )}

              {/* Completed Output Banner */}
              {activeJob.status === 'COMPLETED' && (
                <div className="bg-[#0C0D0F] border border-[#10B981] rounded p-3.5 space-y-3">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="font-mono text-xs font-semibold text-[#10B981] tracking-wider flex items-center gap-1.5">
                      <Check className="w-4 h-4" />
                      <span>WATERTIGHT .STL READY FOR PRINT</span>
                    </div>
                    {activeManifest && (
                      <div className="flex items-center gap-3 font-mono text-[10px] text-[#8A909E] tabular-nums">
                        <span>
                          {activeManifest.extents_mm[0].toFixed(1)} ×{' '}
                          {activeManifest.extents_mm[1].toFixed(1)} ×{' '}
                          {activeManifest.extents_mm[2].toFixed(1)} mm
                        </span>
                        <span>{activeManifest.volume_cm3.toFixed(1)} cm³</span>
                        <span>{activeManifest.faces.toLocaleString()} tris</span>
                      </div>
                    )}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => onInspectJob(activeJob.job_id, activeManifest)}
                      className="h-10 rounded bg-[#10B981] hover:bg-[#10B981]/90 text-[#0C0D0F] font-mono text-xs font-semibold tracking-wider flex items-center justify-center gap-2 transition-colors duration-150 active:scale-[0.98]"
                    >
                      <Box className="w-4 h-4" />
                      INSPECT IN 3D VIEW
                    </button>

                    <a
                      href={getStlDownloadUrl(apiBaseUrl, activeJob.job_id)}
                      download={activeManifest?.stl_filename || `${activeJob.job_id}.stl`}
                      className="h-10 rounded bg-[#1A1D21] hover:bg-[#262930] border border-[#262930] hover:border-[#3B404C] text-[#ECEEF2] font-mono text-xs font-medium tracking-wider flex items-center justify-center gap-2 transition-colors duration-150 active:scale-[0.98]"
                    >
                      <Download className="w-4 h-4 text-[#8A909E]" />
                      DOWNLOAD .STL
                    </a>
                  </div>
                </div>
              )}

              {/* Live Console Stream */}
              <div className="bg-[#131518] border border-[#262930] rounded overflow-hidden">
                <div className="h-9 px-3 bg-[#1A1D21] border-b border-[#262930] flex items-center justify-between gap-2 font-mono text-[10px]">
                  <div className="flex items-center gap-2 text-[#ECEEF2] tracking-wider">
                    <Terminal className="w-3.5 h-3.5 text-[#F97316]" />
                    <span>LIVE CONSOLE STREAM</span>
                    <span className="text-[#8A909E] tabular-nums">({logLines.length})</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setAutoScroll((v) => !v)}
                      className={`px-2 py-0.5 rounded border flex items-center gap-1 transition-colors duration-150 ${
                        autoScroll
                          ? 'bg-[#0C0D0F] border-[#10B981] text-[#10B981]'
                          : 'bg-[#0C0D0F] border-[#262930] text-[#8A909E] hover:text-[#ECEEF2]'
                      }`}
                      title="Toggle Console Auto-Scroll"
                    >
                      <ArrowDownToLine className="w-3 h-3" />
                      <span className="hidden sm:inline">AUTO-SCROLL</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setConsoleExpanded((v) => !v)}
                      className="px-2 py-0.5 rounded bg-[#0C0D0F] border border-[#262930] hover:border-[#3B404C] text-[#8A909E] hover:text-[#ECEEF2] flex items-center gap-1 transition-colors duration-150"
                    >
                      <span>{consoleExpanded ? 'COLLAPSE' : 'EXPAND'}</span>
                      {consoleExpanded ? (
                        <ChevronUp className="w-3 h-3" />
                      ) : (
                        <ChevronDown className="w-3 h-3" />
                      )}
                    </button>
                  </div>
                </div>

                {consoleExpanded && (
                  <div className="h-48 overflow-y-auto bg-[#0C0D0F] p-3 font-mono text-xs leading-relaxed select-text">
                    {logLines.length === 0 ? (
                      <div className="text-[#8A909E] text-[11px]">
                        {isJobRunning
                          ? 'Subscribed to live worker stream. Awaiting pipeline stdout...'
                          : 'No streamed log lines buffered for this session.'}
                      </div>
                    ) : (
                      logLines.map((line, i) => {
                        const parsed = classifyLogLine(line);
                        return (
                          <div key={i} className="whitespace-pre-wrap break-all">
                            <span className="text-[#3B404C] mr-2 select-none tabular-nums text-[10px]">
                              {String(i + 1).padStart(3, '0')}
                            </span>
                            {parsed.prefix && (
                              <span
                                className="font-semibold mr-1.5"
                                style={{ color: parsed.color }}
                              >
                                {parsed.prefix}
                              </span>
                            )}
                            <span className="text-[#ECEEF2]/90">{parsed.body}</span>
                          </div>
                        );
                      })
                    )}
                    <div ref={logEndRef} />
                  </div>
                )}
              </div>
            </>
          )}
        </section>

        {/* Recent Builds Strip */}
        <section className="bg-[#131518] border border-[#262930] rounded p-4 space-y-3">
          <div className="flex items-center justify-between border-b border-[#262930] pb-2.5">
            <div className="flex items-center gap-2 font-mono text-[11px] font-semibold text-[#ECEEF2] tracking-wider">
              <span>RECENT BUILDS</span>
              <span className="text-[#8A909E] tabular-nums">({recentJobs.length})</span>
            </div>
            <button
              type="button"
              onClick={() => void refreshJobs()}
              disabled={loadingJobs}
              className="px-2 py-1 rounded bg-[#0C0D0F] border border-[#262930] hover:border-[#3B404C] text-[#8A909E] hover:text-[#ECEEF2] font-mono text-[10px] flex items-center gap-1 transition-colors duration-150 active:scale-[0.98]"
            >
              <RefreshCw className={`w-3 h-3 ${loadingJobs ? 'animate-spin' : ''}`} />
              REFRESH
            </button>
          </div>

          {recentJobs.length === 0 ? (
            <div className="py-5 px-3 bg-[#0C0D0F] border border-[#262930] rounded text-center font-mono text-[11px] text-[#8A909E]">
              {workerOnline
                ? 'No completed or queued builds on worker yet. Upload a scan to start.'
                : 'Worker offline — configure worker URL in the top-right status pill to load build history.'}
            </div>
          ) : (
            <div className="grid grid-cols-1 xl:grid-cols-2 gap-2">
              {recentJobs.map((job) => {
                const isSelected = job.job_id === activeJobId;
                const statusColor = formatStatusColor(job.status);
                return (
                  <div
                    key={job.job_id}
                    onClick={() => onSelectJob(job.job_id, normalizeManifest(job.manifest))}
                    className={`p-2.5 rounded border cursor-pointer flex items-center justify-between gap-2 transition-colors duration-150 ${
                      isSelected
                        ? 'bg-[#1A1D21] border-[#F97316]'
                        : 'bg-[#0C0D0F] border-[#262930] hover:border-[#3B404C]'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 font-mono text-xs text-[#ECEEF2]">
                        <span
                          className={`w-2 h-2 rounded-full shrink-0 ${
                            job.status === 'RUNNING' ? 'animate-pulse' : ''
                          }`}
                          style={{ backgroundColor: statusColor }}
                        />
                        <span className="truncate font-medium">{job.filename}</span>
                      </div>
                      <div className="flex items-center gap-2 font-mono text-[10px] text-[#8A909E] mt-1 tabular-nums flex-wrap">
                        <span style={{ color: statusColor }}>{job.status}</span>
                        <span>·</span>
                        <span>{formatShortTimestamp(job.created_at)}</span>
                        <span>·</span>
                        <span>{job.target_length_mm}mm</span>
                        <span>·</span>
                        <span>{job.turbo ? 'TURBO' : 'STD'}</span>
                        {job.status === 'RUNNING' && <span>· {Math.round(job.progress)}%</span>}
                      </div>
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      {job.stl_ready && (
                        <>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onInspectJob(job.job_id, normalizeManifest(job.manifest));
                            }}
                            className="h-7 px-2 rounded bg-[#ECEEF2] hover:bg-white text-[#0C0D0F] font-mono text-[10px] font-semibold flex items-center gap-1 transition-colors duration-150 active:scale-[0.98]"
                          >
                            <Box className="w-3 h-3" />
                            OPEN 3D
                          </button>
                          <a
                            href={getStlDownloadUrl(apiBaseUrl, job.job_id)}
                            download={
                              normalizeManifest(job.manifest)?.stl_filename || `${job.job_id}.stl`
                            }
                            onClick={(e) => e.stopPropagation()}
                            className="h-7 px-2 rounded bg-[#131518] border border-[#262930] hover:border-[#3B404C] text-[#ECEEF2] font-mono text-[10px] flex items-center gap-1 transition-colors duration-150 active:scale-[0.98]"
                            title="Download .STL"
                          >
                            <Download className="w-3 h-3 text-[#8A909E]" />
                            STL
                          </a>
                        </>
                      )}
                      {job.status !== 'RUNNING' && job.status !== 'QUEUED' && (
                        <button
                          type="button"
                          onClick={(e) => void handleDeleteRecentJob(e, job.job_id)}
                          className="h-7 w-7 rounded bg-[#131518] border border-[#262930] hover:border-[#EF4444] text-[#8A909E] hover:text-[#EF4444] flex items-center justify-center transition-colors duration-150 active:scale-[0.98]"
                          title="Delete Job"
                          aria-label="Delete Job"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </main>
    </div>
  );
};
