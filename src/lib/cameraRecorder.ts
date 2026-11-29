export type FacingMode = 'environment' | 'user';
export type BitrateMbps = 6 | 8 | 10;
export type RamWarningLevel = 'NONE' | 'HIGH' | 'CRITICAL';

export interface HardwareCapabilities {
  canLockOptics: boolean;
  canTorch: boolean;
  canZoom: boolean;
  zoomLockedAt: number | null;
  width: number;
  height: number;
  frameRate: number;
}

export interface CameraInitResult {
  stream: MediaStream;
  videoTrack: MediaStreamTrack;
  deviceLabel: string;
  facingMode: FacingMode;
  capabilities: HardwareCapabilities;
}

export interface RecordingTick {
  elapsedSec: number;
  bytesRecorded: number;
  estimatedMb: number;
  ramWarning: RamWarningLevel;
}

export interface RecorderResult {
  blob: Blob;
  mimeType: string;
  extension: 'mp4' | 'webm';
  sizeBytes: number;
  durationSec: number;
  filename: string;
}

interface ExtendedMediaTrackCapabilities extends MediaTrackCapabilities {
  exposureMode?: string[];
  focusMode?: string[];
  whiteBalanceMode?: string[];
  torch?: boolean;
  zoom?: { min: number; max: number; step?: number };
}

interface ExtendedMediaTrackConstraintSet extends MediaTrackConstraintSet {
  exposureMode?: string;
  focusMode?: string;
  whiteBalanceMode?: string;
  torch?: boolean;
  zoom?: number;
}

interface WakeLockSentinelLike {
  released: boolean;
  release: () => Promise<void>;
}

export const RAM_WARNING_HIGH_MB = 150;
export const RAM_WARNING_CRITICAL_MB = 280;

export function getRamWarningLevel(mb: number): RamWarningLevel {
  if (mb >= RAM_WARNING_CRITICAL_MB) return 'CRITICAL';
  if (mb >= RAM_WARNING_HIGH_MB) return 'HIGH';
  return 'NONE';
}

export function formatDurationMMSS(totalSec: number): string {
  const safe = Math.max(0, Math.floor(totalSec));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function buildCaptureFilename(extension: 'mp4' | 'webm'): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const datePart = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const timePart = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `loom_capture_${datePart}_${timePart}.${extension}`;
}

export class CameraRecorderService {
  private mediaStream: MediaStream | null = null;
  private videoTrack: MediaStreamTrack | null = null;
  private mediaRecorder: MediaRecorder | null = null;
  private recordedChunks: Blob[] = [];
  private bytesRecorded = 0;
  private startTime = 0;
  private timerInterval: number | null = null;
  private selectedMimeType = '';
  private wakeLock: WakeLockSentinelLike | null = null;
  private visibilityHandler: (() => void) | null = null;
  private activeTickCallback: ((tick: RecordingTick) => void) | null = null;

  /**
   * Initializes camera with 1080p@30fps photogrammetry constraints and graceful 720p fallback.
   * Locks zoom to 1.0x if supported to keep focal length fixed for COLMAP single_camera.
   */
  public static async initCamera(facingMode: FacingMode = 'environment'): Promise<CameraInitResult> {
    if (typeof window === 'undefined') {
      throw new Error('Camera initialization requires a browser environment.');
    }

    if (!window.isSecureContext) {
      throw new Error('HTTPS_REQUIRED: Camera access requires HTTPS or localhost.');
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('ERR_WEBRTC_UNSUPPORTED: MediaDevices API unavailable in this browser.');
    }

    const constraintAttempts: MediaStreamConstraints[] = [
      {
        audio: false,
        video: {
          facingMode: { ideal: facingMode },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
          frameRate: { ideal: 30 },
        },
      },
      {
        audio: false,
        video: {
          facingMode: { ideal: facingMode },
          width: { ideal: 1280 },
          height: { ideal: 720 },
          frameRate: { ideal: 30 },
        },
      },
      {
        audio: false,
        video: {
          facingMode: { ideal: facingMode },
        },
      },
    ];

    let stream: MediaStream | null = null;
    let lastError: unknown = null;

    for (const constraints of constraintAttempts) {
      try {
        stream = await navigator.mediaDevices.getUserMedia(constraints);
        break;
      } catch (err: unknown) {
        lastError = err;
        const e = err as { name?: string };
        // Do not retry on explicit permission denial or missing hardware
        if (
          e.name === 'NotAllowedError' ||
          e.name === 'PermissionDeniedError' ||
          e.name === 'NotFoundError' ||
          e.name === 'DevicesNotFoundError'
        ) {
          break;
        }
      }
    }

    if (!stream) {
      const error = (lastError || {}) as { name?: string; message?: string };
      if (error.name === 'NotAllowedError' || error.name === 'PermissionDeniedError') {
        throw new Error('ERR_PERMISSION_DENIED: Camera permission denied in browser settings.');
      }
      if (error.name === 'NotFoundError' || error.name === 'DevicesNotFoundError') {
        throw new Error('ERR_NO_SENSOR: No camera hardware detected.');
      }
      if (error.name === 'NotReadableError' || error.name === 'TrackStartError') {
        throw new Error('ERR_HARDWARE_LOCKED: Camera sensor is in use by another app.');
      }
      throw new Error(error.message || 'ERR_CAMERA_UNAVAILABLE: Unable to initialize sensor.');
    }

    const videoTrack = stream.getVideoTracks()[0];
    const deviceLabel = videoTrack?.label || (facingMode === 'environment' ? 'Rear Sensor' : 'Front Sensor');
    const capabilities = await CameraRecorderService.inspectAndNormalizeTrack(videoTrack);

    return {
      stream,
      videoTrack,
      deviceLabel,
      facingMode,
      capabilities,
    };
  }

  /**
   * Probes hardware capabilities safely and attempts to lock zoom at 1.0x for fixed intrinsics.
   */
  private static async inspectAndNormalizeTrack(
    track: MediaStreamTrack | undefined
  ): Promise<HardwareCapabilities> {
    const fallback: HardwareCapabilities = {
      canLockOptics: false,
      canTorch: false,
      canZoom: false,
      zoomLockedAt: null,
      width: 0,
      height: 0,
      frameRate: 30,
    };

    if (!track) return fallback;

    const settings = typeof track.getSettings === 'function' ? track.getSettings() : {};
    let caps: ExtendedMediaTrackCapabilities = {};
    if (typeof track.getCapabilities === 'function') {
      try {
        caps = track.getCapabilities() as ExtendedMediaTrackCapabilities;
      } catch {
        caps = {};
      }
    }

    const canLockExposure = Array.isArray(caps.exposureMode) && caps.exposureMode.includes('manual');
    const canLockFocus = Array.isArray(caps.focusMode) && caps.focusMode.includes('manual');
    const canLockWb = Array.isArray(caps.whiteBalanceMode) && caps.whiteBalanceMode.includes('manual');
    const canLockOptics = canLockExposure || canLockFocus || canLockWb;
    const canTorch = Boolean(caps.torch);
    const canZoom = Boolean(caps.zoom && typeof caps.zoom.min === 'number' && typeof caps.zoom.max === 'number');

    let zoomLockedAt: number | null = null;
    if (canZoom && caps.zoom && typeof track.applyConstraints === 'function') {
      const targetZoom = caps.zoom.min <= 1.0 && caps.zoom.max >= 1.0 ? 1.0 : caps.zoom.min;
      try {
        await track.applyConstraints({
          advanced: [{ zoom: targetZoom } as ExtendedMediaTrackConstraintSet],
        });
        zoomLockedAt = targetZoom;
      } catch {
        zoomLockedAt = null;
      }
    }

    return {
      canLockOptics,
      canTorch,
      canZoom,
      zoomLockedAt,
      width: settings.width || 0,
      height: settings.height || 0,
      frameRate: Math.round(settings.frameRate || 30),
    };
  }

  public static releaseStream(stream: MediaStream | null): void {
    if (!stream) return;
    stream.getTracks().forEach((track) => {
      try {
        track.stop();
      } catch {
        // Track already stopped
      }
    });
  }

  /**
   * Probes MediaRecorder.isTypeSupported() prioritizing iOS Safari MP4/AVC1 and Android Chrome MP4/WebM.
   */
  public static getOptimalMimeType(): string {
    const candidates = [
      'video/mp4;codecs=avc1.42E01E',
      'video/mp4;codecs=avc1',
      'video/mp4',
      'video/webm;codecs=h264',
      'video/webm;codecs=vp9',
      'video/webm;codecs=vp8',
      'video/webm',
    ];

    if (typeof MediaRecorder === 'undefined') return '';

    for (const mime of candidates) {
      try {
        if (MediaRecorder.isTypeSupported(mime)) {
          return mime;
        }
      } catch {
        // Ignore browser-specific rejection
      }
    }

    return '';
  }

  public setStream(stream: MediaStream): void {
    this.mediaStream = stream;
    this.videoTrack = stream.getVideoTracks()[0] || null;
  }

  /**
   * Toggles hardware AE / AF / WB manual lock when supported by the camera track.
   */
  public async lockOptics(lock: boolean): Promise<{
    supported: boolean;
    locked: boolean;
    statusLabel: string;
  }> {
    const track = this.videoTrack;
    if (!track || typeof track.getCapabilities !== 'function' || typeof track.applyConstraints !== 'function') {
      return { supported: false, locked: false, statusLabel: 'AUTO - UNSUPPORTED' };
    }

    let caps: ExtendedMediaTrackCapabilities = {};
    try {
      caps = track.getCapabilities() as ExtendedMediaTrackCapabilities;
    } catch {
      return { supported: false, locked: false, statusLabel: 'AUTO - UNSUPPORTED' };
    }

    const constraint: ExtendedMediaTrackConstraintSet = {};
    let appliedAny = false;

    const targetMode = lock ? 'manual' : 'continuous';

    if (Array.isArray(caps.exposureMode) && caps.exposureMode.includes(targetMode)) {
      constraint.exposureMode = targetMode;
      appliedAny = true;
    }
    if (Array.isArray(caps.focusMode) && caps.focusMode.includes(targetMode)) {
      constraint.focusMode = targetMode;
      appliedAny = true;
    }
    if (Array.isArray(caps.whiteBalanceMode) && caps.whiteBalanceMode.includes(targetMode)) {
      constraint.whiteBalanceMode = targetMode;
      appliedAny = true;
    }

    if (!appliedAny) {
      return { supported: false, locked: false, statusLabel: 'AUTO - UNSUPPORTED' };
    }

    try {
      await track.applyConstraints({ advanced: [constraint] });
      return {
        supported: true,
        locked: lock,
        statusLabel: lock ? 'OPTICS LOCKED' : 'AUTO',
      };
    } catch {
      return { supported: false, locked: false, statusLabel: 'AUTO - UNSUPPORTED' };
    }
  }

  /**
   * Toggles rear LED torch where supported by hardware.
   */
  public async setTorch(enabled: boolean): Promise<{ supported: boolean; active: boolean }> {
    const track = this.videoTrack;
    if (!track || typeof track.getCapabilities !== 'function' || typeof track.applyConstraints !== 'function') {
      return { supported: false, active: false };
    }

    try {
      const caps = track.getCapabilities() as ExtendedMediaTrackCapabilities;
      if (!caps.torch) {
        return { supported: false, active: false };
      }
      await track.applyConstraints({
        advanced: [{ torch: enabled } as ExtendedMediaTrackConstraintSet],
      });
      return { supported: true, active: enabled };
    } catch {
      return { supported: false, active: false };
    }
  }

  private async acquireWakeLock(): Promise<void> {
    if (typeof navigator === 'undefined' || !('wakeLock' in navigator) || !navigator.wakeLock) return;
    try {
      if (this.wakeLock && !this.wakeLock.released) return;
      this.wakeLock = await navigator.wakeLock.request('screen');
    } catch {
      this.wakeLock = null;
    }
  }

  public async releaseWakeLock(): Promise<void> {
    if (this.visibilityHandler && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibilityHandler);
      this.visibilityHandler = null;
    }
    if (this.wakeLock) {
      try {
        await this.wakeLock.release();
      } catch {
        // Already released
      }
      this.wakeLock = null;
    }
  }

  private emitTick(): void {
    if (!this.activeTickCallback) return;
    const elapsedSec = Math.max(0, (Date.now() - this.startTime) / 1000);
    const estimatedMb = this.bytesRecorded / (1024 * 1024);
    this.activeTickCallback({
      elapsedSec,
      bytesRecorded: this.bytesRecorded,
      estimatedMb,
      ramWarning: getRamWarningLevel(estimatedMb),
    });
  }

  /**
   * Starts unlimited manual recording at 6, 8, or 10 Mbps with 1000ms chunk timeslices
   * and live byte/RAM tracking + Screen Wake Lock.
   */
  public startRecording(
    bitrateMbps: BitrateMbps,
    onTick?: (tick: RecordingTick) => void
  ): boolean {
    if (!this.mediaStream || !this.mediaStream.active) {
      return false;
    }

    this.recordedChunks = [];
    this.bytesRecorded = 0;
    this.activeTickCallback = onTick || null;
    this.selectedMimeType = CameraRecorderService.getOptimalMimeType();

    const options: MediaRecorderOptions = {
      videoBitsPerSecond: bitrateMbps * 1_000_000,
    };

    if (this.selectedMimeType) {
      options.mimeType = this.selectedMimeType;
    }

    try {
      this.mediaRecorder = new MediaRecorder(this.mediaStream, options);
    } catch {
      try {
        this.mediaRecorder = new MediaRecorder(this.mediaStream);
      } catch (err) {
        console.error('[CameraRecorder] MediaRecorder init failed:', err);
        return false;
      }
    }

    this.mediaRecorder.ondataavailable = (e: BlobEvent) => {
      if (e.data && e.data.size > 0) {
        this.recordedChunks.push(e.data);
        this.bytesRecorded += e.data.size;
        this.emitTick();
      }
    };

    this.mediaRecorder.start(1000);
    this.startTime = Date.now();

    // Acquire Screen Wake Lock and re-acquire if screen resumes mid-capture
    void this.acquireWakeLock();
    if (typeof document !== 'undefined') {
      this.visibilityHandler = () => {
        if (document.visibilityState === 'visible' && this.isRecording()) {
          void this.acquireWakeLock();
        }
      };
      document.addEventListener('visibilitychange', this.visibilityHandler);
    }

    this.timerInterval = window.setInterval(() => {
      this.emitTick();
    }, 250);

    return true;
  }

  /**
   * Stops manual recording, releases Wake Lock, assembles final Blob, and frees chunk array.
   */
  public stopRecording(): Promise<RecorderResult> {
    return new Promise((resolve, reject) => {
      if (this.timerInterval !== null) {
        window.clearInterval(this.timerInterval);
        this.timerInterval = null;
      }

      this.activeTickCallback = null;
      void this.releaseWakeLock();

      if (!this.mediaRecorder || this.mediaRecorder.state === 'inactive') {
        reject(new Error('MediaRecorder is inactive.'));
        return;
      }

      const elapsedSec = Math.max(0.1, (Date.now() - this.startTime) / 1000);
      const recorder = this.mediaRecorder;

      recorder.onstop = () => {
        const actualMime = recorder.mimeType || this.selectedMimeType || 'video/mp4';
        const isMp4 = actualMime.toLowerCase().includes('mp4');
        const extension: 'mp4' | 'webm' = isMp4 ? 'mp4' : 'webm';
        const finalBlob = new Blob(this.recordedChunks, { type: actualMime });

        // Immediately release chunk references to save mobile RAM
        this.recordedChunks = [];
        this.bytesRecorded = 0;

        resolve({
          blob: finalBlob,
          mimeType: actualMime,
          extension,
          sizeBytes: finalBlob.size,
          durationSec: Math.round(elapsedSec * 10) / 10,
          filename: buildCaptureFilename(extension),
        });
      };

      recorder.stop();
    });
  }

  public isRecording(): boolean {
    return this.mediaRecorder?.state === 'recording';
  }

  /**
   * Full hardware & memory teardown on unmount.
   */
  public dispose(): void {
    if (this.timerInterval !== null) {
      window.clearInterval(this.timerInterval);
      this.timerInterval = null;
    }
    this.activeTickCallback = null;
    if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
      try {
        this.mediaRecorder.onstop = null;
        this.mediaRecorder.ondataavailable = null;
        this.mediaRecorder.stop();
      } catch {
        // Ignore
      }
    }
    this.mediaRecorder = null;
    this.recordedChunks = [];
    this.bytesRecorded = 0;
    void this.releaseWakeLock();
    CameraRecorderService.releaseStream(this.mediaStream);
    this.mediaStream = null;
    this.videoTrack = null;
  }
}
