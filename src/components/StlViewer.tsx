import React, { useCallback, useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import {
  Download,
  RotateCcw,
  FolderOpen,
  Check,
  AlertTriangle,
  Grid,
  Box,
  ArrowUpRight,
} from 'lucide-react';
import {
  JobSummary,
  NormalizedManifest,
  fetchJobs,
  fetchManifest,
  fetchStlArrayBuffer,
  getStlDownloadUrl,
  normalizeManifest,
} from '../lib/api';

export interface StlViewerProps {
  apiBaseUrl: string;
  activeJobId: string | null;
  manifest: NormalizedManifest | null;
  onManifestLoaded?: (manifest: NormalizedManifest) => void;
  onSelectJob?: (jobId: string | null, manifest?: NormalizedManifest | null) => void;
}

interface ComputedGeometryStats {
  extentsMm: [number, number, number];
  faces: number;
  vertices: number;
  zMinMm: number;
}

const StlViewer: React.FC<StlViewerProps> = ({
  apiBaseUrl,
  activeJobId,
  manifest,
  onManifestLoaded,
  onSelectJob,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Three.js scene refs for strict disposal & camera reset
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const meshRef = useRef<THREE.Mesh | null>(null);
  const gridRef = useRef<THREE.GridHelper | null>(null);
  const lightsGroupRef = useRef<THREE.Group | null>(null);
  const initialViewRef = useRef<{
    camPos: THREE.Vector3;
    target: THREE.Vector3;
  } | null>(null);

  // Viewer UI state
  const [wireframe, setWireframe] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [sourceLabel, setSourceLabel] = useState<string>('NO MESH LOADED');
  const [localFileBuffer, setLocalFileBuffer] = useState<{
    name: string;
    buffer: ArrayBuffer;
  } | null>(null);
  const [localManifest, setLocalManifest] = useState<NormalizedManifest | null>(manifest);
  const [geoStats, setGeoStats] = useState<ComputedGeometryStats | null>(null);
  const [completedJobs, setCompletedJobs] = useState<JobSummary[]>([]);

  useEffect(() => {
    if (manifest) {
      setLocalManifest(manifest);
    }
  }, [manifest]);

  // Fetch recent completed jobs so empty state offers 1-click load links
  useEffect(() => {
    const controller = new AbortController();
    fetchJobs(apiBaseUrl, controller.signal)
      .then((list) => {
        setCompletedJobs(list.filter((j) => j.stl_ready).slice(0, 3));
      })
      .catch(() => {
        setCompletedJobs([]);
      });
    return () => controller.abort();
  }, [apiBaseUrl]);

  const disposeCurrentMesh = useCallback(() => {
    const scene = sceneRef.current;
    if (meshRef.current && scene) {
      scene.remove(meshRef.current);
      meshRef.current.geometry.dispose();
      const mat = meshRef.current.material;
      if (Array.isArray(mat)) {
        mat.forEach((m) => m.dispose());
      } else {
        mat.dispose();
      }
      meshRef.current = null;
    }
    if (gridRef.current && scene) {
      scene.remove(gridRef.current);
      gridRef.current.geometry.dispose();
      const mat = gridRef.current.material;
      if (Array.isArray(mat)) {
        mat.forEach((m) => m.dispose());
      } else {
        mat.dispose();
      }
      gridRef.current = null;
    }
  }, []);

  // Parse STL ArrayBuffer -> Z-up to Y-up -> Center X/Z & sit Y=0 -> Auto-frame camera
  const loadStlBuffer = useCallback(
    (buffer: ArrayBuffer, label: string, isWire: boolean) => {
      const scene = sceneRef.current;
      const camera = cameraRef.current;
      const controls = controlsRef.current;
      const lightsGroup = lightsGroupRef.current;
      if (!scene || !camera || !controls || !lightsGroup) return;

      disposeCurrentMesh();

      const loader = new STLLoader();
      const geometry = loader.parse(buffer);

      // Convert Z-up build-plate STL to Three.js Y-up
      geometry.rotateX(-Math.PI / 2);
      geometry.computeVertexNormals();
      geometry.computeBoundingBox();

      const rawBox = geometry.boundingBox;
      if (!rawBox || rawBox.isEmpty()) {
        geometry.dispose();
        throw new Error('Parsed STL contains zero triangles.');
      }

      const size = new THREE.Vector3();
      const center = new THREE.Vector3();
      rawBox.getSize(size);
      rawBox.getCenter(center);

      // Center X/Z at (0, 0) and rest base flush on Y = 0 build plate
      geometry.translate(-center.x, -rawBox.min.y, -center.z);
      geometry.computeBoundingBox();
      geometry.computeBoundingSphere();

      const sphere = geometry.boundingSphere;
      const radius = Math.max(sphere ? sphere.radius : 1, 1);
      const meshHeight = Math.max(size.y, 1);

      const posAttr = geometry.getAttribute('position');
      const vertexCount = posAttr ? posAttr.count : 0;
      const faceCount = Math.floor(vertexCount / 3);

      setGeoStats({
        // Restore W x D x H (X, Z-depth, Y-height) in mm
        extentsMm: [size.x, size.z, size.y],
        faces: faceCount,
        vertices: vertexCount,
        zMinMm: 0,
      });

      const material = new THREE.MeshStandardMaterial({
        color: 0xd4d8e0,
        roughness: 0.45,
        metalness: 0.1,
        side: THREE.DoubleSide,
        wireframe: isWire,
      });

      const mesh = new THREE.Mesh(geometry, material);
      scene.add(mesh);
      meshRef.current = mesh;

      // Build-plate grid at Y = 0 scaled dynamically to object radius
      const gridSize = Math.max(80, Math.ceil((radius * 3.6) / 10) * 10);
      const grid = new THREE.GridHelper(gridSize, 20, 0x262930, 0x1a1d21);
      grid.position.y = 0;
      scene.add(grid);
      gridRef.current = grid;

      // Scale 3-point studio lighting distances to mesh radius
      lightsGroup.clear();
      const hemi = new THREE.HemisphereLight(0xf0f4f8, 0x1a1d21, 0.9);
      const key = new THREE.DirectionalLight(0xffffff, 1.25);
      key.position.set(radius * 2.5, radius * 3.5, radius * 2.5);
      const fill = new THREE.DirectionalLight(0xc8d4e6, 0.65);
      fill.position.set(-radius * 3.0, radius * 1.5, radius * 1.5);
      const rim = new THREE.DirectionalLight(0xe2e8f0, 0.55);
      rim.position.set(0, radius * 2.0, -radius * 3.2);
      lightsGroup.add(hemi, key, fill, rim);

      // Guaranteed visible auto-framing: dist = radius * 2.6, near/far scaled to radius
      camera.near = Math.max(0.01, radius * 0.01);
      camera.far = Math.max(1000, radius * 100);
      camera.updateProjectionMatrix();

      const target = new THREE.Vector3(0, meshHeight * 0.5, 0);
      const viewDir = new THREE.Vector3(1.5, 1.1, 1.8).normalize();
      const camPos = target.clone().addScaledVector(viewDir, radius * 2.6);

      camera.position.copy(camPos);
      controls.target.copy(target);
      controls.minDistance = radius * 0.6;
      controls.maxDistance = radius * 12;
      controls.update();

      initialViewRef.current = {
        camPos: camPos.clone(),
        target: target.clone(),
      };
      setSourceLabel(label);
    },
    [disposeCurrentMesh]
  );

  // Initialize Three.js WebGL context once & dispose completely on unmount
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x0c0d0f);
    sceneRef.current = scene;

    const width = Math.max(1, container.clientWidth);
    const height = Math.max(1, container.clientHeight);

    const camera = new THREE.PerspectiveCamera(42, width / height, 0.1, 10000);
    camera.position.set(150, 110, 180);
    cameraRef.current = camera;

    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    container.appendChild(renderer.domElement);
    rendererRef.current = renderer;

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.07;
    controls.screenSpacePanning = true;
    controls.target.set(0, 40, 0);
    controls.update();
    controlsRef.current = controls;

    const lightsGroup = new THREE.Group();
    const defaultHemi = new THREE.HemisphereLight(0xf0f4f8, 0x1a1d21, 0.9);
    const defaultKey = new THREE.DirectionalLight(0xffffff, 1.2);
    defaultKey.position.set(180, 240, 180);
    lightsGroup.add(defaultHemi, defaultKey);
    scene.add(lightsGroup);
    lightsGroupRef.current = lightsGroup;

    const defaultGrid = new THREE.GridHelper(240, 20, 0x262930, 0x1a1d21);
    scene.add(defaultGrid);
    gridRef.current = defaultGrid;

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.max(1, Math.floor(entry.contentRect.width));
        const h = Math.max(1, Math.floor(entry.contentRect.height));
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        renderer.setSize(w, h);
      }
    });
    resizeObserver.observe(container);

    let rafId = 0;
    const animate = () => {
      rafId = window.requestAnimationFrame(animate);
      controls.update();
      renderer.render(scene, camera);
    };
    animate();

    return () => {
      window.cancelAnimationFrame(rafId);
      resizeObserver.disconnect();
      disposeCurrentMesh();
      lightsGroup.clear();
      controls.dispose();
      renderer.dispose();
      if (renderer.domElement.parentNode === container) {
        container.removeChild(renderer.domElement);
      }
      rendererRef.current = null;
      sceneRef.current = null;
      cameraRef.current = null;
      controlsRef.current = null;
      lightsGroupRef.current = null;
    };
  }, [disposeCurrentMesh]);

  // Sync wireframe toggle onto live mesh material without reloading geometry
  useEffect(() => {
    if (meshRef.current) {
      const mat = meshRef.current.material as THREE.MeshStandardMaterial;
      mat.wireframe = wireframe;
      mat.needsUpdate = true;
    }
  }, [wireframe]);

  // Fetch remote job STL + manifest whenever activeJobId changes
  useEffect(() => {
    if (!activeJobId) return;

    const controller = new AbortController();
    let cancelled = false;

    const fetchRemote = async () => {
      setLoading(true);
      setError(null);
      setLocalFileBuffer(null);

      try {
        const [stlBuffer, fetchedManifest] = await Promise.all([
          fetchStlArrayBuffer(apiBaseUrl, activeJobId, controller.signal),
          fetchManifest(apiBaseUrl, activeJobId, controller.signal).catch(() => null),
        ]);
        if (cancelled) return;

        if (fetchedManifest) {
          setLocalManifest(fetchedManifest);
          onManifestLoaded?.(fetchedManifest);
        }

        const filename = fetchedManifest?.stl_filename || `${activeJobId}.stl`;
        loadStlBuffer(stlBuffer, filename, wireframe);
      } catch (err: unknown) {
        if (cancelled) return;
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : 'Failed to load binary STL.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void fetchRemote();

    return () => {
      cancelled = true;
      controller.abort();
    };
    // Intentionally omit `wireframe` so toggling wireframe never re-downloads the STL
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeJobId, apiBaseUrl, loadStlBuffer]);

  const handleOpenLocalFile = async (file: File | null) => {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.stl')) {
      setError('Select a binary or ASCII .stl file.');
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const buffer = await file.arrayBuffer();
      setLocalManifest(null);
      setLocalFileBuffer({ name: file.name, buffer });
      loadStlBuffer(buffer, file.name, wireframe);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Unable to parse local STL.');
    } finally {
      setLoading(false);
    }
  };

  const handleResetView = () => {
    const camera = cameraRef.current;
    const controls = controlsRef.current;
    const saved = initialViewRef.current;
    if (!camera || !controls || !saved) return;
    camera.position.copy(saved.camPos);
    controls.target.copy(saved.target);
    controls.update();
  };

  const handleDownloadLocal = () => {
    if (!localFileBuffer) return;
    const blob = new Blob([localFileBuffer.buffer], { type: 'application/sla' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = localFileBuffer.name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const displayExtents = localManifest?.extents_mm ?? geoStats?.extentsMm ?? null;
  const displayFaces = localManifest?.faces ?? geoStats?.faces ?? null;
  const displayZMin = localManifest?.z_min_mm ?? geoStats?.zMinMm ?? 0;
  const hasMesh = geoStats !== null;
  const isWatertightPass = Boolean(
    localManifest && localManifest.is_watertight && localManifest.printability_gate_passed
  );

  return (
    <div className="h-full w-full flex flex-col bg-[#0C0D0F] overflow-hidden">
      {/* Hidden local STL input */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".stl"
        className="hidden"
        onChange={(e) => void handleOpenLocalFile(e.target.files?.[0] ?? null)}
      />

      {/* Full-Bleed WebGL Viewport with Floating CAD HUD Overlays */}
      <div
        className="flex-1 relative overflow-hidden bg-[#0C0D0F]"
        onDragOver={(e) => {
          e.preventDefault();
          setIsDragging(true);
        }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setIsDragging(false);
          const file = e.dataTransfer.files?.[0] ?? null;
          void handleOpenLocalFile(file);
        }}
      >
        <div ref={containerRef} className="w-full h-full" />

        {/* Floating HUD Overlays (pointer-events-none wrapper, pointer-events-auto controls) */}
        <div className="absolute inset-x-0 top-0 p-3 flex items-start justify-between gap-2 pointer-events-none z-20 flex-wrap">
          {/* Top-Left: Compact Spec Tag + Printability Badge */}
          <div className="pointer-events-auto flex flex-col gap-1.5 max-w-[260px] sm:max-w-xs">
            <div className="bg-[#131518] border border-[#262930] rounded px-2.5 py-1.5 flex items-center gap-2 font-mono text-[11px]">
              <Box className="w-3.5 h-3.5 text-[#F97316] shrink-0" />
              <span className="text-[#ECEEF2] font-medium tracking-wider truncate uppercase">
                {sourceLabel}
              </span>
              {localManifest ? (
                isWatertightPass ? (
                  <span className="px-1.5 py-0.5 rounded bg-[#0C0D0F] border border-[#10B981] text-[#10B981] text-[9px] font-semibold inline-flex items-center gap-1 shrink-0">
                    <Check className="w-2.5 h-2.5" />
                    WATERTIGHT PASS
                  </span>
                ) : (
                  <span className="px-1.5 py-0.5 rounded bg-[#0C0D0F] border border-[#F59E0B] text-[#F59E0B] text-[9px] font-semibold inline-flex items-center gap-1 shrink-0">
                    <AlertTriangle className="w-2.5 h-2.5" />
                    CHECK MESH
                  </span>
                )
              ) : hasMesh ? (
                <span className="px-1.5 py-0.5 rounded bg-[#0C0D0F] border border-[#262930] text-[#8A909E] text-[9px] shrink-0">
                  LOCAL
                </span>
              ) : null}
            </div>

            {hasMesh && !loading && (
              <div className="pointer-events-none self-start px-2 py-0.5 rounded bg-[#131518] border border-[#262930] font-mono text-[9px] text-[#8A909E] tracking-wider">
                DRAG: ORBIT · SCROLL: ZOOM · RIGHT-DRAG: PAN
              </div>
            )}
          </div>

          {/* Top-Right: Segmented CAD Toolbar (SOLID | WIREFRAME | RESET | OPEN .STL | DOWNLOAD) */}
          <div className="pointer-events-auto flex items-center gap-1.5 flex-wrap justify-end font-mono text-[10px]">
            <div className="flex items-center bg-[#131518] border border-[#262930] rounded p-0.5">
              <button
                type="button"
                onClick={() => setWireframe(false)}
                className={`px-2 py-1 rounded transition-colors duration-150 ${
                  !wireframe
                    ? 'bg-[#1A1D21] text-[#ECEEF2] font-semibold'
                    : 'text-[#8A909E] hover:text-[#ECEEF2]'
                }`}
              >
                SOLID
              </button>
              <button
                type="button"
                onClick={() => setWireframe(true)}
                className={`px-2 py-1 rounded flex items-center gap-1 transition-colors duration-150 ${
                  wireframe
                    ? 'bg-[#1A1D21] text-[#F97316] font-semibold'
                    : 'text-[#8A909E] hover:text-[#ECEEF2]'
                }`}
              >
                <Grid className="w-3 h-3" />
                WIREFRAME
              </button>
            </div>

            <button
              type="button"
              disabled={!hasMesh}
              onClick={handleResetView}
              className="h-[30px] px-2.5 rounded bg-[#131518] border border-[#262930] hover:border-[#3B404C] text-[#ECEEF2] flex items-center gap-1 transition-colors duration-150 active:scale-[0.98] disabled:opacity-40"
              title="Reset Camera View"
            >
              <RotateCcw className="w-3 h-3 text-[#8A909E]" />
              <span className="hidden sm:inline">RESET</span>
            </button>

            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="h-[30px] px-2.5 rounded bg-[#131518] border border-[#262930] hover:border-[#3B404C] text-[#ECEEF2] flex items-center gap-1 transition-colors duration-150 active:scale-[0.98]"
              title="Open Local .STL File"
            >
              <FolderOpen className="w-3 h-3 text-[#F97316]" />
              <span className="hidden sm:inline">OPEN .STL</span>
            </button>

            {activeJobId && !localFileBuffer ? (
              <a
                href={getStlDownloadUrl(apiBaseUrl, activeJobId)}
                download={localManifest?.stl_filename || `${activeJobId}.stl`}
                className="h-[30px] px-2.5 rounded bg-[#ECEEF2] hover:bg-white text-[#0C0D0F] font-semibold flex items-center gap-1 transition-colors duration-150 active:scale-[0.98]"
              >
                <Download className="w-3 h-3" />
                <span>DOWNLOAD</span>
              </a>
            ) : localFileBuffer ? (
              <button
                type="button"
                onClick={handleDownloadLocal}
                className="h-[30px] px-2.5 rounded bg-[#ECEEF2] hover:bg-white text-[#0C0D0F] font-semibold flex items-center gap-1 transition-colors duration-150 active:scale-[0.98]"
              >
                <Download className="w-3 h-3" />
                <span>DOWNLOAD</span>
              </button>
            ) : null}
          </div>
        </div>

        {/* Intentional Architectural Empty State over .cad-grid-bg */}
        {!hasMesh && !loading && !error && (
          <div className="absolute inset-0 cad-grid-bg flex items-center justify-center p-4 z-10">
            <div className="relative bg-[#131518] border border-[#262930] rounded p-6 max-w-md w-full space-y-4">
              {/* 4 Corner L-Brackets */}
              <span className="pointer-events-none absolute top-0 left-0 w-3.5 h-3.5 border-t-2 border-l-2 border-[#3B404C]" />
              <span className="pointer-events-none absolute top-0 right-0 w-3.5 h-3.5 border-t-2 border-r-2 border-[#3B404C]" />
              <span className="pointer-events-none absolute bottom-0 left-0 w-3.5 h-3.5 border-b-2 border-l-2 border-[#3B404C]" />
              <span className="pointer-events-none absolute bottom-0 right-0 w-3.5 h-3.5 border-b-2 border-r-2 border-[#3B404C]" />

              <div className="space-y-1 text-center">
                <div className="font-mono text-[10px] text-[#F97316] uppercase tracking-[0.2em]">
                  03 // CAD GEOMETRY INSPECTOR
                </div>
                <h2 className="font-mono text-sm font-semibold text-[#ECEEF2] tracking-wider">
                  NO MESH MOUNTED ON BUILD PLATE
                </h2>
                <p className="text-xs text-[#8A909E] leading-relaxed">
                  Drop any binary or ASCII <code className="font-mono text-[#ECEEF2]">.stl</code> here to inspect watertightness, dimensions, and Y=0 bed seating.
                </p>
              </div>

              {/* 1-Click Local .STL Dropzone Trigger */}
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="w-full py-3.5 px-4 rounded bg-[#0C0D0F] border border-dashed border-[#3B404C] hover:border-[#F97316] text-[#ECEEF2] font-mono text-xs font-semibold tracking-wider flex items-center justify-center gap-2 transition-colors duration-150 active:scale-[0.98]"
              >
                <FolderOpen className="w-4 h-4 text-[#F97316]" />
                <span>OPEN LOCAL .STL</span>
              </button>

              {/* Quick Links to Latest Completed Builds */}
              {completedJobs.length > 0 && onSelectJob && (
                <div className="pt-2 border-t border-[#262930] space-y-2">
                  <div className="font-mono text-[10px] text-[#8A909E] uppercase tracking-widest">
                    LATEST COMPLETED BUILDS
                  </div>
                  <div className="space-y-1.5">
                    {completedJobs.map((job) => (
                      <button
                        key={job.job_id}
                        type="button"
                        onClick={() => onSelectJob(job.job_id, normalizeManifest(job.manifest))}
                        className="w-full px-3 py-2 rounded bg-[#0C0D0F] border border-[#262930] hover:border-[#10B981] flex items-center justify-between gap-2 font-mono text-[11px] text-left transition-colors duration-150 active:scale-[0.98]"
                      >
                        <div className="min-w-0 flex items-center gap-2">
                          <span className="w-1.5 h-1.5 rounded-full bg-[#10B981] shrink-0" />
                          <span className="text-[#ECEEF2] truncate">{job.filename}</span>
                        </div>
                        <span className="text-[10px] text-[#10B981] inline-flex items-center gap-0.5 shrink-0 tabular-nums">
                          {job.target_length_mm}mm
                          <ArrowUpRight className="w-3 h-3" />
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Drag-over border highlight */}
        {isDragging && (
          <div className="absolute inset-3 pointer-events-none border-2 border-dashed border-[#F97316] bg-[#0C0D0F]/80 flex items-center justify-center z-30">
            <span className="font-mono text-xs font-semibold text-[#F97316] tracking-[0.2em]">
              DROP .STL TO MOUNT ON BUILD PLATE
            </span>
          </div>
        )}

        {/* Loading Overlay */}
        {loading && (
          <div className="absolute inset-0 bg-[#0C0D0F]/85 flex items-center justify-center z-30">
            <div className="bg-[#131518] border border-[#262930] rounded px-4 py-3 font-mono text-xs text-[#ECEEF2] tracking-wider flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-[#F97316] animate-pulse" />
              <span>LOADING &amp; NORMALIZING BINARY .STL...</span>
            </div>
          </div>
        )}

        {/* Error Overlay */}
        {error && (
          <div className="absolute top-16 left-3 right-3 flex justify-center z-30 pointer-events-none">
            <div className="bg-[#131518] border border-[#EF4444] rounded px-3 py-2 font-mono text-xs text-[#EF4444] flex items-center gap-2 pointer-events-auto">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{error}</span>
            </div>
          </div>
        )}
      </div>

      {/* Bottom Printability Telemetry Strip */}
      <footer className="bg-[#131518] border-t border-[#262930] px-3 sm:px-4 py-2 shrink-0">
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 sm:gap-3 items-center font-mono text-[11px] tabular-nums">
          <div className="min-w-0">
            <span className="text-[9px] text-[#8A909E] uppercase tracking-widest block">
              EXTENTS mm
            </span>
            <span className="text-[#ECEEF2] truncate block">
              {displayExtents
                ? `${displayExtents[0].toFixed(1)} × ${displayExtents[1].toFixed(1)} × ${displayExtents[2].toFixed(1)}`
                : '—'}
            </span>
          </div>

          <div className="min-w-0">
            <span className="text-[9px] text-[#8A909E] uppercase tracking-widest block">
              VOLUME cm³
            </span>
            <span className="text-[#ECEEF2] block">
              {localManifest ? `${localManifest.volume_cm3.toFixed(2)}` : '—'}
            </span>
          </div>

          <div className="min-w-0">
            <span className="text-[9px] text-[#8A909E] uppercase tracking-widest block">
              TRIANGLES
            </span>
            <span className="text-[#ECEEF2] block">
              {displayFaces !== null ? displayFaces.toLocaleString() : '—'}
            </span>
          </div>

          <div className="min-w-0">
            <span className="text-[9px] text-[#8A909E] uppercase tracking-widest block">
              Z_MIN
            </span>
            <span className="text-[#ECEEF2] block">
              {hasMesh ? `${displayZMin.toFixed(3)} mm` : '—'}
            </span>
          </div>

          <div className="col-span-2 sm:col-span-1 sm:text-right">
            <span className="text-[9px] text-[#8A909E] uppercase tracking-widest block">
              STATUS
            </span>
            {localManifest ? (
              isWatertightPass ? (
                <span className="text-[#10B981] font-semibold inline-flex items-center gap-1">
                  <Check className="w-3 h-3" />
                  WATERTIGHT
                </span>
              ) : (
                <span className="text-[#F59E0B] font-semibold inline-flex items-center gap-1">
                  <AlertTriangle className="w-3 h-3" />
                  CHECK MESH
                </span>
              )
            ) : hasMesh ? (
              <span className="text-[#ECEEF2]">LOCAL PREVIEW</span>
            ) : (
              <span className="text-[#8A909E]">AWAITING MODEL</span>
            )}
          </div>
        </div>
      </footer>
    </div>
  );
};

export default StlViewer;
