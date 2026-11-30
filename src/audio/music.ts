import type { AudioEngine } from './engine.ts';

/**
 * 合成の BGM（2026-11-30、利用者が聞き比べのページ /sounds.html で選んだ「ゆっくり移ろう和音」）。
 * D の五音音階から 3〜4 音を選び、8〜12 秒ごとに少しずつ入れ替える。柔らかい音（三角波を低域通過）・
 * ゆっくり立ち上がって消える・こだま。乱数の種は島の合言葉から（島ごとに少し違う流れ、繰り返さない）。
 * 表示・音は決定性の決まりの外（同じ島でも開くたびに同じとは限らない。種は流れの癖を揃えるだけ）。
 */
const SCALE = [62, 64, 66, 69, 71, 74, 76, 78, 81]; // D の五音（MIDI）

export class Music {
  private readonly e: AudioEngine;
  private readonly out: GainNode;
  private seed: number;
  private timer = 0;
  private on = false;

  constructor(engine: AudioEngine, seed: number) {
    this.e = engine;
    this.seed = seed >>> 0 || 1;
    const ctx = engine.ctx;
    this.out = ctx.createGain();
    this.out.gain.value = 0;
    // こだま（短い遅れの繰り返し）で広がりを出す。
    const delay = ctx.createDelay(2);
    delay.delayTime.value = 0.45;
    const fb = ctx.createGain();
    fb.gain.value = 0.35;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 1800;
    this.out.connect(engine.master);
    this.out.connect(delay).connect(lp).connect(fb).connect(delay);
    lp.connect(engine.master);
  }

  private rnd(): number {
    this.seed = (Math.imul(this.seed, 1664525) + 1013904223) >>> 0;
    return this.seed / 4294967296;
  }

  /** 鳴らす・止める（止めるときは今の和音が消えていくのを待つ）。 */
  set(on: boolean, volume: number): void {
    const ctx = this.e.ctx;
    this.out.gain.setTargetAtTime(on ? volume : 0, ctx.currentTime, on ? 1.5 : 0.8);
    if (on && !this.on) {
      this.on = true;
      this.step();
    } else if (!on && this.on) {
      this.on = false;
      clearTimeout(this.timer);
    }
  }

  private step = (): void => {
    if (!this.on) return;
    const ctx = this.e.ctx;
    const now = ctx.currentTime;
    const n = 3 + Math.floor(this.rnd() * 2);
    const root = Math.floor(this.rnd() * 4);
    for (let i = 0; i < n; i++) {
      const note = SCALE[Math.min(SCALE.length - 1, root + i * 2 + Math.floor(this.rnd() * 2))] - (i === 0 ? 12 : 0);
      const o = ctx.createOscillator();
      o.type = 'triangle';
      o.frequency.value = 440 * Math.pow(2, (note - 69) / 12);
      o.detune.value = (this.rnd() - 0.5) * 8;
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 900 + this.rnd() * 600;
      const g = ctx.createGain();
      const t0 = now + i * (0.4 + this.rnd() * 0.8);
      const dur = 9 + this.rnd() * 4;
      g.gain.setValueAtTime(0, t0);
      g.gain.linearRampToValueAtTime(0.12 / n, t0 + 2.5);
      g.gain.setTargetAtTime(0, t0 + dur - 3, 1.2);
      o.connect(lp).connect(g).connect(this.out);
      o.start(t0);
      o.stop(t0 + dur + 4);
    }
    this.timer = window.setTimeout(this.step, (8 + this.rnd() * 4) * 1000);
  };
}
