import React, { useEffect, useRef, useState, useCallback } from 'react';
import {
  Volume2,
  VolumeX,
  Lock,
  Unlock,
  Flashlight,
  SwitchCamera,
  RotateCcw,
  AlertTriangle,
  Compass,
  Radio,
  Ruler,
  X,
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
  PLAIN_SURFACE_MSG,
  HARSH_GLARE_MSG,
  MOTION_BLUR_MSG,
} from '../lib/cvGuidance';
import {
  useDeviceTilt,
  OrbitRingMode,
  evaluateRingTilt,
} from '../lib/deviceMotion';
import { ReviewModal, CaptureAudit } from './ReviewModal';

interface CaptureViewProps {
  apiBaseUrl: string;
  workerOnline: boolean;
  targetLengthMm: number;
  onTargetLengthChange: (mm: number) => void;
  onJobCreated: (jobId: string) => void;
}

const SCALE_PRESETS = [
  { label: '57 Cube', mm: 57 },
  { label: '120 Bottle', mm: 120 },
  { label: '200 Box', mm: 200 },
] as const;

const BITRATE_CYCLE: BitrateMbps[] = [6, 8, 10];
const RING_CYCLE: OrbitRingMode[] = ['RING_1', 'RING_2', 'FREE'];

function describeArcPath(
  cx: number,
  cy: number,
  r: number,
  startDeg: number,
  endDeg: number
): string {
  const startRad = ((startDeg - 90) * Math.PI) / 180;
  const endRad = ((endDeg - 90) * Math.PI) / 180;
  const x1 = cx + r * Math.cos(startRad);
  const y1 = cy + r * Math.sin(startRad);
  const x2 = cx + r * Math.cos(endRad);
  const y2 = cy + r * Math.sin(endRad);
  const largeArcFlag = endDeg - startDeg <= 180 ? 0 : 1;
  return `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 ${largeArcFlag} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`;
}

interface DualRingRadarProps {
  ring1Sectors: boolean[];
  ring2Sectors: boolean[];
  ring1Count: number;
  ring2Count: number;
}

const DualRingRadar: React.FC<DualRingRadarProps> = ({
  ring1Sectors,
  ring2Sectors,
  ring1Count,
  ring2Count,
}) => {
  return (
    <div className="bg-[#131518] border border-[#262930] rounded p-1.5 flex flex-col items-center gap-1">
      <svg
        width="64"
        height="64"
        viewBox="0 0 64 64"
        fill="none"
        aria-label={`Orbit coverage: Ring 1 ${ring1Count} of 12, Ring 2 ${ring2Count} of 6`}
      >
        {/* Outer Ring: 12 segments x 30° (Side Walls) */}
        {ring1Sectors.map((covered, i) => {
          const start = i * 30 + 2.5;
          const end = (i + 1) * 30 - 2.5;
          return (
            <path
              key={`r1-${i}`}
              d={describeArcPath(32, 32, 26, start, end)}
              stroke={covered ? '#10B981' : '#262930'}
              strokeWidth="5"
              strokeLinecap="butt"
            />
          );
        })}

        {/* Inner Ring: 6 segments x 60° (Top Cap) */}
        {ring2Sectors.map((covered, i) => {
          const start = i * 60 + 4;
          const end = (i + 1) * 60 - 4;
          return (
            <path
              key={`r2-${i}`}
              d={describeArcPath(32, 32, 16, start, end)}
              stroke={covered ? '#10B981' : '#262930'}
              strokeWidth="5"
              strokeLinecap="butt"
            />
          );
        })}

        {/* Center anchor dot */}
        <circle cx="32" cy="32" r="2" fill="#8A909E" />
      </svg>
      <div className="font-mono text-[9px] text-[#8A909E] tabular-nums leading-none">
        <span className={ring1Count >= 9 ? 'text-[#10B981]' : 'text-[#ECEEF2]'}>
          R1:{ring1Count}/12
        </span>
        <span className="mx-1 text-[#262930]">·</span>
        <span className={ring2Count >= 3 ? 'text-[#10B981]' : 'text-[#ECEEF2]'}>
          R2:{ring2Count}/6
        </span>
      </div>
    </div>
  );
};

export const CaptureView: React.FC<CaptureViewProps> = ({
  apiBaseUrl,
  workerOnline,
  targetLengthMm,
  onTargetLengthChange,
  onJobCreated,
}) => {
  const videoRef = useRef<HTMLVideoElement>(null);
  const recorderRef = useRef<CameraRecorderService>(new CameraRecorderService());
  const analyzerRef = useRef<OpticalAnalyzer>(new OpticalAnalyzer());
  const hiddenCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const activeStreamRef = useRef<MediaStream | null>(null);

  // Collapsible Pre-Flight & Scale Drawer (opened via SCALE button on hardware deck)
  const [checklistOpen, setChecklistOpen] = useState(false);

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

  // Capture Settings & Mode (8 Mbps default, toggleable 6M / 8M / 10M)
  const [bitrateMbps, setBitrateMbps] = useState<BitrateMbps>(8);
  const [audioCoach, setAudioCoach] = useState(true);
  const [ringMode, setRingMode] = useState<OrbitRingMode>('RING_1');

  // Recording Telemetry State (Unlimited Manual Duration)
  const [isRecording, setIsRecording] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [estimatedMb, setEstimatedMb] = useState(0);
  const [ramWarning, setRamWarning] = useState<RamWarningLevel>('NONE');
  const [orientationChanged, setOrientationChanged] = useState(false);

  // Live 10 Hz CV Telemetry
  const [telemetry, setTelemetry] = useState<FrameTelemetry>(DEFAULT_TELEMETRY);

  // Pre-record surface/light check banner (triggers after > 1.5s continuous warning)
  const [preRecordWarning, setPreRecordWarning] = useState<string | null>(null);

  // Post-Capture Review Sheet State
  const [reviewPayload, setReviewPayload] = useState<{
    result: RecorderResult;
    audit: CaptureAudit;
  } | null>(null);

  // Session refs
  const isRecordingRef = useRef(false);
  const initialLandscapeRef = useRef<boolean | null>(null);
  const orientationChangedRef = useRef(false);
  const preWarnStartMsRef = useRef<number | null>(null);
  const lastSpokenTimeRef = useRef(0);
  const lastSpokenTextRef = useRef('');

  // Mobile Gyroscope Tilt & 360° Dual-Ring Coverage Hook
  const tilt = useDeviceTilt({
    isRecording,
    isMotionBlurred: telemetry.motionTooFast,
  });
  const ringStatus = evaluateRingTilt(tilt.pitchDeg, ringMode);

  // Initialize / Switch Camera
  const startCamera = useCallback(async (targetFacing: FacingMode) => {
    setCameraError(null);
    setOpticsLocked(false);
    setOpticsStatusTag(null);
    setTorchActive(false);
    setPreRecordWarning(null);
    preWarnStartMsRef.current = null;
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

  // Full hardware & listener teardown on unmount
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

  // 10 Hz Split-Zone CV Analyzer Loop
  useEffect(() => {
    if (!hiddenCanvasRef.current) {
      hiddenCanvasRef.current = document.createElement('canvas');
    }
    const canvas = hiddenCanvasRef.current;

    const intervalId = window.setInterval(() => {
      const video = videoRef.current;
      if (!video || reviewPayload) return;

      const recordingNow = isRecordingRef.current;
      const telem = analyzerRef.current.analyze(video, canvas, recordingNow);
      setTelemetry(telem);

      if (recordingNow) {
        preWarnStartMsRef.current = null;
        setPreRecordWarning(null);

        if (video.videoWidth > 0 && video.videoHeight > 0) {
          const isLandscapeNow = video.videoWidth > video.videoHeight;
          if (initialLandscapeRef.current === null) {
            initialLandscapeRef.current = isLandscapeNow;
          } else if (isLandscapeNow !== initialLandscapeRef.current) {
            orientationChangedRef.current = true;
            setOrientationChanged(true);
          }
        }
      } else {
        // Pre-record surface/light check: trigger banner if warning persists > 1.5s
        const activeWarnMsg = telem.plainTableWarning
          ? PLAIN_SURFACE_MSG
          : telem.glareWarning
          ? HARSH_GLARE_MSG
          : null;

        if (activeWarnMsg) {
          const now = Date.now();
          if (preWarnStartMsRef.current === null) {
            preWarnStartMsRef.current = now;
          } else if (now - preWarnStartMsRef.current > 1500) {
            setPreRecordWarning(activeWarnMsg);
          }
        } else {
          preWarnStartMsRef.current = null;
          setPreRecordWarning(null);
        }
      }

      // Spoken Coach (4.5s cooldown)
      if (
        audioCoach &&
        recordingNow &&
        typeof window !== 'undefined' &&
        'speechSynthesis' in window
      ) {
        const now = Date.now();
        if (now - lastSpokenTimeRef.current > 4500) {
          let cue = '';
          if (telem.motionTooFast) {
            cue = 'Slow down';
          } else if (telem.plainTableWarning) {
            cue = 'Place printed sheet under object';
          } else if (telem.glareWarning) {
            cue = 'Diffuse light or angle away';
          }

          if (cue && cue !== lastSpokenTextRef.current) {
            lastSpokenTimeRef.current = now;
            lastSpokenTextRef.current = cue;
            try {
              window.speechSynthesis.speak(new SpeechSynthesisUtterance(cue));
            } catch {
              // Ignore mobile speech errors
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

  const handleToggleTorch = async () => {
    const nextTorch = !torchActive;
    const res = await recorderRef.current.setTorch(nextTorch);
    setTorchActive(res.supported ? res.active : false);
  };

  const handleFlipCamera = () => {
    if (isRecording) return;
    setFacingMode((prev) => (prev === 'environment' ? 'user' : 'environment'));
  };

  const handleCycleBitrate = () => {
    if (isRecording) return;
    setBitrateMbps((prev) => {
      const idx = BITRATE_CYCLE.indexOf(prev);
      return BITRATE_CYCLE[(idx + 1) % BITRATE_CYCLE.length];
    });
  };

  const handleCycleRingMode = () => {
    setRingMode((prev) => {
      const idx = RING_CYCLE.indexOf(prev);
      return RING_CYCLE[(idx + 1) % RING_CYCLE.length];
    });
  };

  const handleStartRecording = () => {
    if (cameraError || isRecording) return;

    setChecklistOpen(false);
    setElapsedSec(0);
    setEstimatedMb(0);
    setRamWarning('NONE');
    setOrientationChanged(false);
    setPreRecordWarning(null);
    preWarnStartMsRef.current = null;
    orientationChangedRef.current = false;
    lastSpokenTextRef.current = '';

    analyzerRef.current.resetSession();
    tilt.resetCoverage();

    const video = videoRef.current;
    if (video && video.videoWidth > 0 && video.videoHeight > 0) {
      initialLandscapeRef.current = video.videoWidth > video.videoHeight;
    } else {
      initialLandscapeRef.current = null;
    }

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

  const handleStopRecording = async () => {
    if (!isRecording) return;
    isRecordingRef.current = false;
    setIsRecording(false);

    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }

    try {
      const result = await recorderRef.current.stopRecording();
      const summary = analyzerRef.current.getSessionSummary();
      const coverage = tilt.getCoverageSnapshot();

      const audit: CaptureAudit = {
        sharpFramesBanked: summary.sharpFramesBanked,
        totalSampledFrames: summary.totalSampledFrames,
        blurFrameCount: summary.blurFrameCount,
        glareFrameCount: summary.glareFrameCount,
        plainTableFrameCount: summary.plainTableFrameCount,
        blurRatePct: summary.blurRatePct,
        glareRatePct: summary.glareRatePct,
        plainTableRatePct: summary.plainTableRatePct,
        ring1Count: coverage.ring1Count,
        ring2Count: coverage.ring2Count,
        ring1Sectors: coverage.ring1Sectors,
        ring2Sectors: coverage.ring2Sectors,
        sensorsAvailable: coverage.sensorsAvailable,
        orientationFlipped: orientationChangedRef.current,
      };
      setReviewPayload({ result, audit });
    } catch (err) {
      console.error('[CaptureView] Stop recording failed:', err);
    }
  };

  const handleShutterPress = () => {
    if (isRecording) {
      void handleStopRecording();
    } else {
      handleStartRecording();
    }
  };

  const handleRetake = () => {
    setReviewPayload(null);
    setElapsedSec(0);
    setEstimatedMb(0);
    setRamWarning('NONE');
    setOrientationChanged(false);
    setPreRecordWarning(null);
    preWarnStartMsRef.current = null;
    analyzerRef.current.reset();
    tilt.resetCoverage();
  };

  const resBadge =
    capabilities.width > 0 && capabilities.height > 0
      ? `${Math.min(capabilities.width, capabilities.height)}P · ${capabilities.frameRate}FPS`
      : '1080P · 30FPS';

  const sharpFramesBanked = telemetry.sharpFramesBanked;
  const sharpPct = Math.min(100, Math.round((sharpFramesBanked / 130) * 100));
  const sharpReady = sharpFramesBanked >= 110;
  const showMotionBorderAlert = isRecording && !cameraError && telemetry.motionTooFast;
  const showTopCapCoach =
    isRecording &&
    !cameraError &&
    tilt.sensorsAvailable &&
    tilt.ring1Count >= 10 &&
    tilt.ring2Count < 4;

  const hudTopOffsetClass =
    (preRecordWarning && !isRecording) || showMotionBorderAlert ? 'top-11' : 'top-3';

  const ringShortLabel =
    ringMode === 'RING_1' ? 'R1 · 25°' : ringMode === 'RING_2' ? 'R2 · 55°' : 'FREE';

  return (
    <div className="h-full w-full flex flex-col bg-[#0C0D0F] overflow-hidden select-none">
      {/* Top Telemetry Strip (Clean, Non-Overlapping) */}
      <div className="h-[38px] bg-[#131518] border-b border-[#262930] px-3 flex items-center justify-between gap-2 shrink-0">
        {isRecording ? (
          <div className="flex items-center gap-2.5 font-mono text-[11px] tabular-nums min-w-0 flex-1">
            <span className="inline-flex items-center gap-1.5 shrink-0">
              <span className="w-2 h-2 rounded-full bg-[#EF4444] animate-pulse" />
              <span className="text-[#F97316] font-semibold tracking-wider">
                REC {formatDurationMMSS(elapsedSec)}
              </span>
            </span>
            <span className="text-[#262930]">|</span>
            <span className="text-[#ECEEF2] shrink-0">{estimatedMb.toFixed(1)} MB</span>
            <span className="text-[#262930] hidden sm:inline">|</span>
            <div className="flex items-center gap-2 min-w-0 flex-1 max-w-[200px]">
              <span
                className={`text-[10px] shrink-0 ${
                  sharpReady ? 'text-[#10B981] font-semibold' : 'text-[#ECEEF2]'
                }`}
              >
                SHARP {String(sharpFramesBanked).padStart(3, '0')}/130
              </span>
              <div className="hidden sm:block flex-1 h-1.5 bg-[#0C0D0F] border border-[#262930] overflow-hidden">
                <div
                  className="h-full transition-all duration-150"
                  style={{
                    width: `${sharpPct}%`,
                    backgroundColor: sharpReady ? '#10B981' : '#F97316',
                  }}
                />
              </div>
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-2 font-mono text-[10px] text-[#8A909E] tabular-nums min-w-0">
            <span className="w-1.5 h-1.5 rounded-full bg-[#10B981] shrink-0" />
            <span className="truncate tracking-wider text-[#ECEEF2]">
              {resBadge}
              {capabilities.zoomLockedAt !== null
                ? ` · ${capabilities.zoomLockedAt.toFixed(1)}X LOCK`
                : ''}
            </span>
            <span className="text-[#262930]">|</span>
            <span className="text-[#8A909E]">{bitrateMbps} MBPS</span>
          </div>
        )}

        <div className="flex items-center gap-1.5 shrink-0 font-mono text-[10px]">
          <span
            className="px-2 py-0.5 rounded bg-[#0C0D0F] border border-[#262930] tabular-nums"
            style={{ color: tilt.isAvailable ? ringStatus.color : '#8A909E' }}
          >
            {tilt.isAvailable && tilt.pitchDeg !== null
              ? `PITCH ${tilt.pitchDeg}°`
              : ringShortLabel}
          </span>
        </div>
      </div>

      {/* Collapsible Pre-Flight & Scale Drawer (toggled via SCALE button on hardware deck) */}
      {!isRecording && checklistOpen && (
        <div className="bg-[#131518] border-b border-[#262930] px-3 py-3 shrink-0 z-20">
          <div className="max-w-2xl mx-auto space-y-2.5">
            <div className="flex items-center justify-between border-b border-[#262930] pb-1.5">
              <span className="font-mono text-[10px] text-[#F97316] uppercase tracking-[0.18em]">
                PRE-FLIGHT SCALE &amp; CAPTURE CHECKLIST
              </span>
              <button
                type="button"
                onClick={() => setChecklistOpen(false)}
                className="w-6 h-6 rounded bg-[#0C0D0F] border border-[#262930] hover:border-[#3B404C] flex items-center justify-center text-[#8A909E] hover:text-[#ECEEF2] transition-colors duration-150"
                aria-label="Close Pre-Flight Drawer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {/* Scale Input + Presets */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label className="font-mono text-[10px] text-[#ECEEF2] uppercase tracking-wider">
                    LONGEST SIDE (MM)
                  </label>
                  <input
                    type="number"
                    min={5}
                    max={2000}
                    step="1"
                    value={targetLengthMm}
                    onChange={(e) =>
                      onTargetLengthChange(Math.max(5, Number(e.target.value) || 120))
                    }
                    className="w-24 bg-[#0C0D0F] border border-[#262930] focus:border-[#F97316] rounded px-2 py-1 font-mono text-xs text-[#ECEEF2] tabular-nums text-right focus:outline-none select-text"
                  />
                </div>
                <div className="flex items-center gap-1.5 pt-0.5">
                  {SCALE_PRESETS.map((p) => (
                    <button
                      key={p.mm}
                      type="button"
                      onClick={() => onTargetLengthChange(p.mm)}
                      className={`flex-1 py-1 rounded border font-mono text-[10px] tabular-nums transition-colors duration-150 active:scale-[0.98] ${
                        targetLengthMm === p.mm
                          ? 'bg-[#1A1D21] border-[#F97316] text-[#ECEEF2]'
                          : 'bg-[#0C0D0F] border-[#262930] text-[#8A909E] hover:text-[#ECEEF2] hover:border-[#3B404C]'
                      }`}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* 3 Concise Visual Capture Rules */}
              <ol className="text-[11px] text-[#8A909E] space-y-1 leading-snug border-t md:border-t-0 md:border-l border-[#262930] pt-2 md:pt-0 md:pl-3">
                <li>
                  <span className="font-mono text-[#F97316] mr-1">01.</span>
                  Place object on a <strong className="text-[#ECEEF2] font-medium">printed sheet</strong> for COLMAP pose lock.
                </li>
                <li>
                  <span className="font-mono text-[#F97316] mr-1">02.</span>
                  Keep <strong className="text-[#ECEEF2] font-medium">flash OFF</strong>; diffuse overhead glare.
                </li>
                <li>
                  <span className="font-mono text-[#F97316] mr-1">03.</span>
                  Orbit slowly: Ring 1 at <code className="font-mono text-[#ECEEF2]">25°</code>, Ring 2 at <code className="font-mono text-[#ECEEF2]">55°</code>.
                </li>
              </ol>
            </div>
          </div>
        </div>
      )}

      {/* Center Full-Bleed Leica Rangefinder Optical Viewfinder */}
      <main className="flex-1 relative bg-[#0C0D0F] overflow-hidden">
        <video
          ref={videoRef}
          playsInline
          muted
          autoPlay
          className="w-full h-full object-contain bg-[#0C0D0F]"
        />

        {/* Peripheral Red Border Alert + Centered Top Pill on Motion Blur during recording */}
        {showMotionBorderAlert && (
          <div className="absolute inset-0 pointer-events-none border-2 border-[#EF4444] z-20">
            <div className="flex justify-center pt-2 px-3">
              <div className="px-3 py-1 rounded bg-[#EF4444] text-[#0C0D0F] font-mono text-[11px] font-semibold tracking-wider flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                <span>{MOTION_BLUR_MSG}</span>
              </div>
            </div>
          </div>
        )}

        {/* Pre-Record Surface / Light Check Banner (> 1.5s continuous warning, never blocks shutter) */}
        {!isRecording && !cameraError && preRecordWarning && (
          <div className="absolute top-0 left-0 right-0 z-20 pointer-events-none bg-[#F59E0B] text-[#0C0D0F] px-3 py-1.5 font-mono text-[11px] font-semibold tracking-wide flex items-center justify-center gap-1.5 text-center">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            <span>{preRecordWarning}</span>
          </div>
        )}

        {/* Camera Error State */}
        {cameraError && (
          <div className="absolute inset-0 bg-[#0C0D0F] cad-grid-bg flex flex-col items-center justify-center p-6 text-center z-30">
            <div className="relative bg-[#131518] border border-[#262930] rounded p-6 max-w-xs w-full space-y-3">
              <span className="pointer-events-none absolute top-0 left-0 w-3 h-3 border-t-2 border-l-2 border-[#EF4444]" />
              <span className="pointer-events-none absolute top-0 right-0 w-3 h-3 border-t-2 border-r-2 border-[#EF4444]" />
              <span className="pointer-events-none absolute bottom-0 left-0 w-3 h-3 border-b-2 border-l-2 border-[#EF4444]" />
              <span className="pointer-events-none absolute bottom-0 right-0 w-3 h-3 border-b-2 border-r-2 border-[#EF4444]" />
              <div className="w-10 h-10 mx-auto rounded bg-[#0C0D0F] border border-[#EF4444] flex items-center justify-center text-[#EF4444]">
                <Radio className="w-5 h-5" />
              </div>
              <h2 className="font-mono text-xs font-semibold text-[#ECEEF2] uppercase tracking-widest">
                OPTICAL SENSOR UNAVAILABLE
              </h2>
              <p className="font-mono text-[11px] text-[#8A909E] leading-relaxed">
                {cameraError}
              </p>
              <button
                type="button"
                onClick={() => void startCamera(facingMode)}
                className="w-full py-2 rounded bg-[#ECEEF2] text-[#0C0D0F] font-mono text-xs font-semibold hover:bg-white flex items-center justify-center gap-1.5 transition-colors duration-150 active:scale-[0.98]"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                RETRY CAMERA
              </button>
            </div>
          </div>
        )}

        {/* Leica Rangefinder Framing Brackets (1px #ECEEF2/15) + 12px Center Crosshair Reticle */}
        {!cameraError && (
          <div className="absolute inset-0 pointer-events-none flex items-center justify-center">
            {/* Subtle outer viewport 1px #ECEEF2/15 corner brackets */}
            <div className="absolute inset-4">
              <span className="absolute top-0 left-0 w-4 h-4 border-t border-l border-[#ECEEF2]/15" />
              <span className="absolute top-0 right-0 w-4 h-4 border-t border-r border-[#ECEEF2]/15" />
              <span className="absolute bottom-0 left-0 w-4 h-4 border-b border-l border-[#ECEEF2]/15" />
              <span className="absolute bottom-0 right-0 w-4 h-4 border-b border-r border-[#ECEEF2]/15" />
            </div>

            {/* Subject 25cm framing box with crisp 1px brackets + status corner ticks */}
            <div className="relative w-[60%] max-w-[260px] aspect-square">
              <span className="absolute top-0 left-0 w-6 h-6 border-t border-l border-[#ECEEF2]/25" />
              <span className="absolute top-0 right-0 w-6 h-6 border-t border-r border-[#ECEEF2]/25" />
              <span className="absolute bottom-0 left-0 w-6 h-6 border-b border-l border-[#ECEEF2]/25" />
              <span className="absolute bottom-0 right-0 w-6 h-6 border-b border-r border-[#ECEEF2]/25" />

              {/* Status-tinted inner micro ticks */}
              <span
                className="absolute top-0 left-0 w-2.5 h-2.5 border-t-2 border-l-2"
                style={{ borderColor: telemetry.statusColor }}
              />
              <span
                className="absolute top-0 right-0 w-2.5 h-2.5 border-t-2 border-r-2"
                style={{ borderColor: telemetry.statusColor }}
              />
              <span
                className="absolute bottom-0 left-0 w-2.5 h-2.5 border-b-2 border-l-2"
                style={{ borderColor: telemetry.statusColor }}
              />
              <span
                className="absolute bottom-0 right-0 w-2.5 h-2.5 border-b-2 border-r-2"
                style={{ borderColor: telemetry.statusColor }}
              />

              {/* Faint 12px Center Crosshair Reticle */}
              <svg
                className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-3 h-3"
                viewBox="0 0 12 12"
                fill="none"
              >
                <path d="M6 0V12M0 6H12" stroke="#ECEEF2" strokeOpacity="0.4" strokeWidth="1" />
              </svg>
            </div>
          </div>
        )}

        {/* Top-Left Compact Split-Zone CV Telemetry Box */}
        {!cameraError && (
          <div
            className={`absolute left-3 z-10 bg-[#131518] border border-[#262930] rounded px-2.5 py-2 font-mono text-[10px] w-[148px] space-y-1.5 ${hudTopOffsetClass}`}
          >
            <div className="space-y-0.5">
              <div className="flex justify-between text-[#8A909E] leading-none">
                <span>SHARP</span>
                <span className="text-[#ECEEF2] tabular-nums">{telemetry.sharpnessScore}</span>
              </div>
              <div className="h-1 w-full bg-[#0C0D0F] overflow-hidden">
                <div
                  className="h-full"
                  style={{
                    width: `${telemetry.sharpnessScore}%`,
                    backgroundColor: telemetry.motionTooFast ? '#EF4444' : '#10B981',
                  }}
                />
              </div>
            </div>

            <div className="space-y-0.5">
              <div className="flex justify-between text-[#8A909E] leading-none">
                <span>BG TEX</span>
                <span className="text-[#ECEEF2] tabular-nums">
                  {telemetry.bgTexturePct.toFixed(0)}%
                </span>
              </div>
              <div className="h-1 w-full bg-[#0C0D0F] overflow-hidden">
                <div
                  className="h-full"
                  style={{
                    width: `${Math.min(100, telemetry.bgTexturePct * 2.5)}%`,
                    backgroundColor: telemetry.plainTableWarning ? '#F59E0B' : '#10B981',
                  }}
                />
              </div>
            </div>

            <div className="space-y-0.5">
              <div className="flex justify-between text-[#8A909E] leading-none">
                <span>GLARE</span>
                <span className="text-[#ECEEF2] tabular-nums">
                  {telemetry.centerGlarePct.toFixed(1)}%
                </span>
              </div>
              <div className="h-1 w-full bg-[#0C0D0F] overflow-hidden">
                <div
                  className="h-full"
                  style={{
                    width: `${Math.min(100, telemetry.centerGlarePct * 8)}%`,
                    backgroundColor: telemetry.glareWarning ? '#F59E0B' : '#10B981',
                  }}
                />
              </div>
            </div>

            {tilt.needsPermission && (
              <div className="pt-1 border-t border-[#262930]">
                <button
                  type="button"
                  onClick={() => void tilt.requestPermission()}
                  className="w-full py-1 rounded bg-[#1A1D21] border border-[#3B404C] text-[#ECEEF2] text-[9px] flex items-center justify-center gap-1 transition-colors duration-150 active:scale-[0.98]"
                >
                  <Compass className="w-3 h-3 text-[#F97316]" />
                  ENABLE GYRO
                </button>
              </div>
            )}
          </div>
        )}

        {/* Top-Right Pass A 64x64 Dual-Ring Coverage Radar & Safety Stack */}
        {!cameraError && (
          <div
            className={`absolute right-3 z-10 flex flex-col items-end gap-1.5 max-w-[200px] font-mono text-[10px] ${hudTopOffsetClass}`}
          >
            {isRecording &&
              (tilt.sensorsAvailable ? (
                <DualRingRadar
                  ring1Sectors={tilt.ring1Sectors}
                  ring2Sectors={tilt.ring2Sectors}
                  ring1Count={tilt.ring1Count}
                  ring2Count={tilt.ring2Count}
                />
              ) : (
                <div className="px-2 py-1 rounded border border-[#262930] bg-[#131518] text-[#8A909E] text-[9px] leading-tight text-right">
                  SENSORS N/A — COMPLETE 2 FULL 360° LOOPS
                </div>
              ))}

            {opticsStatusTag && (
              <div
                className="px-2 py-0.5 rounded border bg-[#131518] text-[9px]"
                style={{
                  borderColor: opticsLocked ? '#10B981' : '#262930',
                  color: opticsLocked ? '#10B981' : '#8A909E',
                }}
              >
                {opticsStatusTag}
              </div>
            )}

            {orientationChanged && isRecording && (
              <div className="px-2 py-1 rounded bg-[#EF4444] text-[#0C0D0F] font-semibold flex items-center gap-1 leading-tight">
                <AlertTriangle className="w-3 h-3 shrink-0" />
                <span>ORIENTATION CHANGED</span>
              </div>
            )}

            {ramWarning === 'HIGH' && isRecording && (
              <div className="px-2 py-1 rounded bg-[#F59E0B] text-[#0C0D0F] font-semibold flex items-center gap-1 leading-tight">
                <AlertTriangle className="w-3 h-3 shrink-0" />
                <span>HIGH RAM (&gt;150 MB)</span>
              </div>
            )}

            {ramWarning === 'CRITICAL' && isRecording && (
              <div className="px-2 py-1 rounded bg-[#EF4444] text-[#0C0D0F] font-semibold flex items-center gap-1 leading-tight">
                <AlertTriangle className="w-3 h-3 shrink-0" />
                <span>RAM LIMIT (&gt;280 MB)</span>
              </div>
            )}
          </div>
        )}

        {/* Bottom Coaching HUD Stack */}
        {!cameraError && (
          <div className="absolute bottom-3 left-3 right-3 flex flex-col items-center gap-1.5 pointer-events-none z-10">
            {showTopCapCoach && (
              <div className="px-3 py-1.5 rounded bg-[#F59E0B] text-[#0C0D0F] font-mono text-[11px] font-semibold tracking-wider flex items-center gap-1.5 max-w-full">
                <Compass className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">TILT HIGHER (55°) — SCAN TOP CAP</span>
              </div>
            )}

            <div
              className="px-3 py-1 rounded bg-[#131518] border font-mono text-[10px] font-medium tracking-wider flex items-center gap-2 max-w-full"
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

      {/* Bottom Hardware Shutter Deck */}
      <footer className="bg-[#131518] border-t border-[#262930] px-3 py-2.5 space-y-2.5 shrink-0 z-20">
        {/* Top Row: Compact Segmented Instrument Controls */}
        <div className="max-w-xl mx-auto flex items-center justify-between gap-1 font-mono text-[10px]">
          <button
            type="button"
            disabled={!!cameraError}
            onClick={() => void handleToggleOpticsLock()}
            className={`h-[30px] flex-1 px-1.5 rounded border flex items-center justify-center gap-1 transition-colors duration-150 active:scale-[0.98] ${
              opticsLocked
                ? 'bg-[#1A1D21] border-[#10B981] text-[#10B981]'
                : 'bg-[#0C0D0F] border-[#262930] hover:border-[#3B404C] text-[#ECEEF2]'
            } ${cameraError ? 'opacity-40 cursor-not-allowed' : ''}`}
            title="Lock Exposure, Focus, and White Balance"
          >
            {opticsLocked ? (
              <Lock className="w-3 h-3 shrink-0" />
            ) : (
              <Unlock className="w-3 h-3 shrink-0 text-[#8A909E]" />
            )}
            <span className="truncate">LOCK AE/AF</span>
          </button>

          <button
            type="button"
            disabled={isRecording}
            onClick={handleCycleBitrate}
            className={`h-[30px] px-2.5 rounded border tabular-nums transition-colors duration-150 active:scale-[0.98] ${
              bitrateMbps === 8
                ? 'bg-[#1A1D21] border-[#F97316] text-[#F97316] font-semibold'
                : 'bg-[#0C0D0F] border-[#262930] hover:border-[#3B404C] text-[#ECEEF2]'
            } ${isRecording ? 'opacity-40 cursor-not-allowed' : ''}`}
            title="Cycle Video Bitrate (6M / 8M / 10M)"
          >
            {bitrateMbps}M
          </button>

          <button
            type="button"
            disabled={!!cameraError || !capabilities.canTorch}
            onClick={() => void handleToggleTorch()}
            className={`h-[30px] px-2 rounded border flex items-center justify-center gap-1 transition-colors duration-150 active:scale-[0.98] ${
              torchActive
                ? 'bg-[#1A1D21] border-[#F59E0B] text-[#F59E0B]'
                : 'bg-[#0C0D0F] border-[#262930] hover:border-[#3B404C] text-[#ECEEF2]'
            } ${cameraError || !capabilities.canTorch ? 'opacity-40 cursor-not-allowed' : ''}`}
            title={capabilities.canTorch ? 'Toggle Rear LED Torch' : 'Torch unsupported'}
          >
            <Flashlight className="w-3 h-3 shrink-0" />
            <span className="hidden sm:inline">TORCH</span>
          </button>

          <button
            type="button"
            disabled={isRecording}
            onClick={handleFlipCamera}
            className={`h-[30px] px-2 rounded border bg-[#0C0D0F] border-[#262930] hover:border-[#3B404C] text-[#ECEEF2] flex items-center justify-center gap-1 transition-colors duration-150 active:scale-[0.98] ${
              isRecording ? 'opacity-40 cursor-not-allowed' : ''
            }`}
            title="Flip Camera Lens"
          >
            <SwitchCamera className="w-3.5 h-3.5 shrink-0 text-[#8A909E]" />
            <span className="hidden sm:inline">FLIP</span>
          </button>

          <button
            type="button"
            disabled={isRecording}
            onClick={() => setChecklistOpen((v) => !v)}
            className={`h-[30px] px-2 rounded border tabular-nums flex items-center justify-center gap-1 transition-colors duration-150 active:scale-[0.98] ${
              checklistOpen
                ? 'bg-[#1A1D21] border-[#F97316] text-[#ECEEF2]'
                : 'bg-[#0C0D0F] border-[#262930] hover:border-[#3B404C] text-[#ECEEF2]'
            } ${isRecording ? 'opacity-40 cursor-not-allowed' : ''}`}
            title="Open Scale & Pre-Flight Checklist"
          >
            <Ruler className="w-3 h-3 shrink-0 text-[#F97316]" />
            <span>SCALE: {targetLengthMm}mm</span>
          </button>
        </div>

        {/* Bottom Row: Centered Double-Ring Physical Shutter + Side Controls */}
        <div className="max-w-xl mx-auto grid grid-cols-3 items-center gap-2 pt-0.5">
          {/* Left: Orbit Ring Mode Cycler */}
          <div className="flex justify-start">
            <button
              type="button"
              onClick={handleCycleRingMode}
              className="h-9 px-2.5 rounded bg-[#0C0D0F] border border-[#262930] hover:border-[#3B404C] font-mono text-[10px] text-[#ECEEF2] flex items-center gap-1.5 transition-colors duration-150 active:scale-[0.98]"
              title="Cycle Orbit Ring Target (Ring 1 / Ring 2 / Free)"
            >
              <Compass className="w-3.5 h-3.5 text-[#F97316] shrink-0" />
              <span className="tabular-nums">{ringShortLabel}</span>
            </button>
          </div>

          {/* Center: Physical Double-Ring Shutter Button */}
          <div className="flex justify-center">
            <button
              type="button"
              disabled={!!cameraError}
              onClick={handleShutterPress}
              aria-label={isRecording ? 'Stop Recording' : 'Start Recording'}
              className={`h-16 w-16 rounded-full border-2 p-1 flex items-center justify-center transition-colors duration-150 active:scale-[0.98] ${
                isRecording ? 'border-[#EF4444]' : 'border-[#ECEEF2] hover:border-[#F97316]'
              } ${cameraError ? 'opacity-35 cursor-not-allowed' : ''}`}
            >
              <span
                className={`block transition-all duration-150 ${
                  isRecording
                    ? 'w-6 h-6 rounded-sm bg-[#EF4444]'
                    : 'w-full h-full rounded-full bg-[#F97316]'
                }`}
              />
            </button>
          </div>

          {/* Right: Voice Coach Toggle */}
          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => setAudioCoach((v) => !v)}
              className={`h-9 px-2.5 rounded border font-mono text-[10px] flex items-center gap-1.5 transition-colors duration-150 active:scale-[0.98] ${
                audioCoach
                  ? 'bg-[#0C0D0F] border-[#262930] hover:border-[#3B404C] text-[#ECEEF2]'
                  : 'bg-[#0C0D0F] border-[#262930] text-[#8A909E] hover:text-[#ECEEF2]'
              }`}
              title={audioCoach ? 'Mute Voice Coach' : 'Enable Voice Coach'}
              aria-label={audioCoach ? 'Mute Voice Coach' : 'Enable Voice Coach'}
            >
              {audioCoach ? (
                <Volume2 className="w-3.5 h-3.5 text-[#10B981] shrink-0" />
              ) : (
                <VolumeX className="w-3.5 h-3.5 text-[#8A909E] shrink-0" />
              )}
              <span>{audioCoach ? 'COACH' : 'MUTED'}</span>
            </button>
          </div>
        </div>
      </footer>

      {/* Post-Capture Review Action Sheet (Pass A 3-tier Quality Gate untouched) */}
      {reviewPayload && (
        <ReviewModal
          result={reviewPayload.result}
          audit={reviewPayload.audit}
          apiBaseUrl={apiBaseUrl}
          workerOnline={workerOnline}
          targetLengthMm={targetLengthMm}
          onTargetLengthChange={onTargetLengthChange}
          onJobCreated={(jobId) => {
            setReviewPayload(null);
            onJobCreated(jobId);
          }}
          onRetake={handleRetake}
        />
      )}
    </div>
  );
};
