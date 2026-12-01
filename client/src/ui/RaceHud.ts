import type {
  LobbyState,
  PowerUpType,
  QualityPreset,
  RaceEvent,
  TrackGeometryData,
  TrackId,
  VehicleNetState
} from '@apexline/shared';
import { getPowerUpSvg } from './icons.js';

export interface RaceHudCallbacks {
  onQualityChange: (q: QualityPreset) => void;
  onToggleAutoGas: () => boolean;
  onReturnToLobby: () => void;
  onRaceAgain: () => void;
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

  // Cached DOM refs for zero-thrash 15Hz updates
  private rankNumEl!: HTMLElement;
  private rankSubEl!: HTMLElement;
  private lapNumEl!: HTMLElement;
  private lapSubEl!: HTMLElement;
  private perfEl!: HTMLElement;
  private speedEl!: HTMLElement;
  private nitroFillEl!: HTMLDivElement;
  private pSlotEl!: HTMLElement;
  private pIconEl!: HTMLElement;
  private pLabelEl!: HTMLElement;
  private hintEl!: HTMLElement;
  private centerEl!: HTMLElement;
  private bannerEl!: HTMLDivElement;
  private autoGasBtn!: HTMLButtonElement;

  private lastRank = -1;
  private lastTotalRacers = -1;
  private lastLap = -1;
  private lastTotalLaps = -1;
  private lastPowerUp: PowerUpType | null | undefined = undefined;
  private lastUsingPhone: boolean | null = null;
  private lastSpeed = -1;
  private lastNitro = -1;
  private lastPerfText = '';

  private quality: QualityPreset = 'medium';
  private totalLaps = 3;
  private totalRacers = 1;
  private isHost = false;
  private slots: LobbyState['slots'] = [];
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
    this.el.innerHTML = `
      <div class="hud-top">
        <div class="hud-top-left">
          <div class="race-stat-card">
            <div class="stat-block">
              <span class="stat-label">Position</span>
              <span class="stat-val tabular"><span id="hud-rank-num">1</span><span class="stat-sub" id="hud-rank-sub">/1</span></span>
            </div>
            <div class="stat-block">
              <span class="stat-label">Lap</span>
              <span class="stat-val tabular"><span id="hud-lap-num">1</span><span class="stat-sub" id="hud-lap-sub">/3</span></span>
            </div>
          </div>
          <div class="minimap-box">
            <canvas id="hud-minimap" class="minimap-canvas" width="120" height="120"></canvas>
          </div>
        </div>

        <div class="hud-top-right interactive">
          <div class="pill tabular" id="hud-perf">60 FPS | 0 ms</div>
          <button id="hud-autogas-btn" class="btn btn-sm">Auto-Gas: ON</button>
          <div class="segmented">
            ${(['low', 'medium', 'high'] as QualityPreset[])
              .map(
                (q) =>
                  `<button class="seg-btn ${this.quality === q ? 'active' : ''}" data-hud-quality="${q}">${q.toUpperCase()}</button>`
              )
              .join('')}
          </div>
          <button id="hud-exit-btn" class="btn btn-sm">Lobby</button>
        </div>
      </div>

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

          <div class="speedo-card">
            <div class="speed-row">
              <span class="speed-num tabular" id="hud-speed">0</span>
              <span class="speed-unit">KM/H</span>
            </div>
            <div class="nitro-track">
              <div class="nitro-fill" id="hud-nitro-fill" style="width:60%;"></div>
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
    this.perfEl = this.el.querySelector('#hud-perf')!;
    this.speedEl = this.el.querySelector('#hud-speed')!;
    this.nitroFillEl = this.el.querySelector('#hud-nitro-fill') as HTMLDivElement;
    this.pSlotEl = this.el.querySelector('#hud-powerup-slot')!;
    this.pIconEl = this.el.querySelector('#hud-powerup-icon')!;
    this.pLabelEl = this.el.querySelector('#hud-powerup-label')!;
    this.hintEl = this.el.querySelector('#hud-control-hint')!;
    this.centerEl = this.el.querySelector('#hud-center-overlay')!;
    this.bannerEl = this.el.querySelector('#hud-event-banner') as HTMLDivElement;
    this.autoGasBtn = this.el.querySelector('#hud-autogas-btn') as HTMLButtonElement;

    this.autoGasBtn.onclick = () => {
      const on = this.callbacks.onToggleAutoGas();
      this.autoGasBtn.textContent = `Auto-Gas: ${on ? 'ON' : 'OFF'}`;
      this.lastUsingPhone = null;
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
  }

  setQuality(q: QualityPreset): void {
    this.quality = q;
    this.el.querySelectorAll<HTMLButtonElement>('[data-hud-quality]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.hudQuality === q);
    });
  }

  configureLobby(lobby: LobbyState, localSlot: number): void {
    this.totalLaps = lobby.totalLaps;
    this.totalRacers = lobby.slots.length;
    this.slots = lobby.slots;
    this.isHost = lobby.slots.find((s) => s.slot === localSlot)?.isHost ?? false;
    this.clearCenterOverlay();
  }

  setCountdown(seconds: number): void {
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
    if (ev.slot === localSlot) {
      if (ev.type === 'powerup_pickup' && ev.powerUp) text = `Picked Up ${ev.powerUp.toUpperCase()}`;
      else if (ev.type === 'lap') text = `Lap ${ev.lap} / ${this.totalLaps}`;
      else if (ev.type === 'emp_hit') text = 'EMP Stun!';
      else if (ev.type === 'shield_block') text = 'Shield Blocked Impact';
      else if (ev.type === 'ramp_launch') text = 'Airborne!';
    } else if (ev.type === 'shockwave') {
      text = 'Shockwave Pulse';
    }
    if (!text) return;

    this.bannerEl.textContent = text;
    this.bannerEl.style.display = 'block';
    if (this.eventClearTimer) window.clearTimeout(this.eventClearTimer);
    this.eventClearTimer = window.setTimeout(() => {
      this.bannerEl.style.display = 'none';
    }, 1700);
  }

  showFinished(standings: VehicleNetState[]): void {
    const rows = standings
      .map((car, i) => {
        const slot = this.slots.find((s) => s.slot === car.slot);
        const timeText =
          car.finishTimeMs !== null ? `${(car.finishTimeMs / 1000).toFixed(2)}s` : 'Racing';
        return `
          <div class="standing-row">
            <div style="display:flex;align-items:center;gap:10px;">
              <span class="display-font tabular" style="font-size:22px;font-weight:800;color:var(--amber);">#${i + 1}</span>
              <span class="swatch" style="background:${slot?.color ?? '#E5A93C'};height:18px;"></span>
              <span style="font-weight:600;">${slot?.name ?? `Player ${car.slot + 1}`}</span>
            </div>
            <span class="tabular" style="color:var(--ink-muted);font-weight:600;">${timeText}</span>
          </div>
        `;
      })
      .join('');

    this.centerEl.innerHTML = `
      <div class="podium-modal">
        <div class="panel-header">
          <h2 class="panel-title">Race Complete</h2>
          <span class="badge host">${this.totalLaps} Laps</span>
        </div>
        <div class="standings-list">${rows}</div>
        <div style="display:flex;justify-content:flex-end;gap:10px;">
          <button id="podium-lobby-btn" class="btn">${this.isHost ? 'Back to Lobby' : 'Leave View'}</button>
          ${this.isHost ? '<button id="podium-again-btn" class="btn btn-primary" style="height:40px;font-size:17px;">Race Again</button>' : ''}
        </div>
      </div>
    `;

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
    allCars: VehicleNetState[]
  ): void {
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

    const perfText = `${fps} FPS | ${pingMs} ms`;
    if (perfText !== this.lastPerfText) {
      this.lastPerfText = perfText;
      this.perfEl.textContent = perfText;
    }

    const kmh = Math.round(car.speed * 3.6);
    if (kmh !== this.lastSpeed) {
      this.lastSpeed = kmh;
      this.speedEl.textContent = String(kmh);
    }

    const nitroPct = Math.round(Math.max(0, Math.min(100, car.nitro)));
    if (nitroPct !== this.lastNitro) {
      this.lastNitro = nitroPct;
      this.nitroFillEl.style.width = `${nitroPct}%`;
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

    this.drawMinimap(track, allCars, car.slot);
  }

  private cacheTrackMinimap(track: TrackGeometryData): void {
    this.cachedTrackId = track.id;
    const w = this.minimapCacheCanvas.width;
    const h = this.minimapCacheCanvas.height;
    const ctx = this.minimapCacheCtx;
    ctx.clearRect(0, 0, w, h);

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

    ctx.beginPath();
    track.samples.forEach((sp, idx) => {
      const px = this.mapOx + (sp.x - this.mapMinX) * this.mapScale;
      const py = this.mapOy + (sp.z - this.mapMinZ) * this.mapScale;
      if (idx === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.closePath();
    ctx.strokeStyle = 'rgba(232, 233, 244, 0.34)';
    ctx.lineWidth = 4;
    ctx.stroke();
  }

  private drawMinimap(track: TrackGeometryData, cars: VehicleNetState[], localSlot: number): void {
    if (this.cachedTrackId !== track.id) {
      this.cacheTrackMinimap(track);
    }

    const ctx = this.minimapCtx;
    ctx.clearRect(0, 0, this.minimapCanvas.width, this.minimapCanvas.height);
    ctx.drawImage(this.minimapCacheCanvas, 0, 0);

    for (const c of cars) {
      const slot = this.slots.find((s) => s.slot === c.slot);
      const px = this.mapOx + (c.x - this.mapMinX) * this.mapScale;
      const py = this.mapOy + (c.z - this.mapMinZ) * this.mapScale;
      ctx.beginPath();
      ctx.arc(px, py, c.slot === localSlot ? 4.5 : 3.2, 0, Math.PI * 2);
      ctx.fillStyle = slot?.color ?? '#E5A93C';
      ctx.fill();
      if (c.slot === localSlot) {
        ctx.strokeStyle = '#E8E9F4';
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
    }
  }
}
