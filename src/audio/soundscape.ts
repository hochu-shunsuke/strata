import * as THREE from 'three';
import { mulberry32 } from '../gen/rng.ts';
import { clamp, smoothstep } from './mathUtil.ts';
import type { SoundTerrain as Terrain } from './terrainAdapter.ts';
import { gustAt } from './wind.ts';
import { windStrength } from '../render/weather.ts';
import type { AudioEngine } from './engine.ts';
import { Music } from './music.ts';
import { type StepSound, toStepSounds } from './steps.ts';
import { dsp } from './dspClient.ts';

/**
 * 島の音（issue #13、2026-11-30）。利用者が聞き比べのページ（/sounds.html）で選んだ録音と、合成の風・BGM。
 * **聞こえる物は、見えている土地から決める。** 周りの土地（海・湖・川・樹冠）を 0.2 秒ごとに引き、
 * 層ごとの大きさと、音の来る向き（左右）を決める。
 *
 *   島中の環境音  録音 bed（夜明けの鳥と遠い海）。どこでも薄く。高く飛ぶと少し下がる
 *   風           合成（ブラウンノイズ → 低域通過、突風で開く）。高い所・開けた所・速く飛ぶほど。尾根では細い唸り
 *   浜の波       録音 beach。浜の近くほど大きく、遠いほど高い音から消える
 *   川           録音 stream。幅・水面の下り・距離から。遠いほどこもる
 *   （湖の岸の音は今は無し。選んだ録音が表示の要る CC BY で、表示を出すくらいなら無しでいい、と利用者。CC0 で良いものが見つかれば足す）
 *   泳ぐ音       録音 swim（POOL SWIMMING R-L、CC0）。泳いでいる間だけ、速さで大きく
 *   足音         録音 step-<地面>（草・砂・岩・雪・浅い水・森の床）から 1 歩ずつ切り出し、1 歩ごとに足元の地面で選ぶ
 *   BGM          合成（ゆっくり移ろう和音、audio/music.ts）。B で入れる・切る
 * 森の葉ずれは入れない（本物の森は静かで、鳥の声くらいだった。利用者）。録音は public/sounds/（出どころは CREDITS.txt）。
 */

/** 周りを引く距離（m）と向きの数。 */
const RADII = [10, 30, 70, 150] as const;
const DIRS = 8;
/** 土地を引き直す間隔（秒）。 */
const SAMPLE_EVERY = 0.2;
/** BGM の大きさ。 */
const MUSIC_VOLUME = 0.385; // 0.55 の 7 割（利用者「BGM は 7 割くらいに」）

/** 足音の大きさ。 */
const STEP_VOLUME = 0.3;
export type StepSurface = 'grass' | 'sand' | 'rock' | 'snow' | 'water' | 'leaves';
const STEP_SURFACES: StepSurface[] = ['grass', 'sand', 'rock', 'snow', 'water', 'leaves'];
/**
 * 1 歩の長さ（秒）。この後 0.05 秒で絞る。草は短く（ザーザーと伸びず、ザッザッと切れるように。利用者、2026-11-30）。
 * 切り出しの上限は 0.32 秒（audio/steps.ts）なので、それより長い値は効かない。
 */
const STEP_LENGTH: Record<StepSurface, number> = { grass: 0.18, sand: 0.32, rock: 0.32, snow: 0.32, water: 0.32, leaves: 0.32 };

/** 足元の地面（覆う割合 world/landState.ts と、浅い水）。 */
function stepSurfaceAt(t: Terrain, x: number, z: number): StepSurface {
  const h = t.heightAt(x, z);
  const lake = t.waterLevelAt(x, z);
  if (h < 0.05 || (Number.isFinite(lake) && lake > h + 0.03)) return 'water';
  const c = t.coverAt(x, z, h, t.temperatureAt(x, z, h), t.moistureAt(x, z));
  if (c.snow > 0.45) return 'snow';
  if (c.sand > 0.4) return 'sand';
  if (c.bare - c.sand > 0.45) return 'rock';
  if (c.canopy > 0.5) return 'leaves';
  return 'grass';
}

interface Voice {
  gain: GainNode;
  pan: StereoPannerNode;
}

export interface Listener {
  x: number;
  y: number;
  z: number;
  /** 視線の水平の向き（単位ベクトル）。左右の振り分けに使う。 */
  forwardX: number;
  forwardZ: number;
  /** 地面からの高さ（m）。 */
  altitude: number;
  /** 動く速さ（m/s）。 */
  speed: number;
  /** 泳いでいるか。 */
  swimming: boolean;
}

export class Soundscape {
  private readonly e: AudioEngine;
  private readonly rand = mulberry32(0x50a11d);
  private readonly wind: Voice;
  private readonly windFilter: BiquadFilterNode;
  private readonly howl: Voice;
  private readonly howlFilter: BiquadFilterNode;
  private readonly bed: Voice;
  private readonly beach: Voice;
  private readonly beachLp: BiquadFilterNode;
  private readonly river: Voice;
  private readonly riverLp: BiquadFilterNode;
  private readonly swim: Voice;
  /** 足音（地面ごとに、録音から切り出した 1 歩の音）。 */
  private readonly steps = new Map<StepSurface, StepSound[]>();
  private lastStep = -1;
  private readonly music: Music;
  private musicOn = true;

  private sinceSample = Infinity;
  private readonly riverOut = new Float32Array(5);

  /** 直前に引いた周りの様子。 */
  private readonly env = {
    canopy: 0,
    seaX: 0,
    seaZ: 0,
    sea: 0,
    seaDist: Infinity,
    lakeX: 0,
    lakeZ: 0,
    lakeDist: Infinity,
    canopyX: 0,
    canopyZ: 0,
    height: 0,
  };

  constructor(engine: AudioEngine, seed: number) {
    this.e = engine;
    const ctx = engine.ctx;

    // 風。
    this.windFilter = ctx.createBiquadFilter();
    this.windFilter.type = 'lowpass';
    this.windFilter.frequency.value = 300;
    this.windFilter.Q.value = 0.6;
    this.wind = this.voice(0.15);
    this.windFilter.connect(this.wind.gain);
    engine.loopNoise('brown', this.rand, this.windFilter);
    // 風の唸り（尾根の強い突風だけ）。
    this.howlFilter = ctx.createBiquadFilter();
    this.howlFilter.type = 'bandpass';
    this.howlFilter.frequency.value = 700;
    this.howlFilter.Q.value = 30;
    this.howl = this.voice(0.3);
    this.howlFilter.connect(this.howl.gain);
    engine.loopNoise('white', this.rand, this.howlFilter);

    // 録音（読めた物から鳴る）。遠い浜・川は高い音から消える（低域通過を距離で閉じる）。
    this.bed = this.voice(0.2);
    this.beach = this.voice(0.35);
    this.beachLp = ctx.createBiquadFilter();
    this.beachLp.type = 'lowpass';
    this.beachLp.frequency.value = 16000;
    this.beachLp.connect(this.beach.gain);
    this.river = this.voice(0.3);
    this.riverLp = ctx.createBiquadFilter();
    this.riverLp.type = 'lowpass';
    this.riverLp.frequency.value = 16000;
    this.riverLp.connect(this.river.gain);
    const base = import.meta.env.BASE_URL + 'sounds/';
    const attach = (name: string, to: AudioNode) =>
      engine
        .loadLoop(base + name + '.mp3')
        .then((buf) => engine.loop(buf, this.rand).connect(to))
        .catch(() => {});
    void attach('bed', this.bed.gain);
    void attach('beach', this.beachLp);
    void attach('stream', this.riverLp);
    this.swim = this.voice(0.15);
    void attach('swim', this.swim.gain);

    for (const s of STEP_SURFACES) {
      fetch(base + 'step-' + s + '.mp3')
        .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(String(r.status)))))
        .then((b) => engine.ctx.decodeAudioData(b))
        // 1 歩ずつの切り出しは裏の Worker で（issue #36）。
        .then((buf) => dsp.steps({ x: buf.getChannelData(0).slice(), sampleRate: buf.sampleRate }).then((steps) => this.steps.set(s, toStepSounds(engine.ctx, steps, buf.sampleRate))))
        .catch(() => {});
    }
    this.music = new Music(engine, seed);
  }

  /**
   * 1 歩（controller の onFootstep）。足元の地面を見て、その地面の 1 歩の音から選ぶ（同じ音が続かないように）。
   * 大きさと高さを少し振る。録音がまだ無い地面は草の音で代わりにする。
   */
  footstep(intensity: number, terrain: Terrain, x: number, z: number, fromAttack = false): void {
    const surf = stepSurfaceAt(terrain, x, z);
    const list = this.steps.get(surf) ?? this.steps.get('grass');
    if (!list || list.length === 0) return;
    const ctx = this.e.ctx;
    let k = Math.floor(this.rand() * list.length);
    if (k === this.lastStep && list.length > 1) k = (k + 1) % list.length;
    this.lastStep = k;
    const src = ctx.createBufferSource();
    src.buffer = list[k].buffer;
    src.playbackRate.value = 0.94 + this.rand() * 0.12;
    const g = ctx.createGain();
    const vol = STEP_VOLUME * (0.6 + 0.4 * intensity) * (0.85 + this.rand() * 0.15);
    const now = ctx.currentTime;
    const len = this.steps.has(surf) ? STEP_LENGTH[surf] : STEP_LENGTH.grass;
    g.gain.setValueAtTime(vol, now);
    g.gain.setValueAtTime(vol, now + len);
    g.gain.linearRampToValueAtTime(0, now + len + 0.05);
    src.connect(g).connect(this.e.master);
    // 着地は音の立ち上がりから（歩くときは静かな所からの自然な入り）。
    src.start(now, fromAttack ? list[k].attack : 0);
    src.stop(now + len + 0.06);
  }

  /** 着地（controller の onLand）。両足の 2 歩を少しずらして、普段より大きめに。 */
  land(intensity: number, terrain: Terrain, x: number, z: number): void {
    // 立ち上がりから鳴らし、2 歩目のずれは 0.03〜0.045 秒（長いとドンが後ろへ引っ張られて遅れて聞こえた。利用者の指摘）。
    const k = Math.min(1.6, 0.9 + intensity);
    this.footstep(k, terrain, x, z, true);
    window.setTimeout(() => this.footstep(k * 0.8, terrain, x, z, true), 30 + this.rand() * 15);
  }

  /** BGM を入れる・切る。今の状態を返す。 */
  setMusic(on: boolean): void {
    this.musicOn = on;
  }

  toggleMusic(): boolean {
    this.musicOn = !this.musicOn;
    return this.musicOn;
  }

  /** 音量 → 左右 → 出口（と響き）。 */
  private voice(reverb: number): Voice {
    const ctx = this.e.ctx;
    const gain = ctx.createGain();
    gain.gain.value = 0;
    const pan = ctx.createStereoPanner();
    gain.connect(pan);
    pan.connect(this.e.master);
    if (reverb > 0) {
      const send = ctx.createGain();
      send.gain.value = reverb;
      pan.connect(send).connect(this.e.reverbSend);
    }
    return { gain, pan };
  }

  update(dt: number, l: Listener, terrain: Terrain, elapsed: number): void {
    this.sinceSample += dt;
    if (this.sinceSample >= SAMPLE_EVERY) {
      this.sinceSample = 0;
      this.sample(l, terrain);
    }
    const env = this.env;
    const now = this.e.ctx.currentTime;
    const gust = gustAt(elapsed);
    // 地上らしさ: 高く飛ぶほど地面の音は遠のく。
    const ground = smoothstep(120, 15, l.altitude);
    const rightX = -l.forwardZ;
    const rightZ = l.forwardX;
    const panOf = (dx: number, dz: number) => {
      const d = Math.hypot(dx, dz);
      return d < 1e-3 ? 0 : clamp(((dx * rightX + dz * rightZ) / d) * 0.8, -0.8, 0.8);
    };
    const set = (v: Voice, gain: number, pan: number, tau = 0.35) => {
      v.gain.gain.setTargetAtTime(gain, now, tau);
      v.pan.pan.setTargetAtTime(pan, now, 0.25);
    };

    // 島中の環境音: どこでも薄く。高く飛ぶと少し下がる。
    set(this.bed, 0.16 * (0.5 + 0.5 * ground), 0, 1);

    // 風: 開けた所・高い所・速く飛ぶほど。森の中は弱い。ずっと鳴る床の音なので小さく。
    const open = 1 - env.canopy * 0.75;
    const exposure = clamp(0.25 + smoothstep(0, 350, env.height) * 0.45 + smoothstep(4, 150, l.altitude) * 0.5, 0, 1.2) * open;
    const flight = smoothstep(6, 112, l.speed);
    // 風の強さ（render/weather.ts、1 が今まで）で、突風の分だけ大きく・高く。
    const ws = windStrength();
    // 強風でも 0.105 を越えない（耳につく。stroll の飛行風と同じ上限）。
    set(this.wind, Math.min(0.105, 0.004 + 0.03 * ws * exposure * gust * gust + 0.07 * flight * flight), 0, 0.8);
    this.windFilter.frequency.setTargetAtTime(160 + 380 * Math.min(ws, 1.6) * gust * exposure + 300 * flight, now, 0.8);
    const late = gustAt(elapsed - 1);
    set(this.howl, 0.02 * Math.min(ws, 2) * smoothstep(0.55, 1.05, exposure) * late * late * late, 0, 0.5);
    this.howlFilter.frequency.setTargetAtTime(500 + 600 * late, now, 0.4);

    // 浜の波: 浜の近くほど大きく、遠いほどこもる。海の多さでも少し。
    const shore = smoothstep(160, 6, env.seaDist);
    set(this.beach, 0.42 * shore * (0.5 + 0.5 * env.sea) * (0.35 + 0.65 * ground), panOf(env.seaX, env.seaZ));
    this.beachLp.frequency.setTargetAtTime(900 + 14000 * smoothstep(110, 8, env.seaDist), now, 0.5);

    // 川: 幅・下り・距離。遠いほどこもる。
    const r = this.riverOut;
    const loud = clamp(r[0] / 6, 0, 1.5);
    set(this.river, 0.4 * Math.sqrt(loud / 1.5) * ground, panOf(r[1], r[2]), 0.5);
    this.riverLp.frequency.setTargetAtTime(1500 + 14000 * smoothstep(50, 3, r[3]), now, 0.5);


    // 泳ぐ音: 泳いでいる間だけ。止まっていても水をかく音が少し残る。
    set(this.swim, l.swimming ? 0.32 * (0.35 + 0.65 * smoothstep(0.3, 3, l.speed)) : 0, 0, 0.25);

    this.music.set(this.musicOn, MUSIC_VOLUME);
  }

  /** 世界から出たとき（休憩）に BGM の和音を止める。 */
  pause(): void {
    this.music.set(false, 0);
  }

  /** 周りの土地を引く。向きは聞き手からの相対（m）。 */
  private sample(l: Listener, terrain: Terrain): void {
    const env = this.env;
    let seaW = 0, seaX = 0, seaZ = 0, seaDist = Infinity;
    let lakeDist = Infinity, lakeX = 0, lakeZ = 0;
    let canW = 0, can = 0, canX = 0, canZ = 0;
    const here = terrain.heightAt(l.x, l.z);
    env.height = Math.max(0, here);
    const look = (dx: number, dz: number, r: number) => {
      const x = l.x + dx;
      const z = l.z + dz;
      const h = terrain.heightAt(x, z);
      const lake = terrain.lakeLevelAt(x, z);
      if (lake > h + 0.1) {
        if (r < lakeDist) {
          lakeDist = r;
          lakeX = dx;
          lakeZ = dz;
        }
        return;
      }
      if (h < -0.3) {
        const w = 1 / (1 + (r / 60) * (r / 60));
        seaW += w;
        seaX += dx * w;
        seaZ += dz * w;
        if (r < seaDist) seaDist = r;
        return;
      }
      if (r > 40) return;
      const c = terrain.coverAt(x, z, h, terrain.temperatureAt(x, z, h), terrain.moistureAt(x, z)).canopy;
      const w = 1 / (1 + r / 12);
      canW += w;
      can += c * w;
      canX += dx * c * w;
      canZ += dz * c * w;
    };
    look(0, 0, 0);
    for (let k = 0; k < DIRS; k++) {
      const a = (k / DIRS) * Math.PI * 2;
      const cx = Math.cos(a);
      const cz = Math.sin(a);
      for (const r of RADII) look(cx * r, cz * r, r);
    }
    // 海は面の広がりで聞こえるので、全部の点の中の割合を「海の多さ」にする。
    env.sea = clamp(seaW / 6, 0, 1);
    env.seaX = seaW > 0 ? seaX / seaW : 0;
    env.seaZ = seaW > 0 ? seaZ / seaW : 0;
    env.seaDist = seaDist;
    env.lakeDist = lakeDist;
    env.lakeX = lakeX;
    env.lakeZ = lakeZ;
    env.canopy = canW > 0 ? can / canW : 0;
    env.canopyX = can > 0 ? canX / can : 0;
    env.canopyZ = can > 0 ? canZ / can : 0;
    terrain.riverSoundAt(l.x, l.z, 160, this.riverOut);
  }
}

/** カメラから聞き手を作る（使い回す）。 */
const FWD = new THREE.Vector3();
export function listenerFrom(camera: THREE.Camera, altitude: number, speed: number, swimming: boolean, out: Listener): Listener {
  camera.getWorldDirection(FWD);
  const f = Math.hypot(FWD.x, FWD.z) || 1;
  out.x = camera.position.x;
  out.y = camera.position.y;
  out.z = camera.position.z;
  out.forwardX = FWD.x / f;
  out.forwardZ = FWD.z / f;
  out.altitude = altitude;
  out.speed = speed;
  out.swimming = swimming;
  return out;
}
