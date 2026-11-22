import React, { useEffect, useRef, useState, useCallback } from 'react';
import {
  Volume2,
  VolumeX,
  QrCode,
  Lock,
  Unlock,
  Flashlight,
  SwitchCamera,
  RotateCcw,
  AlertTriangle,
  Compass,
  Radio,
} from 'lucide-react';
import {
  CameraRecorderService,
  FacingMode,
  BitrateMbps,
  HardwareCapabilities,
  RamWarningLevel,
  RecorderResult,
  formatDurationMMSS,
} from '../lib/cameraRecorder';
import {
  OpticalAnalyzer,
  FrameTelemetry,
  DEFAULT_TELEMETRY,
} from '../lib/cvGuidance';
import {
  useDeviceTilt,
  OrbitRingMode,
  evaluateRingTilt,
} from '../lib/deviceMotion';
import { ReviewModal, CaptureAudit } from './ReviewModal';

interface CaptureViewProps {
  onOpenQr: () => void;
}

export const CaptureView: React.FC<CaptureViewProps> = ({ onOpenQr }) => {
  const videoRef = useRef<HTMLVideoElement>(null);
  const recorderRef = useRef<CameraRecorderService>(new CameraRecorderService());
  const analyzerRef = useRef<OpticalAnalyzer>(new OpticalAnalyzer());
  const hiddenCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const activeStreamRef = useRef<MediaStream | null>(null);

  // Camera & Hardware State
  const [facingMode, setFacingMode] = useState<FacingMode>('environment');
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [capabilities, setCapabilities] = useState<HardwareCapabilities>({
    canLockOptics: false,
    canTorch: false,
    canZoom: false,
    zoomLockedAt: null,
    width: 0,
    height: 0,
    frameRate: 30,
  });

  // Hardware Toggle States
  const [opticsLocked, setOpticsLocked] = useState(false);
  const [opticsStatusTag, setOpticsStatusTag] = useState<string | null>(null);
  const [torchActive, setTorchActive] = useState(false);

  // Capture Settings & Mode
  const [bitrateMbps, setBitrateMbps] = useState<BitrateMbps>(6);
  const [audioCoach, setAudioCoach] = useState(true);
  const [ringMode, setRingMode] = useState<OrbitRingMode>('RING_1');

  // Recording Telemetry State (Unlimited Manual Duration)
  const [isRecording, setIsRecording] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [estimatedMb, setEstimatedMb] = useState(0);
  const [ramWarning, setRamWarning] = useState<RamWarningLevel>('NONE');
  const [usableSharpFrames, setUsableSharpFrames] = useState(0);
  const [orientationChanged, setOrientationChanged] = useState(false);

  // Live 10 Hz CV Telemetry
  const [telemetry, setTelemetry] = useState<FrameTelemetry>(DEFAULT_TELEMETRY);

  // Post-Capture Review Sheet State
  const [reviewPayload, setReviewPayload] = useState<{
    result: RecorderResult;
    audit: CaptureAudit;
  } | null>(null);

  // Refs for recording session counters & speech cooldown
  const isRecordingRef = useRef(false);
  const initialLandscapeRef = useRef<boolean | null>(null);
  const orientationChangedRef = useRef(false);
  const keyframeTickCountRef = useRef(0);
  const usableSharpFramesRef = useRef(0);
  const statsSumRef = useRef({ sharpness: 0, texture: 0, count: 0 });
  const lastSpokenTimeRef = useRef(0);
  const lastSpokenTextRef = useRef('');

  // Mobile Gyroscope Tilt Hook
  const tilt = useDeviceTilt();
  const ringStatus = evaluateRingTilt(tilt.pitchDeg, ringMode);

  // Initialize / Switch Camera
  const startCamera = useCallback(async (targetFacing: FacingMode) => {
    setCameraError(null);
    setOpticsLocked(false);
    setOpticsStatusTag(null);
    setTorchActive(false);
    analyzerRef.current.reset();

    CameraRecorderService.releaseStream(activeStreamRef.current);
    activeStreamRef.current = null;

    try {
      const init = await CameraRecorderService.initCamera(targetFacing);
      activeStreamRef.current = init.stream;
      recorderRef.current.setStream(init.stream);
      setCapabilities(init.capabilities);

      if (videoRef.current) {
        videoRef.current.srcObject = init.stream;
        await videoRef.current.play().catch(() => {});
      }
    } catch (err: unknown) {
      const error = err as Error;
      setCameraError(error.message || 'Unable to access camera sensor.');
    }
  }, []);

  useEffect(() => {
    void startCamera(facingMode);
  }, [facingMode, startCamera]);

  // Full cleanup on unmount
  useEffect(() => {
    const recorder = recorderRef.current;
    return () => {
      recorder.dispose();
      CameraRecorderService.releaseStream(activeStreamRef.current);
      activeStreamRef.current = null;
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    };
  }, []);

  // 10 Hz Optical & Motion CV Analyzer Loop
  useEffect(() => {
    if (!hiddenCanvasRef.current) {
      hiddenCanvasRef.current = document.createElement('canvas');
    }
    const canvas = hiddenCanvasRef.current;

    const intervalId = window.setInterval(() => {
      const video = videoRef.current;
      if (!video || reviewPayload) return;

      const telem = analyzerRef.current.analyze(video, canvas);
      setTelemetry(telem);

      if (isRecordingRef.current) {
        // Orientation flip guard
        if (video.videoWidth > 0 && video.videoHeight > 0) {
          const isLandscapeNow = video.videoWidth > video.videoHeight;
          if (initialLandscapeRef.current === null) {
            initialLandscapeRef.current = isLandscapeNow;
          } else if (isLandscapeNow !== initialLandscapeRef.current) {
            orientationChangedRef.current = true;
            setOrientationChanged(true);
          }
        }

        // Accumulate session averages
        statsSumRef.current.sharpness += telem.sharpnessScore;
        statsSumRef.current.texture += telem.textureScore;
        statsSumRef.current.count += 1;

        // Sample usable sharp keyframes at ~2 Hz (every 5th tick at 10 Hz)
        keyframeTickCountRef.current += 1;
        if (keyframeTickCountRef.current % 5 === 0 && telem.isUsableKeyframe) {
          usableSharpFramesRef.current += 1;
          setUsableSharpFrames(usableSharpFramesRef.current);
        }
      }

      // Audio Coach alerts (4.5s cooldown)
      if (
        audioCoach &&
        isRecordingRef.current &&
        typeof window !== 'undefined' &&
        'speechSynthesis' in window
      ) {
        const now = Date.now();
        if (now - lastSpokenTimeRef.current > 4500) {
          let cue = '';
          if (telem.status === 'MOTION_BLUR' || telem.status === 'TOO_FAST') {
            cue = 'Slow down';
          } else if (telem.status === 'LOW_TEXTURE') {
            cue = 'Add patterned mat';
          } else if (telem.status === 'GLARE') {
            cue = 'Adjust angle';
          }

          if (cue && cue !== lastSpokenTextRef.current) {
            lastSpokenTimeRef.current = now;
            lastSpokenTextRef.current = cue;
            try {
              window.speechSynthesis.speak(new SpeechSynthesisUtterance(cue));
            } catch {
              // Ignore speech synthesis errors on restricted mobile browsers
            }
          } else if (telem.status === 'OPTIMAL') {
            lastSpokenTextRef.current = '';
          }
        }
      }
    }, 100);

    return () => {
      window.clearInterval(intervalId);
    };
  }, [audioCoach, reviewPayload]);

  // Hardware AE / AF / WB Lock Toggle
  const handleToggleOpticsLock = async () => {
    const nextLock = !opticsLocked;
    const res = await recorderRef.current.lockOptics(nextLock);
    if (!res.supported) {
      setOpticsLocked(false);
      setOpticsStatusTag('AUTO - UNSUPPORTED');
    } else {
      setOpticsLocked(res.locked);
      setOpticsStatusTag(res.locked ? 'OPTICS LOCKED' : null);
    }
  };

  // Hardware Torch Toggle
  const handleToggleTorch = async () => {
    const nextTorch = !torchActive;
    const res = await recorderRef.current.setTorch(nextTorch);
    if (res.supported) {
      setTorchActive(res.active);
    } else {
      setTorchActive(false);
    }
  };

  // Flip Camera Lens (disabled while recording)
  const handleFlipCamera = () => {
    if (isRecording) return;
    setFacingMode((prev) => (prev === 'environment' ? 'user' : 'environment'));
  };

  // Start Unlimited Manual Recording
  const handleStartRecording = () => {
    if (cameraError || isRecording) return;

    // Reset session counters
    setElapsedSec(0);
    setEstimatedMb(0);
    setRamWarning('NONE');
    setUsableSharpFrames(0);
    setOrientationChanged(false);
    usableSharpFramesRef.current = 0;
    keyframeTickCountRef.current = 0;
    orientationChangedRef.current = false;
    statsSumRef.current = { sharpness: 0, texture: 0, count: 0 };
    lastSpokenTextRef.current = '';

    const video = videoRef.current;
    if (video && video.videoWidth > 0 && video.videoHeight > 0) {
      initialLandscapeRef.current = video.videoWidth > video.videoHeight;
    } else {
      initialLandscapeRef.current = null;
    }

    tilt.resetYaw();

    const started = recorderRef.current.startRecording(bitrateMbps, (tick) => {
      setElapsedSec(tick.elapsedSec);
      setEstimatedMb(tick.estimatedMb);
      setRamWarning(tick.ramWarning);
    });

    if (started) {
      isRecordingRef.current = true;
      setIsRecording(true);
    }
  };

  // Stop Manual Recording & Open Review Modal
  const handleStopRecording = async () => {
    if (!isRecording) return;
    isRecordingRef.current = false;
    setIsRecording(false);

    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }

    try {
      const result = await recorderRef.current.stopRecording();
      const count = Math.max(1, statsSumRef.current.count);
      const audit: CaptureAudit = {
        usableSharpFrames: usableSharpFramesRef.current,
        avgSharpness: Math.round(statsSumRef.current.sharpness / count),
        avgTexture: Math.round(statsSumRef.current.texture / count),
        orientationFlipped: orientationChangedRef.current,
      };
      setReviewPayload({ result, audit });
    } catch (err) {
      console.error('[CaptureView] Stop recording failed:', err);
    }
  };

  const handleCloseReview = () => {
    setReviewPayload(null);
    setElapsedSec(0);
    setEstimatedMb(0);
    setRamWarning('NONE');
    setUsableSharpFrames(0);
    setOrientationChanged(false);
    analyzerRef.current.reset();
  };

  const resBadge =
    capabilities.width > 0 && capabilities.height > 0
      ? `${Math.min(capabilities.width, capabilities.height)}P • ${capabilities.frameRate}FPS`
      : '1080P • 30FPS';

  const glarePct = Math.round(telemetry.overexposedRatio * 100);

  return (
    <div className="h-full w-full flex flex-col bg-[#0C0D0F] overflow-hidden select-none">
      {/* 1. Top Slim Status Strip (44px) */}
      <header className="h-[44px] bg-[#131518] border-b border-[#262930] px-3 flex items-center justify-between gap-2 shrink-0 z-20">
        {/* Left: Brand */}
        <div className="flex items-center gap-1.5 font-mono text-xs tracking-widest shrink-0">
          {isRecording && (
            <span className="w-2 h-2 rounded-full bg-[#F97316] animate-pulse shrink-0" />
          )}
          <span className="text-[#ECEEF2] font-medium">LOOM // REC</span>
        </div>

        {/* Center: Live Recording Metrics OR Sensor Badge */}
        <div className="flex items-center justify-center gap-2 font-mono text-[11px] tabular-nums min-w-0">
          {isRecording ? (
            <>
              <span className="text-[#F97316] font-semibold">
                {formatDurationMMSS(elapsedSec)}
              </span>
              <span className="text-[#262930]">|</span>
              <span className="text-[#ECEEF2]">{estimatedMb.toFixed(1)} MB</span>
              <span className="text-[#262930]">|</span>
              <span
                className={
                  usableSharpFrames >= 75 ? 'text-[#10B981] font-semibold' : 'text-[#ECEEF2]'
                }
              >
                {String(usableSharpFrames).padStart(3, '0')} FR
              </span>
            </>
          ) : (
            <span className="text-[#8A909E] text-[10px] truncate">
              {resBadge}
              {capabilities.zoomLockedAt !== null ? ` • ${capabilities.zoomLockedAt.toFixed(1)}X` : ''}
            </span>
          )}
        </div>

        {/* Right: Bitrate Pill, Audio Coach Toggle, QR Button */}
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            disabled={isRecording}
            onClick={() => setBitrateMbps((b) => (b === 6 ? 10 : 6))}
            className={`px-2 py-1 rounded border font-mono text-[10px] tabular-nums transition ${
              bitrateMbps === 10
                ? 'bg-[#1A1D21] border-[#ECEEF2] text-[#ECEEF2]'
                : 'bg-[#0C0D0F] border-[#262930] text-[#8A909E] hover:text-[#ECEEF2]'
            } ${isRecording ? 'opacity-50 cursor-not-allowed' : ''}`}
            title="Toggle Video Bitrate (6 Mbps vs 10 Mbps)"
          >
            {bitrateMbps}M
          </button>

          <button
            type="button"
            onClick={() => setAudioCoach((v) => !v)}
            className="w-7 h-7 rounded bg-[#0C0D0F] border border-[#262930] flex items-center justify-center text-[#8A909E] hover:text-[#ECEEF2] transition"
            title={audioCoach ? 'Mute Audio Coach' : 'Enable Audio Coach'}
            aria-label={audioCoach ? 'Mute Audio Coach' : 'Enable Audio Coach'}
          >
            {audioCoach ? (
              <Volume2 className="w-3.5 h-3.5 text-[#10B981]" />
            ) : (
              <VolumeX className="w-3.5 h-3.5" />
            )}
          </button>

          <button
            type="button"
            onClick={onOpenQr}
            className="hidden sm:flex items-center gap-1 px-2 py-1 rounded bg-[#0C0D0F] border border-[#262930] font-mono text-[10px] text-[#ECEEF2] hover:bg-[#1A1D21] transition"
            title="Open on Smartphone via QR Code"
          >
            <QrCode className="w-3.5 h-3.5 text-[#8A909E]" />
            <span>QR</span>
          </button>
        </div>
      </header>

      {/* 2. Center Full-Bleed Optical Viewfinder */}
      <main className="flex-1 relative bg-[#08090A] overflow-hidden">
        <video
          ref={videoRef}
          playsInline
          muted
          autoPlay
          className="w-full h-full object-contain bg-[#08090A]"
        />

        {/* Camera Error State */}
        {cameraError && (
          <div className="absolute inset-0 bg-[#0C0D0F] flex flex-col items-center justify-center p-6 text-center z-30">
            <div className="w-11 h-11 rounded border border-[#EF4444] flex items-center justify-center text-[#EF4444] mb-3">
              <Radio className="w-5 h-5" />
            </div>
            <h2 className="font-mono text-xs font-semibold text-[#ECEEF2] uppercase tracking-wider mb-1.5">
              OPTICAL SENSOR UNAVAILABLE
            </h2>
            <p className="font-mono text-[11px] text-[#8A909E] max-w-xs mb-5 leading-relaxed">
              {cameraError}
            </p>
            <button
              type="button"
              onClick={() => void startCamera(facingMode)}
              className="px-4 py-2 rounded bg-[#ECEEF2] text-[#0C0D0F] font-mono text-xs font-medium hover:bg-white transition flex items-center gap-1.5"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              RETRY CAMERA
            </button>
          </div>
        )}

        {/* Double-Stroked Optical Framing Reticle (Visible on both bright & dark scenes) */}
        {!cameraError && (
          <div className="absolute inset-0 pointer-events-none flex items-center justify-center">
            <div className="relative w-[62%] max-w-[260px] aspect-square">
              {/* Top-Left Corner Bracket */}
              <svg className="absolute top-0 left-0 w-7 h-7" viewBox="0 0 28 28" fill="none">
                <path d="M2 24V2H24" stroke="#0C0D0F" strokeWidth="5" strokeLinecap="square" />
                <path d="M2 24V2H24" stroke={telemetry.statusColor} strokeWidth="2" strokeLinecap="square" />
              </svg>
              {/* Top-Right Corner Bracket */}
              <svg className="absolute top-0 right-0 w-7 h-7" viewBox="0 0 28 28" fill="none">
                <path d="M4 2H26V24" stroke="#0C0D0F" strokeWidth="5" strokeLinecap="square" />
                <path d="M4 2H26V24" stroke={telemetry.statusColor} strokeWidth="2" strokeLinecap="square" />
              </svg>
              {/* Bottom-Left Corner Bracket */}
              <svg className="absolute bottom-0 left-0 w-7 h-7" viewBox="0 0 28 28" fill="none">
                <path d="M2 4V26H24" stroke="#0C0D0F" strokeWidth="5" strokeLinecap="square" />
                <path d="M2 4V26H24" stroke={telemetry.statusColor} strokeWidth="2" strokeLinecap="square" />
              </svg>
              {/* Bottom-Right Corner Bracket */}
              <svg className="absolute bottom-0 right-0 w-7 h-7" viewBox="0 0 28 28" fill="none">
                <path d="M4 26H26V4" stroke="#0C0D0F" strokeWidth="5" strokeLinecap="square" />
                <path d="M4 26H26V4" stroke={telemetry.statusColor} strokeWidth="2" strokeLinecap="square" />
              </svg>

              {/* Center Double-Stroked Crosshair */}
              <svg
                className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-6 h-6"
                viewBox="0 0 24 24"
                fill="none"
              >
                <path d="M12 4V20M4 12H20" stroke="#0C0D0F" strokeWidth="4" />
                <path d="M12 4V20M4 12H20" stroke={telemetry.statusColor} strokeWidth="1.5" />
              </svg>
            </div>
          </div>
        )}

        {/* Top-Left Compact HUD Telemetry Pill: SHARP, TEX, GLARE + Live Pitch */}
        {!cameraError && (
          <div className="absolute top-2.5 left-2.5 z-10 bg-[#131518] border border-[#262930] rounded px-2.5 py-2 font-mono text-[10px] w-[142px] space-y-1.5">
            {/* SHARP Micro-Bar */}
            <div className="space-y-0.5">
              <div className="flex justify-between text-[#8A909E] leading-none">
                <span>SHARP</span>
                <span className="text-[#ECEEF2] tabular-nums">{telemetry.sharpnessScore}</span>
              </div>
              <div className="h-1 w-full bg-[#0C0D0F] overflow-hidden">
                <div
                  className="h-full transition-all duration-100"
                  style={{
                    width: `${telemetry.sharpnessScore}%`,
                    backgroundColor: telemetry.rawVariance >= 85 ? '#10B981' : '#EF4444',
                  }}
                />
              </div>
            </div>

            {/* TEX Micro-Bar */}
            <div className="space-y-0.5">
              <div className="flex justify-between text-[#8A909E] leading-none">
                <span>TEX</span>
                <span className="text-[#ECEEF2] tabular-nums">{telemetry.textureScore}%</span>
              </div>
              <div className="h-1 w-full bg-[#0C0D0F] overflow-hidden">
                <div
                  className="h-full transition-all duration-100"
                  style={{
                    width: `${telemetry.textureScore}%`,
                    backgroundColor: telemetry.textureScore >= 20 ? '#10B981' : '#F59E0B',
                  }}
                />
              </div>
            </div>

            {/* GLARE Micro-Bar */}
            <div className="space-y-0.5">
              <div className="flex justify-between text-[#8A909E] leading-none">
                <span>GLARE</span>
                <span className="text-[#ECEEF2] tabular-nums">{glarePct}%</span>
              </div>
              <div className="h-1 w-full bg-[#0C0D0F] overflow-hidden">
                <div
                  className="h-full transition-all duration-100"
                  style={{
                    width: `${Math.min(100, glarePct * 3)}%`,
                    backgroundColor: telemetry.overexposedRatio <= 0.16 ? '#10B981' : '#F59E0B',
                  }}
                />
              </div>
            </div>

            {/* Pitch / Tilt Row */}
            <div className="pt-1 border-t border-[#262930] flex items-center justify-between">
              {tilt.needsPermission ? (
                <button
                  type="button"
                  onClick={() => void tilt.requestPermission()}
                  className="w-full py-0.5 rounded bg-[#1A1D21] border border-[#262930] text-[#ECEEF2] text-[9px] flex items-center justify-center gap-1"
                >
                  <Compass className="w-3 h-3 text-[#10B981]" />
                  ENABLE TILT SENSOR
                </button>
              ) : (
                <>
                  <span className="text-[#8A909E]">TILT</span>
                  <span
                    className="font-semibold tabular-nums"
                    style={{ color: tilt.isAvailable ? ringStatus.color : '#8A909E' }}
                  >
                    {tilt.isAvailable && tilt.pitchDeg !== null
                      ? `${tilt.pitchDeg}°`
                      : 'N/A'}
                  </span>
                </>
              )}
            </div>
          </div>
        )}

        {/* Top-Right Status & Safety Warning Stack */}
        {!cameraError && (
          <div className="absolute top-2.5 right-2.5 z-10 flex flex-col items-end gap-1.5 max-w-[210px] font-mono text-[10px]">
            {opticsStatusTag && (
              <div
                className="px-2 py-1 rounded border bg-[#131518]"
                style={{
                  borderColor: opticsLocked ? '#10B981' : '#262930',
                  color: opticsLocked ? '#10B981' : '#8A909E',
                }}
              >
                [{opticsStatusTag}]
              </div>
            )}

            {orientationChanged && isRecording && (
              <div className="px-2 py-1 rounded bg-[#EF4444] text-[#0C0D0F] font-semibold flex items-center gap-1 leading-tight">
                <AlertTriangle className="w-3 h-3 shrink-0" />
                <span>ORIENTATION CHANGED — KEEP PHONE FIXED</span>
              </div>
            )}

            {ramWarning === 'HIGH' && isRecording && (
              <div className="px-2 py-1 rounded bg-[#F59E0B] text-[#0C0D0F] font-semibold flex items-center gap-1 leading-tight">
                <AlertTriangle className="w-3 h-3 shrink-0" />
                <span>HIGH RAM — CONSIDER STOPPING SOON</span>
              </div>
            )}

            {ramWarning === 'CRITICAL' && isRecording && (
              <div className="px-2 py-1 rounded bg-[#EF4444] text-[#0C0D0F] font-semibold flex items-center gap-1 leading-tight">
                <AlertTriangle className="w-3 h-3 shrink-0" />
                <span>RAM LIMIT RISK — STOP TO SAVE SAFELY</span>
              </div>
            )}
          </div>
        )}

        {/* Bottom 1-Line Deterministic Coaching HUD Banner */}
        {!cameraError && (
          <div className="absolute bottom-3 left-2.5 right-2.5 flex justify-center pointer-events-none z-10">
            <div
              className="px-3 py-1.5 rounded bg-[#131518] border font-mono text-[11px] font-medium tracking-wider flex items-center gap-2 max-w-full"
              style={{ borderColor: telemetry.statusColor, color: telemetry.statusColor }}
            >
              <span
                className="w-1.5 h-1.5 rounded-full shrink-0"
                style={{ backgroundColor: telemetry.statusColor }}
              />
              <span className="truncate">{telemetry.bannerText}</span>
            </div>
          </div>
        )}
      </main>

      {/* 3. Bottom Thumb-Zone Control Dock */}
      <footer className="bg-[#131518] border-t border-[#262930] px-3 py-2.5 space-y-2 shrink-0 z-20">
        {/* Top Row: 2-Ring Orbit Selector + Hardware Optics Controls */}
        <div className="flex items-center justify-between gap-1.5 flex-wrap sm:flex-nowrap">
          {/* Segmented Ring Selector */}
          <div className="flex items-center bg-[#0C0D0F] border border-[#262930] rounded p-0.5 font-mono text-[10px] flex-1 min-w-[190px]">
            {(
              [
                { id: 'RING_1', label: 'RING 1: 25°' },
                { id: 'RING_2', label: 'RING 2: 55°' },
                { id: 'FREE', label: 'FREE' },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setRingMode(item.id)}
                className={`flex-1 py-1.5 px-1 rounded text-center transition whitespace-nowrap ${
                  ringMode === item.id
                    ? 'bg-[#1A1D21] text-[#ECEEF2] border border-[#262930] font-medium'
                    : 'text-[#8A909E] hover:text-[#ECEEF2]'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>

          {/* Hardware Toggles: LOCK AE/AF, TORCH, FLIP CAM */}
          <div className="flex items-center gap-1 font-mono text-[10px] shrink-0">
            <button
              type="button"
              disabled={!!cameraError}
              onClick={() => void handleToggleOpticsLock()}
              className={`h-[30px] px-2 rounded border transition flex items-center gap-1 ${
                opticsLocked
                  ? 'bg-[#1A1D21] border-[#10B981] text-[#10B981]'
                  : 'bg-[#0C0D0F] border-[#262930] text-[#ECEEF2] hover:bg-[#1A1D21]'
              } ${cameraError ? 'opacity-40 cursor-not-allowed' : ''}`}
              title="Lock Exposure, Focus, and White Balance"
            >
              {opticsLocked ? <Lock className="w-3 h-3" /> : <Unlock className="w-3 h-3 text-[#8A909E]" />}
              <span>AE/AF</span>
            </button>

            <button
              type="button"
              disabled={!!cameraError || !capabilities.canTorch}
              onClick={() => void handleToggleTorch()}
              className={`h-[30px] px-2 rounded border transition flex items-center gap-1 ${
                torchActive
                  ? 'bg-[#1A1D21] border-[#F59E0B] text-[#F59E0B]'
                  : 'bg-[#0C0D0F] border-[#262930] text-[#ECEEF2] hover:bg-[#1A1D21]'
              } ${cameraError || !capabilities.canTorch ? 'opacity-40 cursor-not-allowed' : ''}`}
              title={capabilities.canTorch ? 'Toggle Rear LED Torch' : 'Torch unsupported on this lens'}
            >
              <Flashlight className="w-3 h-3" />
              <span className="hidden xs:inline sm:inline">TORCH</span>
            </button>

            <button
              type="button"
              disabled={isRecording}
              onClick={handleFlipCamera}
              className={`h-[30px] px-2 rounded border bg-[#0C0D0F] border-[#262930] text-[#ECEEF2] hover:bg-[#1A1D21] transition flex items-center gap-1 ${
                isRecording ? 'opacity-40 cursor-not-allowed' : ''
              }`}
              title="Switch Camera Lens"
            >
              <SwitchCamera className="w-3.5 h-3.5 text-[#8A909E]" />
            </button>
          </div>
        </div>

        {/* Main Row: Large Tactile Unlimited Record / Stop Trigger */}
        {isRecording ? (
          <button
            type="button"
            onClick={() => void handleStopRecording()}
            className="h-12 w-full rounded bg-[#F97316] text-[#0C0D0F] font-mono text-sm font-semibold tabular-nums transition flex items-center justify-center gap-2"
          >
            <span className="w-2.5 h-2.5 bg-[#0C0D0F] rounded-[1px]" />
            <span>
              STOP RECORDING ({formatDurationMMSS(elapsedSec)} • {estimatedMb.toFixed(1)} MB)
            </span>
          </button>
        ) : (
          <button
            type="button"
            disabled={!!cameraError}
            onClick={handleStartRecording}
            className={`h-12 w-full rounded bg-[#ECEEF2] hover:bg-white text-[#0C0D0F] font-mono text-sm font-semibold transition flex items-center justify-center gap-2 ${
              cameraError ? 'opacity-40 cursor-not-allowed' : ''
            }`}
          >
            <span className="w-2.5 h-2.5 rounded-full bg-[#EF4444]" />
            <span>START RECORDING</span>
          </button>
        )}
      </footer>

      {/* 4. Post-Capture Review & Export Modal */}
      {reviewPayload && (
        <ReviewModal
          result={reviewPayload.result}
          audit={reviewPayload.audit}
          onNewRecording={handleCloseReview}
        />
      )}
    </div>
  );
};
