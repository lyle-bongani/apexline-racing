import './styles.css';
import type { ControllerTelemetry, PowerUpType } from '@apexline/shared';
import { haptics } from './haptics.js';
import { ControllerNetClient } from './netClient.js';
import { SwipeCanvas } from './swipeCanvas.js';
import { TouchInputManager, type TouchInputVisualState } from './touchInput.js';

const params = new URLSearchParams(window.location.search);
const urlRoom = params.get('room')?.trim().toUpperCase() || null;
const urlSlot = params.get('slot') !== null ? Number(params.get('slot')) : undefined;

const root = document.getElementById('controller-root') as HTMLDivElement;
const net = new ControllerNetClient(urlRoom);

let pairedRoom: string | null = null;
let pairedSlot = 0;
let pairedColor = '#E5A93C';
let lastHeldPowerUp: PowerUpType | null = null;
let inputMgr: TouchInputManager | null = null;
let swipeCanvas: SwipeCanvas | null = null;
let inputLoopId: number | null = null;

const SVG_ROTATE = `<svg class="rotate-icon" width="64" height="64" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="2" width="12" height="20" rx="2.5"/><path d="M10 18h4"/></svg>`;
const SVG_LEFT = `<svg class="steer-chevron" width="56" height="56" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>`;
const SVG_RIGHT = `<svg class="steer-chevron" width="56" height="56" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6"/></svg>`;
const SVG_FULLSCREEN = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>`;

function renderPortraitOverlay(): string {
  return `
    <div class="portrait-overlay">
      ${SVG_ROTATE}
      <div style="font-family:var(--font-display);font-size:28px;font-weight:800;letter-spacing:0.05em;text-transform:uppercase;">
        Rotate Phone to Landscape
      </div>
      <div style="font-size:13px;color:var(--muted);max-width:280px;">
        APEXLINE uses horizontal left/right steer zones and vertical swipe gestures.
      </div>
      <button id="btn-allow-portrait" class="btn btn-xs" style="margin-top:8px;">Continue Anyway</button>
    </div>
  `;
}

function bindPortraitOverride(): void {
  const btn = document.getElementById('btn-allow-portrait');
  if (btn) {
    btn.onclick = () => document.body.classList.add('allow-portrait');
  }
}

function renderJoinScreen(errorMsg?: string): void {
  cleanupCockpit();
  root.innerHTML = `
    ${renderPortraitOverlay()}
    <div class="join-screen">
      <div class="join-card">
        <h1 class="join-title">Pair Phone Controller</h1>
        <p style="margin:0;font-size:13px;color:var(--muted);line-height:1.4;">
          Enter the 5-character room code shown on your desktop screen.
        </p>
        <div class="join-row">
          <input id="ctrl-room-input" class="code-input" maxlength="6" placeholder="ROOM" value="${urlRoom ?? ''}" />
          <button id="ctrl-join-btn" class="btn btn-primary">Pair</button>
        </div>
        ${errorMsg ? `<div style="font-size:12px;color:var(--rose);font-weight:600;">${errorMsg}</div>` : ''}
      </div>
    </div>
  `;
  bindPortraitOverride();

  const input = document.getElementById('ctrl-room-input') as HTMLInputElement;
  const btn = document.getElementById('ctrl-join-btn') as HTMLButtonElement;
  const submit = () => {
    const code = input.value.trim().toUpperCase();
    if (code.length >= 4) net.pair(code, urlSlot);
  };
  btn.onclick = submit;
  input.onkeydown = (e) => {
    if (e.key === 'Enter') submit();
  };
}

function cleanupCockpit(): void {
  if (inputLoopId !== null) {
    window.clearInterval(inputLoopId);
    inputLoopId = null;
  }
  inputMgr?.dispose();
  inputMgr = null;
  swipeCanvas?.dispose();
  swipeCanvas = null;
}

function renderCockpit(): void {
  cleanupCockpit();

  root.innerHTML = `
    ${renderPortraitOverlay()}
    <div class="cockpit" id="cockpit-deck">
      <header class="telemetry-bar" data-no-steer="true">
        <div class="bar-group">
          <div class="conn-pill">
            <span id="ctrl-conn-dot" class="dot online"></span>
            <span id="ctrl-ping" class="tabular">${net.pingMs} ms</span>
          </div>
          <div class="slot-chip">
            <span class="slot-dot" style="background:${pairedColor};"></span>
            <span>P${pairedSlot + 1} | ${pairedRoom}</span>
          </div>
        </div>

        <div class="bar-group">
          <span id="ctrl-lap" class="tabular" style="font-size:12px;font-weight:700;color:var(--muted);">LOBBY</span>
          <span id="ctrl-speed" class="speed-pill tabular">0 KM/H</span>
          <div class="nitro-mini"><div id="ctrl-nitro" class="nitro-mini-fill" style="width:60%;"></div></div>
        </div>

        <div class="bar-group">
          <button id="btn-sens" class="btn btn-xs" data-no-steer="true">Steer: MED</button>
          <button id="btn-autogas" class="btn btn-xs" data-no-steer="true">Auto-Gas: ON</button>
          <button id="btn-fullscreen" class="btn btn-xs" data-no-steer="true">${SVG_FULLSCREEN} Lock</button>
        </div>
      </header>

      <div class="touch-deck" id="touch-deck">
        <div class="swipe-hints">
          <span>Auto-Drive ON</span>
          <span>Swipe Up: Nitro</span>
          <span>Swipe Down: Drift</span>
        </div>

        <div id="gesture-badge" class="gesture-badge"></div>

        <div id="zone-left" class="steer-zone left">
          ${SVG_LEFT}
          <span class="zone-label">Steer Left</span>
        </div>

        <div id="zone-right" class="steer-zone">
          ${SVG_RIGHT}
          <span class="zone-label">Steer Right</span>
        </div>

        <button id="btn-powerup" class="powerup-pad" data-no-steer="true">
          <span id="ctrl-pu-label">NO ITEM</span>
        </button>
      </div>
    </div>
  `;

  bindPortraitOverride();

  const deck = document.getElementById('touch-deck') as HTMLDivElement;
  swipeCanvas = new SwipeCanvas();
  deck.appendChild(swipeCanvas.canvas);

  inputMgr = new TouchInputManager(deck, swipeCanvas);
  inputMgr.onInputChange = (input, visual) => {
    updateCockpitVisuals(visual);
    net.send({ type: 'input', input });
  };

  // Steady 20Hz input heartbeat (prevents TCP bufferbloat over mobile internet)
  inputLoopId = window.setInterval(() => {
    if (!inputMgr) return;
    const { input, visual } = inputMgr.getSnapshot();
    updateCockpitVisuals(visual);
    net.send({ type: 'input', input });
  }, 50);

  const puBtn = document.getElementById('btn-powerup') as HTMLButtonElement;
  puBtn.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    e.preventDefault();
    inputMgr?.triggerPowerUp();
  });

  const sensBtn = document.getElementById('btn-sens') as HTMLButtonElement;
  sensBtn.textContent = `Steer: ${inputMgr.sensitivity.toUpperCase()}`;
  sensBtn.onclick = () => {
    if (!inputMgr) return;
    const next = inputMgr.cycleSensitivity();
    sensBtn.textContent = `Steer: ${next.toUpperCase()}`;
  };

  const autoGasBtn = document.getElementById('btn-autogas') as HTMLButtonElement;
  autoGasBtn.onclick = () => {
    if (!inputMgr) return;
    const on = inputMgr.toggleAutoGas();
    autoGasBtn.textContent = `Auto-Gas: ${on ? 'ON' : 'OFF'}`;
  };

  const fsBtn = document.getElementById('btn-fullscreen') as HTMLButtonElement;
  fsBtn.onclick = async () => {
    try {
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen();
      }
      const orient = screen.orientation as unknown as { lock?: (mode: string) => Promise<void> };
      if (orient && typeof orient.lock === 'function') {
        await orient.lock('landscape');
      }
    } catch {
      // ignore if browser blocks orientation lock
    }
  };
}

function updateCockpitVisuals(v: TouchInputVisualState): void {
  const left = document.getElementById('zone-left');
  const right = document.getElementById('zone-right');
  const badge = document.getElementById('gesture-badge');

  if (left) {
    left.classList.toggle('active-steer', v.steerLeft);
    left.classList.toggle('active-boost', v.boosting);
    left.classList.toggle('active-brake', v.braking);
  }
  if (right) {
    right.classList.toggle('active-steer', v.steerRight);
    right.classList.toggle('active-boost', v.boosting);
    right.classList.toggle('active-brake', v.braking);
  }
  if (badge) {
    if (v.boosting) {
      badge.className = 'gesture-badge boost';
      badge.textContent = 'NITRO BOOST';
    } else if (v.braking) {
      badge.className = 'gesture-badge brake';
      badge.textContent = 'BRAKE / DRIFT';
    } else {
      badge.className = 'gesture-badge';
      badge.textContent = '';
    }
  }
}

function applyTelemetry(t: ControllerTelemetry): void {
  const lapEl = document.getElementById('ctrl-lap');
  const spdEl = document.getElementById('ctrl-speed');
  const nitroEl = document.getElementById('ctrl-nitro') as HTMLDivElement | null;
  const puPad = document.getElementById('btn-powerup');
  const puLabel = document.getElementById('ctrl-pu-label');

  if (lapEl) {
    if (t.racePhase === 'countdown') lapEl.textContent = `START IN ${t.countdownSeconds}`;
    else if (t.racePhase === 'racing') lapEl.textContent = `P${t.rank}/${t.totalRacers} | L${t.lap}/${t.totalLaps}`;
    else if (t.racePhase === 'finished') lapEl.textContent = `FINISHED #${t.rank}`;
    else lapEl.textContent = 'LOBBY';
  }

  if (spdEl) spdEl.textContent = `${t.speedKmh} KM/H`;
  if (nitroEl) nitroEl.style.width = `${Math.max(0, Math.min(100, t.nitro))}%`;

  if (t.heldPowerUp && t.heldPowerUp !== lastHeldPowerUp) {
    haptics.powerUpPickup();
  }
  lastHeldPowerUp = t.heldPowerUp;

  if (puPad && puLabel) {
    puPad.classList.toggle('ready', t.heldPowerUp !== null);
    puLabel.textContent = t.heldPowerUp ? `FIRE ${t.heldPowerUp.toUpperCase()}` : 'NO ITEM';
  }
}

net.onStatus((status) => {
  const dot = document.getElementById('ctrl-conn-dot');
  const ping = document.getElementById('ctrl-ping');
  if (dot) dot.className = `dot ${status === 'connected' ? 'online' : 'warn'}`;
  if (ping) ping.textContent = status === 'connected' ? `${net.pingMs} ms` : 'Reconnecting';

  if (status === 'connected' && !pairedRoom && urlRoom && !sessionStorage.getItem('apex_ctrl_token')) {
    net.pair(urlRoom, urlSlot);
  }
});

window.setInterval(() => {
  const ping = document.getElementById('ctrl-ping');
  if (ping && net.status === 'connected') ping.textContent = `${net.pingMs} ms`;
}, 1000);

net.onMessage((msg) => {
  if (msg.type === 'room_joined' && msg.role === 'controller') {
    pairedRoom = msg.roomCode;
    pairedSlot = msg.slot;
    const slotInfo = msg.lobby.slots.find((s) => s.slot === msg.slot);
    pairedColor = slotInfo?.color ?? '#E5A93C';
    renderCockpit();
  } else if (msg.type === 'controller_telemetry') {
    applyTelemetry(msg.telemetry);
  } else if (msg.type === 'race_event') {
    if (msg.event.slot === pairedSlot && (msg.event.type === 'emp_hit' || msg.event.type === 'shockwave')) {
      haptics.impact();
    }
  } else if (msg.type === 'error') {
    if (msg.code === 'RECONNECT_FAILED' && urlRoom) {
      net.pair(urlRoom, urlSlot);
    } else if (!pairedRoom) {
      renderJoinScreen(msg.message);
    }
  }
});

if (!urlRoom && !sessionStorage.getItem('apex_ctrl_token')) {
  renderJoinScreen();
} else {
  renderJoinScreen('Connecting to room...');
}

net.connect();
