export type OpticalStatus =
  | 'MOTION_BLUR'
  | 'TOO_FAST'
  | 'LOW_TEXTURE'
  | 'GLARE'
  | 'OPTIMAL';

export interface FrameTelemetry {
  sharpnessScore: number;     // 0 - 100
  rawVariance: number;        // Raw Laplacian variance σ²
  textureScore: number;       // 0 - 100
  overexposedRatio: number;   // 0.0 - 1.0
  motionVelocity: number;     // 0 - 100 normalized frame-to-frame luminance delta
  isUsableKeyframe: boolean;  // True when frame meets LOOM keyframe quality gates
  status: OpticalStatus;
  bannerText: string;
  statusColor: string;        // #10B981 | #F59E0B | #EF4444 | #8A909E
}

export const CV_CANVAS_WIDTH = 160;
export const CV_CANVAS_HEIGHT = 120;

export const DEFAULT_TELEMETRY: FrameTelemetry = {
  sharpnessScore: 0,
  rawVariance: 0,
  textureScore: 0,
  overexposedRatio: 0,
  motionVelocity: 0,
  isUsableKeyframe: false,
  status: 'OPTIMAL',
  bannerText: '[INITIALIZING SENSOR]',
  statusColor: '#8A909E',
};

/**
 * Stateful 10 Hz optical & motion CV analyzer operating on a hidden 160x120 canvas.
 * Tracks previous frame luminance to compute real-time frame-to-frame motion velocity.
 */
export class OpticalAnalyzer {
  private prevLum: Uint8Array | null = null;
  private currLum: Uint8Array = new Uint8Array(CV_CANVAS_WIDTH * CV_CANVAS_HEIGHT);

  public reset(): void {
    this.prevLum = null;
  }

  public analyze(video: HTMLVideoElement, canvas: HTMLCanvasElement): FrameTelemetry {
    if (!video || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || video.videoWidth === 0) {
      return DEFAULT_TELEMETRY;
    }

    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return DEFAULT_TELEMETRY;

    if (canvas.width !== CV_CANVAS_WIDTH) canvas.width = CV_CANVAS_WIDTH;
    if (canvas.height !== CV_CANVAS_HEIGHT) canvas.height = CV_CANVAS_HEIGHT;

    try {
      ctx.drawImage(video, 0, 0, CV_CANVAS_WIDTH, CV_CANVAS_HEIGHT);
    } catch {
      return DEFAULT_TELEMETRY;
    }

    let imgData: ImageData;
    try {
      imgData = ctx.getImageData(0, 0, CV_CANVAS_WIDTH, CV_CANVAS_HEIGHT);
    } catch {
      return DEFAULT_TELEMETRY;
    }

    const data = imgData.data;
    const W = CV_CANVAS_WIDTH;
    const H = CV_CANVAS_HEIGHT;
    const lum = this.currLum;

    // Grayscale luminance: Y = 0.299R + 0.587G + 0.114B
    for (let i = 0, p = 0; i < data.length; i += 4, p++) {
      lum[p] = (data[i] * 299 + data[i + 1] * 587 + data[i + 2] * 114) >> 10;
    }

    // 1. Center ROI (80x60): Laplacian sharpness + Specular glare + Frame-to-frame motion
    const cxMin = 40;
    const cxMax = 120;
    const cyMin = 30;
    const cyMax = 90;

    let centerPixelCount = 0;
    let overexposedPixelCount = 0;
    let laplacianSum = 0;
    let laplacianSqSum = 0;
    let laplacianCount = 0;
    let motionDiffSum = 0;
    const prev = this.prevLum;

    for (let y = cyMin; y < cyMax; y++) {
      const rowOffset = y * W;
      for (let x = cxMin; x < cxMax; x++) {
        const idx = rowOffset + x;
        const val = lum[idx];

        centerPixelCount++;
        if (val > 245) {
          overexposedPixelCount++;
        }

        if (prev) {
          motionDiffSum += Math.abs(val - prev[idx]);
        }

        // Discrete 3x3 Laplacian kernel [0,1,0, 1,-4,1, 0,1,0]
        if (y > cyMin && y < cyMax - 1 && x > cxMin && x < cxMax - 1) {
          const lap = lum[idx - W] + lum[idx + W] + lum[idx - 1] + lum[idx + 1] - 4 * val;
          laplacianSum += lap;
          laplacianSqSum += lap * lap;
          laplacianCount++;
        }
      }
    }

    // Store copy of current frame luminance for next tick motion velocity
    if (!this.prevLum) {
      this.prevLum = new Uint8Array(W * H);
    }
    this.prevLum.set(lum);

    let variance = 0;
    if (laplacianCount > 0) {
      const meanLap = laplacianSum / laplacianCount;
      const meanLapSq = laplacianSqSum / laplacianCount;
      variance = Math.max(0, meanLapSq - meanLap * meanLap);
    }

    const sharpnessScore = Math.min(100, Math.round((variance / 170) * 100));

    // Normalized mean absolute luminance delta (0 - 100)
    const meanAbsDiff = prev && centerPixelCount > 0 ? motionDiffSum / centerPixelCount : 0;
    const motionVelocity = Math.min(100, Math.round((meanAbsDiff / 36) * 100));

    // 2. Sobel Edge Texture Density across subject & support plane (x: 20..140, y: 30..115)
    let textureSampleCount = 0;
    let highEdgeCount = 0;

    for (let y = 30; y < 115; y++) {
      const rowOffset = y * W;
      for (let x = 20; x < 140; x++) {
        const idx = rowOffset + x;
        const gx = lum[idx + 1] - lum[idx - 1];
        const gy = lum[idx + W] - lum[idx - W];
        textureSampleCount++;
        if (Math.abs(gx) + Math.abs(gy) > 28) {
          highEdgeCount++;
        }
      }
    }

    const textureScore =
      textureSampleCount > 0
        ? Math.min(100, Math.round((highEdgeCount / textureSampleCount) * 100))
        : 0;

    // 3. Specular Glare Ratio
    const overexposedRatio =
      centerPixelCount > 0
        ? Math.round((overexposedPixelCount / centerPixelCount) * 1000) / 1000
        : 0;

    // 4. Priority-Ordered Photogrammetry Gate Evaluation
    const isBlurry = variance < 85;
    const isMotionSpikeWithBlur = motionVelocity >= 48 && variance < 120;
    const isTooFast = motionVelocity >= 65;
    const hasLowTexture = textureScore < 20;
    const hasGlare = overexposedRatio > 0.16;

    let status: OpticalStatus;
    let bannerText: string;
    let statusColor: string;

    if (isBlurry || isMotionSpikeWithBlur) {
      status = 'MOTION_BLUR';
      bannerText = 'SLOW DOWN — MOTION BLUR';
      statusColor = '#EF4444';
    } else if (isTooFast) {
      status = 'TOO_FAST';
      bannerText = 'SLOW DOWN — MOTION BLUR';
      statusColor = '#F59E0B';
    } else if (hasLowTexture) {
      status = 'LOW_TEXTURE';
      bannerText = 'LOW TEXTURE — ADD PRINTED SHEET';
      statusColor = '#F59E0B';
    } else if (hasGlare) {
      status = 'GLARE';
      bannerText = 'SPECULAR GLARE — ADJUST ANGLE';
      statusColor = '#F59E0B';
    } else {
      status = 'OPTIMAL';
      bannerText = 'OPTICAL LOCK — STEADY ORBIT';
      statusColor = '#10B981';
    }

    const isUsableKeyframe = status === 'OPTIMAL';

    return {
      sharpnessScore,
      rawVariance: Math.round(variance * 10) / 10,
      textureScore,
      overexposedRatio,
      motionVelocity,
      isUsableKeyframe,
      status,
      bannerText,
      statusColor,
    };
  }
}
