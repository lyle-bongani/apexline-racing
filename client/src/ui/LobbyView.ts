import QRCode from 'qrcode';
import {
  TRACK_LIST,
  type LobbyState,
  type QualityPreset,
  type TrackId
} from '@apexline/shared';
import type { PerfReport } from '../engine/PerfMonitor.js';
import { SVG_BOT, SVG_COPY, SVG_DESKTOP, SVG_LOGO, SVG_PHONE } from './icons.js';

const TRACK_ACCENTS: Record<TrackId, string> = {
  'sunset-circuit': '#E5A93C',
  'apex-switchback': '#CFAE7B',
  'neon-gridway': '#38BDF8'
};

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

  render(): void {
    const lobby = this.lobby;
    const mySlot = lobby?.slots.find((s) => s.slot === this.localSlot);
    const isHost = mySlot?.isHost ?? false;
    const controllerUrl = this.getControllerUrl();
    const botCount = lobby?.slots.filter((s) => s.isBot).length ?? 0;

    this.el.innerHTML = `
      <header class="topbar">
        <div class="brand-lockup interactive">
          <div class="brand-mark">${SVG_LOGO}</div>
          <div>
            <div class="brand-title">APEXLINE</div>
            <div class="brand-sub">Browser Multiplayer Racing with Smartphone Touch Control</div>
          </div>
        </div>
        <div class="status-strip interactive">
          <div class="pill tabular">
            <span id="lobby-conn-dot" class="dot ${this.netStatus === 'connected' ? 'online' : 'warn'}"></span>
            <span id="lobby-conn-text">${this.netStatus === 'connected' ? `${this.pingMs} ms` : 'Connecting'}</span>
          </div>
          <div class="pill tabular" id="lobby-fps-text">${this.fps} FPS</div>
          <div class="segmented" role="group" aria-label="Graphics Quality">
            ${(['low', 'medium', 'high'] as QualityPreset[])
              .map(
                (q) =>
                  `<button class="seg-btn ${this.quality === q ? 'active' : ''}" data-quality="${q}">${q.toUpperCase()}</button>`
              )
              .join('')}
          </div>
        </div>
      </header>

      <main class="lobby-grid">
        <section class="panel interactive">
          <div class="panel-header">
            <h2 class="panel-title">Race Lobby</h2>
            <div class="join-row">
              <input id="join-code-input" class="input-code" maxlength="6" placeholder="CODE" aria-label="Room code" />
              <button id="btn-join-room" class="btn">Join Room</button>
              <button id="btn-new-room" class="btn btn-sm">New Room</button>
            </div>
          </div>

          <div class="room-banner">
            <div>
              <div class="room-code-label">Active Room Code</div>
              <div class="room-code-value tabular" id="room-code-display">${lobby ? lobby.roomCode : '-----'}</div>
            </div>
            <button id="btn-copy-code" class="btn btn-sm" ${lobby ? '' : 'disabled'}>
              ${SVG_COPY} Copy Code
            </button>
          </div>

          <div>
            <div class="control-label" style="margin-bottom:8px;">Select Circuit</div>
            <div class="track-grid">
              ${TRACK_LIST.map((t) => {
                const selected = lobby?.trackId === t.id;
                const accent = TRACK_ACCENTS[t.id] ?? '#E5A93C';
                return `
                  <button
                    class="track-card ${selected ? 'selected' : ''}"
                    data-track="${t.id}"
                    style="--track-accent:${accent};"
                    ${isHost ? '' : 'disabled'}
                  >
                    <span class="track-card-accent" aria-hidden="true"></span>
                    <div class="track-card-name">${t.name}</div>
                    <div class="track-card-sub">${t.subtitle}</div>
                  </button>
                `;
              }).join('')}
            </div>
          </div>

          <div class="controls-row">
            <div class="control-group">
              <span class="control-label">Laps</span>
              <div class="segmented">
                ${[2, 3, 5]
                  .map(
                    (n) =>
                      `<button class="seg-btn ${lobby?.totalLaps === n ? 'active' : ''}" data-laps="${n}" ${isHost ? '' : 'disabled'}>${n}</button>`
                  )
                  .join('')}
              </div>
            </div>

            <div class="control-group">
              <button id="btn-add-bot" class="btn btn-sm" ${isHost && (lobby?.slots.length ?? 0) < 6 ? '' : 'disabled'}>
                ${SVG_BOT} Add Bot
              </button>
              <button id="btn-remove-bot" class="btn btn-sm" ${isHost && botCount > 0 ? '' : 'disabled'}>
                Remove Bot
              </button>
            </div>

            <button id="btn-start-race" class="btn btn-primary" ${isHost ? '' : 'disabled'}>
              ${isHost ? 'Start Race' : 'Waiting for Host'}
            </button>
          </div>
        </section>

        <section class="panel interactive">
          <div class="panel-header">
            <h2 class="panel-title">Phone Controller Pairing</h2>
            <span class="badge ${this.netInfo?.isTunnel || window.location.protocol === 'https:' ? 'phone-ok' : ''}">
              ${this.netInfo?.isTunnel || window.location.protocol === 'https:' ? 'Live HTTPS / WSS' : 'Same Wi-Fi / LAN'}
            </span>
          </div>

          <div class="qr-pairing-box">
            <div class="qr-frame" id="qr-svg-holder">
              ${this.qrSvgMarkup || '<span style="color:#12151C;font-size:11px;font-weight:700;">QR</span>'}
            </div>
            <div class="qr-info">
              <div class="qr-title">Scan with Smartphone</div>
              <div class="qr-desc">
                Touch left/right halves to steer, swipe up to boost, swipe down to brake or drift.
              </div>
              <div class="url-chip" title="${controllerUrl}">${controllerUrl || 'Connecting to room...'}</div>
              <div style="display:flex;gap:8px;margin-top:2px;">
                <button id="btn-copy-url" class="btn btn-sm" ${controllerUrl ? '' : 'disabled'}>
                  ${SVG_COPY} Copy Controller Link
                </button>
              </div>
            </div>
          </div>

          <div>
            <div class="control-label" style="margin-bottom:8px;">
              Starting Grid (${lobby?.slots.length ?? 0}/6 Racers)
            </div>
            <div class="slots-list">
              ${(lobby?.slots ?? [])
                .map((s) => {
                  const isMe = s.slot === this.localSlot;
                  return `
                    <div class="slot-row">
                      <div class="slot-left">
                        <span class="swatch" style="background:${s.color};"></span>
                        <span class="slot-name">${s.name}${isMe ? ' (You)' : ''}</span>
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
          </div>
        </section>
      </main>

      <footer class="lobby-footer">
        <span>Desktop fallback controls: W/A/S/D or Arrow keys to drive, Space for Nitro, E or Shift for Power-Up.</span>
        ${
          this.lastPerfReport
            ? `<div class="interactive" style="display:flex;align-items:center;gap:8px;">
                <span class="pill tabular" style="padding:4px 10px;">
                  Last Race: ${this.lastPerfReport.avgFps} FPS (1% low ${this.lastPerfReport.onePercentLowFps}) | ${this.lastPerfReport.diagnosis[0] ?? ''}
                </span>
                <button id="btn-copy-last-perf" class="btn btn-sm" style="height:28px;">Copy Lag Record</button>
              </div>`
            : '<span>Phase 1 MVP Testbed</span>'
        }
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
