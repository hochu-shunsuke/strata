import { dsp } from './dspClient.ts';

/**
 * 音の土台（stroll の src/audio/engine.ts から、2026-11-29）。音は全部その場で合成する。
 * 音声ファイルを持たないので、島と同じく URL ひとつで完結する。
 */
export class AudioEngine {
  readonly ctx: AudioContext;
  /** 環境音・効果音の最終段。 */
  readonly master: GainNode;
  /** 屋外らしい響きを足すための送り先。 */
  readonly reverbSend: GainNode;
  /** ノイズのループ用（裏の Worker が作る。できるまでは鳴らさない）。 */
  private readonly noise: Record<'white' | 'brown', Promise<AudioBuffer>>;
  private muted = false;
  private active = 0;

  constructor() {
    this.ctx = new AudioContext();
    // 急に大きな音が出ても割れないように、最後に軽く抑える。
    const limiter = this.ctx.createDynamicsCompressor();
    limiter.threshold.value = -10;
    limiter.knee.value = 8;
    limiter.ratio.value = 4;
    limiter.connect(this.ctx.destination);
    this.master = this.ctx.createGain();
    this.master.gain.value = 0;
    this.master.connect(limiter);

    // 響きとノイズの数は裏の Worker で作る（issue #36: 島に入った瞬間に画面側で 60 万点ほど計算して止まっていた）。
    const convolver = this.ctx.createConvolver();
    const sr = this.ctx.sampleRate;
    void dsp.impulse({ sampleRate: sr, seconds: 1.9, decay: 2.6 }).then(([l, r]) => {
      const buf = this.ctx.createBuffer(2, l.length, sr);
      buf.copyToChannel(l as Float32Array<ArrayBuffer>, 0);
      buf.copyToChannel(r as Float32Array<ArrayBuffer>, 1);
      convolver.buffer = buf;
    });
    convolver.connect(this.master);
    this.reverbSend = this.ctx.createGain();
    this.reverbSend.gain.value = 0.35;
    this.reverbSend.connect(convolver);

    const noise = (seconds: number, kind: 'white' | 'brown') =>
      dsp.noise({ sampleRate: sr, seconds, kind }).then((d) => {
        const buf = this.ctx.createBuffer(1, d.length, sr);
        buf.copyToChannel(d as Float32Array<ArrayBuffer>, 0);
        return buf;
      });
    this.noise = { white: noise(3, 'white'), brown: noise(6, 'brown') };
  }

  /** 用意したバッファをループ再生する（開始位置はずらす）。 */
  loop(buf: AudioBuffer, rand: () => number): AudioBufferSourceNode {
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    src.start(0, rand() * buf.duration);
    return src;
  }

  /** ブラウザの制限があるので、必ずクリック・タップの中から呼ぶこと。 */
  resume(): void {
    if (this.ctx.state !== 'running') void this.ctx.resume().catch(() => {});
  }

  /** ループ再生するノイズ源を to につなぐ（ノイズができたら鳴り始める）。開始位置をずらして、重ねたときの癖を消す。 */
  loopNoise(kind: 'white' | 'brown', rand: () => number, to: AudioNode): void {
    void this.noise[kind].then((buf) => {
      const src = this.ctx.createBufferSource();
      src.buffer = buf;
      src.loop = true;
      src.start(0, rand() * buf.duration);
      src.connect(to);
    });
  }

  /**
   * 録音を読み込み、ループ用に継ぎ目を消す（末尾 fade 秒を先頭へ重ねて、その分を切る）。
   * 録音は public/sounds/（CC0。出どころは CREDITS.txt）。
   */
  async loadLoop(url: string, fade = 2): Promise<AudioBuffer> {
    const res = await fetch(url);
    const src = await this.ctx.decodeAudioData(await res.arrayBuffer());
    const sr = src.sampleRate;
    // 継ぎ目の計算は裏の Worker で（audio/dsp.ts の loopData）。
    const out = await dsp.loop({ x: src.getChannelData(0).slice(), sampleRate: sr, fade });
    const buf = this.ctx.createBuffer(1, out.length, sr);
    buf.copyToChannel(out as Float32Array<ArrayBuffer>, 0);
    return buf;
  }

  /** 世界に入っている間だけ鳴らす（休憩中・見渡す画面では静かに下げる）。 */
  setActive(on: boolean): void {
    this.active = on ? 1 : 0;
    this.apply();
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.apply();
  }

  toggleMute(): boolean {
    this.muted = !this.muted;
    this.apply();
    return this.muted;
  }

  get isMuted(): boolean {
    return this.muted;
  }

  private apply(): void {
    this.master.gain.setTargetAtTime(this.muted ? 0 : this.active, this.ctx.currentTime, this.active ? 0.6 : 0.25);
  }
}
