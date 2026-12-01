export type TrackId = 'sunset-circuit' | 'apex-switchback' | 'neon-gridway';

export type PowerUpType = 'nitro' | 'emp' | 'shield' | 'shockwave';

export type RacePhase = 'lobby' | 'countdown' | 'racing' | 'finished';

export type ConnectionStatus = 'none' | 'connected' | 'reconnecting';

export type QualityPreset = 'low' | 'medium' | 'high';

export interface ControlInput {
  seq: number;
  steer: number;
  throttle: number;
  brake: number;
  boost: boolean;
  usePowerUp: boolean;
  autoGas?: boolean;
  timestamp: number;
}

export interface PlayerSlot {
  slot: number;
  id: string;
  name: string;
  color: string;
  isHost: boolean;
  isBot: boolean;
  hasDesktop: boolean;
  hasController: boolean;
  controllerStatus: ConnectionStatus;
  desktopStatus: ConnectionStatus;
  ready: boolean;
  pingMs: number;
}

export interface VehicleNetState {
  slot: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  roll: number;
  vx: number;
  vy: number;
  vz: number;
  speed: number;
  steerVisual: number;
  nitro: number;
  grounded: boolean;
  drifting: boolean;
  boosting: boolean;
  drafting?: boolean;
  boostPadTimer: number;
  shieldTimer: number;
  stunTimer: number;
  heldPowerUp: PowerUpType | null;
  lap: number;
  checkpoint: number;
  s: number;
  trackIndex: number;
  onRamp: boolean;
  raceProgress: number;
  finished: boolean;
  finishTimeMs: number | null;
  rank: number;
  lastInputSeq: number;
}

export interface PowerUpNodeState {
  id: number;
  type: PowerUpType;
  x: number;
  y: number;
  z: number;
  active: boolean;
}

export interface ProjectileState {
  id: number;
  ownerSlot: number;
  targetSlot: number | null;
  x: number;
  y: number;
  z: number;
  yaw: number;
  ttl: number;
}

export interface LobbyState {
  roomCode: string;
  trackId: TrackId;
  totalLaps: number;
  phase: RacePhase;
  slots: PlayerSlot[];
}

export type RaceEventType =
  | 'lap'
  | 'powerup_pickup'
  | 'emp_fired'
  | 'emp_hit'
  | 'shield_active'
  | 'shield_block'
  | 'shockwave'
  | 'ramp_launch'
  | 'boost_pad'
  | 'finish';

export interface RaceEvent {
  type: RaceEventType;
  slot: number;
  targetSlot?: number;
  powerUp?: PowerUpType;
  lap?: number;
  x?: number;
  y?: number;
  z?: number;
}

export interface ControllerTelemetry {
  roomCode: string;
  slot: number;
  color: string;
  name: string;
  racePhase: RacePhase;
  countdownSeconds: number;
  speedKmh: number;
  lap: number;
  totalLaps: number;
  rank: number;
  totalRacers: number;
  nitro: number;
  heldPowerUp: PowerUpType | null;
  shieldActive: boolean;
  stunned: boolean;
  finished: boolean;
  drafting?: boolean;
}

export type ClientToServerMessage =
  | { type: 'create_room'; name?: string; trackId?: TrackId; totalLaps?: number }
  | { type: 'join_room'; roomCode: string; name?: string }
  | { type: 'pair_controller'; roomCode: string; slot?: number; name?: string }
  | { type: 'reconnect'; roomCode: string; clientToken: string; role: 'desktop' | 'controller' }
  | { type: 'select_track'; trackId: TrackId }
  | { type: 'set_laps'; totalLaps: number }
  | { type: 'set_color'; color: string }
  | { type: 'add_bot' }
  | { type: 'remove_bot'; slot?: number }
  | { type: 'start_race' }
  | { type: 'return_to_lobby' }
  | { type: 'input'; input: ControlInput; inputs?: ControlInput[] }
  | { type: 'ping'; t: number };

export type ServerToClientMessage =
  | {
      type: 'room_joined';
      roomCode: string;
      slot: number;
      role: 'desktop' | 'controller';
      clientToken: string;
      lobby: LobbyState;
    }
  | { type: 'lobby_state'; lobby: LobbyState }
  | { type: 'race_countdown'; seconds: number; trackId: TrackId; totalLaps: number; vehicles: VehicleNetState[] }
  | {
      type: 'race_state';
      tick: number;
      elapsedMs: number;
      vehicles: VehicleNetState[];
      powerUps: PowerUpNodeState[];
      projectiles: ProjectileState[];
    }
  | { type: 'race_event'; event: RaceEvent }
  | { type: 'race_finished'; standings: VehicleNetState[]; elapsedMs: number }
  | { type: 'controller_telemetry'; telemetry: ControllerTelemetry }
  | { type: 'input_echo'; slot: number; input: ControlInput }
  | { type: 'pong'; t: number; serverTime: number }
  | { type: 'error'; code: string; message: string };

export const LIVERY_COLORS = [
  '#E5A93C', // Amber
  '#38BDF8', // Cobalt Cyan
  '#E85D6C', // Signal Rose
  '#34D399', // Emerald
  '#F472B6', // Magenta
  '#E8E9F4'  // Chalk Ice
] as const;

export const DEFAULT_INPUT: ControlInput = {
  seq: 0,
  steer: 0,
  throttle: 1,
  brake: 0,
  boost: false,
  usePowerUp: false,
  autoGas: true,
  timestamp: 0
};
