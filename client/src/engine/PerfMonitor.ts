import type * as THREE from 'three';
import type { QualityPreset, TrackId } from '@apexline/shared';

export interface PerfSpike {
  raceTimeSec: number;
  frameMs: number;
  renderMs: number;
  physicsMs: number;
  speedLinesMs: number;
  hudMs: number;
  gpuWaitMs: number;
  netGapMs: number;
  speedKmh: number;
  drawCalls: number;
  triangles: number;
}

export interface PerfReport {
  trackId: TrackId;
  quality: QualityPreset;
  racerCount: number;
  durationSec: number;
  totalFrames: number;
  avgFps: number;
  onePercentLowFps: number;
  minFps: number;
  avgFrameMs: number;
  maxFrameMs: number;
  framesOver33ms: number;
  framesOver50ms: number;
  avgRenderMs: number;
  maxRenderMs: number;
  avgPhysicsMs: number;
  maxPhysicsMs: number;
  avgSpeedLinesMs: number;
  avgHudMs: number;
  avgAudioMs: number;
  avgGpuWaitMs: number;
  maxGpuWaitMs: number;
  avgNetGapMs: number;
  maxNetGapMs: number;
  avgPingMs: number;
  maxPingMs: number;
  maxReconcileErrM: number;
  drawCalls: number;
  triangles: number;
  canvasWidth: number;
  canvasHeight: number;
  dpr: number;
  gpuRenderer: string;
  isSoftwareWebGL: boolean;
  spikes: PerfSpike[];
  diagnosis: string[];
}

const SPARKLINE_LEN = 120;
const RESERVOIR_MAX = 3600;
const MAX_SPIKES = 6;

export class PerfMonitor {
  public readonly sparklineFrames = new Float32Array(SPARKLINE_LEN);
  public sparklineCursor = 0;
  public sparklineCount = 0;

  public gpuRenderer = 'Unknown WebGL GPU';
  public isSoftwareWebGL = false;

  private active = false;
  private trackId: TrackId = 'sunset-circuit';
  private quality: QualityPreset = 'medium';
  private racerCount = 1;
  private startTimeMs = 0;
  private endTimeMs = 0;

  private totalFrames = 0;
  private sumFrameMs = 0;
  private maxFrameMs = 0;
  private framesOver33ms = 0;
  private framesOver50ms = 0;

  private sumRenderMs = 0;
  private maxRenderMs = 0;
  private sumPhysicsMs = 0;
  private maxPhysicsMs = 0;
  private sumSpeedLinesMs = 0;
  private sumHudMs = 0;
  private sumAudioMs = 0;
  private sumGpuWaitMs = 0;
  private maxGpuWaitMs = 0;

  private lastDrawCalls = 0;
  private lastTriangles = 0;
  private lastWidth = 0;
  private lastHeight = 0;
  private lastDpr = 1;

  private lastNetRecvMs = 0;
  private netSamples = 0;
  private sumNetGapMs = 0;
  private maxNetGapMs = 0;
  private lastNetGapMs = 0;
  private sumPingMs = 0;
  private maxPingMs = 0;
  private maxReconcileErrM = 0;

  private frameReservoir = new Float32Array(RESERVOIR_MAX);
  private reservoirCount = 0;
  private spikes: PerfSpike[] = [];

  private latestFrameMs = 16.7;
  private latestRenderMs = 0;
  private latestPhysicsMs = 0;
  private latestGpuWaitMs = 0;

  constructor(private renderer: THREE.WebGLRenderer) {
    this.detectGpu();
  }

  private detectGpu(): void {
    try {
      const gl = this.renderer.getContext();
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      if (dbg) {
        const raw = gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL);
        if (typeof raw === 'string' && raw.trim()) {
          this.gpuRenderer = raw.trim();
        }
      } else {
        const fallback = gl.getParameter(gl.RENDERER);
        if (typeof fallback === 'string' && fallback.trim()) {
          this.gpuRenderer = fallback.trim();
        }
      }
      this.isSoftwareWebGL = /swiftshader|llvmpipe|software|microsoft basic/i.test(this.gpuRenderer);
    } catch {
      // ignore WebGL query issues
    }
  }

  startRaceSession(trackId: TrackId, quality: QualityPreset, racerCount: number): void {
    this.active = true;
    this.trackId = trackId;
    this.quality = quality;
    this.racerCount = racerCount;
    this.startTimeMs = performance.now();
    this.endTimeMs = this.startTimeMs;

    this.totalFrames = 0;
    this.sumFrameMs = 0;
    this.maxFrameMs = 0;
    this.framesOver33ms = 0;
    this.framesOver50ms = 0;

    this.sumRenderMs = 0;
    this.maxRenderMs = 0;
    this.sumPhysicsMs = 0;
    this.maxPhysicsMs = 0;
    this.sumSpeedLinesMs = 0;
    this.sumHudMs = 0;
    this.sumAudioMs = 0;
    this.sumGpuWaitMs = 0;
    this.maxGpuWaitMs = 0;

    this.lastNetRecvMs = 0;
    this.netSamples = 0;
    this.sumNetGapMs = 0;
    this.maxNetGapMs = 0;
    this.lastNetGapMs = 0;
    this.sumPingMs = 0;
    this.maxPingMs = 0;
    this.maxReconcileErrM = 0;

    this.reservoirCount = 0;
    this.spikes = [];
  }

  updateSessionMeta(quality: QualityPreset, racerCount: number): void {
    this.quality = quality;
    this.racerCount = racerCount;
  }

  stopRaceSession(): void {
    if (!this.active) return;
    this.active = false;
    this.endTimeMs = performance.now();
  }

  isRecording(): boolean {
    return this.active;
  }

  recordNetSnapshot(recvNowMs: number, pingMs: number, reconcileErrM: number): void {
    if (!this.active) return;
    if (this.lastNetRecvMs > 0) {
      const gap = recvNowMs - this.lastNetRecvMs;
      this.lastNetGapMs = gap;
      this.sumNetGapMs += gap;
      if (gap > this.maxNetGapMs) this.maxNetGapMs = gap;
      this.netSamples += 1;
    }
    this.lastNetRecvMs = recvNowMs;
    if (pingMs > 0) {
      this.sumPingMs += pingMs;
      if (pingMs > this.maxPingMs) this.maxPingMs = pingMs;
    }
    if (reconcileErrM > this.maxReconcileErrM) {
      this.maxReconcileErrM = reconcileErrM;
    }
  }

  recordFrame(
    frameMs: number,
    physicsMs: number,
    renderMs: number,
    speedLinesMs: number,
    hudMs: number,
    audioMs: number,
    speedKmh: number
  ): void {
    const safeFrameMs = Math.max(0.5, Math.min(500, frameMs));
    const cpuWork = physicsMs + renderMs + speedLinesMs + hudMs + audioMs;
    const gpuWaitMs = Math.max(0, safeFrameMs - cpuWork);

    this.latestFrameMs = safeFrameMs;
    this.latestRenderMs = renderMs;
    this.latestPhysicsMs = physicsMs;
    this.latestGpuWaitMs = gpuWaitMs;

    this.sparklineFrames[this.sparklineCursor] = safeFrameMs;
    this.sparklineCursor = (this.sparklineCursor + 1) % SPARKLINE_LEN;
    if (this.sparklineCount < SPARKLINE_LEN) this.sparklineCount += 1;

    // RendererManager sets info.autoReset=false and resets once per frame, so these are whole-frame
    // totals (scene + post passes) rather than just the last fullscreen quad (which used to read 1/1).
    const info = this.renderer.info.render;
    this.lastDrawCalls = info.calls;
    this.lastTriangles = info.triangles;
    this.lastWidth = this.renderer.domElement.width;
    this.lastHeight = this.renderer.domElement.height;
    this.lastDpr = this.renderer.getPixelRatio();

    if (!this.active) return;

    this.totalFrames += 1;
    this.sumFrameMs += safeFrameMs;
    if (safeFrameMs > this.maxFrameMs) this.maxFrameMs = safeFrameMs;
    if (safeFrameMs > 33.3) this.framesOver33ms += 1;
    if (safeFrameMs > 50.0) this.framesOver50ms += 1;

    this.sumRenderMs += renderMs;
    if (renderMs > this.maxRenderMs) this.maxRenderMs = renderMs;
    this.sumPhysicsMs += physicsMs;
    if (physicsMs > this.maxPhysicsMs) this.maxPhysicsMs = physicsMs;
    this.sumSpeedLinesMs += speedLinesMs;
    this.sumHudMs += hudMs;
    this.sumAudioMs += audioMs;
    this.sumGpuWaitMs += gpuWaitMs;
    if (gpuWaitMs > this.maxGpuWaitMs) this.maxGpuWaitMs = gpuWaitMs;

    if (this.reservoirCount < RESERVOIR_MAX) {
      this.frameReservoir[this.reservoirCount++] = safeFrameMs;
    } else {
      const slot = Math.floor(Math.random() * this.totalFrames);
      if (slot < RESERVOIR_MAX) this.frameReservoir[slot] = safeFrameMs;
    }

    if (safeFrameMs > 40 && this.totalFrames > 10) {
      const spike: PerfSpike = {
        raceTimeSec: Number(((performance.now() - this.startTimeMs) / 1000).toFixed(1)),
        frameMs: Number(safeFrameMs.toFixed(1)),
        renderMs: Number(renderMs.toFixed(1)),
        physicsMs: Number(physicsMs.toFixed(1)),
        speedLinesMs: Number(speedLinesMs.toFixed(1)),
        hudMs: Number(hudMs.toFixed(1)),
        gpuWaitMs: Number(gpuWaitMs.toFixed(1)),
        netGapMs: Math.round(this.lastNetGapMs),
        speedKmh: Math.round(speedKmh),
        drawCalls: this.lastDrawCalls,
        triangles: this.lastTriangles
      };
      if (this.spikes.length < MAX_SPIKES) {
        this.spikes.push(spike);
        this.spikes.sort((a, b) => b.frameMs - a.frameMs);
      } else if (spike.frameMs > this.spikes[this.spikes.length - 1].frameMs) {
        this.spikes[this.spikes.length - 1] = spike;
        this.spikes.sort((a, b) => b.frameMs - a.frameMs);
      }
    }
  }

  getLatestMetrics(): {
    frameMs: number;
    renderMs: number;
    physicsMs: number;
    gpuWaitMs: number;
    netGapMs: number;
    drawCalls: number;
    triangles: number;
  } {
    return {
      frameMs: this.latestFrameMs,
      renderMs: this.latestRenderMs,
      physicsMs: this.latestPhysicsMs,
      gpuWaitMs: this.latestGpuWaitMs,
      netGapMs: this.lastNetGapMs,
      drawCalls: this.lastDrawCalls,
      triangles: this.lastTriangles
    };
  }

  getReport(): PerfReport {
    const frames = Math.max(1, this.totalFrames);
    const avgFrameMs = this.totalFrames > 0 ? this.sumFrameMs / frames : this.latestFrameMs;
    const avgFps = Math.round(1000 / Math.max(1, avgFrameMs));
    const minFps = this.maxFrameMs > 0 ? Math.round(1000 / this.maxFrameMs) : avgFps;

    let onePercentLowFps = avgFps;
    if (this.reservoirCount >= 20) {
      const copy = this.frameReservoir.slice(0, this.reservoirCount);
      copy.sort();
      const idx99 = Math.min(copy.length - 1, Math.floor(copy.length * 0.99));
      onePercentLowFps = Math.round(1000 / Math.max(1, copy[idx99]));
    }

    const endMs = this.active ? performance.now() : this.endTimeMs;
    const durationSec = Math.max(0, (endMs - this.startTimeMs) / 1000);

    const avgRenderMs = this.sumRenderMs / frames;
    const avgPhysicsMs = this.sumPhysicsMs / frames;
    const avgSpeedLinesMs = this.sumSpeedLinesMs / frames;
    const avgHudMs = this.sumHudMs / frames;
    const avgAudioMs = this.sumAudioMs / frames;
    const avgGpuWaitMs = this.sumGpuWaitMs / frames;
    const avgNetGapMs = this.netSamples > 0 ? this.sumNetGapMs / this.netSamples : 0;
    const avgPingMs = this.netSamples > 0 ? this.sumPingMs / this.netSamples : 0;

    const diagnosis: string[] = [];
    if (this.isSoftwareWebGL) {
      diagnosis.push('Software WebGL detected (SwiftShader/llvmpipe) — hardware GPU acceleration is disabled in browser.');
    }
    if (avgFps < 35 && avgGpuWaitMs > avgFrameMs * 0.55) {
      diagnosis.push(
        `GPU fill-rate / driver wait (${avgGpuWaitMs.toFixed(1)}ms/frame at ${this.lastWidth}x${this.lastHeight}, render scale ${this.lastDpr.toFixed(2)}) is the primary bottleneck — try LOW quality.`
      );
    }
    if (avgSpeedLinesMs > 3.5) {
      diagnosis.push(`2D SpeedLines overlay averaging ${avgSpeedLinesMs.toFixed(1)}ms/frame.`);
    }
    if (avgRenderMs > 10 || avgPhysicsMs > 6 || avgHudMs > 4) {
      diagnosis.push(
        `CPU frame work high (render ${avgRenderMs.toFixed(1)}ms, physics ${avgPhysicsMs.toFixed(1)}ms, hud ${avgHudMs.toFixed(1)}ms).`
      );
    }
    if (this.maxNetGapMs > 250) {
      diagnosis.push(`Network snapshot stall detected (max gap ${Math.round(this.maxNetGapMs)}ms, max ping ${Math.round(this.maxPingMs)}ms).`);
    }
    if (diagnosis.length === 0) {
      diagnosis.push(
        avgFps >= 50
          ? `Smooth performance (${avgFps} FPS avg, 1% low ${onePercentLowFps} FPS).`
          : `Moderate frame pacing (${avgFps} FPS avg, 1% low ${onePercentLowFps} FPS).`
      );
    }

    return {
      trackId: this.trackId,
      quality: this.quality,
      racerCount: this.racerCount,
      durationSec: Number(durationSec.toFixed(1)),
      totalFrames: this.totalFrames,
      avgFps,
      onePercentLowFps,
      minFps,
      avgFrameMs: Number(avgFrameMs.toFixed(1)),
      maxFrameMs: Number(this.maxFrameMs.toFixed(1)),
      framesOver33ms: this.framesOver33ms,
      framesOver50ms: this.framesOver50ms,
      avgRenderMs: Number(avgRenderMs.toFixed(2)),
      maxRenderMs: Number(this.maxRenderMs.toFixed(1)),
      avgPhysicsMs: Number(avgPhysicsMs.toFixed(2)),
      maxPhysicsMs: Number(this.maxPhysicsMs.toFixed(1)),
      avgSpeedLinesMs: Number(avgSpeedLinesMs.toFixed(2)),
      avgHudMs: Number(avgHudMs.toFixed(2)),
      avgAudioMs: Number(avgAudioMs.toFixed(2)),
      avgGpuWaitMs: Number(avgGpuWaitMs.toFixed(1)),
      maxGpuWaitMs: Number(this.maxGpuWaitMs.toFixed(1)),
      avgNetGapMs: Math.round(avgNetGapMs),
      maxNetGapMs: Math.round(this.maxNetGapMs),
      avgPingMs: Math.round(avgPingMs),
      maxPingMs: Math.round(this.maxPingMs),
      maxReconcileErrM: Number(this.maxReconcileErrM.toFixed(2)),
      drawCalls: this.lastDrawCalls,
      triangles: this.lastTriangles,
      canvasWidth: this.lastWidth,
      canvasHeight: this.lastHeight,
      dpr: Number(this.lastDpr.toFixed(2)),
      gpuRenderer: this.gpuRenderer,
      isSoftwareWebGL: this.isSoftwareWebGL,
      spikes: [...this.spikes],
      diagnosis
    };
  }

  formatTextReport(): string {
    const r = this.getReport();
    const lines = [
      `APEXLINE PERF RECORD (${r.trackId} | ${r.quality.toUpperCase()} | ${r.racerCount} racers | ${r.durationSec}s)`,
      `FPS: avg ${r.avgFps} | 1% low ${r.onePercentLowFps} | min ${r.minFps} | frames ${r.totalFrames} (>33ms: ${r.framesOver33ms}, >50ms: ${r.framesOver50ms})`,
      `Frame Time: avg ${r.avgFrameMs}ms | max ${r.maxFrameMs}ms | gpuWait ${r.avgGpuWaitMs}ms (max ${r.maxGpuWaitMs}ms)`,
      `CPU Breakdown: render ${r.avgRenderMs}ms | physics ${r.avgPhysicsMs}ms | speedLines ${r.avgSpeedLinesMs}ms | hud ${r.avgHudMs}ms | audio ${r.avgAudioMs}ms`,
      `WebGL: ${r.canvasWidth}x${r.canvasHeight} (dpr ${r.dpr}) | calls ${r.drawCalls} | tris ${r.triangles} | GPU: ${r.gpuRenderer}`,
      `Network: avgGap ${r.avgNetGapMs}ms | maxGap ${r.maxNetGapMs}ms | avgPing ${r.avgPingMs}ms | maxReconcile ${r.maxReconcileErrM}m`,
      `Diagnosis: ${r.diagnosis.join(' ')}`
    ];
    if (r.spikes.length > 0) {
      lines.push(
        `Top Spikes: ${r.spikes
          .map((s) => `@${s.raceTimeSec}s ${s.frameMs}ms(gpu=${s.gpuWaitMs},ren=${s.renderMs},net=${s.netGapMs})`)
          .join(' | ')}`
      );
    }
    return lines.join('\n');
  }
}
