import React, { useEffect, useState } from 'react';
import { X, Copy, Check } from 'lucide-react';
import QRCode from 'qrcode';
import { CaptureView } from './components/CaptureView';

export const App: React.FC = () => {
  const [isQrModalOpen, setIsQrModalOpen] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [currentUrl, setCurrentUrl] = useState('');
  const [copiedUrl, setCopiedUrl] = useState(false);

  useEffect(() => {
    if (!isQrModalOpen || typeof window === 'undefined') return;
    const url = window.location.href;
    setCurrentUrl(url);

    QRCode.toDataURL(url, {
      width: 240,
      margin: 2,
      color: {
        dark: '#0C0D0F',
        light: '#ECEEF2',
      },
    })
      .then((uri) => setQrDataUrl(uri))
      .catch((err) => console.error('[App] QR generation failed:', err));
  }, [isQrModalOpen]);

  const handleCopyUrl = () => {
    if (!currentUrl) return;
    navigator.clipboard.writeText(currentUrl).catch(() => {});
    setCopiedUrl(true);
    setTimeout(() => setCopiedUrl(false), 1800);
  };

  return (
    <div className="h-[100dvh] w-full overflow-hidden flex flex-col bg-[#0C0D0F] select-none safe-area-shell">
      {/* Responsive Shell: Full-bleed on phones, cleanly framed on wide desktop screens */}
      <div className="flex-1 w-full h-full mx-auto lg:max-w-[960px] lg:border-x lg:border-[#262930] overflow-hidden flex flex-col">
        <CaptureView onOpenQr={() => setIsQrModalOpen(true)} />
      </div>

      {/* Compact Mobile Handoff QR Modal */}
      {isQrModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-[#0C0D0F]/90 flex items-center justify-center p-4"
          onClick={() => setIsQrModalOpen(false)}
        >
          <div
            className="w-full max-w-xs bg-[#131518] border border-[#262930] rounded-md p-5 relative flex flex-col items-center text-center font-mono"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              onClick={() => setIsQrModalOpen(false)}
              className="absolute top-3 right-3 p-1 rounded hover:bg-[#1A1D21] text-[#8A909E] hover:text-[#ECEEF2] transition"
              aria-label="Close QR Modal"
            >
              <X className="w-4 h-4" />
            </button>

            <span className="text-[10px] text-[#8A909E] uppercase tracking-wider mb-1">
              MOBILE OPTICAL HANDOFF
            </span>
            <h2 className="text-sm font-medium text-[#ECEEF2] mb-1">OPEN ON PHONE</h2>
            <p className="text-[11px] text-[#8A909E] mb-4 leading-relaxed">
              Scan with Android Chrome or iOS Safari for rear-lens photogrammetry capture.
            </p>

            <div className="p-2.5 bg-[#ECEEF2] border border-[#262930] rounded mb-4">
              {qrDataUrl ? (
                <img src={qrDataUrl} alt="Open LOOM Capture on phone" className="w-48 h-48 block" />
              ) : (
                <div className="w-48 h-48 flex items-center justify-center text-xs text-[#0C0D0F]">
                  GENERATING...
                </div>
              )}
            </div>

            <div className="w-full flex items-center gap-1.5 bg-[#0C0D0F] border border-[#262930] rounded p-1">
              <span className="text-[10px] text-[#8A909E] truncate flex-1 pl-2 text-left">
                {currentUrl}
              </span>
              <button
                type="button"
                onClick={handleCopyUrl}
                className="px-2 py-1 rounded bg-[#1A1D21] hover:bg-[#262930] text-[#ECEEF2] text-[10px] transition flex items-center gap-1 shrink-0"
              >
                {copiedUrl ? (
                  <Check className="w-3 h-3 text-[#10B981]" />
                ) : (
                  <Copy className="w-3 h-3" />
                )}
                {copiedUrl ? 'COPIED' : 'COPY'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default App;
