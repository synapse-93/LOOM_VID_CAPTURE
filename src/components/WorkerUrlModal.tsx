import React, { useState } from 'react';
import { X, RotateCcw, Check } from 'lucide-react';
import {
  DEFAULT_API_BASE_URL,
  WorkerHealth,
  fetchHealth,
  normalizeBaseUrl,
  resetApiBaseUrl,
  setApiBaseUrl,
} from '../lib/api';

interface WorkerUrlModalProps {
  currentUrl: string;
  health: WorkerHealth | null;
  isOnline: boolean;
  onClose: () => void;
  onUrlUpdated: (newUrl: string, latestHealth: WorkerHealth | null) => void;
}

export const WorkerUrlModal: React.FC<WorkerUrlModalProps> = ({
  currentUrl,
  health,
  isOnline,
  onClose,
  onUrlUpdated,
}) => {
  const [inputUrl, setInputUrl] = useState(currentUrl);
  const [testing, setTesting] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);
  const [testOk, setTestOk] = useState(false);

  const handleSaveAndTest = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = normalizeBaseUrl(inputUrl);
    if (!clean) {
      setTestError('Enter a valid http:// or https:// worker URL.');
      return;
    }

    setTesting(true);
    setTestError(null);
    setTestOk(false);
    const saved = setApiBaseUrl(clean);

    try {
      const h = await fetchHealth(saved);
      setTestOk(true);
      onUrlUpdated(saved, h);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Worker unreachable.';
      setTestError(msg);
      onUrlUpdated(saved, null);
    } finally {
      setTesting(false);
    }
  };

  const handleResetLocal = async () => {
    setTesting(true);
    setTestError(null);
    setTestOk(false);
    const fallback = resetApiBaseUrl();
    setInputUrl(fallback);
    try {
      const h = await fetchHealth(fallback);
      setTestOk(true);
      onUrlUpdated(fallback, h);
    } catch {
      onUrlUpdated(fallback, null);
    } finally {
      setTesting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-[#0C0D0F]/90 flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md bg-[#131518] border border-[#262930] rounded p-4 space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-[#262930] pb-2.5">
          <div>
            <div className="font-mono text-[10px] text-[#8A909E] uppercase tracking-widest">
              LOCAL GPU BRIDGE
            </div>
            <h2 className="font-mono text-sm font-medium text-[#ECEEF2]">
              WORKER ENDPOINT CONFIG
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-7 h-7 rounded bg-[#1A1D21] border border-[#262930] flex items-center justify-center text-[#8A909E] hover:text-[#ECEEF2]"
            aria-label="Close Worker Settings"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Live Telemetry Summary */}
        <div className="bg-[#0C0D0F] border border-[#262930] rounded p-3 font-mono text-[11px] space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[#8A909E]">STATUS</span>
            <span
              className="font-semibold flex items-center gap-1.5"
              style={{ color: isOnline ? '#10B981' : '#EF4444' }}
            >
              <span
                className="w-2 h-2 rounded-full inline-block"
                style={{ backgroundColor: isOnline ? '#10B981' : '#EF4444' }}
              />
              {isOnline ? 'ONLINE' : 'OFFLINE'}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-[#8A909E]">GPU</span>
            <span className="text-[#ECEEF2] truncate max-w-[240px]">
              {health?.gpu_name || 'N/A'}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-[#8A909E]">VRAM FREE / TOTAL</span>
            <span className="text-[#ECEEF2] tabular-nums">
              {health?.vram_free_mib != null && health?.vram_total_mib != null
                ? `${health.vram_free_mib} / ${health.vram_total_mib} MiB`
                : 'N/A'}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-[#8A909E]">QUEUE DEPTH</span>
            <span className="text-[#ECEEF2] tabular-nums">
              {health ? `${health.queue_depth} QUEUED${health.active_job_id ? ' • 1 RUNNING' : ''}` : 'N/A'}
            </span>
          </div>
        </div>

        <form onSubmit={(e) => void handleSaveAndTest(e)} className="space-y-3">
          <div>
            <label className="block font-mono text-[10px] text-[#8A909E] uppercase tracking-wider mb-1">
              CLOUDFLARE TUNNEL OR LOCAL URL
            </label>
            <input
              type="url"
              value={inputUrl}
              onChange={(e) => setInputUrl(e.target.value)}
              placeholder="https://xxxx.trycloudflare.com"
              className="w-full bg-[#0C0D0F] border border-[#262930] rounded px-3 py-2 font-mono text-xs text-[#ECEEF2] placeholder-[#8A909E]/60 focus:outline-none focus:border-[#ECEEF2] select-text"
            />
            <p className="mt-1 text-[11px] text-[#8A909E]">
              Run <code className="font-mono text-[#ECEEF2]">./scripts/start_loom.sh</code> on your RTX 4060 host and paste the HTTPS URL here.
            </p>
          </div>

          {testError && (
            <div className="bg-[#0C0D0F] border border-[#EF4444] rounded px-2.5 py-2 font-mono text-[11px] text-[#EF4444]">
              {testError}
            </div>
          )}

          {testOk && (
            <div className="bg-[#0C0D0F] border border-[#10B981] rounded px-2.5 py-2 font-mono text-[11px] text-[#10B981] flex items-center gap-1.5">
              <Check className="w-3.5 h-3.5 shrink-0" />
              <span>Connected to LOOM GPU Worker (/api/health HTTP 200).</span>
            </div>
          )}

          <div className="flex items-center gap-2">
            <button
              type="submit"
              disabled={testing}
              className="flex-1 h-10 rounded bg-[#ECEEF2] hover:bg-white text-[#0C0D0F] font-mono text-xs font-semibold disabled:opacity-50"
            >
              {testing ? 'TESTING...' : 'SAVE & CONNECT'}
            </button>

            <button
              type="button"
              disabled={testing}
              onClick={() => void handleResetLocal()}
              className="h-10 px-3 rounded bg-[#1A1D21] hover:bg-[#262930] border border-[#262930] text-[#ECEEF2] font-mono text-[11px] flex items-center gap-1.5 disabled:opacity-50"
              title={`Reset to ${DEFAULT_API_BASE_URL}`}
            >
              <RotateCcw className="w-3.5 h-3.5 text-[#8A909E]" />
              <span>LOCALHOST:8000</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

