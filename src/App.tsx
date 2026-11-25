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

  return (
    <div className="h-[100dvh] w-full flex flex-col bg-[#0C0D0F] text-[#ECEEF2] overflow-hidden pt-safe pb-safe">
      {/* Compact Precision Header (h-[48px]) */}
      <header className="h-[48px] bg-[#131518] border-b border-[#262930] px-2.5 sm:px-4 flex items-center justify-between gap-2 shrink-0 z-30">
        {/* Left: LOOM Wordmark */}
        <div className="flex items-center gap-2 shrink-0">
          <span className="font-mono text-xs sm:text-sm font-semibold tracking-[0.22em] text-[#ECEEF2]">
            LOOM
          </span>
        </div>

        {/* Center: 3-Tab Navigation */}
        <nav
          aria-label="Primary Navigation"
          className="flex items-center bg-[#0C0D0F] border border-[#262930] rounded p-0.5 font-mono text-[10px] sm:text-[11px]"
        >
          {(
            [
              { id: 'CAPTURE', label: 'CAPTURE' },
              { id: 'BUILD', label: 'BUILD' },
              { id: 'VIEW', label: '3D VIEW' },
            ] as const
          ).map((tab) => {
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`px-2.5 sm:px-3.5 py-1.5 rounded flex items-center gap-1.5 whitespace-nowrap ${
                  isActive
                    ? 'bg-[#1A1D21] text-[#ECEEF2] font-semibold'
                    : 'text-[#8A909E] hover:text-[#ECEEF2]'
                }`}
              >
                <span>{tab.label}</span>
                {tab.id === 'VIEW' && activeJobId && (
                  <span className="w-1.5 h-1.5 rounded-full bg-[#10B981]" />
                )}
              </button>
            );
          })}
        </nav>

        {/* Right: Mobile QR Handoff (Desktop) + Live Worker Status Pill */}
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => setQrModalOpen(true)}
            className="hidden lg:flex h-[30px] px-2 rounded bg-[#0C0D0F] border border-[#262930] text-[#8A909E] hover:text-[#ECEEF2] font-mono text-[10px] items-center gap-1"
            title="Open Mobile Capture QR Code"
          >
            <QrCode className="w-3.5 h-3.5" />
            <span>MOBILE QR</span>
          </button>

          <button
            type="button"
            onClick={() => setWorkerModalOpen(true)}
            className="h-[30px] px-2 sm:px-2.5 rounded bg-[#0C0D0F] border border-[#262930] hover:border-[#8A909E] font-mono text-[10px] flex items-center gap-1.5"
            title={`LOOM Worker: ${apiBaseUrl}`}
          >
            <span
              className="w-2 h-2 rounded-full shrink-0"
              style={{ backgroundColor: workerOnline ? '#10B981' : '#EF4444' }}
            />
            <span className="hidden sm:inline text-[#ECEEF2] whitespace-nowrap">
              {workerOnline ? shortGpuLabel(health?.gpu_name) : 'WORKER OFFLINE'}
            </span>
            <span className="sm:hidden text-[#ECEEF2]">
              {workerOnline ? 'GPU' : 'OFFLINE'}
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
              <div className="h-full w-full flex items-center justify-center bg-[#0C0D0F] font-mono text-xs text-[#8A909E]">
                INITIALIZING 3D CAD VIEWER...
              </div>
            }
          >
            <StlViewer
              apiBaseUrl={apiBaseUrl}
              activeJobId={activeJobId}
              manifest={activeManifest}
              onManifestLoaded={(m) => setActiveManifest(m)}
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

      {/* Compact Mobile Capture QR Handoff Modal */}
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
              <span className="font-mono text-xs font-semibold text-[#ECEEF2]">
                MOBILE CAPTURE HANDOFF
              </span>
              <button
                type="button"
                onClick={() => setQrModalOpen(false)}
                className="w-6 h-6 rounded bg-[#1A1D21] border border-[#262930] flex items-center justify-center text-[#8A909E] hover:text-[#ECEEF2]"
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
              Scan on your smartphone to capture a guided 2-ring orbit and send directly to this LOOM GPU Worker.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
