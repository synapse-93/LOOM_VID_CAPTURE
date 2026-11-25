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
  { label: 'Cube 57', mm: 57 },
  { label: 'Bottle 120', mm: 120 },
  { label: 'Box 200', mm: 200 },
] as const;

const MAX_LOG_LINES = 500;

function formatStatusColor(status: JobSummary['status']): string {
  switch (status) {
    case 'COMPLETED':
      return '#10B981';
    case 'RUNNING':
    case 'QUEUED':
      return '#F59E0B';
    case 'FAILED':
    case 'CANCELLED':
      return '#EF4444';
  }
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
  const [logsOpen, setLogsOpen] = useState(false);
  const [streamMode, setStreamMode] = useState<'IDLE' | 'SSE' | 'POLL'>('IDLE');
  const [cancelling, setCancelling] = useState(false);
  const [jobActionError, setJobActionError] = useState<string | null>(null);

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

  // Auto-scroll terminal log drawer
  useEffect(() => {
    if (logsOpen && logEndRef.current) {
      logEndRef.current.scrollIntoView({ block: 'end' });
    }
  }, [logLines, logsOpen]);

  // Load recent jobs list
  const refreshJobs = useCallback(
    async (signal?: AbortSignal) => {
      setLoadingJobs(true);
      try {
        const list = await fetchJobs(apiBaseUrl, signal);
        setRecentJobs(list);
      } catch {
        // Ignore offline/abort errors; status pill communicates offline state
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
            const next = prev.length >= MAX_LOG_LINES ? prev.slice(prev.length - MAX_LOG_LINES + 1) : prev;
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

  const isJobRunning = activeJob?.status === 'QUEUED' || activeJob?.status === 'RUNNING';

  return (
    <div className="h-full w-full overflow-y-auto bg-[#0C0D0F]">
      <div className="max-w-7xl mx-auto p-3 sm:p-4 lg:p-6 grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* LEFT COLUMN: Upload Video + Recent Jobs */}
        <div className="lg:col-span-5 space-y-4">
          {/* Upload & Build Configuration Panel */}
          <section className="bg-[#131518] border border-[#262930] rounded p-4 space-y-4">
            <div className="flex items-center justify-between border-b border-[#262930] pb-2.5">
              <div>
                <div className="font-mono text-[10px] text-[#8A909E] uppercase tracking-widest">
                  RECONSTRUCTION QUEUE
                </div>
                <h2 className="font-mono text-sm font-medium text-[#ECEEF2]">
                  VIDEO TO WATERTIGHT .STL
                </h2>
              </div>
              {!workerOnline && (
                <button
                  type="button"
                  onClick={onOpenWorkerModal}
                  className="px-2 py-1 rounded bg-[#0C0D0F] border border-[#EF4444] font-mono text-[10px] text-[#EF4444] hover:bg-[#1A1D21]"
                >
                  WORKER OFFLINE
                </button>
              )}
            </div>

            {/* Drag-and-Drop / File Picker */}
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={handleDrop}
              onClick={() => !uploading && fileInputRef.current?.click()}
              className={`rounded border border-dashed p-5 text-center cursor-pointer transition-colors ${
                isDragging
                  ? 'bg-[#1A1D21] border-[#ECEEF2]'
                  : 'bg-[#0C0D0F] border-[#262930] hover:border-[#8A909E]'
              }`}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept=".mp4,.mov,.webm,video/mp4,video/quicktime,video/webm"
                className="hidden"
                onChange={(e) => acceptFile(e.target.files?.[0] ?? null)}
              />
              <Upload className="w-5 h-5 mx-auto mb-2 text-[#8A909E]" />
              {selectedFile ? (
                <div className="space-y-1">
                  <div className="font-mono text-xs text-[#ECEEF2] truncate max-w-full px-2">
                    {selectedFile.name}
                  </div>
                  <div className="font-mono text-[10px] text-[#10B981] tabular-nums">
                    {(selectedFile.size / (1024 * 1024)).toFixed(2)} MB • READY TO UPLOAD
                  </div>
                </div>
              ) : (
                <div className="space-y-1">
                  <div className="font-mono text-xs text-[#ECEEF2]">
                    DROP ORBIT VIDEO OR CLICK TO BROWSE
                  </div>
                  <div className="font-mono text-[10px] text-[#8A909E]">
                    .MP4 • .MOV • .WEBM (360° 2-RING CAPTURE)
                  </div>
                </div>
              )}
            </div>

            {/* Metric Scale Input + Presets */}
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <label className="font-mono text-[11px] text-[#ECEEF2] uppercase tracking-wider">
                  LONGEST SIDE (MM)
                </label>
                <input
                  type="number"
                  min={5}
                  max={2000}
                  step="1"
                  disabled={uploading}
                  value={targetLengthMm}
                  onChange={(e) => onTargetLengthChange(Math.max(5, Number(e.target.value) || 120))}
                  className="w-28 bg-[#0C0D0F] border border-[#262930] rounded px-2.5 py-1.5 font-mono text-xs text-[#ECEEF2] tabular-nums text-right focus:outline-none focus:border-[#ECEEF2]"
                />
              </div>
              <div className="flex items-center gap-1.5">
                {SCALE_PRESETS.map((p) => (
                  <button
                    key={p.mm}
                    type="button"
                    disabled={uploading}
                    onClick={() => onTargetLengthChange(p.mm)}
                    className={`flex-1 py-1 rounded border font-mono text-[10px] tabular-nums ${
                      targetLengthMm === p.mm
                        ? 'bg-[#1A1D21] border-[#ECEEF2] text-[#ECEEF2]'
                        : 'bg-[#0C0D0F] border-[#262930] text-[#8A909E] hover:text-[#ECEEF2]'
                    }`}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Turbo vs Standard Mode Selector */}
            <div className="space-y-1.5">
              <div className="font-mono text-[10px] text-[#8A909E] uppercase tracking-wider">
                RECONSTRUCTION QUALITY
              </div>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={uploading}
                  onClick={() => setTurboMode(false)}
                  className={`p-2.5 rounded border text-left font-mono ${
                    !turboMode
                      ? 'bg-[#1A1D21] border-[#ECEEF2] text-[#ECEEF2]'
                      : 'bg-[#0C0D0F] border-[#262930] text-[#8A909E] hover:text-[#ECEEF2]'
                  }`}
                >
                  <div className="text-[11px] font-semibold">STANDARD</div>
                  <div className="text-[10px] text-[#8A909E] mt-0.5 tabular-nums">
                    130f / 7000 steps
                  </div>
                </button>
                <button
                  type="button"
                  disabled={uploading}
                  onClick={() => setTurboMode(true)}
                  className={`p-2.5 rounded border text-left font-mono ${
                    turboMode
                      ? 'bg-[#1A1D21] border-[#ECEEF2] text-[#ECEEF2]'
                      : 'bg-[#0C0D0F] border-[#262930] text-[#8A909E] hover:text-[#ECEEF2]'
                  }`}
                >
                  <div className="text-[11px] font-semibold">TURBO MODE</div>
                  <div className="text-[10px] text-[#8A909E] mt-0.5 tabular-nums">
                    68f / 3500 steps
                  </div>
                </button>
              </div>
            </div>

            {/* Upload Progress Bar */}
            {uploading && (
              <div className="space-y-1.5 bg-[#0C0D0F] border border-[#262930] rounded p-3">
                <div className="flex items-center justify-between font-mono text-[11px]">
                  <span className="text-[#ECEEF2]">UPLOADING TO GPU WORKER...</span>
                  <span className="text-[#10B981] tabular-nums">{uploadPct}%</span>
                </div>
                <div className="h-1.5 w-full bg-[#1A1D21] overflow-hidden">
                  <div className="h-full bg-[#ECEEF2]" style={{ width: `${uploadPct}%` }} />
                </div>
              </div>
            )}

            {uploadError && (
              <div className="bg-[#0C0D0F] border border-[#EF4444] rounded px-3 py-2 font-mono text-[11px] text-[#EF4444] flex items-start gap-2">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span>{uploadError}</span>
              </div>
            )}

            {/* Primary CTA */}
            {uploading ? (
              <button
                type="button"
                onClick={handleAbortUpload}
                className="h-11 w-full rounded bg-[#1A1D21] border border-[#EF4444] text-[#EF4444] font-mono text-xs font-semibold flex items-center justify-center gap-2"
              >
                <Square className="w-3.5 h-3.5" />
                CANCEL UPLOAD
              </button>
            ) : (
              <button
                type="button"
                disabled={!selectedFile || !workerOnline}
                onClick={() => void handleStartBuild()}
                className="h-11 w-full rounded bg-[#ECEEF2] hover:bg-white text-[#0C0D0F] font-mono text-xs font-semibold flex items-center justify-center gap-2 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <Play className="w-3.5 h-3.5" />
                START 3D BUILD
              </button>
            )}
          </section>

          {/* Recent Jobs Panel */}
          <section className="bg-[#131518] border border-[#262930] rounded p-4 space-y-3">
            <div className="flex items-center justify-between border-b border-[#262930] pb-2">
              <div className="font-mono text-xs font-medium text-[#ECEEF2] uppercase tracking-wider">
                RECENT JOBS ({recentJobs.length})
              </div>
              <button
                type="button"
                onClick={() => void refreshJobs()}
                disabled={loadingJobs}
                className="px-2 py-1 rounded bg-[#0C0D0F] border border-[#262930] text-[#8A909E] hover:text-[#ECEEF2] font-mono text-[10px] flex items-center gap-1"
              >
                <RefreshCw className={`w-3 h-3 ${loadingJobs ? 'animate-spin' : ''}`} />
                REFRESH
              </button>
            </div>

            {recentJobs.length === 0 ? (
              <div className="py-6 text-center font-mono text-[11px] text-[#8A909E]">
                {workerOnline
                  ? 'No reconstruction jobs yet. Upload a video above.'
                  : 'Connect to LOOM GPU Worker to view job history.'}
              </div>
            ) : (
              <div className="space-y-1.5 max-h-[300px] overflow-y-auto pr-1">
                {recentJobs.map((job) => {
                  const isSelected = job.job_id === activeJobId;
                  const statusColor = formatStatusColor(job.status);
                  return (
                    <div
                      key={job.job_id}
                      onClick={() => onSelectJob(job.job_id, normalizeManifest(job.manifest))}
                      className={`p-2.5 rounded border cursor-pointer flex items-center justify-between gap-2 ${
                        isSelected
                          ? 'bg-[#1A1D21] border-[#ECEEF2]'
                          : 'bg-[#0C0D0F] border-[#262930] hover:border-[#8A909E]'
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 font-mono text-xs text-[#ECEEF2]">
                          <span
                            className="w-1.5 h-1.5 rounded-full shrink-0"
                            style={{ backgroundColor: statusColor }}
                          />
                          <span className="truncate">{job.filename}</span>
                        </div>
                        <div className="flex items-center gap-2 font-mono text-[10px] text-[#8A909E] mt-0.5 tabular-nums">
                          <span style={{ color: statusColor }}>{job.status}</span>
                          <span>•</span>
                          <span>{job.target_length_mm} mm</span>
                          <span>•</span>
                          <span>{job.turbo ? 'TURBO' : 'STD'}</span>
                          {job.status === 'RUNNING' && <span>• {Math.round(job.progress)}%</span>}
                        </div>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        {job.stl_ready && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onInspectJob(job.job_id, normalizeManifest(job.manifest));
                            }}
                            className="px-2 py-1 rounded bg-[#ECEEF2] hover:bg-white text-[#0C0D0F] font-mono text-[10px] font-semibold flex items-center gap-1"
                          >
                            <Box className="w-3 h-3" />
                            3D
                          </button>
                        )}
                        {job.status !== 'RUNNING' && job.status !== 'QUEUED' && (
                          <button
                            type="button"
                            onClick={(e) => void handleDeleteRecentJob(e, job.job_id)}
                            className="p-1 rounded bg-[#131518] border border-[#262930] text-[#8A909E] hover:text-[#EF4444]"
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
        </div>

        {/* RIGHT COLUMN: Live 8-Stage Pipeline Tracker + Logs + Completion Card */}
        <div className="lg:col-span-7 space-y-4">
          <section className="bg-[#131518] border border-[#262930] rounded p-4 space-y-4">
            <div className="flex items-center justify-between gap-2 border-b border-[#262930] pb-2.5">
              <div className="min-w-0">
                <div className="font-mono text-[10px] text-[#8A909E] uppercase tracking-widest">
                  PIPELINE TELEMETRY
                </div>
                <h2 className="font-mono text-sm font-medium text-[#ECEEF2] truncate">
                  {activeJob ? `${activeJob.filename} (${activeJob.job_id})` : 'NO ACTIVE JOB SELECTED'}
                </h2>
              </div>

              {activeJob && (
                <div className="flex items-center gap-2 shrink-0">
                  {streamMode !== 'IDLE' && (
                    <span className="px-2 py-0.5 rounded bg-[#0C0D0F] border border-[#262930] font-mono text-[10px] text-[#8A909E]">
                      {streamMode}
                    </span>
                  )}
                  <span
                    className="px-2 py-0.5 rounded bg-[#0C0D0F] border font-mono text-[10px] font-semibold"
                    style={{
                      borderColor: formatStatusColor(activeJob.status),
                      color: formatStatusColor(activeJob.status),
                    }}
                  >
                    {activeJob.status}
                  </span>
                </div>
              )}
            </div>

            {!activeJob ? (
              <div className="py-12 px-4 bg-[#0C0D0F] border border-[#262930] rounded text-center space-y-2">
                <div className="font-mono text-xs text-[#ECEEF2]">
                  READY FOR RECONSTRUCTION
                </div>
                <p className="text-xs text-[#8A909E] max-w-md mx-auto">
                  Record an orbit in <span className="font-mono text-[#ECEEF2]">CAPTURE</span>, drop a video on the left, or click any recent job to inspect its pipeline stages and watertight <code className="font-mono text-[#ECEEF2]">.stl</code>.
                </p>
              </div>
            ) : (
              <>
                {/* Master Progress Bar + Stage Caption */}
                <div className="bg-[#0C0D0F] border border-[#262930] rounded p-3 space-y-2">
                  <div className="flex items-center justify-between gap-2 font-mono text-xs">
                    <span className="text-[#ECEEF2] truncate">
                      {activeJob.current_stage || 'Waiting for GPU worker...'}
                    </span>
                    <span className="text-[#ECEEF2] font-semibold tabular-nums shrink-0">
                      {Math.round(activeJob.progress)}%
                    </span>
                  </div>
                  <div className="h-2 w-full bg-[#1A1D21] overflow-hidden">
                    <div
                      className="h-full"
                      style={{
                        width: `${Math.min(100, Math.max(0, activeJob.progress))}%`,
                        backgroundColor: formatStatusColor(activeJob.status),
                      }}
                    />
                  </div>
                </div>

                {/* 8-Stage Pipeline Stepper */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {PIPELINE_STEPS.map((step, idx) => {
                    const isDone =
                      activeJob.status === 'COMPLETED' || (activeStepIdx > idx && activeJob.status !== 'FAILED');
                    const isCurrent =
                      activeStepIdx === idx && (activeJob.status === 'RUNNING' || activeJob.status === 'QUEUED');
                    const isFailedHere =
                      activeJob.status === 'FAILED' && activeStepIdx === idx;

                    let borderColor = '#262930';
                    let textColor = '#8A909E';
                    if (isDone) {
                      borderColor = '#10B981';
                      textColor = '#10B981';
                    } else if (isCurrent) {
                      borderColor = '#ECEEF2';
                      textColor = '#ECEEF2';
                    } else if (isFailedHere) {
                      borderColor = '#EF4444';
                      textColor = '#EF4444';
                    }

                    return (
                      <div
                        key={step.key}
                        className="p-2.5 rounded bg-[#0C0D0F] border font-mono"
                        style={{ borderColor }}
                      >
                        <div className="flex items-center justify-between text-[10px]">
                          <span className="text-[#8A909E] tabular-nums">
                            0{step.id}
                          </span>
                          {isDone ? (
                            <Check className="w-3 h-3 text-[#10B981]" />
                          ) : isCurrent ? (
                            <span className="w-1.5 h-1.5 rounded-full bg-[#F59E0B] animate-pulse" />
                          ) : isFailedHere ? (
                            <AlertTriangle className="w-3 h-3 text-[#EF4444]" />
                          ) : (
                            <span className="w-1.5 h-1.5 rounded-full bg-[#262930]" />
                          )}
                        </div>
                        <div className="text-[11px] font-medium mt-1 truncate" style={{ color: textColor }}>
                          {step.label}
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

                {/* Completion Card: Telemetry + Inspect 3D + Download STL */}
                {activeJob.status === 'COMPLETED' && (
                  <div className="bg-[#0C0D0F] border border-[#10B981] rounded p-3.5 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="font-mono text-xs font-semibold text-[#10B981] flex items-center gap-1.5">
                        <Check className="w-4 h-4" />
                        <span>WATERTIGHT MESH READY</span>
                      </div>
                      {activeManifest && (
                        <span className="font-mono text-[10px] text-[#8A909E] tabular-nums">
                          Z_min = {activeManifest.z_min_mm.toFixed(3)} mm
                        </span>
                      )}
                    </div>

                    {activeManifest && (
                      <div className="grid grid-cols-3 gap-2 font-mono text-[11px] border-t border-b border-[#262930] py-2.5 tabular-nums">
                        <div>
                          <div className="text-[10px] text-[#8A909E]">W × D × H</div>
                          <div className="text-[#ECEEF2] mt-0.5">
                            {activeManifest.extents_mm[0].toFixed(1)} ×{' '}
                            {activeManifest.extents_mm[1].toFixed(1)} ×{' '}
                            {activeManifest.extents_mm[2].toFixed(1)} mm
                          </div>
                        </div>
                        <div>
                          <div className="text-[10px] text-[#8A909E]">VOLUME</div>
                          <div className="text-[#ECEEF2] mt-0.5">
                            {activeManifest.volume_cm3.toFixed(2)} cm³
                          </div>
                        </div>
                        <div>
                          <div className="text-[10px] text-[#8A909E]">FACES</div>
                          <div className="text-[#ECEEF2] mt-0.5">
                            {activeManifest.faces.toLocaleString()}
                          </div>
                        </div>
                      </div>
                    )}

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => onInspectJob(activeJob.job_id, activeManifest)}
                        className="h-10 rounded bg-[#ECEEF2] hover:bg-white text-[#0C0D0F] font-mono text-xs font-semibold flex items-center justify-center gap-2"
                      >
                        <Box className="w-4 h-4" />
                        INSPECT 3D MODEL
                      </button>

                      <a
                        href={getStlDownloadUrl(apiBaseUrl, activeJob.job_id)}
                        download={activeManifest?.stl_filename || `${activeJob.job_id}.stl`}
                        className="h-10 rounded bg-[#1A1D21] hover:bg-[#262930] border border-[#262930] text-[#ECEEF2] font-mono text-xs font-medium flex items-center justify-center gap-2"
                      >
                        <Download className="w-4 h-4 text-[#8A909E]" />
                        DOWNLOAD .STL
                      </a>
                    </div>
                  </div>
                )}

                {/* Running Job Controls + Collapsible Monochrome Log Drawer */}
                <div className="space-y-2 pt-1">
                  <div className="flex items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => setLogsOpen((v) => !v)}
                      className="px-2.5 py-1.5 rounded bg-[#0C0D0F] border border-[#262930] hover:bg-[#1A1D21] font-mono text-[11px] text-[#ECEEF2] flex items-center gap-1.5"
                    >
                      <Terminal className="w-3.5 h-3.5 text-[#8A909E]" />
                      <span>WORKER LOGS ({logLines.length})</span>
                      {logsOpen ? (
                        <ChevronUp className="w-3.5 h-3.5 text-[#8A909E]" />
                      ) : (
                        <ChevronDown className="w-3.5 h-3.5 text-[#8A909E]" />
                      )}
                    </button>

                    {isJobRunning && (
                      <button
                        type="button"
                        disabled={cancelling}
                        onClick={() => void handleCancelActiveJob()}
                        className="px-3 py-1.5 rounded bg-[#0C0D0F] border border-[#EF4444] text-[#EF4444] hover:bg-[#1A1D21] font-mono text-[11px] font-medium flex items-center gap-1.5 disabled:opacity-50"
                      >
                        <Square className="w-3 h-3" />
                        {cancelling ? 'CANCELLING...' : 'CANCEL JOB'}
                      </button>
                    )}
                  </div>

                  {logsOpen && (
                    <div className="h-56 overflow-y-auto bg-[#0C0D0F] border border-[#262930] rounded p-3 font-mono text-[11px] leading-relaxed text-[#8A909E] select-text">
                      {logLines.length === 0 ? (
                        <div className="text-[#8A909E]/70">
                          {isJobRunning
                            ? 'Subscribed to live worker stream. Waiting for log output...'
                            : 'No streamed log lines buffered for this session.'}
                        </div>
                      ) : (
                        logLines.map((line, i) => (
                          <div key={i} className="whitespace-pre-wrap break-all">
                            <span className="text-[#262930] mr-2 select-none tabular-nums">
                              {String(i + 1).padStart(3, '0')}
                            </span>
                            <span className="text-[#ECEEF2]/90">{line}</span>
                          </div>
                        ))
                      )}
                      <div ref={logEndRef} />
                    </div>
                  )}
                </div>
              </>
            )}
          </section>
        </div>
      </div>
    </div>
  );
};

