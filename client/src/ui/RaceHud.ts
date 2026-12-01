import type {
  LobbyState,
  PowerUpType,
  QualityPreset,
  RaceEvent,
  TrackGeometryData,
  TrackId,
  VehicleNetState
} from '@apexline/shared';
import type { PerfMonitor, PerfReport } from '../engine/PerfMonitor.js';
import { getPowerUpSvg } from './icons.js';
import { formatLapTime, getTrackRecordMs, saveTrackRecordMs } from './records.js';

export interface RaceHudCallbacks {
  onQualityChange: (q: QualityPreset) => void;
  onToggleAutoGas: () => boolean;
  onReturnToLobby: () => void;
  onRaceAgain: () => void;
  onToggleMute?: () => boolean;
}

const SPEED_ARC_LEN = 276.46;
const RPM_ARC_LEN = 226.19;
const MAX_GAUGE_KMH = 360;
const NITRO_SEGMENT_COUNT = 10;
const LADDER_MAX_ROWS = 6;
const MIRROR_MAX_DOTS = 6;
const MIRROR_RANGE_M = 85;
const MIRROR_THREAT_M = 30;
const MIRROR_WIDTH_PX = 224;

interface LadderRowRef {
  rowEl: HTMLDivElement;
  rankEl: HTMLSpanElement;
  pipEl: HTMLSpanElement;
  nameEl: HTMLSpanElement;
  gapEl: HTMLSpanElement;
  lastVisible: boolean;
  lastRankText: string;
  lastColor: string;
  lastName: string;
  lastGapText: string;
  lastIsSelf: boolean;
}

interface MirrorDotRef {
  el: HTMLSpanElement;
  lastVisible: boolean;
  lastX: number;
  lastY: number;
  lastScaleIdx: number;
  lastColor: string;
  lastClose: boolean;
  lastFar: boolean;
}

function compareCarsByRank(a: VehicleNetState, b: VehicleNetState): number {
  if (a.rank !== b.rank) return a.rank - b.rank;
  return b.raceProgress - a.raceProgress;
}

const GEAR_BANDS: ReadonlyArray<readonly [number, number]> = [
  [0, 58],
  [58, 112],
  [112, 168],
  [168, 224],
  [224, 282],
  [282, 380]
];

const SVG_SOUND_ON =
  '<svg class="icon-unmuted" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>';

const SVG_SOUND_OFF =
  '<svg class="icon-muted" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>';

const SVG_PODIUM_TROPHY =
  '<svg class="podium-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9H4.5a2.5 2.5 0 0 1 0-5H6"/><path d="M18 9h1.5a2.5 2.5 0 0 0 0-5H18"/><path d="M4 22h16"/><path d="M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22"/><path d="M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22"/><path d="M18 2H6v7a6 6 0 0 0 12 0V2Z"/></svg>';

const SVG_PODIUM_MEDAL =
  '<svg class="podium-icon" width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7.21 15 2.66 7.14a2 2 0 0 1 .13-2.2L4.4 2.8A2 2 0 0 1 6 2h12a2 2 0 0 1 1.6.8l1.6 2.14a2 2 0 0 1 .14 2.2L16.79 15"/><path d="M11 12 5.12 2.2"/><path d="m13 12 5.88-9.8"/><path d="M8 7h8"/><circle cx="12" cy="17" r="5"/><path d="M12 18v-2h-.5"/></svg>';

const SVG_THREAT_CHEVRON =
  '<svg id="hud-mirror-threat" class="mirror-threat" width="22" height="12" viewBox="0 0 22 12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 2 11 7 19 2"/><polyline points="6 6 11 10 16 6"/></svg>';

const SVG_GATE_DIAMOND =
  '<svg class="gate-diamond-svg" width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true"><polygon points="6,1 11,6 6,11 1,6" fill="currentColor" fill-opacity="0.24" stroke="currentColor" stroke-width="1.5"/></svg>';

function buildGaugeTicks(): string {
  const cx = 92;
  const cy = 78;
  const rInner = 71;
  const rOuter = 76;
  const lines: string[] = [];
  for (let i = 0; i <= 8; i++) {
    const deg = 150 + i * 30;
    const rad = (deg * Math.PI) / 180;
    const x1 = (cx + rInner * Math.cos(rad)).toFixed(1);
    const y1 = (cy + rInner * Math.sin(rad)).toFixed(1);
    const x2 = (cx + rOuter * Math.cos(rad)).toFixed(1);
    const y2 = (cy + rOuter * Math.sin(rad)).toFixed(1);
    const cls = i >= 7 ? 'gauge-tick redline' : 'gauge-tick';
    lines.push(`<line class="${cls}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"/>`);
  }
  return lines.join('');
}

function formatRaceTime(elapsedMs: number): string {
  const clamped = elapsedMs > 0 ? elapsedMs : 0;
  const totalTenths = Math.floor(clamped / 100);
  const tenths = totalTenths % 10;
  const totalSec = Math.floor(totalTenths / 10);
  const sec = totalSec % 60;
  const min = Math.floor(totalSec / 60);
  return `${min < 10 ? '0' : ''}${min}:${sec < 10 ? '0' : ''}${sec}.${tenths}`;
}

export class RaceHud {
  public readonly el: HTMLDivElement;
  private minimapCanvas!: HTMLCanvasElement;
  private minimapCtx!: CanvasRenderingContext2D;
  private minimapCacheCanvas: HTMLCanvasElement;
  private minimapCacheCtx: CanvasRenderingContext2D;
  private cachedTrackId: TrackId | null = null;
  private mapMinX = 0;
  private mapScale = 1;
  private mapOx = 0;
  private mapOy = 0;
  private mapMinZ = 0;
  private startHeadingRad = 0;
  private readonly carTrackers = new Map<number, { x: number; z: number; angle: number }>();
  private readonly slotColors = new Map<number, string>();
  private readonly slotNames = new Map<number, string>();
  private readonly sortedStandings: VehicleNetState[] = [];
  private ladderEl!: HTMLDivElement;
  private readonly ladderRows: LadderRowRef[] = [];
  private lastLadderVisible = false;
  private mirrorEl!: HTMLDivElement;
  private mirrorDotsEl!: HTMLDivElement;
  private mirrorThreatEl!: SVGElement;
  private readonly mirrorDots: MirrorDotRef[] = [];
  private nextGateEl!: HTMLDivElement;
  private nextGateDistEl!: HTMLSpanElement;
  private lastMirrorThreat = false;
  private lastGateDist = -1;
  private lastGateNear = false;

  // Cached DOM refs for zero-thrash updates
  private rankNumEl!: HTMLElement;
  private rankSubEl!: HTMLElement;
  private lapNumEl!: HTMLElement;
  private lapSubEl!: HTMLElement;
  private timerEl!: HTMLElement;
  private perfEl!: HTMLElement;
  private speedEl!: HTMLElement;
  private gearEl!: HTMLElement;
  private speedArcEl!: SVGPathElement;
  private rpmArcEl!: SVGPathElement;
  private nitroPctEl!: HTMLElement;
  private nitroTrackEl!: HTMLElement;
  private nitroSegments: HTMLSpanElement[] = [];
  private speedoCardEl!: HTMLDivElement;
  private driftPillEl!: HTMLDivElement;
  private driftPillTextEl!: HTMLSpanElement;
  private pSlotEl!: HTMLElement;
  private pIconEl!: HTMLElement;
  private pLabelEl!: HTMLElement;
  private hintEl!: HTMLElement;
  private centerEl!: HTMLElement;
  private bannerEl!: HTMLDivElement;
  private autoGasBtn!: HTMLButtonElement;
  private muteBtnEl!: HTMLButtonElement;
  private perfBtnEl!: HTMLButtonElement;
  private perfPanelEl!: HTMLDivElement;
  private perfSparkEl!: HTMLCanvasElement;
  private perfSparkCtx!: CanvasRenderingContext2D;
  private perfBodyEl!: HTMLDivElement;
  private perfDiagEl!: HTMLDivElement;
  private perfCopyBtn!: HTMLButtonElement;
  private perfMonitor: PerfMonitor | null = null;
  private perfOpen = false;
  private lastPerfPanelAt = 0;

  private lastRank = -1;
  private lastTotalRacers = -1;
  private lastLap = -1;
  private lastTotalLaps = -1;
  private lastTimerText = '';
  private lastPowerUp: PowerUpType | null | undefined = undefined;
  private lastUsingPhone: boolean | null = null;
  private lastSpeed = -1;
  private lastGear = '';
  private lastSpeedDash = '';
  private lastRpmDash = '';
  private lastRedline = false;
  private lastCardRedline = false;
  private lastNitro = -1;
  private lastNitroLit = -1;
  private lastBoosting = false;
  private lastStatusKey: '' | 'boost' | 'drift' | 'draft' | 'shield' = '';
  private driftMeters = 0;
  private lastDriftHudAt = 0;
  private lastDrafting = false;
  private lastDriftMetersShown = -1;
  private lastPerfText = '';
  private isMuted = false;

  private quality: QualityPreset = 'medium';
  private currentTrackId: TrackId = 'sunset-circuit';
  private totalLaps = 3;
  private totalRacers = 1;
  private localSlot = 0;
  private isHost = false;
  private slots: LobbyState['slots'] = [];
  private lapStartMs = 0;
  private bestLapMs: number | null = null;
  private lastElapsedMs = 0;
  private eventClearTimer: number | null = null;

  constructor(private callbacks: RaceHudCallbacks) {
    this.el = document.createElement('div');
    this.el.className = 'hud-shell';
    this.minimapCacheCanvas = document.createElement('canvas');
    this.minimapCacheCanvas.width = 120;
    this.minimapCacheCanvas.height = 120;
    this.minimapCacheCtx = this.minimapCacheCanvas.getContext('2d')!;
    this.buildDom();
  }

  private buildDom(): void {
    const nitroSegMarkup = Array.from({ length: NITRO_SEGMENT_COUNT }, (_, idx) => {
      const tier = idx >= 8 ? 'high' : idx >= 4 ? 'mid' : 'low';
      return `<span class="nitro-seg tier-${tier}" data-nitro-seg="${idx}"></span>`;
    }).join('');

    this.el.innerHTML = `
      <div class="hud-top">
        <div class="hud-top-left">
          <div class="hud-left-stack">
            <div class="race-stat-card">
              <div class="stat-block">
                <span class="stat-label">Position</span>
                <span class="stat-val tabular"><span id="hud-rank-num">1</span><span class="stat-sub" id="hud-rank-sub">/1</span></span>
              </div>
              <div class="stat-divider" aria-hidden="true"></div>
              <div class="stat-block">
                <span class="stat-label">Lap</span>
                <span class="stat-val tabular"><span id="hud-lap-num">1</span><span class="stat-sub" id="hud-lap-sub">/3</span></span>
              </div>
              <div class="stat-divider" aria-hidden="true"></div>
              <div class="stat-block">
                <span class="stat-label">Time</span>
                <span class="stat-val stat-time tabular" id="hud-timer">00:00.0</span>
              </div>
            </div>
            <div class="standings-ladder" id="hud-standings-ladder" style="display:none;"></div>
          </div>
          <div class="minimap-box">
            <canvas id="hud-minimap" class="minimap-canvas" width="120" height="120"></canvas>
          </div>
        </div>

        <div class="hud-top-center">
          <div class="rear-mirror" id="hud-rear-mirror" aria-label="Rear proximity radar">
            <div class="rear-mirror-lanes" aria-hidden="true">
              <span class="mirror-lane-tick is-left"></span>
              <span class="mirror-lane-tick is-center"></span>
              <span class="mirror-lane-tick is-right"></span>
            </div>
            <div class="rear-mirror-dots" id="hud-rear-mirror-dots"></div>
            <div class="mirror-threat-slot" aria-hidden="true">${SVG_THREAT_CHEVRON}</div>
          </div>
          <div class="next-gate-pill" id="hud-next-gate">
            ${SVG_GATE_DIAMOND}
            <span class="next-gate-label">NEXT GATE</span>
            <span class="next-gate-dist tabular" id="hud-next-gate-dist">0m</span>
          </div>
        </div>

        <div class="hud-top-right interactive">
          <div class="pill tabular" id="hud-perf">60 FPS | 0 ms</div>
          <button id="hud-perf-btn" class="btn btn-sm" type="button">PERF</button>
          <button id="hud-autogas-btn" class="btn btn-sm">Auto-Gas: ON</button>
          <div class="segmented">
            ${(['low', 'medium', 'high'] as QualityPreset[])
              .map(
                (q) =>
                  `<button class="seg-btn ${this.quality === q ? 'active' : ''}" data-hud-quality="${q}">${q.toUpperCase()}</button>`
              )
              .join('')}
          </div>
          <button id="hud-mute-btn" class="btn btn-sm mute-btn" type="button" aria-label="Mute audio" aria-pressed="false" title="Toggle Audio">
            ${SVG_SOUND_ON}${SVG_SOUND_OFF}
          </button>
          <button id="hud-exit-btn" class="btn btn-sm">Lobby</button>
        </div>
      </div>

      <aside class="perf-panel interactive" id="hud-perf-panel" style="display:none;">
        <div class="perf-panel-head">
          <span class="perf-panel-title">Frame &amp; Lag Recorder</span>
          <button id="perf-copy-btn" class="btn btn-sm" type="button" style="height:26px;font-size:11px;">Copy Report</button>
        </div>
        <canvas id="perf-sparkline" class="perf-sparkline" width="240" height="48"></canvas>
        <div class="perf-grid tabular" id="perf-metrics-grid"></div>
        <div class="perf-diag" id="perf-diag-text">Recording race telemetry...</div>
      </aside>

      <div class="hud-center" id="hud-center-overlay"></div>
      <div class="event-banner" id="hud-event-banner" style="display:none;"></div>

      <div class="hud-bottom">
        <div class="control-hint" id="hud-control-hint">
          Auto-Drive ON | Steer: A/D or Arrows | Boost: Space | Drift: S/Down | Item: E
        </div>

        <div class="telemetry-cluster">
          <div class="powerup-slot" id="hud-powerup-slot">
            <div id="hud-powerup-icon">${getPowerUpSvg(null)}</div>
            <div class="powerup-name" id="hud-powerup-label">EMPTY</div>
          </div>

          <div class="speedo-stack">
            <div class="status-pill" id="hud-status-pill" aria-hidden="true">
              <span class="status-pill-dot" aria-hidden="true"></span>
              <span id="hud-status-pill-text"></span>
            </div>

            <div class="speedo-card" id="hud-speedo-card">
              <div class="speedo-gauge-wrap">
                <svg class="speedo-svg" width="184" height="118" viewBox="0 0 184 118" aria-hidden="true">
                  <defs>
                    <linearGradient id="hud-speed-grad" x1="0%" y1="100%" x2="100%" y2="0%">
                      <stop offset="0%" stop-color="#38BDF8"/>
                      <stop offset="65%" stop-color="#E5A93C"/>
                      <stop offset="100%" stop-color="#E85D6C"/>
                    </linearGradient>
                  </defs>
                  <g>${buildGaugeTicks()}</g>
                  <path class="gauge-track" d="M 34.84 111 A 66 66 0 1 1 149.16 111"/>
                  <path id="hud-speed-arc" class="gauge-speed-arc" d="M 34.84 111 A 66 66 0 1 1 149.16 111" stroke="url(#hud-speed-grad)" stroke-dasharray="${SPEED_ARC_LEN}" stroke-dashoffset="${SPEED_ARC_LEN}"/>
                  <path class="gauge-rpm-track" d="M 45.23 105 A 54 54 0 1 1 138.77 105"/>
                  <path id="hud-rpm-arc" class="gauge-rpm-arc" d="M 45.23 105 A 54 54 0 1 1 138.77 105" stroke-dasharray="${RPM_ARC_LEN}" stroke-dashoffset="${(RPM_ARC_LEN * 0.86).toFixed(2)}"/>
                </svg>
                <div class="speedo-readout">
                  <span class="gear-badge tabular" id="hud-gear">G1</span>
                  <span class="speed-num tabular" id="hud-speed">0</span>
                  <span class="speed-unit">KM/H</span>
                </div>
              </div>
              <div class="nitro-section">
                <div class="nitro-header">
                  <span class="nitro-label">NITRO</span>
                  <span class="nitro-pct tabular" id="hud-nitro-pct">60%</span>
                </div>
                <div class="nitro-segments" id="hud-nitro-segments">${nitroSegMarkup}</div>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;

    this.minimapCanvas = this.el.querySelector('#hud-minimap') as HTMLCanvasElement;
    this.minimapCtx = this.minimapCanvas.getContext('2d')!;
    this.rankNumEl = this.el.querySelector('#hud-rank-num')!;
    this.rankSubEl = this.el.querySelector('#hud-rank-sub')!;
    this.lapNumEl = this.el.querySelector('#hud-lap-num')!;
    this.lapSubEl = this.el.querySelector('#hud-lap-sub')!;
    this.timerEl = this.el.querySelector('#hud-timer')!;
    this.perfEl = this.el.querySelector('#hud-perf')!;
    this.speedEl = this.el.querySelector('#hud-speed')!;
    this.gearEl = this.el.querySelector('#hud-gear')!;
    this.speedArcEl = this.el.querySelector('#hud-speed-arc') as SVGPathElement;
    this.rpmArcEl = this.el.querySelector('#hud-rpm-arc') as SVGPathElement;
    this.nitroPctEl = this.el.querySelector('#hud-nitro-pct')!;
    this.nitroTrackEl = this.el.querySelector('#hud-nitro-segments')!;
    this.nitroSegments = Array.from(this.nitroTrackEl.querySelectorAll<HTMLSpanElement>('[data-nitro-seg]'));
    this.speedoCardEl = this.el.querySelector('#hud-speedo-card') as HTMLDivElement;
    this.driftPillEl = this.el.querySelector('#hud-status-pill') as HTMLDivElement;
    this.driftPillTextEl = this.el.querySelector('#hud-status-pill-text') as HTMLSpanElement;
    this.pSlotEl = this.el.querySelector('#hud-powerup-slot')!;
    this.pIconEl = this.el.querySelector('#hud-powerup-icon')!;
    this.pLabelEl = this.el.querySelector('#hud-powerup-label')!;
    this.hintEl = this.el.querySelector('#hud-control-hint')!;
    this.centerEl = this.el.querySelector('#hud-center-overlay')!;
    this.bannerEl = this.el.querySelector('#hud-event-banner') as HTMLDivElement;
    this.autoGasBtn = this.el.querySelector('#hud-autogas-btn') as HTMLButtonElement;
    this.muteBtnEl = this.el.querySelector('#hud-mute-btn') as HTMLButtonElement;
    this.perfBtnEl = this.el.querySelector('#hud-perf-btn') as HTMLButtonElement;
    this.perfPanelEl = this.el.querySelector('#hud-perf-panel') as HTMLDivElement;
    this.perfSparkEl = this.el.querySelector('#perf-sparkline') as HTMLCanvasElement;
    this.perfSparkCtx = this.perfSparkEl.getContext('2d')!;
    this.perfBodyEl = this.el.querySelector('#perf-metrics-grid') as HTMLDivElement;
    this.perfDiagEl = this.el.querySelector('#perf-diag-text') as HTMLDivElement;
    this.perfCopyBtn = this.el.querySelector('#perf-copy-btn') as HTMLButtonElement;
    this.ladderEl = this.el.querySelector('#hud-standings-ladder') as HTMLDivElement;
    this.mirrorEl = this.el.querySelector('#hud-rear-mirror') as HTMLDivElement;
    this.mirrorDotsEl = this.el.querySelector('#hud-rear-mirror-dots') as HTMLDivElement;
    this.mirrorThreatEl = this.el.querySelector('#hud-mirror-threat') as SVGElement;
    this.nextGateEl = this.el.querySelector('#hud-next-gate') as HTMLDivElement;
    this.nextGateDistEl = this.el.querySelector('#hud-next-gate-dist') as HTMLSpanElement;

    for (let i = 0; i < MIRROR_MAX_DOTS; i++) {
      const dotEl = document.createElement('span');
      dotEl.className = 'mirror-dot';
      dotEl.style.display = 'none';
      this.mirrorDotsEl.appendChild(dotEl);
      this.mirrorDots.push({
        el: dotEl,
        lastVisible: false,
        lastX: -1,
        lastY: -1,
        lastScaleIdx: -1,
        lastColor: '',
        lastClose: false,
        lastFar: false
      });
    }

    for (let i = 0; i < LADDER_MAX_ROWS; i++) {
      const rowEl = document.createElement('div');
      rowEl.className = 'ladder-row';
      rowEl.style.display = 'none';

      const rankEl = document.createElement('span');
      rankEl.className = 'ladder-rank tabular';

      const pipEl = document.createElement('span');
      pipEl.className = 'ladder-pip';

      const nameEl = document.createElement('span');
      nameEl.className = 'ladder-name';

      const gapEl = document.createElement('span');
      gapEl.className = 'ladder-gap tabular';

      rowEl.appendChild(rankEl);
      rowEl.appendChild(pipEl);
      rowEl.appendChild(nameEl);
      rowEl.appendChild(gapEl);
      this.ladderEl.appendChild(rowEl);

      this.ladderRows.push({
        rowEl,
        rankEl,
        pipEl,
        nameEl,
        gapEl,
        lastVisible: false,
        lastRankText: '',
        lastColor: '',
        lastName: '',
        lastGapText: '',
        lastIsSelf: false
      });
    }

    this.perfBtnEl.onclick = () => {
      this.perfOpen = !this.perfOpen;
      this.perfPanelEl.style.display = this.perfOpen ? 'flex' : 'none';
      this.perfBtnEl.classList.toggle('active-perf', this.perfOpen);
      if (this.perfOpen) this.renderPerfPanel();
    };

    this.perfCopyBtn.onclick = () => {
      if (!this.perfMonitor) return;
      void navigator.clipboard?.writeText(this.perfMonitor.formatTextReport());
      this.perfCopyBtn.textContent = 'Copied!';
      window.setTimeout(() => {
        this.perfCopyBtn.textContent = 'Copy Report';
      }, 1500);
    };

    this.autoGasBtn.onclick = () => {
      const on = this.callbacks.onToggleAutoGas();
      this.autoGasBtn.textContent = `Auto-Gas: ${on ? 'ON' : 'OFF'}`;
      this.lastUsingPhone = null;
    };

    this.muteBtnEl.onclick = () => {
      const muted = this.callbacks.onToggleMute ? this.callbacks.onToggleMute() : !this.isMuted;
      this.setMuted(muted);
    };

    this.el.querySelectorAll<HTMLButtonElement>('[data-hud-quality]').forEach((btn) => {
      btn.onclick = () => {
        const q = btn.dataset.hudQuality as QualityPreset;
        this.setQuality(q);
        this.callbacks.onQualityChange(q);
      };
    });

    const exitBtn = this.el.querySelector<HTMLButtonElement>('#hud-exit-btn');
    if (exitBtn) exitBtn.onclick = () => this.callbacks.onReturnToLobby();

    this.syncNitroSegments(60);
  }

  setPerfMonitor(perf: PerfMonitor): void {
    this.perfMonitor = perf;
  }

  setQuality(q: QualityPreset): void {
    this.quality = q;
    this.el.querySelectorAll<HTMLButtonElement>('[data-hud-quality]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.hudQuality === q);
    });
  }

  setMuted(muted: boolean): void {
    if (muted === this.isMuted && this.muteBtnEl.classList.contains('muted') === muted) return;
    this.isMuted = muted;
    this.muteBtnEl.classList.toggle('muted', muted);
    this.muteBtnEl.setAttribute('aria-pressed', String(muted));
    this.muteBtnEl.setAttribute('aria-label', muted ? 'Unmute audio' : 'Mute audio');
  }

  configureLobby(lobby: LobbyState, localSlot: number): void {
    this.currentTrackId = lobby.trackId;
    this.totalLaps = lobby.totalLaps;
    this.totalRacers = lobby.slots.length;
    this.slots = lobby.slots;
    this.localSlot = localSlot;
    this.lapStartMs = 0;
    this.bestLapMs = null;
    this.lastElapsedMs = 0;
    this.isHost = lobby.slots.find((s) => s.slot === localSlot)?.isHost ?? false;
    this.slotColors.clear();
    this.slotNames.clear();
    for (const s of lobby.slots) {
      this.slotColors.set(s.slot, s.color);
      this.slotNames.set(s.slot, s.name);
    }
    this.carTrackers.clear();
    this.lastGateDist = -1;
    this.lastGateNear = false;
    this.nextGateEl.classList.remove('is-near');
    this.nextGateDistEl.textContent = '0m';
    this.lastMirrorThreat = false;
    this.mirrorEl.classList.remove('has-threat');
    this.mirrorThreatEl.classList.remove('threat-alert');
    this.mirrorThreatEl.setAttribute('aria-hidden', 'true');
    this.driftMeters = 0;
    this.lastDriftHudAt = 0;
    this.lastDrafting = false;
    this.lastDriftMetersShown = -1;
    this.lastStatusKey = '';
    this.driftPillEl.className = 'status-pill';
    this.driftPillEl.setAttribute('aria-hidden', 'true');
    for (let i = 0; i < this.mirrorDots.length; i++) {
      const dot = this.mirrorDots[i];
      if (dot.lastVisible) {
        dot.lastVisible = false;
        dot.el.style.display = 'none';
      }
    }
    this.clearCenterOverlay();
  }

  setCountdown(seconds: number): void {
    if (seconds === 3) {
      this.lapStartMs = 0;
      this.bestLapMs = null;
      this.lastElapsedMs = 0;
    }
    if (seconds > 0) {
      this.centerEl.innerHTML = `<div class="countdown-text tabular">${seconds}</div>`;
    } else {
      this.centerEl.innerHTML = `<div class="countdown-text">GO!</div>`;
      window.setTimeout(() => {
        if (this.centerEl.textContent === 'GO!') this.centerEl.innerHTML = '';
      }, 850);
    }
  }

  clearCenterOverlay(): void {
    this.centerEl.innerHTML = '';
  }

  showEvent(ev: RaceEvent, localSlot: number): void {
    let text = '';
    let isBestLap = false;
    if (ev.slot === localSlot) {
      if (ev.type === 'powerup_pickup' && ev.powerUp) text = `Picked Up ${ev.powerUp.toUpperCase()}`;
      else if (ev.type === 'lap') {
        const lapMs = Math.max(0, this.lastElapsedMs - this.lapStartMs);
        this.lapStartMs = this.lastElapsedMs;
        const prevBest = this.bestLapMs;
        const lapTimeStr = formatLapTime(lapMs);
        if (prevBest === null || lapMs < prevBest) {
          this.bestLapMs = lapMs;
          isBestLap = true;
          const deltaStr = prevBest !== null ? ` (-${((prevBest - lapMs) / 1000).toFixed(1)}s)` : '';
          text = `LAP ${ev.lap}/${this.totalLaps} // ${lapTimeStr}${deltaStr} BEST LAP`;
        } else {
          const deltaStr = `(+${((lapMs - prevBest) / 1000).toFixed(1)}s)`;
          text = `LAP ${ev.lap}/${this.totalLaps} // ${lapTimeStr} ${deltaStr}`;
        }
      } else if (ev.type === 'emp_hit') text = 'EMP Stun!';
      else if (ev.type === 'shield_block') text = 'Shield Blocked Impact';
      else if (ev.type === 'ramp_launch') text = 'Airborne!';
    } else if (ev.type === 'shockwave') {
      text = 'Shockwave Pulse';
    }
    if (!text) return;

    this.bannerEl.classList.toggle('is-best', isBestLap);
    this.bannerEl.textContent = text;
    this.bannerEl.style.display = 'block';
    if (this.eventClearTimer) window.clearTimeout(this.eventClearTimer);
    this.eventClearTimer = window.setTimeout(() => {
      this.bannerEl.style.display = 'none';
      this.bannerEl.classList.remove('is-best');
    }, 1700);
  }

  showFinished(standings: VehicleNetState[], perfReport?: PerfReport): void {
    const myCar = standings.find((c) => c.slot === this.localSlot);
    const isNewRecord =
      myCar && myCar.finishTimeMs !== null
        ? saveTrackRecordMs(this.currentTrackId, myCar.finishTimeMs)
        : false;
    const trackPbMs = getTrackRecordMs(this.currentTrackId);
    const recordsHtml =
      trackPbMs !== null || this.bestLapMs !== null
        ? `
          <div class="podium-records-bar tabular">
            ${isNewRecord ? '<span class="record-badge">NEW TRACK RECORD</span>' : ''}
            <span>BEST LAP: <strong>${this.bestLapMs !== null ? formatLapTime(this.bestLapMs) : '--'}</strong></span>
            <span>TRACK PB: <strong>${trackPbMs !== null ? formatLapTime(trackPbMs) : '--'}</strong></span>
          </div>
        `
        : '';

    const rows = standings
      .map((car, i) => {
        const slot = this.slots.find((s) => s.slot === car.slot);
        const timeText =
          car.finishTimeMs !== null ? `${(car.finishTimeMs / 1000).toFixed(2)}s` : 'Racing';
        const podiumClass =
          i === 0 ? ' podium-card is-p1' : i === 1 ? ' podium-card is-p2' : i === 2 ? ' podium-card is-p3' : '';
        const iconHtml =
          i === 0
            ? `<span class="podium-emblem is-p1">${SVG_PODIUM_TROPHY}</span>`
            : i === 1
              ? `<span class="podium-emblem is-p2">${SVG_PODIUM_MEDAL}</span>`
              : i === 2
                ? `<span class="podium-emblem is-p3">${SVG_PODIUM_MEDAL}</span>`
                : '';
        const rankLabel = i < 3 ? `P${i + 1}` : `#${i + 1}`;
        const youBadge = car.slot === this.localSlot ? '<span class="badge you-badge">YOU</span>' : '';
        return `
          <div class="standing-row${podiumClass}">
            <div class="standing-left">
              ${iconHtml}
              <span class="standing-rank display-font tabular">${rankLabel}</span>
              <span class="swatch" style="background:${slot?.color ?? '#E5A93C'};height:18px;"></span>
              <span class="standing-name">${slot?.name ?? `Player ${car.slot + 1}`}</span>
              ${youBadge}
            </div>
            <span class="standing-time tabular">${timeText}</span>
          </div>
        `;
      })
      .join('');

    const perfHtml = perfReport
      ? `
        <div class="podium-perf-box">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
            <span class="stat-label" style="color:var(--amber);">Race Frame &amp; Lag Record</span>
            <button id="podium-copy-perf" class="btn btn-sm" type="button" style="height:26px;font-size:11px;">Copy Lag Report</button>
          </div>
          <div class="perf-grid tabular">
            <div><span>Avg / 1% Low</span><strong>${perfReport.avgFps} / ${perfReport.onePercentLowFps} FPS</strong></div>
            <div><span>Frame / GPU Wait</span><strong>${perfReport.avgFrameMs} / ${perfReport.avgGpuWaitMs} ms</strong></div>
            <div><span>Slow (&gt;33ms)</span><strong>${perfReport.framesOver33ms} / ${perfReport.totalFrames}</strong></div>
            <div><span>Max Net Gap</span><strong>${perfReport.maxNetGapMs} ms</strong></div>
          </div>
          <div class="perf-diag">${perfReport.diagnosis[0] ?? ''}</div>
        </div>
      `
      : '';

    this.centerEl.innerHTML = `
      <div class="podium-modal">
        <div class="panel-header">
          <div style="display:flex;align-items:center;gap:10px;">
            <span class="podium-header-icon">${SVG_PODIUM_TROPHY}</span>
            <h2 class="panel-title">Race Complete</h2>
          </div>
          <span class="badge host">${this.totalLaps} Laps</span>
        </div>
        <div class="standings-list">${rows}</div>
        ${recordsHtml}
        ${perfHtml}
        <div style="display:flex;justify-content:flex-end;gap:10px;">
          <button id="podium-lobby-btn" class="btn">${this.isHost ? 'Back to Lobby' : 'Leave View'}</button>
          ${this.isHost ? '<button id="podium-again-btn" class="btn btn-primary" style="height:40px;font-size:17px;">Race Again</button>' : ''}
        </div>
      </div>
    `;

    const copyPerfBtn = this.centerEl.querySelector<HTMLButtonElement>('#podium-copy-perf');
    if (copyPerfBtn && this.perfMonitor) {
      copyPerfBtn.onclick = () => {
        void navigator.clipboard?.writeText(this.perfMonitor!.formatTextReport());
        copyPerfBtn.textContent = 'Copied!';
      };
    }

    const lobbyBtn = this.centerEl.querySelector<HTMLButtonElement>('#podium-lobby-btn');
    if (lobbyBtn) lobbyBtn.onclick = () => this.callbacks.onReturnToLobby();

    const againBtn = this.centerEl.querySelector<HTMLButtonElement>('#podium-again-btn');
    if (againBtn) againBtn.onclick = () => this.callbacks.onRaceAgain();
  }

  updateTelemetry(
    car: VehicleNetState,
    usingPhone: boolean,
    fps: number,
    pingMs: number,
    track: TrackGeometryData,
    allCars: VehicleNetState[],
    elapsedMs = 0
  ): void {
    this.lastElapsedMs = elapsedMs;
    if (car.rank !== this.lastRank) {
      this.lastRank = car.rank;
      this.rankNumEl.textContent = String(car.rank);
    }
    if (this.totalRacers !== this.lastTotalRacers) {
      this.lastTotalRacers = this.totalRacers;
      this.rankSubEl.textContent = `/${this.totalRacers}`;
    }

    const displayLap = Math.min(car.lap, this.totalLaps);
    if (displayLap !== this.lastLap) {
      this.lastLap = displayLap;
      this.lapNumEl.textContent = String(displayLap);
    }
    if (this.totalLaps !== this.lastTotalLaps) {
      this.lastTotalLaps = this.totalLaps;
      this.lapSubEl.textContent = `/${this.totalLaps}`;
    }

    const timerText = formatRaceTime(elapsedMs);
    if (timerText !== this.lastTimerText) {
      this.lastTimerText = timerText;
      this.timerEl.textContent = timerText;
    }

    const latest = this.perfMonitor?.getLatestMetrics();
    const perfText = latest
      ? `${fps} FPS | ${latest.frameMs.toFixed(0)} ms | ${pingMs} ms`
      : `${fps} FPS | ${pingMs} ms`;
    if (perfText !== this.lastPerfText) {
      this.lastPerfText = perfText;
      this.perfEl.textContent = perfText;
      this.perfEl.className = `pill tabular ${fps >= 50 ? 'perf-good' : fps >= 30 ? 'perf-warn' : 'perf-bad'}`;
    }

    const now = performance.now();
    if (this.perfOpen && this.perfMonitor) {
      if (now - this.lastPerfPanelAt >= 160) {
        this.lastPerfPanelAt = now;
        this.renderPerfPanel();
      }
    }

    const kmh = Math.round(car.speed * 3.6);
    if (kmh !== this.lastSpeed) {
      this.lastSpeed = kmh;
      this.speedEl.textContent = String(kmh);
      this.updateSpeedGauge(kmh);
    }

    const nitroPct = Math.round(Math.max(0, Math.min(100, car.nitro)));
    if (nitroPct !== this.lastNitro) {
      this.lastNitro = nitroPct;
      this.nitroPctEl.textContent = `${nitroPct}%`;
      this.syncNitroSegments(nitroPct);
    }

    const isBoosting = car.boosting || car.boostPadTimer > 0;
    if (isBoosting !== this.lastBoosting) {
      this.lastBoosting = isBoosting;
      this.nitroTrackEl.classList.toggle('boosting', isBoosting);
      this.speedoCardEl.classList.toggle('boosting', isBoosting);
    }

    const isDrafting = Boolean(car.drafting);
    if (isDrafting !== this.lastDrafting) {
      this.lastDrafting = isDrafting;
    }
    if (car.drifting) {
      this.driftMeters = Math.min(9999, this.driftMeters + Math.max(0, car.speed) * 0.066);
    } else {
      this.driftMeters = 0;
      this.lastDriftMetersShown = -1;
    }

    const statusKey: '' | 'boost' | 'drift' | 'draft' | 'shield' = isBoosting
      ? 'boost'
      : car.drifting
        ? 'drift'
        : isDrafting
          ? 'draft'
          : car.shieldTimer > 0
            ? 'shield'
            : '';

    const roundedDrift = Math.round(this.driftMeters);
    const driftTextNeedsUpdate =
      statusKey === 'drift' &&
      roundedDrift !== this.lastDriftMetersShown &&
      now - this.lastDriftHudAt >= 80;

    if (statusKey !== this.lastStatusKey || driftTextNeedsUpdate) {
      const keyChanged = statusKey !== this.lastStatusKey;
      this.lastStatusKey = statusKey;
      if (statusKey === '') {
        if (keyChanged) {
          this.driftPillEl.className = 'status-pill';
          this.driftPillEl.setAttribute('aria-hidden', 'true');
        }
      } else {
        if (statusKey === 'boost') {
          this.driftPillTextEl.textContent = 'NITRO SURGE';
        } else if (statusKey === 'drift') {
          this.lastDriftMetersShown = roundedDrift;
          this.lastDriftHudAt = now;
          this.driftPillTextEl.textContent = `DRIFT ${roundedDrift}m +NITRO`;
        } else if (statusKey === 'draft') {
          this.driftPillTextEl.textContent = 'SLIPSTREAM +NITRO';
        } else {
          this.driftPillTextEl.textContent = 'SHIELD ACTIVE';
        }
        if (keyChanged) {
          this.driftPillEl.className = `status-pill visible is-${statusKey}`;
          this.driftPillEl.setAttribute('aria-hidden', 'false');
        }
      }
    }

    if (car.heldPowerUp !== this.lastPowerUp) {
      this.lastPowerUp = car.heldPowerUp;
      this.pSlotEl.classList.toggle('active', car.heldPowerUp !== null);
      this.pIconEl.innerHTML = getPowerUpSvg(car.heldPowerUp);
      this.pLabelEl.textContent = car.heldPowerUp ? car.heldPowerUp.toUpperCase() : 'EMPTY';
    }

    if (usingPhone !== this.lastUsingPhone) {
      this.lastUsingPhone = usingPhone;
      this.hintEl.textContent = usingPhone
        ? 'Smartphone Controller Active (Touch Left/Right Steer, Swipe Up Nitro, Swipe Down Drift)'
        : 'Auto-Drive ON | Steer: A/D or Arrows | Nitro: Space | Drift: S/Down | Item: E';
    }

    this.updateStandingsLadder(car, allCars);
    this.updateRearMirror(car, track, allCars);
    this.updateNextGate(car, track);
    this.drawMinimap(track, allCars, car.slot);
  }

  private updateRearMirror(
    car: VehicleNetState,
    track: TrackGeometryData,
    allCars: VehicleNetState[]
  ): void {
    const trackLen = track.length;
    let dotIdx = 0;
    let closestBehind = Infinity;

    if (trackLen > 0 && allCars.length > 1 && Number.isFinite(car.s)) {
      const samples = track.samples;
      const samplesLen = samples.length;
      const halfTrack = Math.max(track.width * 0.55, 8);
      let pLat = 0;
      if (samplesLen > 0) {
        const pIdx = ((car.trackIndex % samplesLen) + samplesLen) % samplesLen;
        const pSp = samples[pIdx];
        const pMag = Math.hypot(pSp.tx, pSp.tz) || 1;
        pLat = (car.x - pSp.x) * (-pSp.tz / pMag) + (car.z - pSp.z) * (pSp.tx / pMag);
      }

      const mirrorCenter = MIRROR_WIDTH_PX * 0.5;
      const mirrorHalfSpan = mirrorCenter - 18;

      for (let i = 0; i < allCars.length; i++) {
        const rival = allCars[i];
        if (rival.slot === car.slot || !Number.isFinite(rival.s)) continue;

        const behindDist = (((car.s - rival.s) % trackLen) + trackLen) % trackLen;
        if (behindDist <= 0 || behindDist > MIRROR_RANGE_M) continue;

        if (behindDist < closestBehind) closestBehind = behindDist;
        if (dotIdx >= MIRROR_MAX_DOTS) continue;

        let relU = 0;
        if (samplesLen > 0) {
          const rIdx = ((rival.trackIndex % samplesLen) + samplesLen) % samplesLen;
          const rSp = samples[rIdx];
          const rMag = Math.hypot(rSp.tx, rSp.tz) || 1;
          const rLat = (rival.x - rSp.x) * (-rSp.tz / rMag) + (rival.z - rSp.z) * (rSp.tx / rMag);
          relU = Math.max(-1, Math.min(1, (rLat - pLat) / halfTrack));
        }

        const prox = 1 - behindDist / MIRROR_RANGE_M;
        const xPx = Math.round(mirrorCenter + relU * mirrorHalfSpan);
        const yPx = Math.round(8 + prox * 14);
        const isClose = behindDist <= MIRROR_THREAT_M;
        const isFar = behindDist > 55;
        const scaleIdx = isClose ? 2 : isFar ? 0 : 1;

        const dot = this.mirrorDots[dotIdx];
        if (!dot.lastVisible) {
          dot.lastVisible = true;
          dot.el.style.display = 'block';
        }
        if (xPx !== dot.lastX || yPx !== dot.lastY || scaleIdx !== dot.lastScaleIdx) {
          dot.lastX = xPx;
          dot.lastY = yPx;
          dot.lastScaleIdx = scaleIdx;
          const scaleVal = scaleIdx === 2 ? 1.2 : scaleIdx === 0 ? 0.8 : 1;
          dot.el.style.transform = `translate3d(${xPx}px,${yPx}px,0) scale(${scaleVal})`;
        }

        const color = this.slotColors.get(rival.slot) ?? '#E5A93C';
        if (color !== dot.lastColor) {
          dot.lastColor = color;
          dot.el.style.backgroundColor = color;
        }
        if (isClose !== dot.lastClose) {
          dot.lastClose = isClose;
          dot.el.classList.toggle('is-close', isClose);
        }
        if (isFar !== dot.lastFar) {
          dot.lastFar = isFar;
          dot.el.classList.toggle('is-far', isFar);
        }

        dotIdx++;
      }
    }

    for (let i = dotIdx; i < MIRROR_MAX_DOTS; i++) {
      const dot = this.mirrorDots[i];
      if (dot.lastVisible) {
        dot.lastVisible = false;
        dot.el.style.display = 'none';
      }
    }

    const hasThreat = closestBehind <= MIRROR_THREAT_M;
    if (hasThreat !== this.lastMirrorThreat) {
      this.lastMirrorThreat = hasThreat;
      this.mirrorEl.classList.toggle('has-threat', hasThreat);
      this.mirrorThreatEl.classList.toggle('threat-alert', hasThreat);
      this.mirrorThreatEl.setAttribute('aria-hidden', hasThreat ? 'false' : 'true');
    }
  }

  private updateNextGate(car: VehicleNetState, track: TrackGeometryData): void {
    let gateDist = 0;
    if (track.length > 0 && Number.isFinite(car.s)) {
      const gateCount = track.checkpoints > 0 ? track.checkpoints : 6;
      const sectorLen = track.length / gateCount;
      const sWrapped = ((car.s % track.length) + track.length) % track.length;
      const rem = sWrapped % sectorLen;
      gateDist = Math.max(0, Math.round(sectorLen - rem));
    }

    if (gateDist !== this.lastGateDist) {
      this.lastGateDist = gateDist;
      this.nextGateDistEl.textContent = `${gateDist}m`;
      const isNear = gateDist > 0 && gateDist <= 45;
      if (isNear !== this.lastGateNear) {
        this.lastGateNear = isNear;
        this.nextGateEl.classList.toggle('is-near', isNear);
      }
    }
  }

  private updateStandingsLadder(localCar: VehicleNetState, allCars: VehicleNetState[]): void {
    const count = allCars.length;
    if (count === 0) {
      if (this.lastLadderVisible) {
        this.lastLadderVisible = false;
        this.ladderEl.style.display = 'none';
      }
      return;
    }

    if (!this.lastLadderVisible) {
      this.lastLadderVisible = true;
      this.ladderEl.style.display = 'flex';
    }

    this.sortedStandings.length = 0;
    for (let i = 0; i < count; i++) {
      this.sortedStandings.push(allCars[i]);
    }
    this.sortedStandings.sort(compareCarsByRank);

    const visibleCount = count < LADDER_MAX_ROWS ? count : LADDER_MAX_ROWS;
    for (let i = 0; i < LADDER_MAX_ROWS; i++) {
      const row = this.ladderRows[i];
      if (i >= visibleCount) {
        if (row.lastVisible) {
          row.lastVisible = false;
          row.rowEl.style.display = 'none';
        }
        continue;
      }

      if (!row.lastVisible) {
        row.lastVisible = true;
        row.rowEl.style.display = 'flex';
      }

      const v = this.sortedStandings[i];
      const isSelf = v.slot === localCar.slot;
      const rankText = String(v.rank > 0 ? v.rank : i + 1);
      const color = this.slotColors.get(v.slot) ?? '#A6ABB8';
      const name = this.slotNames.get(v.slot) ?? `Player ${v.slot + 1}`;

      let gapText: string;
      if (isSelf) {
        gapText = 'YOU';
      } else {
        const rawDelta = v.raceProgress - localCar.raceProgress;
        const deltaMeters = Number.isFinite(rawDelta) ? Math.round(rawDelta) : 0;
        gapText = deltaMeters > 0 ? `+${deltaMeters}m` : `${deltaMeters}m`;
      }

      if (isSelf !== row.lastIsSelf) {
        row.lastIsSelf = isSelf;
        row.rowEl.classList.toggle('is-self', isSelf);
      }
      if (rankText !== row.lastRankText) {
        row.lastRankText = rankText;
        row.rankEl.textContent = rankText;
      }
      if (color !== row.lastColor) {
        row.lastColor = color;
        row.pipEl.style.backgroundColor = color;
      }
      if (name !== row.lastName) {
        row.lastName = name;
        row.nameEl.textContent = name;
      }
      if (gapText !== row.lastGapText) {
        row.lastGapText = gapText;
        row.gapEl.textContent = gapText;
      }
    }
  }

  private updateSpeedGauge(kmh: number): void {
    const speedFrac = Math.max(0, Math.min(1, kmh / MAX_GAUGE_KMH));
    const speedDash = (SPEED_ARC_LEN * (1 - speedFrac)).toFixed(2);
    if (speedDash !== this.lastSpeedDash) {
      this.lastSpeedDash = speedDash;
      this.speedArcEl.style.strokeDashoffset = speedDash;
    }

    let gearIdx = 0;
    for (let i = 0; i < GEAR_BANDS.length; i++) {
      if (kmh >= GEAR_BANDS[i][0]) gearIdx = i;
    }
    const gearLabel = `G${gearIdx + 1}`;
    if (gearLabel !== this.lastGear) {
      this.lastGear = gearLabel;
      this.gearEl.textContent = gearLabel;
    }

    const [bandMin, bandMax] = GEAR_BANDS[gearIdx];
    const rpmFrac =
      kmh <= 1
        ? 0.14
        : 0.24 + 0.76 * Math.max(0, Math.min(1, (kmh - bandMin) / Math.max(1, bandMax - bandMin)));
    const rpmDash = (RPM_ARC_LEN * (1 - rpmFrac)).toFixed(2);
    if (rpmDash !== this.lastRpmDash) {
      this.lastRpmDash = rpmDash;
      this.rpmArcEl.style.strokeDashoffset = rpmDash;
    }

    const isRedline = rpmFrac >= 0.86;
    if (isRedline !== this.lastRedline) {
      this.lastRedline = isRedline;
      this.rpmArcEl.classList.toggle('redline', isRedline);
      this.gearEl.classList.toggle('redline', isRedline);
    }

    const isCardRedline = kmh >= 265 || isRedline;
    if (isCardRedline !== this.lastCardRedline) {
      this.lastCardRedline = isCardRedline;
      this.speedoCardEl.classList.toggle('redline', isCardRedline);
      this.speedEl.classList.toggle('redline', isCardRedline);
    }
  }

  private syncNitroSegments(nitroPct: number): void {
    const litCount =
      nitroPct <= 0 ? 0 : Math.min(NITRO_SEGMENT_COUNT, Math.max(1, Math.round(nitroPct / 10)));
    if (litCount === this.lastNitroLit) return;
    this.lastNitroLit = litCount;
    for (let i = 0; i < this.nitroSegments.length; i++) {
      this.nitroSegments[i].classList.toggle('active', i < litCount);
    }
  }

  private cacheTrackMinimap(track: TrackGeometryData): void {
    this.cachedTrackId = track.id;
    const w = this.minimapCacheCanvas.width;
    const h = this.minimapCacheCanvas.height;
    const ctx = this.minimapCacheCtx;
    ctx.clearRect(0, 0, w, h);
    if (track.samples.length === 0) return;

    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const sp of track.samples) {
      if (sp.x < minX) minX = sp.x;
      if (sp.x > maxX) maxX = sp.x;
      if (sp.z < minZ) minZ = sp.z;
      if (sp.z > maxZ) maxZ = sp.z;
    }

    const pad = 12;
    const span = Math.max(maxX - minX, maxZ - minZ, 1);
    this.mapScale = (w - pad * 2) / span;
    this.mapMinX = minX;
    this.mapMinZ = minZ;
    this.mapOx = (w - (maxX - minX) * this.mapScale) * 0.5;
    this.mapOy = (h - (maxZ - minZ) * this.mapScale) * 0.5;

    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.beginPath();
    for (let i = 0; i < track.samples.length; i++) {
      const sp = track.samples[i];
      const px = this.mapOx + (sp.x - this.mapMinX) * this.mapScale;
      const py = this.mapOy + (sp.z - this.mapMinZ) * this.mapScale;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();

    // Sharper double-outline road ribbon: dark casing -> shoulder -> groove -> bright core
    ctx.strokeStyle = 'rgba(7, 9, 14, 0.96)';
    ctx.lineWidth = 8.5;
    ctx.stroke();

    ctx.strokeStyle = 'rgba(166, 171, 184, 0.42)';
    ctx.lineWidth = 5.8;
    ctx.stroke();

    ctx.strokeStyle = 'rgba(18, 22, 30, 0.92)';
    ctx.lineWidth = 4.2;
    ctx.stroke();

    ctx.strokeStyle = 'rgba(232, 233, 244, 0.78)';
    ctx.lineWidth = 2.3;
    ctx.stroke();

    // Accent finish-line perpendicular tick at sample 0
    if (track.samples.length >= 2) {
      const s0 = track.samples[0];
      const s1 = track.samples[1];
      const sPrev = track.samples[track.samples.length - 1];
      const p0x = this.mapOx + (s0.x - this.mapMinX) * this.mapScale;
      const p0y = this.mapOy + (s0.z - this.mapMinZ) * this.mapScale;
      const p1x = this.mapOx + (s1.x - this.mapMinX) * this.mapScale;
      const p1y = this.mapOy + (s1.z - this.mapMinZ) * this.mapScale;
      const pPrevX = this.mapOx + (sPrev.x - this.mapMinX) * this.mapScale;
      const pPrevY = this.mapOy + (sPrev.z - this.mapMinZ) * this.mapScale;

      let tx = p1x - pPrevX;
      let ty = p1y - pPrevY;
      let len = Math.hypot(tx, ty);
      if (len < 1e-4) {
        tx = p1x - p0x;
        ty = p1y - p0y;
        len = Math.hypot(tx, ty) || 1;
      }
      const ux = tx / len;
      const uy = ty / len;
      const nx = -uy;
      const ny = ux;
      this.startHeadingRad = Math.atan2(uy, ux);

      const tickHalf = 5.5;
      ctx.beginPath();
      ctx.moveTo(p0x - nx * tickHalf, p0y - ny * tickHalf);
      ctx.lineTo(p0x + nx * tickHalf, p0y + ny * tickHalf);
      ctx.strokeStyle = 'rgba(7, 9, 14, 0.96)';
      ctx.lineWidth = 4.2;
      ctx.stroke();

      ctx.strokeStyle = '#E5A93C';
      ctx.lineWidth = 2.2;
      ctx.stroke();
    }
  }

  private drawMinimap(track: TrackGeometryData, cars: VehicleNetState[], localSlot: number): void {
    if (this.cachedTrackId !== track.id) {
      this.cacheTrackMinimap(track);
    }

    const ctx = this.minimapCtx;
    ctx.clearRect(0, 0, this.minimapCanvas.width, this.minimapCanvas.height);
    ctx.drawImage(this.minimapCacheCanvas, 0, 0);

    let localCar: VehicleNetState | null = null;
    let localAngle = this.startHeadingRad;

    for (let i = 0; i < cars.length; i++) {
      const c = cars[i];
      let tracker = this.carTrackers.get(c.slot);
      if (!tracker) {
        tracker = { x: c.x, z: c.z, angle: this.startHeadingRad };
        this.carTrackers.set(c.slot, tracker);
      } else {
        const dx = c.x - tracker.x;
        const dz = c.z - tracker.z;
        if (dx * dx + dz * dz > 0.09) {
          tracker.angle = Math.atan2(dz, dx);
          tracker.x = c.x;
          tracker.z = c.z;
        }
      }

      if (c.slot === localSlot) {
        localCar = c;
        localAngle = tracker.angle;
        continue;
      }

      const px = this.mapOx + (c.x - this.mapMinX) * this.mapScale;
      const py = this.mapOy + (c.z - this.mapMinZ) * this.mapScale;
      const color = this.slotColors.get(c.slot) ?? '#A6ABB8';

      ctx.beginPath();
      ctx.arc(px, py, 3.8, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(7, 9, 14, 0.92)';
      ctx.fill();

      ctx.beginPath();
      ctx.arc(px, py, 2.6, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
    }

    if (localCar) {
      const px = this.mapOx + (localCar.x - this.mapMinX) * this.mapScale;
      const py = this.mapOy + (localCar.z - this.mapMinZ) * this.mapScale;
      const localColor = this.slotColors.get(localCar.slot) ?? '#E5A93C';

      // Crisp outer ring over other dots
      ctx.beginPath();
      ctx.arc(px, py, 6.8, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(7, 9, 14, 0.92)';
      ctx.lineWidth = 3;
      ctx.stroke();

      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = 1.6;
      ctx.stroke();

      // Directional chevron/triangle
      ctx.save();
      ctx.translate(px, py);
      ctx.rotate(localAngle);
      ctx.beginPath();
      ctx.moveTo(5.4, 0);
      ctx.lineTo(-3.4, 3.4);
      ctx.lineTo(-1.8, 0);
      ctx.lineTo(-3.4, -3.4);
      ctx.closePath();
      ctx.lineJoin = 'round';
      ctx.strokeStyle = 'rgba(7, 9, 14, 0.96)';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.fillStyle = localColor;
      ctx.fill();
      ctx.restore();
    }
  }

  private renderPerfPanel(): void {
    if (!this.perfMonitor) return;
    const report = this.perfMonitor.getReport();
    const latest = this.perfMonitor.getLatestMetrics();

    // Draw 120-frame sparkline
    const ctx = this.perfSparkCtx;
    const w = this.perfSparkEl.width;
    const h = this.perfSparkEl.height;
    ctx.clearRect(0, 0, w, h);

    // 16.7ms (60FPS) and 33.3ms (30FPS) reference lines
    const y60 = h - Math.min(h - 2, (16.7 / 60) * h);
    const y30 = h - Math.min(h - 2, (33.3 / 60) * h);
    ctx.strokeStyle = 'rgba(52, 211, 153, 0.28)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, y60);
    ctx.lineTo(w, y60);
    ctx.stroke();

    ctx.strokeStyle = 'rgba(232, 93, 108, 0.35)';
    ctx.beginPath();
    ctx.moveTo(0, y30);
    ctx.lineTo(w, y30);
    ctx.stroke();

    const buf = this.perfMonitor.sparklineFrames;
    const count = this.perfMonitor.sparklineCount;
    const cursor = this.perfMonitor.sparklineCursor;
    const stepW = w / buf.length;
    for (let i = 0; i < count; i++) {
      const idx = (cursor - count + i + buf.length) % buf.length;
      const ms = buf[idx];
      const barH = Math.max(2, Math.min(h - 2, (ms / 60) * h));
      ctx.fillStyle = ms <= 18 ? '#34D399' : ms <= 33.5 ? '#E5A93C' : '#E85D6C';
      ctx.fillRect(i * stepW, h - barH, Math.max(1, stepW - 0.5), barH);
    }

    this.perfBodyEl.innerHTML = `
      <div><span>Avg / 1% Low</span><strong>${report.avgFps} / ${report.onePercentLowFps} FPS</strong></div>
      <div><span>Frame / GPU Wait</span><strong>${latest.frameMs.toFixed(1)} / ${latest.gpuWaitMs.toFixed(1)} ms</strong></div>
      <div><span>Render / Phys</span><strong>${latest.renderMs.toFixed(1)} / ${latest.physicsMs.toFixed(1)} ms</strong></div>
      <div><span>Net Gap (Max)</span><strong>${Math.round(latest.netGapMs)} (${report.maxNetGapMs}) ms</strong></div>
      <div><span>Calls / Tris</span><strong>${latest.drawCalls} / ${latest.triangles}</strong></div>
      <div><span>Canvas / DPR</span><strong>${report.canvasWidth}x${report.canvasHeight} (${report.dpr})</strong></div>
    `;
    this.perfDiagEl.textContent = `${report.gpuRenderer} — ${report.diagnosis[0] ?? ''}`;
  }
}
