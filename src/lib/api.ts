export const API_URL_STORAGE_KEY = 'loom_api_url';
const LEGACY_STORAGE_KEY = 'loom_worker_url';
export const DEFAULT_API_BASE_URL = 'http://localhost:8000';

export type JobStatus = 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';

export interface WorkerHealth {
  status: string;
  gpu_name: string | null;
  vram_total_mib: number | null;
  vram_free_mib: number | null;
  colmap_version: string | null;
  active_job_id: string | null;
  queue_depth: number;
  ready: boolean;
}

export interface JobCreateResponse {
  job_id: string;
  status: JobStatus;
  queue_position: number;
  stream_url: string;
  stl_url: string;
  manifest_url: string;
}

export interface RawManifestPayload {
  // Live printability_manifest.json (ExportManifest) fields
  project_name?: string;
  stl_filename?: string;
  file_sha256?: string;
  bounding_box_mm?: [number, number, number];
  volume_mm3?: number;
  triangle_count?: number;
  is_watertight?: boolean;
  scale_factor_applied?: number;
  units?: string;
  created_at?: string;
  metadata?: {
    boundary_edge_count?: number;
    non_manifold_edge_count?: number;
    non_manifold_vertex_count?: number;
    vertex_count?: number;
    is_positive_volume?: boolean;
    printability_gate_passed?: boolean;
  };
  // Flat pipeline_manifest.export fields (compatibility)
  vertices?: number;
  faces?: number;
  volume_cm3?: number;
  extents_mm?: [number, number, number];
  z_min_mm?: number;
  solidification_method?: string;
}

export interface NormalizedManifest {
  vertices: number;
  faces: number;
  is_watertight: boolean;
  is_manifold: boolean;
  volume_cm3: number;
  extents_mm: [number, number, number];
  z_min_mm: number;
  stl_filename: string;
  file_sha256: string;
  printability_gate_passed: boolean;
}

export interface JobSummary {
  job_id: string;
  filename: string;
  status: JobStatus;
  progress: number;
  current_stage: string;
  target_length_mm: number;
  turbo: boolean;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  error: string | null;
  stl_ready: boolean;
  manifest: RawManifestPayload | null;
}

export interface PipelineStepDef {
  id: number;
  key: string;
  label: string;
}

export const PIPELINE_STEPS: readonly PipelineStepDef[] = [
  { id: 1, key: 'frames', label: 'Frames' },
  { id: 2, key: 'sfm', label: 'SfM' },
  { id: 3, key: 'undistort', label: 'Undistort' },
  { id: 4, key: 'mask', label: 'Mask' },
  { id: 5, key: 'visual_hull', label: 'Visual Hull' },
  { id: 6, key: '2dgs', label: '2DGS' },
  { id: 7, key: 'tsdf', label: 'TSDF' },
  { id: 8, key: 'export', label: 'Watertight STL' },
] as const;

export function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

/**
 * Resolves worker base URL in strict priority order:
 * ?worker=<url> (auto-persisted & stripped) -> localStorage('loom_api_url') -> import.meta.env.VITE_API_BASE_URL -> 'http://localhost:8000'
 */
export function getApiBaseUrl(): string {
  if (typeof window !== 'undefined') {
    try {
      const url = new URL(window.location.href);
      const queryWorker = url.searchParams.get('worker');
      if (queryWorker && /^https?:\/\//i.test(queryWorker.trim())) {
        const clean = normalizeBaseUrl(queryWorker);
        window.localStorage.setItem(API_URL_STORAGE_KEY, clean);
        url.searchParams.delete('worker');
        const cleanedSearch = url.searchParams.toString();
        const nextUrl = `${url.pathname}${cleanedSearch ? `?${cleanedSearch}` : ''}${url.hash}`;
        window.history.replaceState({}, '', nextUrl);
        return clean;
      }

      const stored = window.localStorage.getItem(API_URL_STORAGE_KEY);
      if (stored && stored.trim()) return normalizeBaseUrl(stored);
      const legacy = window.localStorage.getItem(LEGACY_STORAGE_KEY);
      if (legacy && legacy.trim()) return normalizeBaseUrl(legacy);
    } catch {
      // Ignore storage/URL restriction
    }
  }
  const envUrl = import.meta.env.VITE_API_BASE_URL as string | undefined;
  if (envUrl && envUrl.trim()) {
    return normalizeBaseUrl(envUrl);
  }
  return DEFAULT_API_BASE_URL;
}

export function setApiBaseUrl(url: string): string {
  const clean = normalizeBaseUrl(url) || DEFAULT_API_BASE_URL;
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(API_URL_STORAGE_KEY, clean);
    } catch {
      // Ignore storage error
    }
  }
  return clean;
}

export function resetApiBaseUrl(): string {
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.removeItem(API_URL_STORAGE_KEY);
      window.localStorage.removeItem(LEGACY_STORAGE_KEY);
    } catch {
      // Ignore storage error
    }
  }
  return getApiBaseUrl();
}

export function normalizeManifest(raw: RawManifestPayload | null | undefined): NormalizedManifest | null {
  if (!raw || typeof raw !== 'object') return null;

  const vertices =
    typeof raw.vertices === 'number'
      ? raw.vertices
      : typeof raw.metadata?.vertex_count === 'number'
      ? raw.metadata.vertex_count
      : 0;

  const faces =
    typeof raw.faces === 'number'
      ? raw.faces
      : typeof raw.triangle_count === 'number'
      ? raw.triangle_count
      : 0;

  const volumeCm3 =
    typeof raw.volume_cm3 === 'number'
      ? raw.volume_cm3
      : typeof raw.volume_mm3 === 'number'
      ? raw.volume_mm3 / 1000.0
      : 0;

  const rawDims = raw.extents_mm ?? raw.bounding_box_mm;
  const extentsMm: [number, number, number] =
    Array.isArray(rawDims) && rawDims.length === 3
      ? [Number(rawDims[0]) || 0, Number(rawDims[1]) || 0, Number(rawDims[2]) || 0]
      : [0, 0, 0];

  const zMinMm = typeof raw.z_min_mm === 'number' ? raw.z_min_mm : 0;
  const isWatertight = Boolean(raw.is_watertight);
  const nonManifoldEdges = raw.metadata?.non_manifold_edge_count ?? 0;
  const nonManifoldVerts = raw.metadata?.non_manifold_vertex_count ?? 0;
  const isManifold = nonManifoldEdges === 0 && nonManifoldVerts === 0;
  const gatePassed =
    typeof raw.metadata?.printability_gate_passed === 'boolean'
      ? raw.metadata.printability_gate_passed
      : isWatertight && isManifold && volumeCm3 > 0;

  return {
    vertices,
    faces,
    is_watertight: isWatertight,
    is_manifold: isManifold,
    volume_cm3: volumeCm3,
    extents_mm: extentsMm,
    z_min_mm: zMinMm,
    stl_filename: raw.stl_filename || 'loom_output.stl',
    file_sha256: raw.file_sha256 || '',
    printability_gate_passed: gatePassed,
  };
}

export function inferActiveStepIndex(
  progress: number,
  stageText: string,
  status: JobStatus
): number {
  if (status === 'COMPLETED') return 8;
  const lower = (stageText || '').toLowerCase();

  if (lower.includes('stl') || lower.includes('export') || lower.includes('printability') || lower.includes('solidification') || lower.includes('scaling') || progress >= 85) {
    return 7;
  }
  if (lower.includes('tsdf') || lower.includes('marching cubes') || lower.includes('surface mesh') || progress >= 79) {
    return 6;
  }
  if (lower.includes('2dgs') || progress >= 48) {
    return 5;
  }
  if (lower.includes('visual-hull') || lower.includes('visual hull') || progress >= 46) {
    return 4;
  }
  if (lower.includes('mask') || progress >= 42) {
    return 3;
  }
  if (lower.includes('undistort') || progress >= 40) {
    return 2;
  }
  if (lower.includes('sfm') || lower.includes('sift') || lower.includes('matcher') || lower.includes('mapper') || progress >= 20) {
    return 1;
  }
  if (status === 'RUNNING' || progress > 0) {
    return 0;
  }
  return -1;
}

export async function fetchHealth(
  baseUrl: string,
  signal?: AbortSignal
): Promise<WorkerHealth> {
  const res = await fetch(`${normalizeBaseUrl(baseUrl)}/api/health`, {
    method: 'GET',
    signal,
    cache: 'no-store',
  });
  if (!res.ok) {
    throw new Error(`Health check failed (HTTP ${res.status})`);
  }
  return (await res.json()) as WorkerHealth;
}

export async function fetchJobs(
  baseUrl: string,
  signal?: AbortSignal
): Promise<JobSummary[]> {
  const res = await fetch(`${normalizeBaseUrl(baseUrl)}/api/jobs`, {
    method: 'GET',
    signal,
    cache: 'no-store',
  });
  if (!res.ok) {
    throw new Error(`Failed to list jobs (HTTP ${res.status})`);
  }
  return (await res.json()) as JobSummary[];
}

export async function fetchJob(
  baseUrl: string,
  jobId: string,
  signal?: AbortSignal
): Promise<JobSummary> {
  const res = await fetch(`${normalizeBaseUrl(baseUrl)}/api/jobs/${encodeURIComponent(jobId)}`, {
    method: 'GET',
    signal,
    cache: 'no-store',
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch job ${jobId} (HTTP ${res.status})`);
  }
  return (await res.json()) as JobSummary;
}

export async function cancelOrDeleteJob(
  baseUrl: string,
  jobId: string
): Promise<JobSummary> {
  const res = await fetch(`${normalizeBaseUrl(baseUrl)}/api/jobs/${encodeURIComponent(jobId)}`, {
    method: 'DELETE',
  });
  if (!res.ok) {
    throw new Error(`Failed to cancel/delete job ${jobId} (HTTP ${res.status})`);
  }
  return (await res.json()) as JobSummary;
}

export async function fetchManifest(
  baseUrl: string,
  jobId: string,
  signal?: AbortSignal
): Promise<NormalizedManifest | null> {
  const res = await fetch(
    `${normalizeBaseUrl(baseUrl)}/api/jobs/${encodeURIComponent(jobId)}/manifest`,
    { method: 'GET', signal, cache: 'no-store' }
  );
  if (!res.ok) {
    throw new Error(`Failed to fetch manifest (HTTP ${res.status})`);
  }
  const raw = (await res.json()) as RawManifestPayload;
  return normalizeManifest(raw);
}

export function getStlDownloadUrl(baseUrl: string, jobId: string): string {
  return `${normalizeBaseUrl(baseUrl)}/api/jobs/${encodeURIComponent(jobId)}/stl`;
}

export async function fetchStlArrayBuffer(
  baseUrl: string,
  jobId: string,
  signal?: AbortSignal
): Promise<ArrayBuffer> {
  const res = await fetch(getStlDownloadUrl(baseUrl, jobId), {
    method: 'GET',
    signal,
    cache: 'no-store',
  });
  if (!res.ok) {
    throw new Error(`Failed to download STL (HTTP ${res.status})`);
  }
  return await res.arrayBuffer();
}

export interface UploadHandle {
  promise: Promise<JobCreateResponse>;
  abort: () => void;
}

/**
 * Uploads video via XMLHttpRequest with live progress percentage.
 * Uses form field `file` matching FastAPI `create_reconstruction(file: UploadFile = File(...))`.
 */
export function uploadReconstruction(
  baseUrl: string,
  params: {
    file: Blob;
    filename: string;
    targetLengthMm: number;
    turbo: boolean;
    onProgress?: (pct: number) => void;
  }
): UploadHandle {
  const xhr = new XMLHttpRequest();

  const promise = new Promise<JobCreateResponse>((resolve, reject) => {
    const formData = new FormData();
    formData.append('file', params.file, params.filename);
    formData.append('target_length_mm', String(Math.max(5, params.targetLengthMm || 120)));
    formData.append('turbo', params.turbo ? 'true' : 'false');

    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable && evt.total > 0 && params.onProgress) {
        params.onProgress(Math.min(100, Math.round((evt.loaded / evt.total) * 100)));
      }
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const parsed = JSON.parse(xhr.responseText) as JobCreateResponse;
          if (params.onProgress) params.onProgress(100);
          resolve(parsed);
        } catch {
          reject(new Error('Invalid JSON response from worker.'));
        }
      } else {
        let detail = xhr.statusText || 'Upload rejected by worker.';
        try {
          const errJson = JSON.parse(xhr.responseText) as { detail?: string };
          if (errJson.detail) detail = String(errJson.detail);
        } catch {
          // Use statusText
        }
        reject(new Error(`HTTP ${xhr.status}: ${detail}`));
      }
    };

    xhr.onerror = () => {
      reject(new Error('Network error — verify LOOM worker is running and URL/CORS is reachable.'));
    };

    xhr.onabort = () => {
      reject(new Error('Upload cancelled.'));
    };

    xhr.open('POST', `${normalizeBaseUrl(baseUrl)}/api/reconstruct`, true);
    xhr.send(formData);
  });

  return {
    promise,
    abort: () => {
      try {
        xhr.abort();
      } catch {
        // Ignore
      }
    },
  };
}

export interface StreamCallbacks {
  onLog: (seq: number, line: string) => void;
  onProgress: (payload: { status: JobStatus; progress: number; stage: string }) => void;
  onDone: (summary: JobSummary) => void;
  onError: () => void;
}

export function subscribeJobStream(
  baseUrl: string,
  jobId: string,
  callbacks: StreamCallbacks
): () => void {
  const url = `${normalizeBaseUrl(baseUrl)}/api/jobs/${encodeURIComponent(jobId)}/stream`;
  const source = new EventSource(url);
  let closed = false;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    source.close();
  };

  source.addEventListener('log', (evt) => {
    try {
      const data = JSON.parse((evt as MessageEvent).data) as { seq: number; line: string };
      callbacks.onLog(data.seq, data.line);
    } catch {
      // Ignore malformed SSE event
    }
  });

  source.addEventListener('progress', (evt) => {
    try {
      const data = JSON.parse((evt as MessageEvent).data) as {
        status: JobStatus;
        progress: number;
        stage: string;
      };
      callbacks.onProgress(data);
    } catch {
      // Ignore malformed SSE event
    }
  });

  source.addEventListener('done', (evt) => {
    try {
      const data = JSON.parse((evt as MessageEvent).data) as JobSummary;
      callbacks.onDone(data);
    } catch {
      // Ignore malformed SSE event
    } finally {
      cleanup();
    }
  });

  source.onerror = () => {
    if (!closed) {
      cleanup();
      callbacks.onError();
    }
  };

  return cleanup;
}

export function shortGpuLabel(gpuName: string | null | undefined): string {
  if (!gpuName) return 'GPU READY';
  const match = gpuName.match(/(RTX\s*\d{4}(?:\s*Ti|\s*SUPER)?|GTX\s*\d{4}|A\d{3,4}|L40S?|H100)/i);
  if (match) return `${match[1].toUpperCase()} READY`;
  return 'WORKER READY';
}

