import { mulberry32 } from '../gen/rng.ts';

/**
 * 音の数値の計算（AudioContext に頼らない純粋な関数）。audio/dspWorker.ts が裏で呼ぶ（issue #36、2026-11-30）:
 * 前は島に入った瞬間（VISIT）に画面側でノイズ・響き・ループの継ぎ目・足音の切り出しを計算し、スマホ想定で 0.3 秒ほど画面が止まっていた。
 * 画面側は、できた数を AudioBuffer に写すだけ。
 */

/** ホワイト／ブラウンノイズのループ用。継ぎ目でプチッと鳴らないよう、末尾を先頭へ重ねてから切る。 */
export function noiseData(sampleRate: number, seconds: number, kind: 'white' | 'brown'): Float32Array {
  const n = Math.floor(sampleRate * seconds);
  const fade = Math.floor(sampleRate * 0.08);
  const rand = mulberry32(kind === 'white' ? 0x5eed : 0xc0ffee);
  const tmp = new Float32Array(n + fade);
  if (kind === 'white') {
    for (let i = 0; i < tmp.length; i++) tmp[i] = rand() * 2 - 1;
  } else {
    // 一次の積分で低域に寄せる。風と海鳴りの土台。
    let last = 0;
    for (let i = 0; i < tmp.length; i++) {
      last = (last + 0.02 * (rand() * 2 - 1)) / 1.02;
      tmp[i] = last * 3.2;
    }
    let mean = 0;
    for (let i = 0; i < tmp.length; i++) mean += tmp[i];
    mean /= tmp.length;
    for (let i = 0; i < tmp.length; i++) tmp[i] -= mean;
  }
  const data = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (i < fade) {
      const t = i / fade;
      data[i] = tmp[i] * t + tmp[n + i] * (1 - t);
    } else {
      data[i] = tmp[i];
    }
  }
  return data;
}

/** ノイズを指数で減衰させただけの簡易インパルス応答（左右 2 本）。屋外の広がりが出る。 */
export function impulseData(sampleRate: number, seconds: number, decay: number): [Float32Array, Float32Array] {
  const n = Math.floor(sampleRate * seconds);
  const rand = mulberry32(0xbeef);
  const out: [Float32Array, Float32Array] = [new Float32Array(n), new Float32Array(n)];
  for (const data of out) for (let i = 0; i < n; i++) data[i] = (rand() * 2 - 1) * Math.pow(1 - i / n, decay);
  return out;
}

/** 録音をループ用に: 末尾 fade 秒を先頭へ等パワーで重ねて、その分を切る。 */
export function loopData(x: Float32Array, sampleRate: number, fade: number): Float32Array {
  const f = Math.min(Math.floor(sampleRate * fade), Math.floor(x.length / 4));
  const n = x.length - f;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (i < f) {
      // 等パワーで重ねる（音量が継ぎ目でへこまないように）。
      const t = i / f;
      out[i] = x[i] * Math.sin(t * Math.PI * 0.5) + x[n + i] * Math.cos(t * Math.PI * 0.5);
    } else out[i] = x[i];
  }
  return out;
}

/** 1 歩の音の数（AudioBuffer にする前）。attack は一番大きい所の少し前（秒）。 */
export interface StepData {
  data: Float32Array;
  attack: number;
}

/**
 * 足音の録音から、1 歩ずつの音を切り出す（2026-11-30）。足音の録音は何歩か続けて歩いたものなので、
 * 音の立ち上がり（包絡が周りより急に大きくなる所）を見つけ、静かな所までさかのぼった点から、次の立ち上がりの手前まで（最大 0.32 秒）を 1 歩とする。
 */
export function sliceStepsData(x: Float32Array, sr: number): StepData[] {
  // 包絡（10ms の平均の絶対値）を 5ms ごとに。
  const hop = Math.floor(sr * 0.005);
  const win = Math.floor(sr * 0.01);
  const env: number[] = [];
  for (let i = 0; i + win < x.length; i += hop) {
    let s = 0;
    for (let j = 0; j < win; j++) s += Math.abs(x[i + j]);
    env.push(s / win);
  }
  const sorted = [...env].sort((a, b) => a - b);
  const floor = sorted[Math.floor(sorted.length * 0.5)];
  const loud = sorted[Math.floor(sorted.length * 0.97)];
  const th = floor + (loud - floor) * 0.35;
  // 立ち上がり: しきい値を越え、40ms 前より 2 倍以上大きく、前の立ち上がりから 0.28 秒以上離れている所。
  const onsets: number[] = [];
  const minGap = Math.floor(0.28 / 0.005);
  for (let k = 8; k < env.length; k++) {
    if (env[k] > th && env[k] > env[k - 8] * 2 && (onsets.length === 0 || k - onsets[onsets.length - 1] > minGap)) onsets.push(k);
  }
  // 立ち上がりから時間をさかのぼり、静かな所（床から 15% の高さ）まで戻った点を始まりにする（最大 0.15 秒）。
  // 草のように、足の着く音が小さく、その後の擦れる音が大きい録音では、大きい方を立ち上がりと見なして
  // 踏んだ瞬間を取りこぼし、遅れて「シュー」と鳴った（利用者の指摘、2026-11-30）。
  const quiet = floor + (loud - floor) * 0.15;
  const back = Math.floor(0.15 / 0.005);
  const starts = onsets.map((k, n) => {
    const limit = Math.max(n > 0 ? onsets[n - 1] + 4 : 0, k - back);
    let j = k;
    while (j > limit && env[j - 1] > quiet) j--;
    return j;
  });
  const out: StepData[] = [];
  for (let n = 0; n < starts.length; n++) {
    const s = Math.max(0, starts[n] * hop - Math.floor(sr * 0.01));
    const nextS = n + 1 < starts.length ? starts[n + 1] * hop - Math.floor(sr * 0.02) : x.length;
    // 1 歩は 0.32 秒まで（後ろの擦れる音を長く残さない）。
    const e = Math.min(x.length, s + Math.floor(sr * 0.32), nextS);
    if (e - s < sr * 0.08) continue;
    const d = new Float32Array(e - s);
    for (let i = 0; i < e - s; i++) {
      // 終わりの 60ms を絞る（切った所でプチッと鳴らないように）。
      const tail = Math.min(1, (e - s - i) / (sr * 0.06));
      d[i] = x[s + i] * tail;
    }
    // 着地で鳴らし始める所: 最初の 0.2 秒で一番大きい所の 0.015 秒前（草は足が着いてから擦れる音が大きく、
    // 立ち上がりから鳴らすとドンが約 0.09 秒遅れて聞こえた。利用者の指摘）。
    let pk = 0, pi = 0;
    for (let i = 0; i < Math.min(e - s, Math.floor(sr * 0.2)); i++) if (Math.abs(x[s + i]) > pk) { pk = Math.abs(x[s + i]); pi = i; }
    out.push({ data: d, attack: Math.max(0, pi / sr - 0.015) });
  }
  // 大きさをそろえる（一番大きい所を 0.9 に）。
  for (const { data } of out) {
    let pk = 1e-6;
    for (const v of data) pk = Math.max(pk, Math.abs(v));
    for (let i = 0; i < data.length; i++) data[i] *= 0.9 / pk;
  }
  return out;
}
