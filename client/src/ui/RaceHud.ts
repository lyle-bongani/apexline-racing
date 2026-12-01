import type {
  LobbyState,
  QualityPreset,
  RaceEvent,
  TrackGeometryData,
  VehicleNetState
} from '@apexline/shared';
import { getPowerUpSvg } from './icons.js';

export interface RaceHudCallbacks {
  onQualityChange: (q: QualityPreset) => void;
  onReturnToLobby: () => void;
  onRaceAgain: () => void;
}

export class RaceHud {
  public readonly el: HTMLDivElement;
  private minimapCanvas!: HTMLCanvasElement;
  private minimapCtx!: CanvasRenderingContext2D;

  private quality: QualityPreset = 'medium';
  private totalLaps = 3;
  private totalRacers = 1;
  private isHost = false;
  private slots: LobbyState['slots'] = [];
  private eventClearTimer: number | null = null;

  constructor(private callbacks: RaceHudCallbacks) {
    this.el = document.createElement('div');
    this.el.className = 'hud-shell';
    this.buildDom();
  }

  private buildDom(): void {
    this.el.innerHTML = `
      <div class="hud-top">
        <div class="hud-top-left">
          <div class="race-stat-card">
            <div class="stat-block">
              <span class="stat-label">Position</span>
              <span class="stat-val tabular" id="hud-rank">1<span class="stat-sub">/1</span></span>
            </div>
            <div class="stat-block">
              <span class="stat-label">Lap</span>
              <span class="stat-val tabular" id="hud-lap">1<span class="stat-sub">/3</span></span>
            </div>
          </div>
          <div class="minimap-box">
            <canvas id="hud-minimap" class="minimap-canvas" width="120" height="120"></canvas>
          </div>
        </div>

        <div class="hud-top-right interactive">
          <div class="pill tabular" id="hud-perf">60 FPS | 0 ms</div>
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
          Keyboard: WASD / Arrows | Space Boost | E Power-Up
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
    const center = this.el.querySelector('#hud-center-overlay')!;
    if (seconds > 0) {
      center.innerHTML = `<div class="countdown-text tabular">${seconds}</div>`;
    } else {
      center.innerHTML = `<div class="countdown-text">GO!</div>`;
      window.setTimeout(() => {
        if (center.textContent === 'GO!') center.innerHTML = '';
      }, 850);
    }
  }

  clearCenterOverlay(): void {
    const center = this.el.querySelector('#hud-center-overlay');
    if (center) center.innerHTML = '';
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

    const banner = this.el.querySelector<HTMLDivElement>('#hud-event-banner');
    if (!banner) return;
    banner.textContent = text;
    banner.style.display = 'block';
    if (this.eventClearTimer) window.clearTimeout(this.eventClearTimer);
    this.eventClearTimer = window.setTimeout(() => {
      banner.style.display = 'none';
    }, 1700);
  }

  showFinished(standings: VehicleNetState[]): void {
    const center = this.el.querySelector('#hud-center-overlay')!;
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

    center.innerHTML = `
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

    const lobbyBtn = center.querySelector<HTMLButtonElement>('#podium-lobby-btn');
    if (lobbyBtn) lobbyBtn.onclick = () => this.callbacks.onReturnToLobby();

    const againBtn = center.querySelector<HTMLButtonElement>('#podium-again-btn');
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
    const rankEl = this.el.querySelector('#hud-rank');
    if (rankEl) rankEl.innerHTML = `${car.rank}<span class="stat-sub">/${this.totalRacers}</span>`;

    const lapEl = this.el.querySelector('#hud-lap');
    if (lapEl) lapEl.innerHTML = `${Math.min(car.lap, this.totalLaps)}<span class="stat-sub">/${this.totalLaps}</span>`;

    const perfEl = this.el.querySelector('#hud-perf');
    if (perfEl) perfEl.textContent = `${fps} FPS | ${pingMs} ms`;

    const speedEl = this.el.querySelector('#hud-speed');
    if (speedEl) speedEl.textContent = String(Math.round(car.speed * 3.6));

    const nitroFill = this.el.querySelector<HTMLDivElement>('#hud-nitro-fill');
    if (nitroFill) nitroFill.style.width = `${Math.max(0, Math.min(100, car.nitro))}%`;

    const pSlot = this.el.querySelector('#hud-powerup-slot');
    const pIcon = this.el.querySelector('#hud-powerup-icon');
    const pLabel = this.el.querySelector('#hud-powerup-label');
    if (pSlot && pIcon && pLabel) {
      pSlot.classList.toggle('active', car.heldPowerUp !== null);
      pIcon.innerHTML = getPowerUpSvg(car.heldPowerUp);
      pLabel.textContent = car.heldPowerUp ? car.heldPowerUp.toUpperCase() : 'EMPTY';
    }

    const hintEl = this.el.querySelector('#hud-control-hint');
    if (hintEl) {
      hintEl.textContent = usingPhone
        ? 'Smartphone Controller Active (Touch Left/Right Steer, Swipe Up/Down)'
        : 'Keyboard: WASD / Arrows | Space Boost | E Power-Up';
    }

    this.drawMinimap(track, allCars, car.slot);
  }

  private drawMinimap(track: TrackGeometryData, cars: VehicleNetState[], localSlot: number): void {
    const ctx = this.minimapCtx;
    const w = this.minimapCanvas.width;
    const h = this.minimapCanvas.height;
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
    const scale = (w - pad * 2) / span;
    const ox = (w - (maxX - minX) * scale) * 0.5;
    const oy = (h - (maxZ - minZ) * scale) * 0.5;

    const mapX = (x: number) => ox + (x - minX) * scale;
    const mapY = (z: number) => oy + (z - minZ) * scale;

    ctx.beginPath();
    track.samples.forEach((sp, idx) => {
      const px = mapX(sp.x);
      const py = mapY(sp.z);
      if (idx === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.closePath();
    ctx.strokeStyle = 'rgba(232, 233, 244, 0.32)';
    ctx.lineWidth = 4;
    ctx.stroke();

    for (const c of cars) {
      const slot = this.slots.find((s) => s.slot === c.slot);
      ctx.beginPath();
      ctx.arc(mapX(c.x), mapY(c.z), c.slot === localSlot ? 4.5 : 3.2, 0, Math.PI * 2);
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
