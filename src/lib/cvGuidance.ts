export type OpticalStatus =
  | 'MOTION_BLUR'
  | 'LOW_TEXTURE'
  | 'GLARE'
  | 'OPTIMAL';

export interface FrameTelemetry {
  sharpnessScore: number;        // 0 - 100 normalized sharpness for HUD meter
  laplacianVar: number;          // Raw Laplacian variance in center 50% ROI
  motionDelta: number;           // Mean absolute luminance delta (0 - 255)
  bgTexturePct: number;          // Outer 25% border Sobel edge density (0 - 100%)
  centerGlarePct: number;        // Center 50% ROI pixels with luma > 240 (0 - 100%)
  plainTableWarning: boolean;    // bgTexturePct < 8.0
  glareWarning: boolean;         // centerGlarePct > 4.0
  isBlurred: boolean;            // laplacianVar < 22.0
  motionTooFast: boolean;        // motionDelta > 14.0 || laplacianVar < 22.0
  sharpFramesBanked: number;     // Running session count of banked sharp keyframes
  isUsableKeyframe: boolean;     // !motionTooFast && centerGlarePct <= 8.0
  status: OpticalStatus;
  bannerText: string;
  statusColor: string;           // #10B981 | #F59E0B | #EF4444 | #8A909E
}

export interface SessionSummary {
  totalSampledFrames: number;
  sharpFramesBanked: number;
  blurFrameCount: number;
  glareFrameCount: number;
  plainTableFrameCount: number;
  blurRatePct: number;
  glareRatePct: number;
  plainTableRatePct: number;
}

export const CV_CANVAS_WIDTH = 160;
export const CV_CANVAS_HEIGHT = 120;

export const PLAIN_SURFACE_MSG = 'PLAIN SURFACE — PLACE PRINTED SHEET UNDER OBJECT';
export const HARSH_GLARE_MSG = 'HARSH GLARE ON OBJECT — DIFFUSE LIGHT OR ANGLE AWAY';
export const MOTION_BLUR_MSG = 'SLOW DOWN — MOTION BLUR';
export const OPTIMAL_LOCK_MSG = 'OPTICAL LOCK — STEADY ORBIT';

export const DEFAULT_TELEMETRY: FrameTelemetry = {
  sharpnessScore: 0,
  laplacianVar: 0,
  motionDelta: 0,
  bgTexturePct: 0,
  centerGlarePct: 0,
  plainTableWarning: false,
  glareWarning: false,
  isBlurred: false,
  motionTooFast: false,
  sharpFramesBanked: 0,
  isUsableKeyframe: false,
  status: 'OPTIMAL',
  bannerText: '[INITIALIZING SENSOR]',
  statusColor: '#8A909E',
};

/**
 * Stateful 10 Hz split-zone CV analyzer operating on an offscreen 160x120 canvas.
 * - Outer 25% border ring: Sobel gradient density for COLMAP table/floor texture.
 * - Center 50% ROI: Specular glare (luma > 240), Laplacian sharpness, and motion delta.
 * - Session accumulator: Tracks exact session percentages and sharp keyframe banking.
 */
export class OpticalAnalyzer {
  private prevLum: Uint8Array | null = null;
  private currLum: Uint8Array = new Uint8Array(CV_CANVAS_WIDTH * CV_CANVAS_HEIGHT);

  private totalSampledFrames = 0;
  private sharpFramesBanked = 0;
  private blurFrameCount = 0;
  private glareFrameCount = 0;
  private plainTableFrameCount = 0;
  private keyframeTickCount = 0;

  public reset(): void {
    this.prevLum = null;
    this.resetSession();
  }

  public resetSession(): void {
    this.totalSampledFrames = 0;
    this.sharpFramesBanked = 0;
    this.blurFrameCount = 0;
    this.glareFrameCount = 0;
    this.plainTableFrameCount = 0;
    this.keyframeTickCount = 0;
  }

  public getSessionSummary(): SessionSummary {
    const denom = Math.max(1, this.totalSampledFrames);
    return {
      totalSampledFrames: this.totalSampledFrames,
      sharpFramesBanked: this.sharpFramesBanked,
      blurFrameCount: this.blurFrameCount,
      glareFrameCount: this.glareFrameCount,
      plainTableFrameCount: this.plainTableFrameCount,
      blurRatePct: Math.round((this.blurFrameCount / denom) * 100),
      glareRatePct: Math.round((this.glareFrameCount / denom) * 100),
      plainTableRatePct: Math.round((this.plainTableFrameCount / denom) * 100),
    };
  }

  public analyze(
    video: HTMLVideoElement,
    canvas: HTMLCanvasElement,
    isRecording = false
  ): FrameTelemetry {
    if (
      !video ||
      video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA ||
      video.videoWidth === 0
    ) {
      return { ...DEFAULT_TELEMETRY, sharpFramesBanked: this.sharpFramesBanked };
    }

    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      return { ...DEFAULT_TELEMETRY, sharpFramesBanked: this.sharpFramesBanked };
    }

    if (canvas.width !== CV_CANVAS_WIDTH) canvas.width = CV_CANVAS_WIDTH;
    if (canvas.height !== CV_CANVAS_HEIGHT) canvas.height = CV_CANVAS_HEIGHT;

    try {
      ctx.drawImage(video, 0, 0, CV_CANVAS_WIDTH, CV_CANVAS_HEIGHT);
    } catch {
      return { ...DEFAULT_TELEMETRY, sharpFramesBanked: this.sharpFramesBanked };
    }

    let imgData: ImageData;
    try {
      imgData = ctx.getImageData(0, 0, CV_CANVAS_WIDTH, CV_CANVAS_HEIGHT);
    } catch {
      return { ...DEFAULT_TELEMETRY, sharpFramesBanked: this.sharpFramesBanked };
    }

    const data = imgData.data;
    const W = CV_CANVAS_WIDTH;
    const H = CV_CANVAS_HEIGHT;
    const lum = this.currLum;

    // Grayscale luminance: Y = 0.299R + 0.587G + 0.114B
    for (let i = 0, p = 0; i < data.length; i += 4, p++) {
      lum[p] = (data[i] * 299 + data[i + 1] * 587 + data[i + 2] * 114) >> 10;
    }

    // Center 50% ROI bounds: x in [40, 120), y in [30, 90)
    // Outer 25% border ring: all interior pixels outside the center 50% box
    const cxMin = 40;
    const cxMax = 120;
    const cyMin = 30;
    const cyMax = 90;

    let centerPixelCount = 0;
    let centerGlareCount = 0;
    let laplacianSum = 0;
    let laplacianSqSum = 0;
    let laplacianCount = 0;
    let motionDiffSum = 0;

    let borderSampleCount = 0;
    let borderEdgeCount = 0;

    const prev = this.prevLum;

    for (let y = 1; y < H - 1; y++) {
      const rowOffset = y * W;
      const inCenterY = y >= cyMin && y < cyMax;

      for (let x = 1; x < W - 1; x++) {
        const idx = rowOffset + x;
        const val = lum[idx];
        const inCenter = inCenterY && x >= cxMin && x < cxMax;

        if (inCenter) {
          centerPixelCount++;
          if (val > 240) {
            centerGlareCount++;
          }

          if (prev) {
            motionDiffSum += Math.abs(val - prev[idx]);
          }

          // Discrete 3x3 Laplacian kernel [0,1,0, 1,-4,1, 0,1,0]
          if (y > cyMin && y < cyMax - 1 && x > cxMin && x < cxMax - 1) {
            const lap =
              lum[idx - W] + lum[idx + W] + lum[idx - 1] + lum[idx + 1] - 4 * val;
            laplacianSum += lap;
            laplacianSqSum += lap * lap;
            laplacianCount++;
          }
        } else {
          // Outer 25% border ring: 3x3 Sobel gradient magnitude for background anchor texture
          const tl = lum[idx - W - 1];
          const tc = lum[idx - W];
          const tr = lum[idx - W + 1];
          const ml = lum[idx - 1];
          const mr = lum[idx + 1];
          const bl = lum[idx + W - 1];
          const bc = lum[idx + W];
          const br = lum[idx + W + 1];

          const gx = -tl + tr - 2 * ml + 2 * mr - bl + br;
          const gy = -tl - 2 * tc - tr + bl + 2 * bc + br;

          borderSampleCount++;
          if (Math.abs(gx) + Math.abs(gy) > 100) {
            borderEdgeCount++;
          }
        }
      }
    }

    // Store copy of current frame luminance for next tick motion delta
    if (!this.prevLum) {
      this.prevLum = new Uint8Array(W * H);
    }
    this.prevLum.set(lum);

    // 1. Center Laplacian variance & normalized sharpness meter
    let rawLaplacianVar = 0;
    if (laplacianCount > 0) {
      const meanLap = laplacianSum / laplacianCount;
      const meanLapSq = laplacianSqSum / laplacianCount;
      rawLaplacianVar = Math.max(0, meanLapSq - meanLap * meanLap);
    }
    const laplacianVar = Math.round(rawLaplacianVar * 10) / 10;
    const sharpnessScore = Math.min(100, Math.round((rawLaplacianVar / 120) * 100));

    // 2. Frame-to-frame mean absolute luminance delta
    const rawMotionDelta =
      prev && centerPixelCount > 0 ? motionDiffSum / centerPixelCount : 0;
    const motionDelta = Math.round(rawMotionDelta * 10) / 10;

    // 3. Outer 25% border texture percentage
    const bgTexturePct =
      borderSampleCount > 0
        ? Math.round((borderEdgeCount / borderSampleCount) * 1000) / 10
        : 0;

    // 4. Center 50% object glare percentage (luma > 240)
    const centerGlarePct =
      centerPixelCount > 0
        ? Math.round((centerGlareCount / centerPixelCount) * 1000) / 10
        : 0;

    // 5. Diagnostic flags
    const isBlurred = rawLaplacianVar < 22.0;
    const motionTooFast = rawMotionDelta > 14.0 || isBlurred;
    const plainTableWarning = bgTexturePct < 8.0;
    const glareWarning = centerGlarePct > 4.0;
    const isUsableKeyframe = !motionTooFast && centerGlarePct <= 8.0;

    // 6. Session accumulator (active while recording)
    if (isRecording) {
      this.totalSampledFrames += 1;
      if (motionTooFast) this.blurFrameCount += 1;
      if (glareWarning) this.glareFrameCount += 1;
      if (plainTableWarning) this.plainTableFrameCount += 1;

      // Bank sharp keyframes at ~3.3 Hz (every 3rd 10 Hz tick -> ~130 keyframes over a ~40s orbit)
      this.keyframeTickCount += 1;
      if (this.keyframeTickCount % 3 === 0 && isUsableKeyframe) {
        this.sharpFramesBanked += 1;
      }
    }

    // 7. Priority-ordered status & banner evaluation
    let status: OpticalStatus;
    let bannerText: string;
    let statusColor: string;

    if (motionTooFast) {
      status = 'MOTION_BLUR';
      bannerText = MOTION_BLUR_MSG;
      statusColor = '#EF4444';
    } else if (plainTableWarning) {
      status = 'LOW_TEXTURE';
      bannerText = PLAIN_SURFACE_MSG;
      statusColor = '#F59E0B';
    } else if (glareWarning) {
      status = 'GLARE';
      bannerText = HARSH_GLARE_MSG;
      statusColor = '#F59E0B';
    } else {
      status = 'OPTIMAL';
      bannerText = OPTIMAL_LOCK_MSG;
      statusColor = '#10B981';
    }

    return {
      sharpnessScore,
      laplacianVar,
      motionDelta,
      bgTexturePct,
      centerGlarePct,
      plainTableWarning,
      glareWarning,
      isBlurred,
      motionTooFast,
      sharpFramesBanked: this.sharpFramesBanked,
      isUsableKeyframe,
      status,
      bannerText,
      statusColor,
    };
  }
}
