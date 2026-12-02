import QRCode from 'qrcode';
import {
  TRACK_LIST,
  type LobbyState,
  type QualityPreset,
  type TrackId
} from '@apexline/shared';
import type { PerfReport } from '../engine/PerfMonitor.js';
import { SVG_BOT, SVG_COPY, SVG_DESKTOP, SVG_LOGO, SVG_PHONE } from './icons.js';
import { formatLapTime, getTrackRecordMs } from './records.js';

interface TrackCardMeta {
  accent: string;
  horizonGradient: string;
  glow: string;
  laneLabel: string;
}

const TRACK_META: Record<TrackId, TrackCardMeta> = {
  'sunset-circuit': {
    accent: '#F4944E',
    horizonGradient: 'linear-gradient(90deg, #F4944E 0%, #613A6C 100%)',
    glow: 'rgba(244, 148, 78, 0.28)',
    laneLabel: '4-LANE WIDE'
  },
  'apex-switchback': {
    accent: '#E69E56',
    horizonGradient: 'linear-gradient(90deg, #E69E56 0%, #4C6B8A 100%)',
    glow: 'rgba(230, 158, 86, 0.28)',
    laneLabel: '4-LANE WIDE'
  },
  'neon-gridway': {
    accent: '#1EAAD4',
    horizonGradient: 'linear-gradient(90deg, #1EAAD4 0%, #152350 100%)',
    glow: 'rgba(30, 170, 212, 0.30)',
    laneLabel: '4-LANE WIDE'
  }
};

// Key art per track (generated in Google Flow; files in client/public/art/)
const TRACK_ART: Partial<Record<TrackId, string>> = {
  'sunset-circuit': 'keyart-sunset',
  'apex-switchback': 'keyart-canyon',
  'neon-gridway': 'keyart-night'
};

const DEFAULT_TRACK_META: TrackCardMeta = {
  accent: '#F4944E',
  horizonGradient: 'linear-gradient(90deg, #F4944E 0%, #613A6C 100%)',
  glow: 'rgba(244, 148, 78, 0.25)',
  laneLabel: '4-LANE WIDE'
};

const QUALITY_LABELS: Record<QualityPreset, string> = {
  low: 'LOW',
  medium: 'MED',
  high: 'HIGH'
};

const SVG_LANE_WIDTH = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true" style="flex-shrink:0;"><path d="M2 2.5v11M14 2.5v11M8 2.5v2M8 11.5v2M4.5 8h7M6 6.2 4.2 8 6 9.8M10 6.2 11.8 8 10 9.8" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

const PAINT_SWATCHES: ReadonlyArray<{ hex: string; label: string }> = [
  { hex: '#FF3B9A', label: 'Miami Magenta' },
  { hex: '#FFB347', label: 'Solar Gold' },
  { hex: '#2EE8FF', label: 'Electric Cyan' },
  { hex: '#E63946', label: 'Rosso Corsa' },
  { hex: '#34D399', label: 'Emerald Viper' },
  { hex: '#94A3B8', label: 'Stealth Carbon' }
];

export interface NetworkInfo {
  port: number;
  lanIp: string | null;
  publicOrigin: string;
  lanOrigin: string | null;
  isTunnel: boolean;
}

export interface LobbyCallbacks {
  onCreateRoom: () => void;
  onJoinRoom: (code: string) => void;
  onSelectTrack: (trackId: TrackId) => void;
  onSetLaps: (laps: number) => void;
  onSelectColor: (colorHex: string) => void;
  onAddBot: () => void;
  onRemoveBot: () => void;
  onStartRace: () => void;
  onQualityChange: (preset: QualityPreset) => void;
}

export class LobbyView {
  public readonly el: HTMLDivElement;
  private lobby: LobbyState | null = null;
  private localSlot = 0;
  private quality: QualityPreset = 'medium';
  private netStatus: 'connecting' | 'connected' | 'reconnecting' = 'connecting';
  private pingMs = 0;
  private fps = 60;
  private netInfo: NetworkInfo | null = null;
  private lastQrUrl = '';
  private qrSvgMarkup = '';
  private lastPerfReport: PerfReport | null = null;
  private lastPerfText = '';

  constructor(private callbacks: LobbyCallbacks) {
    this.el = document.createElement('div');
    this.el.className = 'lobby-shell';
    this.render();
  }

  setLastPerfReport(report: PerfReport | null, text: string): void {
    this.lastPerfReport = report;
    this.lastPerfText = text;
    this.render();
  }

  setNetworkInfo(info: NetworkInfo): void {
    this.netInfo = info;
    void this.refreshQrIfNeeded();
    this.render();
  }

  setTelemetry(status: 'connecting' | 'connected' | 'reconnecting', pingMs: number, fps: number): void {
    this.netStatus = status;
    this.pingMs = pingMs;
    this.fps = fps;
    const dot = this.el.querySelector('#lobby-conn-dot');
    const txt = this.el.querySelector('#lobby-conn-text');
    const fpsEl = this.el.querySelector('#lobby-fps-text');
    if (dot) {
      dot.className = `dot ${status === 'connected' ? 'online' : status === 'reconnecting' ? 'warn' : ''}`;
    }
    if (txt) {
      txt.textContent = status === 'connected' ? `${pingMs} ms` : status === 'reconnecting' ? 'Reconnecting' : 'Connecting';
    }
    if (fpsEl) {
      fpsEl.textContent = `${fps} FPS`;
    }
  }

  setQuality(q: QualityPreset): void {
    this.quality = q;
    this.render();
  }

  updateLobby(lobby: LobbyState, localSlot: number): void {
    this.lobby = lobby;
    this.localSlot = localSlot;
    void this.refreshQrIfNeeded();
    this.render();
  }

  private getControllerUrl(): string {
    if (!this.lobby) return '';
    const isLocalhost = ['localhost', '127.0.0.1'].includes(window.location.hostname);
    let baseOrigin = window.location.origin;
    if (isLocalhost && this.netInfo && !this.netInfo.isTunnel && this.netInfo.lanOrigin) {
      baseOrigin = this.netInfo.lanOrigin;
    }
    return `${baseOrigin}/controller/?room=${this.lobby.roomCode}&slot=${this.localSlot}`;
  }

  private async refreshQrIfNeeded(): Promise<void> {
    const url = this.getControllerUrl();
    if (!url || url === this.lastQrUrl) return;
    this.lastQrUrl = url;
    try {
      this.qrSvgMarkup = await QRCode.toString(url, {
        type: 'svg',
        margin: 1,
        color: {
          dark: '#12151C',
          light: '#E8E9F4'
        }
      });
      const holder = this.el.querySelector('#qr-svg-holder');
      if (holder) holder.innerHTML = this.qrSvgMarkup;
    } catch {
      // ignore QR render errors
    }
  }

  private escapeHtml(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  private escapeAttr(value: string): string {
    return this.escapeHtml(value).replace(/"/g, '&quot;');
  }

  render(): void {
    const lobby = this.lobby;
    const mySlot = lobby?.slots.find((s) => s.slot === this.localSlot);
    const isHost = mySlot?.isHost ?? false;
    const controllerUrl = this.getControllerUrl();
    const botCount = lobby?.slots.filter((s) => s.isBot).length ?? 0;
    const isSecure = this.netInfo?.isTunnel || window.location.protocol === 'https:';
    const connDotClass =
      this.netStatus === 'connected' ? 'online' : this.netStatus === 'reconnecting' ? 'warn' : '';
    const connText =
      this.netStatus === 'connected'
        ? `${this.pingMs} ms`
        : this.netStatus === 'reconnecting'
          ? 'Reconnecting'
          : 'Connecting';
    const perfSummary = this.lastPerfReport
      ? `Last Race: ${this.lastPerfReport.avgFps} FPS (1% low ${this.lastPerfReport.onePercentLowFps})${
          this.lastPerfReport.diagnosis[0] ? ` | ${this.lastPerfReport.diagnosis[0]}` : ''
        }`
      : this.lastPerfText;

    this.el.innerHTML = `
      <header class="topbar">
        <div class="brand-lockup interactive">
          <div class="brand-mark">${SVG_LOGO}</div>
          <div class="brand-copy">
            <div class="brand-title">APEXLINE</div>
            <div class="brand-sub">STREET COMBAT RACING // PHONE SWIPE CONTROL</div>
          </div>
        </div>

        <div class="status-strip interactive">
          <div class="pill tabular">
            <span id="lobby-conn-dot" class="dot ${connDotClass}"></span>
            <span id="lobby-conn-text">${connText}</span>
          </div>
          <div class="pill tabular" id="lobby-fps-text">${this.fps} FPS</div>
          <div class="segmented" role="group" aria-label="Graphics Quality">
            ${(['low', 'medium', 'high'] as QualityPreset[])
              .map(
                (q) =>
                  `<button type="button" class="seg-btn ${this.quality === q ? 'active' : ''}" data-quality="${q}">${QUALITY_LABELS[q]}</button>`
              )
              .join('')}
          </div>

          <div class="room-inline-bar">
            <div class="room-code-chip">
              <span class="room-code-label">ROOM</span>
              <span class="room-code-value tabular" id="room-code-display">${lobby ? lobby.roomCode : '-----'}</span>
            </div>
            <button id="btn-copy-code" class="btn btn-sm" type="button" title="Copy Room Code" ${lobby ? '' : 'disabled'}>
              ${SVG_COPY} <span>Copy</span>
            </button>
            <div class="join-row">
              <input id="join-code-input" class="input-code" maxlength="6" placeholder="CODE" aria-label="Room code" />
              <button id="btn-join-room" class="btn btn-sm" type="button">Join</button>
              <button id="btn-new-room" class="btn btn-sm" type="button">New</button>
            </div>
          </div>
        </div>
      </header>

      <div class="lobby-body">
        <div class="lobby-stage">
          ${
            this.lastPerfText
              ? `<div class="perf-chip-row interactive">
                  <span class="pill tabular perf-chip-text" title="${this.escapeAttr(this.lastPerfText)}">
                    ${this.escapeHtml(perfSummary)}
                  </span>
                  <button id="btn-copy-last-perf" class="btn btn-sm" type="button">${SVG_COPY} Copy Lag Record</button>
                </div>`
              : ''
          }
        </div>

        <aside class="pit-rail interactive">
          <section class="pit-section pit-pairing">
            <div class="pit-section-head">
              <h2 class="panel-title">Phone Controller Pairing</h2>
              <span class="badge ${isSecure ? 'phone-ok' : ''}">
                ${isSecure ? 'HTTPS / WSS' : 'LAN / Wi-Fi'}
              </span>
            </div>

            <div class="qr-pairing-box">
              <div class="qr-frame" id="qr-svg-holder">
                ${this.qrSvgMarkup || '<span style="color:#12151C;font-size:11px;font-weight:700;">QR</span>'}
              </div>
              <div class="qr-info">
                <div class="qr-title">Scan with Phone</div>
                <div class="qr-desc">
                  Tap left/right to steer, swipe up for Nitro, swipe down to drift.
                </div>
                <div class="url-chip" title="${this.escapeAttr(controllerUrl)}">${this.escapeHtml(controllerUrl || 'Connecting to room...')}</div>
                <button id="btn-copy-url" class="btn btn-sm" type="button" ${controllerUrl ? '' : 'disabled'}>
                  ${SVG_COPY} Copy Link
                </button>
              </div>
            </div>
          </section>

          <section class="pit-section paint-picker-row">
            <span class="paint-picker-label">Paint</span>
            <div class="paint-picker-bar" role="group" aria-label="Vehicle Paint">
              ${PAINT_SWATCHES.map((p) => {
                const isActive = (mySlot?.color ?? '').toUpperCase() === p.hex.toUpperCase();
                return `<button type="button" class="paint-swatch${isActive ? ' active' : ''}" data-paint="${p.hex}" style="--swatch-color:${p.hex};" title="${p.label}" aria-label="${p.label}" aria-pressed="${isActive ? 'true' : 'false'}"></button>`;
              }).join('')}
            </div>
          </section>

          <section class="pit-section pit-grid">
            <div class="pit-section-head">
              <h2 class="panel-title">Starting Grid (${lobby?.slots.length ?? 0}/6)</h2>
            </div>
            <div class="slots-list">
              ${(lobby?.slots ?? [])
                .map((s) => {
                  const isMe = s.slot === this.localSlot;
                  return `
                    <div class="slot-row">
                      <div class="slot-left">
                        <span class="swatch" style="background:${s.color};"></span>
                        <span class="slot-name">${this.escapeHtml(s.name)}${isMe ? ' (You)' : ''}</span>
                      </div>
                      <div class="slot-badges">
                        ${s.isHost ? '<span class="badge host">HOST</span>' : ''}
                        ${s.isBot ? '<span class="badge bot">BOT</span>' : ''}
                        ${s.hasDesktop ? `<span class="badge">${SVG_DESKTOP} Screen</span>` : ''}
                        ${
                          s.isBot
                            ? ''
                            : s.hasController
                              ? `<span class="badge phone-ok">${SVG_PHONE} Phone Ready</span>`
                              : `<span class="badge">${SVG_PHONE} No Phone</span>`
                        }
                      </div>
                    </div>
                  `;
                })
                .join('')}
            </div>
          </section>
        </aside>
      </div>

      <footer class="launch-dock interactive">
        <div class="track-grid track-dock">
          ${TRACK_LIST.map((t) => {
            const selected = lobby?.trackId === t.id;
            const meta = TRACK_META[t.id] ?? DEFAULT_TRACK_META;
            const widthMeters = Math.round(t.width);
            const telemetryText = `${widthMeters}m | ${meta.laneLabel}`;
            const pbMs = getTrackRecordMs(t.id);
            return `
              <button
                type="button"
                class="track-card ${selected ? 'selected' : ''}"
                data-track="${t.id}"
                style="--track-accent:${meta.accent};--track-glow:${meta.glow};--track-art:url('/art/${TRACK_ART[t.id] ?? 'keyart-sunset'}.webp');"
                ${isHost ? '' : 'disabled'}
              >
                <span class="track-card-accent" aria-hidden="true" style="background:${meta.horizonGradient};"></span>
                <div
                  class="track-card-horizon"
                  aria-hidden="true"
                  style="width:100%;height:5px;border-radius:999px;margin-bottom:8px;background:${meta.horizonGradient};box-shadow:0 0 12px ${meta.glow};opacity:${selected ? '1' : '0.84'};"
                ></div>
                <div class="track-card-name">${t.name}</div>
                <div class="track-card-sub">${t.subtitle}</div>
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:nowrap;margin-top:8px;">
                  <div
                    class="track-card-telemetry tabular"
                    style="display:inline-flex;align-items:center;gap:5px;padding:3px 7px;border-radius:5px;background:rgba(12,15,22,0.72);border:1px solid ${selected ? meta.accent : 'rgba(255,255,255,0.12)'};color:${selected ? '#F3F6FB' : '#B7C1D4'};font-size:10px;font-weight:700;letter-spacing:0.05em;line-height:1.2;white-space:nowrap;"
                  >
                    ${SVG_LANE_WIDTH}
                    <span>${telemetryText}</span>
                  </div>
                  ${pbMs !== null ? `<span class="track-pb-pill tabular">PB ${formatLapTime(pbMs)}</span>` : ''}
                </div>
              </button>
            `;
          }).join('')}
        </div>

        <div class="dock-actions">
          <div class="control-group dock-laps">
            <span class="control-label">Laps</span>
            <div class="segmented" role="group" aria-label="Race Laps">
              ${[2, 3, 5]
                .map(
                  (n) =>
                    `<button type="button" class="seg-btn ${lobby?.totalLaps === n ? 'active' : ''}" data-laps="${n}" ${isHost ? '' : 'disabled'}>${n}</button>`
                )
                .join('')}
            </div>
          </div>

          <div class="control-group dock-bots">
            <button id="btn-add-bot" class="btn btn-sm" type="button" ${isHost && (lobby?.slots.length ?? 0) < 6 ? '' : 'disabled'}>
              ${SVG_BOT} + Bot
            </button>
            <button id="btn-remove-bot" class="btn btn-sm" type="button" ${isHost && botCount > 0 ? '' : 'disabled'}>
              - Bot
            </button>
          </div>

          <button id="btn-start-race" class="btn btn-primary btn-launch" type="button" ${isHost ? '' : 'disabled'}>
            <span>${isHost ? 'START RACE' : 'WAITING FOR HOST'}</span>
          </button>
        </div>
      </footer>
    `;

    this.bindEvents(controllerUrl);
  }

  private bindEvents(controllerUrl: string): void {
    this.el.querySelectorAll<HTMLButtonElement>('[data-quality]').forEach((btn) => {
      btn.onclick = () => {
        const q = btn.dataset.quality as QualityPreset;
        this.quality = q;
        this.callbacks.onQualityChange(q);
        this.render();
      };
    });

    this.el.querySelectorAll<HTMLButtonElement>('[data-track]').forEach((btn) => {
      btn.onclick = () => {
        this.callbacks.onSelectTrack(btn.dataset.track as TrackId);
      };
    });

    this.el.querySelectorAll<HTMLButtonElement>('[data-laps]').forEach((btn) => {
      btn.onclick = () => {
        this.callbacks.onSetLaps(Number(btn.dataset.laps));
      };
    });

    const paintButtons = this.el.querySelectorAll<HTMLButtonElement>('[data-paint]');
    paintButtons.forEach((btn) => {
      btn.onclick = () => {
        const hex = btn.dataset.paint;
        if (!hex) return;
        paintButtons.forEach((b) => {
          const on = b === btn;
          b.classList.toggle('active', on);
          b.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        this.callbacks.onSelectColor(hex);
      };
    });

    const joinBtn = this.el.querySelector<HTMLButtonElement>('#btn-join-room');
    const joinInput = this.el.querySelector<HTMLInputElement>('#join-code-input');
    if (joinBtn && joinInput) {
      joinBtn.onclick = () => {
        const code = joinInput.value.trim().toUpperCase();
        if (code.length >= 4) this.callbacks.onJoinRoom(code);
      };
      joinInput.onkeydown = (e) => {
        if (e.key === 'Enter') joinBtn.click();
      };
    }

    const newBtn = this.el.querySelector<HTMLButtonElement>('#btn-new-room');
    if (newBtn) newBtn.onclick = () => this.callbacks.onCreateRoom();

    const addBotBtn = this.el.querySelector<HTMLButtonElement>('#btn-add-bot');
    if (addBotBtn) addBotBtn.onclick = () => this.callbacks.onAddBot();

    const remBotBtn = this.el.querySelector<HTMLButtonElement>('#btn-remove-bot');
    if (remBotBtn) remBotBtn.onclick = () => this.callbacks.onRemoveBot();

    const startBtn = this.el.querySelector<HTMLButtonElement>('#btn-start-race');
    if (startBtn) startBtn.onclick = () => this.callbacks.onStartRace();

    const copyCodeBtn = this.el.querySelector<HTMLButtonElement>('#btn-copy-code');
    if (copyCodeBtn && this.lobby) {
      copyCodeBtn.onclick = () => {
        void navigator.clipboard?.writeText(this.lobby!.roomCode);
        copyCodeBtn.textContent = 'Copied';
      };
    }

    const copyUrlBtn = this.el.querySelector<HTMLButtonElement>('#btn-copy-url');
    if (copyUrlBtn && controllerUrl) {
      copyUrlBtn.onclick = () => {
        void navigator.clipboard?.writeText(controllerUrl);
        copyUrlBtn.textContent = 'Copied Link';
      };
    }

    const copyLastPerfBtn = this.el.querySelector<HTMLButtonElement>('#btn-copy-last-perf');
    if (copyLastPerfBtn && this.lastPerfText) {
      copyLastPerfBtn.onclick = () => {
        void navigator.clipboard?.writeText(this.lastPerfText);
        copyLastPerfBtn.textContent = 'Copied!';
      };
    }
  }
}
