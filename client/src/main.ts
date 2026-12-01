import './styles.css';
import type { LobbyState, QualityPreset } from '@apexline/shared';
import { AudioEngine } from './engine/AudioEngine.js';
import { sharedAssetLoader } from './engine/AssetLoader.js';
import { GameScene } from './engine/GameScene.js';
import { SpeedLinesOverlay } from './engine/SpeedLinesOverlay.js';
import { SocketClient, getApiBaseUrl } from './net/socketClient.js';
import { LobbyView, type NetworkInfo } from './ui/LobbyView.js';
import { RaceHud } from './ui/RaceHud.js';

const canvas = document.getElementById('game-canvas') as HTMLCanvasElement;
const uiRoot = document.getElementById('app-ui') as HTMLDivElement;

const audio = new AudioEngine();
const speedLines = new SpeedLinesOverlay();
canvas.insertAdjacentElement('afterend', speedLines.el);

const unlockAudio = () => audio.unlock();
window.addEventListener('pointerdown', unlockAudio, { once: true });
window.addEventListener('keydown', unlockAudio, { once: true });

const gameScene = new GameScene(canvas);
const socket = new SocketClient();
sharedAssetLoader.preload([
  '/models/ferrari.glb',
  '/models/chassis-draco.glb',
  '/models/wheel-draco.glb'
]);

let currentLobby: LobbyState | null = null;
let localSlot = 0;
let roomCreatedRequested = false;

const showToast = (message: string) => {
  const existing = document.querySelector('.error-toast');
  if (existing) existing.remove();
  const el = document.createElement('div');
  el.className = 'error-toast';
  el.textContent = message;
  document.body.appendChild(el);
  window.setTimeout(() => el.remove(), 3500);
};

const handleQuality = (q: QualityPreset) => {
  speedLines.enabled = q !== 'low';
  gameScene.setQuality(q);
  lobbyView.setQuality(q);
  raceHud.setQuality(q);
};

const lobbyView = new LobbyView({
  onCreateRoom: () => {
    socket.clearSession();
    socket.send({ type: 'create_room' });
  },
  onJoinRoom: (code) => {
    socket.clearSession();
    socket.send({ type: 'join_room', roomCode: code });
  },
  onSelectTrack: (trackId) => socket.send({ type: 'select_track', trackId }),
  onSetLaps: (totalLaps) => socket.send({ type: 'set_laps', totalLaps }),
  onSelectColor: (color) => {
    gameScene.setShowroomColor(color);
    socket.send({ type: 'set_color', color });
  },
  onAddBot: () => socket.send({ type: 'add_bot' }),
  onRemoveBot: () => socket.send({ type: 'remove_bot' }),
  onStartRace: () => socket.send({ type: 'start_race' }),
  onQualityChange: handleQuality
});

const raceHud = new RaceHud({
  onQualityChange: handleQuality,
  onToggleAutoGas: () => {
    const next = !gameScene.desktopAutoGas;
    gameScene.setAutoGas(next);
    return next;
  },
  onToggleMute: () => {
    audio.unlock();
    return audio.toggleMute();
  },
  onReturnToLobby: () => socket.send({ type: 'return_to_lobby' }),
  onRaceAgain: () => socket.send({ type: 'start_race' })
});
raceHud.setMuted(audio.muted);
raceHud.setPerfMonitor(gameScene.perf);

gameScene.onAutoQualityDrop = (nextQuality, reason) => {
  speedLines.enabled = nextQuality !== 'low';
  lobbyView.setQuality(nextQuality);
  raceHud.setQuality(nextQuality);
  showToast(`${reason} — switched to ${nextQuality.toUpperCase()} quality for smoother FPS.`);
};

function showView(mode: 'lobby' | 'race'): void {
  uiRoot.innerHTML = '';
  uiRoot.appendChild(mode === 'lobby' ? lobbyView.el : raceHud.el);
}

showView('lobby');

// Fetch network info so QR uses LAN IP locally and wakes cloud backend if needed
fetch(`${getApiBaseUrl()}/api/network-info`)
  .then((r) => r.json())
  .then((info: NetworkInfo) => {
    lobbyView.setNetworkInfo(info);
  })
  .catch(() => {
    // ignore
  });

socket.onStatus((status) => {
  lobbyView.setTelemetry(status, socket.pingMs, gameScene.rendererMgr.fps);
  if (status === 'connected' && !currentLobby && !roomCreatedRequested) {
    // Wait briefly for reconnect or auto-create a fresh room
    if (!sessionStorage.getItem('apexline_token')) {
      roomCreatedRequested = true;
      const urlParams = new URLSearchParams(window.location.search);
      const joinCode = urlParams.get('room');
      if (joinCode) {
        socket.send({ type: 'join_room', roomCode: joinCode.toUpperCase() });
      } else {
        socket.send({ type: 'create_room' });
      }
    }
  }
});

window.setInterval(() => {
  gameScene.pingMs = socket.pingMs;
  lobbyView.setTelemetry('connected', socket.pingMs, gameScene.rendererMgr.fps);
}, 1000);

gameScene.onSendInput = (input, tickInputs) => {
  socket.send({ type: 'input', input, inputs: tickInputs });
};

gameScene.onLocalTelemetry = (car, usingPhone, elapsedMs) => {
  raceHud.updateTelemetry(
    car,
    usingPhone,
    gameScene.rendererMgr.fps,
    socket.pingMs,
    gameScene.trackData,
    gameScene.getActiveVehiclesForMinimap(),
    elapsedMs
  );
};

gameScene.onFrameJuice = (dt, car, racing) => {
  if (!car) {
    const a0 = performance.now();
    audio.updateDriving(0, false, false, true, false);
    const audioMs = performance.now() - a0;
    const s0 = performance.now();
    speedLines.update(dt, 0, false, false, false, false, false, false);
    const speedLinesMs = performance.now() - s0;
    return { speedLinesMs, audioMs };
  }
  const kmh = car.speed * 3.6;
  const a0 = performance.now();
  audio.updateDriving(kmh, car.drifting, car.boosting, car.grounded, racing);
  const audioMs = performance.now() - a0;
  const s0 = performance.now();
  speedLines.update(
    dt,
    kmh,
    car.boosting,
    car.drifting,
    car.shieldTimer > 0,
    car.stunTimer > 0,
    racing,
    Boolean(car.drafting)
  );
  const speedLinesMs = performance.now() - s0;
  return { speedLinesMs, audioMs };
};

socket.onMessage((msg) => {
  switch (msg.type) {
    case 'room_joined':
      localSlot = msg.slot;
      currentLobby = msg.lobby;
      gameScene.syncLobby(msg.lobby, localSlot);
      lobbyView.updateLobby(msg.lobby, localSlot);
      raceHud.configureLobby(msg.lobby, localSlot);
      if (msg.lobby.phase === 'lobby') showView('lobby');
      else if (msg.lobby.phase === 'racing' || msg.lobby.phase === 'countdown') showView('race');
      break;

    case 'lobby_state': {
      const wasInRace = currentLobby && currentLobby.phase !== 'lobby';
      currentLobby = msg.lobby;
      gameScene.syncLobby(msg.lobby, localSlot);
      if (wasInRace && msg.lobby.phase === 'lobby' && gameScene.perf.getReport().totalFrames > 10) {
        lobbyView.setLastPerfReport(gameScene.perf.getReport(), gameScene.perf.formatTextReport());
      }
      lobbyView.updateLobby(msg.lobby, localSlot);
      raceHud.configureLobby(msg.lobby, localSlot);
      if (msg.lobby.phase === 'lobby') showView('lobby');
      else if (msg.lobby.phase === 'racing' || msg.lobby.phase === 'countdown') showView('race');
      break;
    }

    case 'race_countdown':
      showView('race');
      if (currentLobby) raceHud.configureLobby(currentLobby, localSlot);
      gameScene.onCountdown(msg.vehicles, msg.trackId, msg.totalLaps);
      gameScene.setCountdownLight(msg.seconds);
      raceHud.setCountdown(msg.seconds);
      audio.playCountdown(msg.seconds);
      if (msg.seconds === 0) gameScene.setRacingPhase();
      break;

    case 'race_state':
      gameScene.onRaceState(msg.elapsedMs, msg.vehicles, msg.powerUps, msg.projectiles);
      break;

    case 'race_event':
      gameScene.onRaceEvent(msg.event);
      raceHud.showEvent(msg.event, localSlot);
      if (msg.event.slot === localSlot || msg.event.type === 'shockwave') {
        audio.playEvent(msg.event.type);
      }
      break;

    case 'race_finished':
      gameScene.setFinishedPhase();
      raceHud.showFinished(msg.standings, gameScene.perf.getReport());
      lobbyView.setLastPerfReport(gameScene.perf.getReport(), gameScene.perf.formatTextReport());
      break;

    case 'input_echo':
      gameScene.onPhoneInputEcho(msg.slot, msg.input);
      break;

    case 'error':
      showToast(msg.message);
      if (msg.code === 'RECONNECT_FAILED' || msg.code === 'JOIN_FAILED') {
        roomCreatedRequested = true;
        socket.send({ type: 'create_room' });
      }
      break;
  }
});

socket.connect();
