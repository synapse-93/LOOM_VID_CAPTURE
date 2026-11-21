import { ScanProject, PipelineLog, saveProject } from './projectStore';
import { createCalibrationPrismGeometry, geometryToBinaryStl, getGeometryMetrics } from '../utils/stlGenerators';
import { loadGeometryFromBuffer } from './mlpLoader';

export const WORKER_URL_STORAGE_KEY = 'loom_worker_url';

export function normalizeWorkerUrl(rawUrl: string): string {
  return rawUrl.trim().replace(/\/+$/, '');
}

export function getStoredWorkerUrl(): string {
  if (typeof window === 'undefined') return '';
  try {
    return normalizeWorkerUrl(window.localStorage.getItem(WORKER_URL_STORAGE_KEY) || '');
  } catch {
    return '';
  }
}

export async function probeWorkerHealth(rawUrl: string): Promise<boolean> {
  const url = normalizeWorkerUrl(rawUrl);
  if (!url) return false;
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(`${url}/health`, {
      method: 'GET',
      signal: controller.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    window.clearTimeout(timeout);
  }
}

export interface StageDefinition {
  id: string;
  index: number;
  name: string;
  description: string;
  tolerance: string;
}

export const PIPELINE_STAGES: StageDefinition[] = [
  {
    id: 'stage_01',
    index: 1,
    name: 'KEYFRAME_SELECTION',
    description: 'Laplacian variance filter (σ² ≥ 120), blur rejection, 360° coverage',
    tolerance: 'FOV overlap ≥ 75%, 180–320 keyframes',
  },
  {
    id: 'stage_02',
    index: 2,
    name: 'FEATURE_EXTRACTION',
    description: 'SIFT / SuperPoint 2048-dim robust descriptor computation',
    tolerance: 'Peak threshold 0.0066, sub-pixel accuracy',
  },
  {
    id: 'stage_03',
    index: 3,
    name: 'SPARSE_RECONSTRUCTION',
    description: 'COLMAP Structure-from-Motion (SfM) bundle adjustment',
    tolerance: 'Mean reprojection error < 0.60 px',
  },
  {
    id: 'stage_04',
    index: 4,
    name: 'DENSE_MVS',
    description: 'PatchMatch dense depth map estimation and multi-view stereo fusion',
    tolerance: 'Depth consistency threshold 3 frames, point filter 1.0M+',
  },
  {
    id: 'stage_05',
    index: 5,
    name: 'SURFACE_POISSON',
    description: 'Screened Poisson surface reconstruction (Octree depth 10–11)',
    tolerance: 'Point weight 4.0, Iso-surface resolution 0.25mm',
  },
  {
    id: 'stage_06',
    index: 6,
    name: 'WATERTIGHT_MANIFOLD',
    description: 'Non-manifold edge repair, self-intersection cull, planar hole closing',
    tolerance: 'Euler characteristic χ = 2, zero self-intersections',
  },
  {
    id: 'stage_07',
    index: 7,
    name: 'METRIC_SCALING',
    description: 'Calibration gauge block alignment & scale transform to exact mm',
    tolerance: 'Scale error < 0.08%, coordinate snap to Z = 0.000 mm',
  },
  {
    id: 'stage_08',
    index: 8,
    name: 'BINARY_STL_EXPORT',
    description: 'Packaging 50-byte facet binary STL with little-endian 80-byte header',
    tolerance: 'Zero NaN normals, Formlabs / Bambu slicer validated',
  },
];

type ProgressListener = (project: ScanProject) => void;

function formatTimestamp(): string {
  const now = new Date();
  return now.toTimeString().split(' ')[0] + '.' + String(now.getMilliseconds()).padStart(3, '0');
}

function inferStageFromText(text: string): { index: number; name: string } | null {
  const upper = text.toUpperCase();
  for (const stg of PIPELINE_STAGES) {
    if (upper.includes(stg.name)) {
      return { index: stg.index, name: stg.name };
    }
  }
  if (upper.includes('KEYFRAME') || upper.includes('FRAME')) return { index: 1, name: 'KEYFRAME_SELECTION' };
  if (upper.includes('FEATURE') || upper.includes('SIFT')) return { index: 2, name: 'FEATURE_EXTRACTION' };
  if (upper.includes('SPARSE') || upper.includes('SFM') || upper.includes('MAPPER')) return { index: 3, name: 'SPARSE_RECONSTRUCTION' };
  if (upper.includes('DENSE') || upper.includes('MVS') || upper.includes('PATCHMATCH')) return { index: 4, name: 'DENSE_MVS' };
  if (upper.includes('POISSON') || upper.includes('SURFACE') || upper.includes('MESH')) return { index: 5, name: 'SURFACE_POISSON' };
  if (upper.includes('MANIFOLD') || upper.includes('WATERTIGHT') || upper.includes('REPAIR')) return { index: 6, name: 'WATERTIGHT_MANIFOLD' };
  if (upper.includes('SCALE') || upper.includes('METRIC')) return { index: 7, name: 'METRIC_SCALING' };
  if (upper.includes('STL') || upper.includes('EXPORT')) return { index: 8, name: 'BINARY_STL_EXPORT' };
  return null;
}

class BackgroundRunnerService {
  private activeJobs = new Map<string, boolean>();
  private eventSources = new Map<string, EventSource>();
  private listeners = new Map<string, Set<ProgressListener>>();

  public isRunning(projectId: string): boolean {
    return !!this.activeJobs.get(projectId);
  }

  public subscribe(projectId: string, callback: ProgressListener): () => void {
    if (!this.listeners.has(projectId)) {
      this.listeners.set(projectId, new Set());
    }
    this.listeners.get(projectId)!.add(callback);
    return () => {
      this.listeners.get(projectId)?.delete(callback);
    };
  }

  private notify(project: ScanProject) {
    const subs = this.listeners.get(project.id);
    if (subs) {
      subs.forEach((cb) => {
        try {
          cb({ ...project });
        } catch (err) {
          console.error('[backgroundRunner] Listener error:', err);
        }
      });
    }
  }

  public cancel(projectId: string) {
    this.activeJobs.set(projectId, false);
    const es = this.eventSources.get(projectId);
    if (es) {
      es.close();
      this.eventSources.delete(projectId);
    }
  }

  /**
   * Starts non-blocking photogrammetry execution for a project.
   * Uses live FastAPI + SSE GPU worker when `loom_worker_url` is configured,
   * falling back automatically to client-side 8-stage simulation when empty.
   */
  public async startJob(
    initialProject: ScanProject,
    options?: { targetLengthMm?: number }
  ): Promise<ScanProject> {
    const workerUrl = getStoredWorkerUrl();
    if (workerUrl && initialProject.videoBlob) {
      return this.runLiveWorkerJob(workerUrl, initialProject, options?.targetLengthMm ?? 200);
    }
    return this.runSimulatedJob(initialProject);
  }

  /**
   * Live FastAPI + SSE reconstruction bridge:
   * 1. POST ${url}/api/reconstruct (FormData: file, target_length_mm, turbo=true)
   * 2. EventSource GET ${url}/api/jobs/${job_id}/stream
   * 3. On `event: done`, GET ${url}/api/jobs/${job_id}/stl -> IndexedDB
   */
  private async runLiveWorkerJob(
    workerUrl: string,
    initialProject: ScanProject,
    targetLengthMm: number
  ): Promise<ScanProject> {
    const projectId = initialProject.id;
    this.activeJobs.set(projectId, true);

    const project: ScanProject = {
      ...initialProject,
      status: 'RUNNING',
      progressPercent: 2,
      currentStageIndex: 1,
      currentStageName: 'KEYFRAME_SELECTION',
      logs: [...(initialProject.logs || [])],
    };

    const addLog = (
      stage: string,
      message: string,
      level: 'info' | 'warn' | 'error' | 'success' = 'info'
    ) => {
      const entry: PipelineLog = {
        timestamp: formatTimestamp(),
        stage,
        message,
        level,
      };
      project.logs = [...(project.logs || []), entry];
      this.notify(project);
    };

    addLog('GPU_WORKER', `Uploading video payload to ${workerUrl}/api/reconstruct (target=${targetLengthMm}mm, turbo=true)...`, 'info');
    await saveProject(project);

    let jobId = '';
    try {
      const formData = new FormData();
      formData.append('file', initialProject.videoBlob!, initialProject.name);
      formData.append('target_length_mm', String(targetLengthMm));
      formData.append('turbo', 'true');

      const uploadRes = await fetch(`${workerUrl}/api/reconstruct`, {
        method: 'POST',
        body: formData,
      });

      if (!uploadRes.ok) {
        const errText = await uploadRes.text().catch(() => uploadRes.statusText);
        throw new Error(`HTTP ${uploadRes.status}: ${errText}`);
      }

      const payload = (await uploadRes.json()) as { job_id?: string; id?: string };
      jobId = payload.job_id || payload.id || '';
      if (!jobId) {
        throw new Error('Worker response missing job_id.');
      }

      addLog('GPU_WORKER', `Job accepted by remote worker: job_id=${jobId}. Subscribing to SSE stream...`, 'success');
      project.progressPercent = 5;
      await saveProject(project);
      this.notify(project);
    } catch (err: unknown) {
      const error = err as Error;
      addLog('GPU_WORKER', `Upload failed: ${error.message}`, 'error');
      project.status = 'FAILED';
      this.activeJobs.delete(projectId);
      await saveProject(project);
      this.notify(project);
      return project;
    }

    return new Promise<ScanProject>((resolve) => {
      const streamUrl = `${workerUrl}/api/jobs/${encodeURIComponent(jobId)}/stream`;
      const es = new EventSource(streamUrl);
      this.eventSources.set(projectId, es);

      let finished = false;

      const finishAndCleanup = async () => {
        if (finished) return;
        finished = true;
        es.close();
        this.eventSources.delete(projectId);
        this.activeJobs.delete(projectId);
        await saveProject(project);
        this.notify(project);
        resolve(project);
      };

      const handleLogPayload = (rawData: string) => {
        if (!this.activeJobs.get(projectId)) {
          addLog('ABORT', 'Reconstruction pipeline canceled by user operator.', 'warn');
          project.status = 'FAILED';
          void finishAndCleanup();
          return;
        }

        let message = rawData;
        let stageName = project.currentStageName || 'GPU_WORKER';
        let level: PipelineLog['level'] = 'info';

        try {
          const parsed = JSON.parse(rawData) as {
            message?: string;
            line?: string;
            log?: string;
            stage?: string;
            currentStage?: string;
            progress?: number;
            percent?: number;
            level?: string;
          };

          message = parsed.message || parsed.line || parsed.log || rawData;
          if (parsed.stage || parsed.currentStage) {
            stageName = parsed.stage || parsed.currentStage || stageName;
          }
          if (typeof parsed.progress === 'number') {
            project.progressPercent = Math.min(99, Math.max(project.progressPercent || 0, Math.round(parsed.progress)));
          } else if (typeof parsed.percent === 'number') {
            project.progressPercent = Math.min(99, Math.max(project.progressPercent || 0, Math.round(parsed.percent)));
          }
          if (parsed.level === 'warn' || parsed.level === 'error' || parsed.level === 'success' || parsed.level === 'info') {
            level = parsed.level;
          }
        } catch {
          // Plain text SSE log line
        }

        const inferred = inferStageFromText(`${stageName} ${message}`);
        if (inferred) {
          project.currentStageIndex = inferred.index;
          project.currentStageName = inferred.name;
          if (!project.progressPercent || project.progressPercent < Math.round(((inferred.index - 1) / 8) * 100)) {
            project.progressPercent = Math.round(((inferred.index - 1) / 8) * 100);
          }
        } else {
          project.currentStageName = stageName;
        }

        addLog(project.currentStageName || 'GPU_WORKER', message, level);
      };

      es.addEventListener('log', (evt) => {
        handleLogPayload((evt as MessageEvent).data);
      });

      es.addEventListener('progress', (evt) => {
        handleLogPayload((evt as MessageEvent).data);
      });

      es.onmessage = (evt) => {
        if (evt.data) {
          handleLogPayload(evt.data);
        }
      };

      es.addEventListener('done', async (evt) => {
        if (finished) return;
        const doneData = (evt as MessageEvent).data;
        if (doneData) {
          addLog('BINARY_STL_EXPORT', `Worker signaled completion. Fetching binary STL artifact...`, 'info');
        }

        es.close();
        this.eventSources.delete(projectId);

        try {
          const stlRes = await fetch(`${workerUrl}/api/jobs/${encodeURIComponent(jobId)}/stl`, {
            method: 'GET',
          });

          if (!stlRes.ok) {
            throw new Error(`Failed to fetch STL (HTTP ${stlRes.status})`);
          }

          const stlBuffer = await stlRes.arrayBuffer();
          const stlName = `${project.name.replace(/\.[^/.]+$/, '')}_reconstructed.stl`;
          const geom = loadGeometryFromBuffer(stlName, stlBuffer);
          const metrics = getGeometryMetrics(geom);

          project.status = 'COMPLETED';
          project.progressPercent = 100;
          project.currentStageIndex = 8;
          project.currentStageName = 'BINARY_STL_EXPORT';
          project.fileSize = stlBuffer.byteLength;
          project.metrics = {
            triangles: metrics.triangles,
            dimensionsMm: metrics.dimensionsMm,
            volumeCm3: metrics.volumeCm3,
            layerCount: 1,
          };
          project.meshAssets = {
            primaryFilename: stlName,
            format: 'stl',
            files: [{ name: stlName, buffer: stlBuffer }],
          };

          addLog(
            'BINARY_STL_EXPORT',
            `Binary STL downloaded & saved (${metrics.triangles.toLocaleString()} tris, ${metrics.dimensionsMm[0]} × ${metrics.dimensionsMm[1]} × ${metrics.dimensionsMm[2]} mm).`,
            'success'
          );
        } catch (err: unknown) {
          const error = err as Error;
          addLog('BINARY_STL_EXPORT', `STL fetch error: ${error.message}`, 'error');
          project.status = 'FAILED';
        }

        await finishAndCleanup();
      });

      es.addEventListener('error', (evt) => {
        if (finished) return;
        const raw = (evt as MessageEvent).data;
        const errMsg = typeof raw === 'string' && raw.length > 0
          ? raw
          : 'SSE stream disconnected or worker reported an error.';
        addLog('GPU_WORKER', errMsg, 'error');
        project.status = 'FAILED';
        void finishAndCleanup();
      });
    });
  }

  /**
   * Automatic fallback: client-side 8-stage deterministic simulation when `loom_worker_url` is empty.
   */
  private async runSimulatedJob(initialProject: ScanProject): Promise<ScanProject> {
    const projectId = initialProject.id;
    this.activeJobs.set(projectId, true);

    const project: ScanProject = {
      ...initialProject,
      status: 'RUNNING',
      progressPercent: 0,
      currentStageIndex: 1,
      currentStageName: PIPELINE_STAGES[0].name,
      logs: [...(initialProject.logs || [])],
    };

    const addLog = (stage: string, message: string, level: 'info' | 'warn' | 'error' | 'success' = 'info') => {
      const entry: PipelineLog = { timestamp: formatTimestamp(), stage, message, level };
      project.logs = [...(project.logs || []), entry];
      this.notify(project);
    };

    addLog('PIPELINE_INIT', `Standalone simulation initiated for project "${project.name}"`, 'info');
    await saveProject(project);

    for (let i = 0; i < PIPELINE_STAGES.length; i++) {
      if (!this.activeJobs.get(projectId)) {
        addLog('ABORT', 'Reconstruction pipeline canceled by user operator.', 'warn');
        project.status = 'FAILED';
        await saveProject(project);
        this.notify(project);
        return project;
      }

      const stage = PIPELINE_STAGES[i];
      project.currentStageIndex = i + 1;
      project.currentStageName = stage.name;
      project.progressPercent = Math.round((i / PIPELINE_STAGES.length) * 100);
      this.notify(project);

      addLog(stage.name, `Entering stage ${i + 1}/8: ${stage.name} — ${stage.description}`, 'info');

      if (stage.name === 'KEYFRAME_SELECTION') {
        await new Promise((r) => setTimeout(r, 900));
        addLog(stage.name, 'Ingested 240 frames @ 1080p 30fps. Laplacian variance evaluated.', 'info');
        addLog(stage.name, 'Filtered 32 low-texture / motion-blurred frames. 208 keyframes locked.', 'success');
      } else if (stage.name === 'FEATURE_EXTRACTION') {
        await new Promise((r) => setTimeout(r, 1100));
        addLog(stage.name, 'Computed 2,048 SIFT keypoints per frame. Total 425,984 descriptors.', 'info');
        addLog(stage.name, 'Mutual nearest-neighbor matching completed with epipolar verification.', 'success');
      } else if (stage.name === 'SPARSE_RECONSTRUCTION') {
        await new Promise((r) => setTimeout(r, 1300));
        addLog(stage.name, 'Initialized 2-view baseline triangulation. Running incremental SfM.', 'info');
        addLog(stage.name, 'COLMAP bundle adjustment converged: 58,412 sparse 3D tie points (RMSE: 0.38px)', 'success');
      } else if (stage.name === 'DENSE_MVS') {
        await new Promise((r) => setTimeout(r, 1400));
        addLog(stage.name, 'PatchMatch stereo depth maps calculated across 208 views.', 'info');
        addLog(stage.name, 'Multi-view fusion generated dense point cloud with 1,480,210 vertices.', 'success');
      } else if (stage.name === 'SURFACE_POISSON') {
        await new Promise((r) => setTimeout(r, 1200));
        addLog(stage.name, 'Octree level 10 subdivision configured. Solving Screened Poisson equation.', 'info');
        addLog(stage.name, 'Iso-surface extracted: 24,190 triangles, watertight shell topology.', 'success');
      } else if (stage.name === 'WATERTIGHT_MANIFOLD') {
        await new Promise((r) => setTimeout(r, 900));
        addLog(stage.name, 'Pruned 0 non-manifold edges. Planar bottom boundary sealed at Z = 0.000 mm.', 'success');
      } else if (stage.name === 'METRIC_SCALING') {
        await new Promise((r) => setTimeout(r, 800));
        addLog(stage.name, 'Gauging dimension references calibrated. Scale factor applied: 1.000 mm/unit.', 'success');
      } else if (stage.name === 'BINARY_STL_EXPORT') {
        await new Promise((r) => setTimeout(r, 700));
        addLog(stage.name, 'Packaging binary Little-Endian STL with 80-byte calibration header.', 'success');
      }

      await saveProject(project);
    }

    try {
      const geom = createCalibrationPrismGeometry();
      const stlBuffer = geometryToBinaryStl(geom);
      const metrics = getGeometryMetrics(geom);

      const stlName = `${project.name.replace(/\.[^/.]+$/, '')}_mesh.stl`;

      project.status = 'COMPLETED';
      project.progressPercent = 100;
      project.metrics = {
        triangles: metrics.triangles,
        dimensionsMm: metrics.dimensionsMm,
        volumeCm3: metrics.volumeCm3,
        layerCount: 1,
      };
      project.meshAssets = {
        primaryFilename: stlName,
        format: 'stl',
        files: [
          {
            name: stlName,
            buffer: stlBuffer,
          },
        ],
      };

      addLog('BINARY_STL_EXPORT', `STL generation finalized: ${metrics.triangles.toLocaleString()} triangles (${metrics.dimensionsMm[0]} x ${metrics.dimensionsMm[1]} x ${metrics.dimensionsMm[2]} mm).`, 'success');
    } catch (err) {
      console.error('[backgroundRunner] Mesh generation error:', err);
    }

    this.activeJobs.delete(projectId);
    await saveProject(project);
    this.notify(project);

    return project;
  }
}

export const backgroundRunner = new BackgroundRunnerService();
