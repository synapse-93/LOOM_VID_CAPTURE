import { useEffect, useState, useRef, useCallback } from 'react';

export type OrbitRingMode = 'RING_1' | 'RING_2' | 'FREE';

export interface RingTiltStatus {
  inRange: boolean;
  color: string;
  targetLabel: string;
}

export interface OrbitCoverageSnapshot {
  ring1Sectors: boolean[];
  ring2Sectors: boolean[];
  ring1Count: number;
  ring2Count: number;
  sensorsAvailable: boolean;
}

export interface DeviceTiltOptions {
  isRecording?: boolean;
  isMotionBlurred?: boolean;
}

export interface DeviceTiltState extends OrbitCoverageSnapshot {
  pitchDeg: number | null;      // Downward tilt from horizontal: 0° = level, 90° = straight down
  yawDeltaDeg: number | null;   // Relative heading change from session start (-180..180)
  relYawDeg: number | null;     // Relative compass yaw normalized to 0..359°
  isAvailable: boolean;
  needsPermission: boolean;
  permissionDenied: boolean;
  requestPermission: () => Promise<void>;
  resetYaw: () => void;
  resetCoverage: () => void;
  getCoverageSnapshot: () => OrbitCoverageSnapshot;
}

interface DeviceOrientationEventiOS extends DeviceOrientationEvent {
  requestPermission?: () => Promise<'granted' | 'denied'>;
}

export const RING1_SECTOR_COUNT = 12;
export const RING2_SECTOR_COUNT = 6;

function createEmptyRing1(): boolean[] {
  return new Array<boolean>(RING1_SECTOR_COUNT).fill(false);
}

function createEmptyRing2(): boolean[] {
  return new Array<boolean>(RING2_SECTOR_COUNT).fill(false);
}

function countTrue(arr: boolean[]): number {
  let c = 0;
  for (let i = 0; i < arr.length; i++) {
    if (arr[i]) c++;
  }
  return c;
}

function getScreenOrientationAngle(): number {
  if (typeof window === 'undefined') return 0;
  if (window.screen?.orientation && typeof window.screen.orientation.angle === 'number') {
    return window.screen.orientation.angle;
  }
  const legacyAngle = (window as unknown as { orientation?: number }).orientation;
  return typeof legacyAngle === 'number' ? legacyAngle : 0;
}

/**
 * Evaluates whether the current downward pitch falls within the selected LOOM orbit ring.
 */
export function evaluateRingTilt(
  pitchDeg: number | null,
  ringMode: OrbitRingMode
): RingTiltStatus {
  if (ringMode === 'FREE') {
    return { inRange: true, color: '#ECEEF2', targetLabel: 'FREE' };
  }

  if (pitchDeg === null) {
    return {
      inRange: false,
      color: '#8A909E',
      targetLabel: ringMode === 'RING_1' ? '20°–35°' : '50°–65°',
    };
  }

  if (ringMode === 'RING_1') {
    const inRange = pitchDeg >= 15 && pitchDeg <= 42;
    return {
      inRange,
      color: inRange ? '#10B981' : '#F59E0B',
      targetLabel: '20°–35°',
    };
  }

  const inRange = pitchDeg >= 45 && pitchDeg <= 80;
  return {
    inRange,
    color: inRange ? '#10B981' : '#F59E0B',
    targetLabel: '50°–65°',
  };
}

/**
 * Permission-safe mobile gyroscope hook for DeviceOrientationEvent with 360° dual-ring coverage tracking.
 * Auto-binds on Android Chrome; triggers explicit requestPermission() on user tap on iOS Safari.
 */
export function useDeviceTilt(options: DeviceTiltOptions = {}): DeviceTiltState {
  const { isRecording = false, isMotionBlurred = false } = options;

  const [pitchDeg, setPitchDeg] = useState<number | null>(null);
  const [yawDeltaDeg, setYawDeltaDeg] = useState<number | null>(null);
  const [relYawDeg, setRelYawDeg] = useState<number | null>(null);
  const [isAvailable, setIsAvailable] = useState(false);
  const [sensorsAvailable, setSensorsAvailable] = useState(false);
  const [needsPermission, setNeedsPermission] = useState(false);
  const [permissionDenied, setPermissionDenied] = useState(false);
  const [isBound, setIsBound] = useState(false);

  const [ring1Sectors, setRing1Sectors] = useState<boolean[]>(createEmptyRing1);
  const [ring2Sectors, setRing2Sectors] = useState<boolean[]>(createEmptyRing2);
  const [ring1Count, setRing1Count] = useState(0);
  const [ring2Count, setRing2Count] = useState(0);

  const initialAlphaRef = useRef<number | null>(null);
  const smoothedPitchRef = useRef<number | null>(null);
  const isRecordingRef = useRef(isRecording);
  const isMotionBlurredRef = useRef(isMotionBlurred);
  const ring1SectorsRef = useRef<boolean[]>(createEmptyRing1());
  const ring2SectorsRef = useRef<boolean[]>(createEmptyRing2());
  const sensorsAvailableRef = useRef(false);

  isRecordingRef.current = isRecording;
  isMotionBlurredRef.current = isMotionBlurred;

  const handleOrientation = useCallback((event: DeviceOrientationEvent) => {
    const { alpha, beta, gamma } = event;
    if (beta === null && gamma === null) return;

    const screenAngle = getScreenOrientationAngle();
    let rawPitch = 0;

    if (screenAngle === 90 || screenAngle === -90 || screenAngle === 270) {
      // Landscape: gamma = ±90 when upright horizontal, 0 when flat looking down
      const g = gamma ?? 0;
      rawPitch = 90 - Math.min(90, Math.abs(g));
    } else {
      // Portrait: beta = 90 when upright horizontal, 0 when flat looking straight down
      const b = beta ?? 90;
      rawPitch = 90 - b;
    }

    const clampedPitch = Math.max(-45, Math.min(90, rawPitch));
    if (smoothedPitchRef.current === null) {
      smoothedPitchRef.current = clampedPitch;
    } else {
      smoothedPitchRef.current = smoothedPitchRef.current * 0.72 + clampedPitch * 0.28;
    }

    const roundedPitch = Math.round(smoothedPitchRef.current);
    setIsAvailable(true);
    setPitchDeg(roundedPitch);

    if (typeof alpha === 'number' && Number.isFinite(alpha)) {
      if (!sensorsAvailableRef.current) {
        sensorsAvailableRef.current = true;
        setSensorsAvailable(true);
      }

      if (initialAlphaRef.current === null) {
        initialAlphaRef.current = alpha;
      }

      // Signed delta (-180..180)
      let delta = alpha - initialAlphaRef.current;
      if (delta > 180) delta -= 360;
      if (delta < -180) delta += 360;
      setYawDeltaDeg(Math.round(delta));

      // Normalized relative yaw (0..359.999)
      const relYaw = (((alpha - initialAlphaRef.current) % 360) + 360) % 360;
      setRelYawDeg(Math.round(relYaw));

      // Update dual-ring orbit coverage while recording & frame is not motion-blurred
      if (isRecordingRef.current && !isMotionBlurredRef.current) {
        if (roundedPitch >= 15 && roundedPitch <= 42) {
          const idx1 = Math.floor(relYaw / 30) % RING1_SECTOR_COUNT;
          if (!ring1SectorsRef.current[idx1]) {
            const next = ring1SectorsRef.current.slice();
            next[idx1] = true;
            ring1SectorsRef.current = next;
            setRing1Sectors(next);
            setRing1Count(countTrue(next));
          }
        } else if (roundedPitch >= 45 && roundedPitch <= 80) {
          const idx2 = Math.floor(relYaw / 60) % RING2_SECTOR_COUNT;
          if (!ring2SectorsRef.current[idx2]) {
            const next = ring2SectorsRef.current.slice();
            next[idx2] = true;
            ring2SectorsRef.current = next;
            setRing2Sectors(next);
            setRing2Count(countTrue(next));
          }
        }
      }
    }
  }, []);

  // Determine whether iOS permission prompt is needed or Android auto-bind can proceed
  useEffect(() => {
    if (typeof window === 'undefined' || !('DeviceOrientationEvent' in window)) {
      setIsAvailable(false);
      sensorsAvailableRef.current = false;
      setSensorsAvailable(false);
      return;
    }

    const ctor = window.DeviceOrientationEvent as unknown as DeviceOrientationEventiOS;
    if (typeof ctor.requestPermission === 'function') {
      setNeedsPermission(true);
    } else {
      setIsBound(true);
    }
  }, []);

  // Attach/detach listener cleanly on unmount
  useEffect(() => {
    if (!isBound || typeof window === 'undefined') return;

    window.addEventListener('deviceorientation', handleOrientation, true);
    return () => {
      window.removeEventListener('deviceorientation', handleOrientation, true);
    };
  }, [isBound, handleOrientation]);

  const requestPermission = useCallback(async () => {
    if (typeof window === 'undefined' || !('DeviceOrientationEvent' in window)) return;
    const ctor = window.DeviceOrientationEvent as unknown as DeviceOrientationEventiOS;

    if (typeof ctor.requestPermission !== 'function') {
      setNeedsPermission(false);
      setIsBound(true);
      return;
    }

    try {
      const response = await ctor.requestPermission();
      if (response === 'granted') {
        setNeedsPermission(false);
        setPermissionDenied(false);
        setIsBound(true);
      } else {
        setNeedsPermission(false);
        setPermissionDenied(true);
        sensorsAvailableRef.current = false;
        setSensorsAvailable(false);
      }
    } catch {
      setNeedsPermission(false);
      setPermissionDenied(true);
      sensorsAvailableRef.current = false;
      setSensorsAvailable(false);
    }
  }, []);

  const resetYaw = useCallback(() => {
    initialAlphaRef.current = null;
    setYawDeltaDeg(0);
    setRelYawDeg(0);
  }, []);

  const resetCoverage = useCallback(() => {
    initialAlphaRef.current = null;
    setYawDeltaDeg(0);
    setRelYawDeg(0);
    const empty1 = createEmptyRing1();
    const empty2 = createEmptyRing2();
    ring1SectorsRef.current = empty1;
    ring2SectorsRef.current = empty2;
    setRing1Sectors(empty1);
    setRing2Sectors(empty2);
    setRing1Count(0);
    setRing2Count(0);
  }, []);

  const getCoverageSnapshot = useCallback((): OrbitCoverageSnapshot => {
    const r1 = ring1SectorsRef.current.slice();
    const r2 = ring2SectorsRef.current.slice();
    return {
      ring1Sectors: r1,
      ring2Sectors: r2,
      ring1Count: countTrue(r1),
      ring2Count: countTrue(r2),
      sensorsAvailable: sensorsAvailableRef.current,
    };
  }, []);

  return {
    pitchDeg,
    yawDeltaDeg,
    relYawDeg,
    isAvailable,
    sensorsAvailable,
    needsPermission,
    permissionDenied,
    ring1Sectors,
    ring2Sectors,
    ring1Count,
    ring2Count,
    requestPermission,
    resetYaw,
    resetCoverage,
    getCoverageSnapshot,
  };
}
