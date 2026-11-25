import { useEffect, useState, useRef, useCallback } from 'react';

export type OrbitRingMode = 'RING_1' | 'RING_2' | 'FREE';

export interface RingTiltStatus {
  inRange: boolean;
  color: string;
  targetLabel: string;
}

export interface DeviceTiltState {
  pitchDeg: number | null;      // Downward tilt from horizontal: 0° = level, 90° = straight down
  yawDeltaDeg: number | null;   // Relative heading change from session start (-180..180)
  isAvailable: boolean;
  needsPermission: boolean;
  permissionDenied: boolean;
  requestPermission: () => Promise<void>;
  resetYaw: () => void;
}

interface DeviceOrientationEventiOS extends DeviceOrientationEvent {
  requestPermission?: () => Promise<'granted' | 'denied'>;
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
    const inRange = pitchDeg >= 18 && pitchDeg <= 38;
    return {
      inRange,
      color: inRange ? '#10B981' : '#F59E0B',
      targetLabel: '20°–35°',
    };
  }

  const inRange = pitchDeg >= 48 && pitchDeg <= 68;
  return {
    inRange,
    color: inRange ? '#10B981' : '#F59E0B',
    targetLabel: '50°–65°',
  };
}

/**
 * Permission-safe mobile gyroscope hook for DeviceOrientationEvent.
 * Auto-binds on Android Chrome; triggers explicit requestPermission() on user tap on iOS Safari.
 */
export function useDeviceTilt(): DeviceTiltState {
  const [pitchDeg, setPitchDeg] = useState<number | null>(null);
  const [yawDeltaDeg, setYawDeltaDeg] = useState<number | null>(null);
  const [isAvailable, setIsAvailable] = useState(false);
  const [needsPermission, setNeedsPermission] = useState(false);
  const [permissionDenied, setPermissionDenied] = useState(false);
  const [isBound, setIsBound] = useState(false);

  const initialAlphaRef = useRef<number | null>(null);
  const smoothedPitchRef = useRef<number | null>(null);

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

    setIsAvailable(true);
    setPitchDeg(Math.round(smoothedPitchRef.current));

    if (typeof alpha === 'number') {
      if (initialAlphaRef.current === null) {
        initialAlphaRef.current = alpha;
      }
      let delta = alpha - initialAlphaRef.current;
      if (delta > 180) delta -= 360;
      if (delta < -180) delta += 360;
      setYawDeltaDeg(Math.round(delta));
    }
  }, []);

  // Determine whether iOS permission prompt is needed or Android auto-bind can proceed
  useEffect(() => {
    if (typeof window === 'undefined' || !('DeviceOrientationEvent' in window)) {
      setIsAvailable(false);
      return;
    }

    const ctor = window.DeviceOrientationEvent as unknown as DeviceOrientationEventiOS;
    if (typeof ctor.requestPermission === 'function') {
      setNeedsPermission(true);
    } else {
      setIsBound(true);
    }
  }, []);

  // Attach/detach listener cleanly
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
      }
    } catch {
      setNeedsPermission(false);
      setPermissionDenied(true);
    }
  }, []);

  const resetYaw = useCallback(() => {
    initialAlphaRef.current = null;
    setYawDeltaDeg(0);
  }, []);

  return {
    pitchDeg,
    yawDeltaDeg,
    isAvailable,
    needsPermission,
    permissionDenied,
    requestPermission,
    resetYaw,
  };
}

