import React, { Suspense, useCallback, useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { QrCode, X } from 'lucide-react';
import {
  NormalizedManifest,
  WorkerHealth,
  fetchHealth,
  getApiBaseUrl,
  shortGpuLabel,
} from './lib/api';
import { CaptureView } from './components/CaptureView';
import { BuildView } from './components/BuildView';
import { WorkerUrlModal } from './components/WorkerUrlModal';

const StlViewer = React.lazy(() => import('./components/StlViewer'));

type AppTab = 'CAPTURE' | 'BUILD' | 'VIEW';

function getInitialTab(): AppTab {
  if (typeof window !== 'undefined' && window.innerWidth >= 1024) {
    return 'BUILD';
  }
  return 'CAPTURE';
}

function formatCompactGpuTag(health: WorkerHealth | null): string {
  const base = shortGpuLabel(health?.gpu_name).replace(/\s+READY$/i, '');
  if (health && typeof health.vram_free_mib === 'number' && health.vram_free_mib > 0) {
    const freeGb = (health.vram_free_mib / 1024).toFixed(1);
    return `${base} · ${freeGb}G FREE`;
  }
  return base;
}

export function App() {
  const [activeTab, setActiveTab] = useState<AppTab>(getInitialTab);
  const [apiBaseUrl, setApiBaseUrlState] = useState<string>(() => getApiBaseUrl());
  const [health, setHealth] = useState<WorkerHealth | null>(null);
  const [targetLengthMm, setTargetLengthMm] = useState<number>(120);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [activeManifest, setActiveManifest] = useState<NormalizedManifest | null>(null);

  const [workerModalOpen, setWorkerModalOpen] = useState(false);
  const [qrModalOpen, setQrModalOpen] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState<string>('');

  const workerOnline = Boolean(health && (health.ready || health.status === 'ok'));

  // Poll GET /api/health every 10s with full AbortController cleanup
  useEffect(() => {
    let activeController: AbortController | null = null;
    let cancelled = false;

    const checkHealth = async () => {
      if (activeController) activeController.abort();
      activeController = new AbortController();
      try {
        const res = await fetchHealth(apiBaseUrl, activeController.signal);
        if (!cancelled) setHealth(res);
      } catch (err: unknown) {
        if (cancelled) return;
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setHealth(null);
      }
    };

    void checkHealth();
    const intervalId = window.setInterval(() => {
      void checkHealth();
    }, 10000);

    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
      if (activeController) activeController.abort();
    };
  }, [apiBaseUrl]);

  // Generate QR handoff image only when modal is opened
  useEffect(() => {
    if (!qrModalOpen) return;
    let cancelled = false;
    const url = typeof window !== 'undefined' ? window.location.href : '';
    QRCode.toDataURL(url, {
      width: 220,
      margin: 2,
      color: { dark: '#ECEEF2', light: '#0C0D0F' },
    })
      .then((dataUrl) => {
        if (!cancelled) setQrDataUrl(dataUrl);
      })
      .catch(() => {
        if (!cancelled) setQrDataUrl('');
      });
    return () => {
      cancelled = true;
    };
  }, [qrModalOpen]);

  const handleJobCreatedFromCapture = useCallback((jobId: string) => {
    setActiveJobId(jobId);
    setActiveManifest(null);
    setActiveTab('BUILD');
  }, []);

  const handleSelectJob = useCallback(
    (jobId: string | null, manifest?: NormalizedManifest | null) => {
      setActiveJobId(jobId);
      setActiveManifest(manifest ?? null);
    },
    []
  );

  const handleInspectJob = useCallback(
    (jobId: string, manifest?: NormalizedManifest | null) => {
      setActiveJobId(jobId);
      if (manifest !== undefined) {
        setActiveManifest(manifest);
      }
      setActiveTab('VIEW');
    },
    []
  );

  const tabs = [
    { id: 'CAPTURE', index: '01', label: 'CAPTURE' },
    { id: 'BUILD', index: '02', label: 'BUILD' },
    { id: 'VIEW', index: '03', label: '3D VIEW' },
  ] as const;

  return (
    <div className="h-[100dvh] w-full flex flex-col bg-[#0C0D0F] text-[#ECEEF2] overflow-hidden safe-area-shell">
      {/* Precision Instrument Header (h-[52px]) */}
      <header className="h-[52px] bg-[#131518] border-b border-[#262930] px-2.5 sm:px-4 flex items-center justify-between gap-2 shrink-0 z-30">
        {/* Left: Wireframe Cube Mark + LOOM Wordmark + CAD // 2DGS Tag */}
        <div className="flex items-center gap-2 shrink-0">
          <svg
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden="true"
            className="shrink-0"
          >
            <path
              d="M8 1.5L14 4.75V11.25L8 14.5L2 11.25V4.75L8 1.5Z"
              stroke="#ECEEF2"
              strokeWidth="1.25"
              strokeLinejoin="miter"
            />
            <path
              d="M8 8L14 4.75M8 8L2 4.75M8 8V14.5"
              stroke="#F97316"
              strokeWidth="1.1"
            />
          </svg>
          <span className="font-mono text-xs sm:text-sm font-semibold tracking-[0.22em] text-[#ECEEF2]">
            LOOM
          </span>
          <span className="hidden md:inline-block font-mono text-[10px] text-[#8A909E] border-l border-[#262930] pl-2.5 tracking-[0.16em]">
            CAD // 2DGS
          </span>
        </div>

        {/* Center: Numbered Instrumentation Tabs with 2px Bottom Indicator */}
        <nav
          aria-label="Primary Navigation"
          className="h-full flex items-stretch gap-1 sm:gap-2 font-mono text-[10px] sm:text-[11px]"
        >
          {tabs.map((tab) => {
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`h-full px-2 sm:px-3.5 border-b-2 flex items-center gap-1.5 whitespace-nowrap tracking-wider transition-colors duration-150 ${
                  isActive
                    ? 'border-[#F97316] text-[#ECEEF2] font-semibold'
                    : 'border-transparent text-[#8A909E] hover:text-[#ECEEF2] hover:border-[#3B404C]'
                }`}
              >
                <span
                  className={`tabular-nums text-[9px] sm:text-[10px] ${
                    isActive ? 'text-[#F97316]' : 'text-[#8A909E]/70'
                  }`}
                >
                  {tab.index}
                </span>
                <span>{tab.label}</span>
                {tab.id === 'VIEW' && activeJobId && (
                  <span className="w-1.5 h-1.5 rounded-full bg-[#10B981] shrink-0" />
                )}
              </button>
            );
          })}
        </nav>

        {/* Right: Pair Phone QR (Desktop) + Compact Telemetry Pill */}
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setQrModalOpen(true)}
            className="hidden lg:flex h-[32px] px-2.5 rounded bg-[#0C0D0F] border border-[#262930] hover:border-[#3B404C] text-[#8A909E] hover:text-[#ECEEF2] font-mono text-[10px] tracking-wider items-center gap-1.5 transition-colors duration-150 active:scale-[0.98]"
            title="Pair Smartphone for Mobile Capture"
          >
            <QrCode className="w-3.5 h-3.5 text-[#F97316]" />
            <span>PAIR PHONE</span>
          </button>

          <button
            type="button"
            onClick={() => setWorkerModalOpen(true)}
            className="h-[32px] px-2 sm:px-2.5 rounded bg-[#0C0D0F] border border-[#262930] hover:border-[#3B404C] font-mono text-[10px] tabular-nums flex items-center gap-1.5 transition-colors duration-150 active:scale-[0.98]"
            title={`LOOM Worker: ${apiBaseUrl}`}
          >
            <span
              className={`w-2 h-2 rounded-full shrink-0 ${workerOnline ? 'animate-pulse' : ''}`}
              style={{ backgroundColor: workerOnline ? '#10B981' : '#EF4444' }}
            />
            <span className="hidden sm:inline text-[#ECEEF2] whitespace-nowrap tracking-wide">
              {workerOnline ? formatCompactGpuTag(health) : 'WORKER OFFLINE'}
            </span>
            <span className="sm:hidden text-[#ECEEF2] tracking-wider">
              {workerOnline ? 'READY' : 'OFFLINE'}
            </span>
          </button>
        </div>
      </header>

      {/* Main Active Tab Viewport */}
      <div className="flex-1 min-h-0 w-full overflow-hidden">
        {activeTab === 'CAPTURE' && (
          <CaptureView
            apiBaseUrl={apiBaseUrl}
            workerOnline={workerOnline}
            targetLengthMm={targetLengthMm}
            onTargetLengthChange={setTargetLengthMm}
            onJobCreated={handleJobCreatedFromCapture}
          />
        )}

        {activeTab === 'BUILD' && (
          <BuildView
            apiBaseUrl={apiBaseUrl}
            workerOnline={workerOnline}
            targetLengthMm={targetLengthMm}
            onTargetLengthChange={setTargetLengthMm}
            activeJobId={activeJobId}
            onSelectJob={handleSelectJob}
            onInspectJob={handleInspectJob}
            onOpenWorkerModal={() => setWorkerModalOpen(true)}
          />
        )}

        {activeTab === 'VIEW' && (
          <Suspense
            fallback={
              <div className="h-full w-full cad-grid-bg flex items-center justify-center font-mono text-xs text-[#8A909E] tracking-widest">
                INITIALIZING 3D CAD VIEWPORT...
              </div>
            }
          >
            <StlViewer
              apiBaseUrl={apiBaseUrl}
              activeJobId={activeJobId}
              manifest={activeManifest}
              onManifestLoaded={(m) => setActiveManifest(m)}
              onSelectJob={handleSelectJob}
            />
          </Suspense>
        )}
      </div>

      {/* Worker Endpoint Configuration Modal */}
      {workerModalOpen && (
        <WorkerUrlModal
          currentUrl={apiBaseUrl}
          health={health}
          isOnline={workerOnline}
          onClose={() => setWorkerModalOpen(false)}
          onUrlUpdated={(newUrl, latestHealth) => {
            setApiBaseUrlState(newUrl);
            setHealth(latestHealth);
          }}
        />
      )}

      {/* Compact Pair Phone QR Handoff Modal */}
      {qrModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-[#0C0D0F]/90 flex items-center justify-center p-4"
          onClick={() => setQrModalOpen(false)}
        >
          <div
            className="w-full max-w-xs bg-[#131518] border border-[#262930] rounded p-4 space-y-3 text-center"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-[#262930] pb-2">
              <span className="font-mono text-xs font-semibold tracking-wider text-[#ECEEF2]">
                PAIR SMARTPHONE
              </span>
              <button
                type="button"
                onClick={() => setQrModalOpen(false)}
                className="w-6 h-6 rounded bg-[#1A1D21] border border-[#262930] hover:border-[#3B404C] flex items-center justify-center text-[#8A909E] hover:text-[#ECEEF2] transition-colors duration-150"
                aria-label="Close QR Modal"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            {qrDataUrl && (
              <div className="bg-[#0C0D0F] border border-[#262930] rounded p-3 inline-block">
                <img src={qrDataUrl} alt="Scan to open LOOM on phone" className="w-44 h-44" />
              </div>
            )}
            <p className="font-mono text-[10px] text-[#8A909E] leading-relaxed">
              Scan on your smartphone to capture a guided 2-ring orbit and upload directly to this LOOM GPU Worker.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
