import type { RaceEventType } from '@apexline/shared';

const STORAGE_KEY_MUTED = 'apex_muted';
const MASTER_VOLUME = 0.72;
const GEAR_THRESHOLDS = [0, 60, 118, 178, 244, 316, 390] as const;

type WindowWithWebkitAudio = Window & {
  webkitAudioContext?: typeof AudioContext;
};

export class AudioEngine {
  public muted: boolean;

  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private compressor: DynamicsCompressorNode | null = null;

  private oscA: OscillatorNode | null = null;
  private oscB: OscillatorNode | null = null;
  private oscC: OscillatorNode | null = null;
  private engineFilter: BiquadFilterNode | null = null;
  private shaperNode: WaveShaperNode | null = null;
  private engineGain: GainNode | null = null;

  private noiseBuffer: AudioBuffer | null = null;
  private noiseSource: AudioBufferSourceNode | null = null;
  private tireFilter: BiquadFilterNode | null = null;
  private tireGain: GainNode | null = null;
  private nitroFilter: BiquadFilterNode | null = null;
  private nitroGain: GainNode | null = null;
  private windFilter: BiquadFilterNode | null = null;
  private windGain: GainNode | null = null;

  private lastGear = 0;
  private wasBoosting = false;
  private lastUpshiftTime = -1;
  private upshiftBarkUntil = 0;

  private initialized = false;
  private disposed = false;

  constructor() {
    this.muted = this.readMutedPreference();
  }

  private readMutedPreference(): boolean {
    try {
      if (typeof window !== 'undefined' && typeof window.localStorage !== 'undefined') {
        return window.localStorage.getItem(STORAGE_KEY_MUTED) === 'true';
      }
    } catch {
      // Ignore storage restrictions (private mode, sandboxed frames)
    }
    return false;
  }

  private writeMutedPreference(value: boolean): void {
    try {
      if (typeof window !== 'undefined' && typeof window.localStorage !== 'undefined') {
        window.localStorage.setItem(STORAGE_KEY_MUTED, value ? 'true' : 'false');
      }
    } catch {
      // Ignore storage restrictions
    }
  }

  public unlock(): void {
    if (this.disposed || typeof window === 'undefined') return;

    if (!this.ctx) {
      const AudioCtor =
        window.AudioContext ?? (window as WindowWithWebkitAudio).webkitAudioContext;
      if (!AudioCtor) return;

      const ctx = new AudioCtor();
      this.ctx = ctx;

      const compressor = ctx.createDynamicsCompressor();
      compressor.threshold.value = -14;
      compressor.knee.value = 18;
      compressor.ratio.value = 4;
      compressor.attack.value = 0.004;
      compressor.release.value = 0.16;
      compressor.connect(ctx.destination);
      this.compressor = compressor;

      const masterGain = ctx.createGain();
      masterGain.gain.value = this.muted ? 0 : MASTER_VOLUME;
      masterGain.connect(compressor);
      this.masterGain = masterGain;

      // Engine synth: 3-oscillator V8/V10 harmonic stack -> lowpass filter -> soft-clipper -> engine gain -> master gain
      const engineFilter = ctx.createBiquadFilter();
      engineFilter.type = 'lowpass';
      engineFilter.frequency.value = 260;
      engineFilter.Q.value = 2.6;

      const shaperNode = ctx.createWaveShaper();
      const curveSamples = 512;
      const curve = new Float32Array(curveSamples);
      const drive = 2.4;
      const norm = Math.tanh(drive);
      for (let i = 0; i < curveSamples; i++) {
        const x = (i * 2) / (curveSamples - 1) - 1;
        curve[i] = Math.tanh(x * drive) / norm;
      }
      shaperNode.curve = curve;
      shaperNode.oversample = 'none';

      const engineGain = ctx.createGain();
      engineGain.gain.value = 0;

      const oscA = ctx.createOscillator();
      oscA.type = 'sawtooth';
      oscA.frequency.value = 52;

      const oscB = ctx.createOscillator();
      oscB.type = 'triangle';
      oscB.frequency.value = 26.2;
      oscB.detune.value = 8;

      const oscC = ctx.createOscillator();
      oscC.type = 'sawtooth';
      oscC.frequency.value = 78;
      oscC.detune.value = -6;

      oscA.connect(engineFilter);
      oscB.connect(engineFilter);
      oscC.connect(engineFilter);
      engineFilter.connect(shaperNode);
      shaperNode.connect(engineGain);
      engineGain.connect(masterGain);

      oscA.start();
      oscB.start();
      oscC.start();

      this.oscA = oscA;
      this.oscB = oscB;
      this.oscC = oscC;
      this.engineFilter = engineFilter;
      this.shaperNode = shaperNode;
      this.engineGain = engineGain;

      // Shared white-noise buffer feeding tire screech, nitro roar & wind rush
      const sampleRate = ctx.sampleRate;
      const frameCount = Math.max(1, Math.floor(sampleRate * 2));
      const noiseBuffer = ctx.createBuffer(1, frameCount, sampleRate);
      const data = noiseBuffer.getChannelData(0);
      for (let i = 0; i < frameCount; i++) {
        data[i] = Math.random() * 2 - 1;
      }
      this.noiseBuffer = noiseBuffer;

      const noiseSource = ctx.createBufferSource();
      noiseSource.buffer = noiseBuffer;
      noiseSource.loop = true;

      const tireFilter = ctx.createBiquadFilter();
      tireFilter.type = 'bandpass';
      tireFilter.frequency.value = 1450;
      tireFilter.Q.value = 5.2;

      const tireGain = ctx.createGain();
      tireGain.gain.value = 0;

      const nitroFilter = ctx.createBiquadFilter();
      nitroFilter.type = 'lowpass';
      nitroFilter.frequency.value = 560;
      nitroFilter.Q.value = 1.4;

      const nitroGain = ctx.createGain();
      nitroGain.gain.value = 0;

      const windFilter = ctx.createBiquadFilter();
      windFilter.type = 'highpass';
      windFilter.frequency.value = 950;
      windFilter.Q.value = 0.7;

      const windGain = ctx.createGain();
      windGain.gain.value = 0;

      noiseSource.connect(tireFilter);
      tireFilter.connect(tireGain);
      tireGain.connect(masterGain);

      noiseSource.connect(nitroFilter);
      nitroFilter.connect(nitroGain);
      nitroGain.connect(masterGain);

      noiseSource.connect(windFilter);
      windFilter.connect(windGain);
      windGain.connect(masterGain);

      noiseSource.start();

      this.noiseSource = noiseSource;
      this.tireFilter = tireFilter;
      this.tireGain = tireGain;
      this.nitroFilter = nitroFilter;
      this.nitroGain = nitroGain;
      this.windFilter = windFilter;
      this.windGain = windGain;
      this.initialized = true;
    }

    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
  }

  public toggleMute(): boolean {
    this.muted = !this.muted;
    this.writeMutedPreference(this.muted);

    if (this.ctx && this.masterGain) {
      const now = this.ctx.currentTime;
      const target = this.muted ? 0 : MASTER_VOLUME;
      this.masterGain.gain.cancelScheduledValues(now);
      this.masterGain.gain.setTargetAtTime(target, now, 0.03);
    }

    return this.muted;
  }

  public updateDriving(
    speedKmh: number,
    drifting: boolean,
    boosting: boolean,
    grounded: boolean,
    racing: boolean
  ): void {
    if (
      this.disposed ||
      !this.initialized ||
      !this.ctx ||
      this.ctx.state !== 'running' ||
      !this.oscA ||
      !this.oscB ||
      !this.oscC ||
      !this.engineFilter ||
      !this.shaperNode ||
      !this.engineGain ||
      !this.tireFilter ||
      !this.tireGain ||
      !this.nitroFilter ||
      !this.nitroGain ||
      !this.windFilter ||
      !this.windGain
    ) {
      return;
    }

    const now = this.ctx.currentTime;

    if (!racing) {
      this.engineGain.gain.setTargetAtTime(0, now, 0.08);
      this.tireGain.gain.setTargetAtTime(0, now, 0.06);
      this.nitroGain.gain.setTargetAtTime(0, now, 0.08);
      this.windGain.gain.setTargetAtTime(0, now, 0.08);
      this.lastGear = 0;
      this.wasBoosting = false;
      this.upshiftBarkUntil = 0;
      return;
    }

    const speed = Math.max(0, Math.min(420, Number.isFinite(speedKmh) ? speedKmh : 0));

    // Determine active gear (0..5) across 0..390 km/h
    let gear = 5;
    for (let i = 0; i < 6; i++) {
      if (speed < GEAR_THRESHOLDS[i + 1]) {
        gear = i;
        break;
      }
    }

    // Detect gear upshift with cooldown -> exhaust crackle/pop + brief filter bark
    if (gear > this.lastGear && speed > 40 && now - this.lastUpshiftTime > 0.22) {
      this.lastUpshiftTime = now;
      this.upshiftBarkUntil = now + 0.075;
      if (!this.muted) {
        this.triggerNoiseBurst('lowpass', 620, 1.8, now, 0.055, 0.14);
      }
    }

    // Detect Nitro ignition edge -> punchy low thump + brief burst
    if (boosting && !this.wasBoosting && !this.muted) {
      this.triggerTone('sine', 135, 48, now, 0.18, 0.28);
      this.triggerNoiseBurst('bandpass', 420, 1.4, now, 0.09, 0.16);
    }

    const lowSpeed = GEAR_THRESHOLDS[gear];
    const highSpeed = GEAR_THRESHOLDS[gear + 1];
    const gearSpan = Math.max(1, highSpeed - lowSpeed);
    const gearProgress = Math.max(0, Math.min(1.12, (speed - lowSpeed) / gearSpan));

    // First gear climbs from idle; higher gears drop back on upshift then climb
    const baseFloor = gear === 0 ? 0.16 : 0.44;
    let rpm = baseFloor + (1 - baseFloor) * gearProgress;
    if (boosting) {
      rpm = Math.min(1.16, rpm + 0.08);
    }

    const baseFreq = 46 + rpm * (130 + gear * 7.5);
    this.oscA.frequency.setTargetAtTime(baseFreq, now, 0.045);
    this.oscB.frequency.setTargetAtTime(baseFreq * 0.503, now, 0.045);
    this.oscC.frequency.setTargetAtTime(baseFreq * 1.5, now, 0.045);

    const barkActive = now < this.upshiftBarkUntil;
    const barkOffset = barkActive ? ((this.upshiftBarkUntil - now) / 0.075) * 900 : 0;
    this.engineFilter.frequency.setTargetAtTime(
      240 + rpm * 1550 + (boosting ? 520 : 0) + barkOffset,
      now,
      barkActive ? 0.015 : 0.05
    );
    this.engineGain.gain.setTargetAtTime(0.075 + Math.min(1, rpm) * 0.105, now, 0.06);

    const screechTarget =
      drifting && grounded ? Math.min(0.14, 0.03 + (speed / 280) * 0.11) : 0;
    this.tireFilter.frequency.setTargetAtTime(
      1250 + Math.min(speed, 320) * 2.4,
      now,
      0.05
    );
    this.tireGain.gain.setTargetAtTime(screechTarget, now, screechTarget > 0 ? 0.04 : 0.07);

    const nitroTarget = boosting ? 0.23 : 0;
    this.nitroFilter.frequency.setTargetAtTime(
      boosting ? 600 + Math.min(1, rpm) * 400 : 380,
      now,
      0.06
    );
    this.nitroGain.gain.setTargetAtTime(nitroTarget, now, boosting ? 0.04 : 0.09);

    // Speed-scaled highpass wind rush above 220 km/h
    if (speed > 220) {
      const windFactor = Math.min(1, (speed - 220) / 170);
      this.windFilter.frequency.setTargetAtTime(900 + windFactor * 1100, now, 0.06);
      this.windGain.gain.setTargetAtTime(windFactor * windFactor * 0.11, now, 0.08);
    } else {
      this.windGain.gain.setTargetAtTime(0, now, 0.08);
    }

    this.lastGear = gear;
    this.wasBoosting = boosting;
  }

  public playCountdown(seconds: number): void {
    if (this.disposed || this.muted || !this.ctx || !this.masterGain) return;
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }

    const now = this.ctx.currentTime;
    if (seconds > 0) {
      this.triggerTone('triangle', 523.25, 523.25, now, 0.17, 0.22);
      this.triggerTone('sine', 1046.5, 1046.5, now, 0.08, 0.08);
    } else {
      // GO! dual-tone chord
      this.triggerTone('triangle', 783.99, 783.99, now, 0.42, 0.22);
      this.triggerTone('triangle', 1046.5, 1046.5, now, 0.42, 0.2);
      this.triggerTone('sine', 1567.98, 1567.98, now + 0.02, 0.36, 0.12);
    }
  }

  public playEvent(type: RaceEventType): void {
    if (this.disposed || this.muted || !this.ctx || !this.masterGain) return;
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }

    const now = this.ctx.currentTime;

    switch (type) {
      case 'powerup_pickup': {
        this.triggerTone('triangle', 587.33, 622.25, now, 0.1, 0.18);
        this.triggerTone('sine', 880, 932.33, now + 0.065, 0.16, 0.2);
        break;
      }
      case 'emp_fired': {
        this.triggerTone('sawtooth', 1120, 190, now, 0.22, 0.18);
        this.triggerTone('square', 740, 260, now, 0.12, 0.08);
        break;
      }
      case 'emp_hit': {
        this.triggerTone('sawtooth', 260, 58, now, 0.34, 0.24);
        this.triggerTone('square', 920, 140, now, 0.18, 0.12);
        this.triggerNoiseBurst('bandpass', 1100, 2.2, now, 0.24, 0.18);
        break;
      }
      case 'shield_active': {
        this.triggerTone('sine', 329.63, 440, now, 0.28, 0.16);
        this.triggerTone('triangle', 493.88, 659.25, now + 0.03, 0.3, 0.14);
        break;
      }
      case 'shield_block': {
        this.triggerTone('triangle', 987.77, 1479.98, now, 0.14, 0.2);
        this.triggerTone('sine', 659.25, 523.25, now + 0.04, 0.22, 0.16);
        break;
      }
      case 'shockwave': {
        this.triggerTone('sine', 145, 34, now, 0.42, 0.32);
        this.triggerNoiseBurst('lowpass', 720, 1.2, now, 0.36, 0.26);
        break;
      }
      case 'ramp_launch': {
        this.triggerTone('triangle', 220, 680, now, 0.28, 0.18);
        this.triggerNoiseBurst('bandpass', 900, 1.5, now, 0.26, 0.14);
        break;
      }
      case 'boost_pad': {
        this.triggerTone('sawtooth', 360, 920, now, 0.2, 0.16);
        this.triggerNoiseBurst('bandpass', 1350, 1.8, now, 0.18, 0.15);
        break;
      }
      case 'lap': {
        this.triggerTone('triangle', 659.25, 659.25, now, 0.12, 0.18);
        this.triggerTone('triangle', 987.77, 987.77, now + 0.09, 0.24, 0.2);
        break;
      }
      case 'finish': {
        this.triggerTone('triangle', 523.25, 523.25, now, 0.18, 0.18);
        this.triggerTone('triangle', 659.25, 659.25, now + 0.09, 0.2, 0.18);
        this.triggerTone('triangle', 783.99, 783.99, now + 0.18, 0.28, 0.18);
        this.triggerTone('sine', 1046.5, 1046.5, now + 0.27, 0.48, 0.22);
        break;
      }
    }
  }

  private triggerTone(
    type: OscillatorType,
    startFreq: number,
    endFreq: number,
    startTime: number,
    duration: number,
    peakGain: number
  ): void {
    if (!this.ctx || !this.masterGain) return;

    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(Math.max(20, startFreq), startTime);
    if (endFreq !== startFreq) {
      osc.frequency.exponentialRampToValueAtTime(
        Math.max(20, endFreq),
        startTime + duration
      );
    }

    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.linearRampToValueAtTime(peakGain, startTime + Math.min(0.015, duration * 0.2));
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

    osc.connect(gain);
    gain.connect(this.masterGain);

    osc.onended = () => {
      try {
        osc.disconnect();
        gain.disconnect();
      } catch {
        // Ignore already-disconnected nodes
      }
    };

    osc.start(startTime);
    osc.stop(startTime + duration + 0.02);
  }

  private triggerNoiseBurst(
    filterType: BiquadFilterType,
    filterFreq: number,
    q: number,
    startTime: number,
    duration: number,
    peakGain: number
  ): void {
    if (!this.ctx || !this.masterGain || !this.noiseBuffer) return;

    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;

    const filter = this.ctx.createBiquadFilter();
    filter.type = filterType;
    filter.frequency.setValueAtTime(filterFreq, startTime);
    filter.Q.setValueAtTime(q, startTime);

    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.linearRampToValueAtTime(peakGain, startTime + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

    src.connect(filter);
    filter.connect(gain);
    gain.connect(this.masterGain);

    src.onended = () => {
      try {
        src.disconnect();
        filter.disconnect();
        gain.disconnect();
      } catch {
        // Ignore already-disconnected nodes
      }
    };

    src.start(startTime);
    src.stop(startTime + duration + 0.02);
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.initialized = false;

    const stopNode = (node: OscillatorNode | AudioBufferSourceNode | null): void => {
      if (!node) return;
      try {
        node.stop();
      } catch {
        // Ignore if not started or already stopped
      }
      try {
        node.disconnect();
      } catch {
        // Ignore disconnect errors
      }
    };

    stopNode(this.oscA);
    stopNode(this.oscB);
    stopNode(this.oscC);
    stopNode(this.noiseSource);

    const disconnectNode = (node: AudioNode | null): void => {
      if (!node) return;
      try {
        node.disconnect();
      } catch {
        // Ignore disconnect errors
      }
    };

    disconnectNode(this.engineFilter);
    disconnectNode(this.shaperNode);
    disconnectNode(this.engineGain);
    disconnectNode(this.tireFilter);
    disconnectNode(this.tireGain);
    disconnectNode(this.nitroFilter);
    disconnectNode(this.nitroGain);
    disconnectNode(this.windFilter);
    disconnectNode(this.windGain);
    disconnectNode(this.masterGain);
    disconnectNode(this.compressor);

    this.oscA = null;
    this.oscB = null;
    this.oscC = null;
    this.noiseSource = null;
    this.noiseBuffer = null;
    this.engineFilter = null;
    this.shaperNode = null;
    this.engineGain = null;
    this.tireFilter = null;
    this.tireGain = null;
    this.nitroFilter = null;
    this.nitroGain = null;
    this.windFilter = null;
    this.windGain = null;
    this.masterGain = null;
    this.compressor = null;
    this.lastGear = 0;
    this.wasBoosting = false;
    this.lastUpshiftTime = -1;
    this.upshiftBarkUntil = 0;

    if (this.ctx) {
      const ctx = this.ctx;
      this.ctx = null;
      if (ctx.state !== 'closed') {
        void ctx.close().catch(() => {});
      }
    }
  }
}
