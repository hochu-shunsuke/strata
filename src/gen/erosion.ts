/**
 * This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
 * If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Advanced Terrain Erosion Filter: copyright (c) 2025 Rune Skovbo Johansen
 * （https://blog.runevision.com/2026/03/fast-and-gorgeous-erosion-filter.html）。
 * Luke Mitchell の C# 版（https://github.com/lpmitchell/AdvancedTerrainErosion、MPL-2.0）を読んで TypeScript に移したもの。
 *
 * strata での変更（issue #57）:
 * - 決定性のため sin・cos・exp を使わず、四則演算と floor だけの近似（下の fcos・fsin・fexp）。docs/traps.md
 * - 乱数は strata の hash1
 * - 座標は m。高さ・傾きも m と m/m。fadeTarget（谷 −1 〜 峰 +1）は呼ぶ側が渡す
 *
 * 仕組み: 地面の傾きの向きに沿った縞（Phacelle ノイズ: 4×4 の升目の中心をずらして混ぜた cos/sin の波）を、段ごとに細かくしながら
 * 前の段の溝の向きを足して重ねる → 枝分かれする沢と尾根。平らな所・前の段の尾根と谷の筋では、高さに応じた目標（fadeTarget）へ寄せる。
 */
import { hash1 } from './rng.ts';

const TAU = 6.283185307179586;

/** cos（周期を [-π, π] に戻してから多項式。誤差 1e-6 ほど）。 */
export function fcos(x: number): number {
  let t = x / TAU;
  t -= Math.floor(t + 0.5); // −0.5..0.5
  const y = t * TAU; // −π..π
  // cos(y) = 1 − 2 sin²(y/2)
  const s = fsinPi(y * 0.5);
  return 1 - 2 * s * s;
}
export function fsin(x: number): number {
  let t = x / TAU;
  t -= Math.floor(t + 0.5);
  const y = t * TAU;
  // sin(y) = 2 sin(y/2) cos(y/2)
  const h = y * 0.5;
  const s = fsinPi(h);
  return 2 * s * Math.sqrt(Math.max(0, 1 - s * s)) * (Math.abs(h) > 1.5707963267948966 ? -1 : 1);
}
/** sin(x)、|x| ≤ π/2（テイラー 11 次）。 */
function fsinPi(x: number): number {
  const x2 = x * x;
  return x * (1 + x2 * (-1 / 6 + x2 * (1 / 120 + x2 * (-1 / 5040 + x2 * (1 / 362880 + x2 * (-1 / 39916800))))));
}
/** exp(x)、x ≤ 0 想定（(1 + x/1024)^1024 を 10 回 2 乗で）。 */
function fexp(x: number): number {
  let y = 1 + x / 1024;
  if (y <= 0) return 0;
  for (let i = 0; i < 10; i++) y *= y;
  return y;
}

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const easeOut = (t: number) => {
  const v = 1 - clamp01(t);
  return 1 - v * v;
};
/** 1 − (1 − t)^pw。pw は整数か 0.5 刻み（pow を使わない） */
const powInv = (t: number, pw: number) => {
  const v = 1 - clamp01(t);
  let r = 1;
  let k = pw;
  while (k >= 1) {
    r *= v;
    k -= 1;
  }
  if (k > 0) r *= Math.sqrt(v);
  return 1 - r;
};
const smoothStart = (t: number, s: number) => (t >= s ? t - 0.5 * s : (0.5 * t * t) / s);

const ph = { c: 0, s: 0, zx: 0, zz: 0 };
/**
 * 直前の erosion() の「尾根と沢の地図」（−1 沢の底 〜 +1 尾根、各段の値を深さで重み付けした平均）。
 * 地面の色（雪は沢に溜まり尾根で飛ばされる・沢の底のがれ）に使う。点ごとの値なので近くと遠景で同じ
 */
export let erosionRidge = 0;

/** Phacelle ノイズ: 向き (dx, dz)（単位）に沿う縞。c = cos の波、s = sin の波、(zx, zz) = 縞を横切る向き × 周波数（升目の単位）。 */
function phacelle(seed: number, px: number, pz: number, dx: number, dz: number, cellScale: number, offset: number, normalization: number): void {
  const sx = -dz * cellScale * TAU, sz = dx * cellScale * TAU;
  const off = offset * TAU;
  const ix = Math.floor(px), iz = Math.floor(pz);
  const fx = px - ix, fz = pz - iz;
  let cx = 0, cz = 0, wsum = 0;
  for (let i = -1; i <= 2; i++)
    for (let j = -1; j <= 2; j++) {
      const id = Math.imul(ix + i, 73856093) ^ Math.imul(iz + j, 19349663);
      const rx = (hash1(seed, id) * 2 - 1) * 0.5, rz = (hash1(seed + 1, id) * 2 - 1) * 0.5;
      const vx = fx - i - rx, vz = fz - j - rz;
      const sqd = vx * vx + vz * vz;
      const w = Math.max(0, fexp(-2 * sqd) - 0.01111);
      if (w <= 0) continue;
      wsum += w;
      const a = vx * sx + vz * sz + off;
      cx += fcos(a) * w;
      cz += fsin(a) * w;
    }
  const ixp = wsum > 0 ? cx / wsum : 0, izp = wsum > 0 ? cz / wsum : 0;
  const mag = Math.max(1 - normalization, Math.sqrt(ixp * ixp + izp * izp));
  ph.c = ixp / mag;
  ph.s = izp / mag;
  ph.zx = sx;
  ph.zz = sz;
}

export interface ErosionParams {
  /** 一番大きい沢の間隔（m） */
  scale: number;
  /** 強さ（深さ ＝ 強さ × 間隔） */
  strength: number;
  gullyWeight: number;
  detail: number;
  /** [峰の丸め, 谷の丸め, 入力の丸めの倍率, 段ごとの丸めの倍率] */
  rounding: [number, number, number, number];
  /** [入力の傾きの効き始め, 段の傾きの効き始め, 尾根の地図, 尾根の地図（段）] */
  onset: [number, number, number, number];
  /** [仮の傾きの大きさ, 仮の傾きを混ぜる割合] */
  assumedSlope: [number, number];
  cellScale: number;
  octaves: number;
  gain: number;
  lacunarity: number;
  normalization: number;
}

/** README の例と同じ値（座標の単位だけ m に合わせる: scale と strength は呼ぶ側で） */
export const EROSION_DEFAULTS: Omit<ErosionParams, 'scale' | 'strength'> = {
  gullyWeight: 0.5,
  detail: 1.5,
  rounding: [0.1, 0, 0.1, 2],
  onset: [1.25, 1.25, 2.8, 1.5],
  assumedSlope: [0.7, 1],
  cellScale: 0.7,
  octaves: 5,
  gain: 0.5,
  lacunarity: 2,
  normalization: 0.5,
};

/**
 * 高さ h（m）・傾き (gx, gz)（m/m）・高さの目標 fadeTarget（谷 −1 〜 峰 +1）から、侵食の足し分（m）と、
 * 平均を戻す分（magnitude × −0.65。全体が上がりすぎないように、元の C# 版の TerrainHeightOffset と同じ）を足した値を返す。
 */
export function erosion(seed: number, x: number, z: number, gx: number, gz: number, fadeTarget: number, p: ErosionParams): number {
  let strength = p.strength * p.scale;
  let fade = Math.max(-1, Math.min(1, fadeTarget));
  let freq = 1 / (p.scale * p.cellScale);
  const slopeLength = Math.max(Math.sqrt(gx * gx + gz * gz), 1e-10);
  let magnitude = 0;
  let roundingMult = 1;
  const roundingForInput = (p.rounding[1] + (p.rounding[0] - p.rounding[1]) * clamp01(fade + 0.5)) * p.rounding[2];
  let combiMask = easeOut(smoothStart(slopeLength * p.onset[0], roundingForInput * p.onset[0]));
  // 溝の向き: 元の傾きと「仮の傾き」を混ぜる
  let gsx = gx + ((gx / slopeLength) * p.assumedSlope[0] - gx) * p.assumedSlope[1];
  let gsz = gz + ((gz / slopeLength) * p.assumedSlope[0] - gz) * p.assumedSlope[1];
  let dh = 0;
  for (let o = 0; o < p.octaves; o++) {
    const gl = Math.sqrt(gsx * gsx + gsz * gsz);
    const ndx = gl > 1e-10 ? gsx / gl : 0, ndz = gl > 1e-10 ? gsz / gl : 0;
    phacelle(seed + o * 7919, x * freq, z * freq, ndx, ndz, p.cellScale, 0.25, p.normalization);
    const zx = ph.zx * -freq, zz = ph.zz * -freq;
    const sloping = Math.abs(ph.s);
    const sgn = ph.s >= 0 ? 1 : -1;
    gsx += sgn * zx * strength * p.gullyWeight;
    gsz += sgn * zz * strength * p.gullyWeight;
    // 高さだけ使う（傾きの足し分は出さない）
    const faded = fade + (ph.c * p.gullyWeight - fade) * combiMask;
    dh += faded * strength;
    magnitude += strength;
    fade = faded;
    const roundingForOctave = (p.rounding[1] + (p.rounding[0] - p.rounding[1]) * clamp01(ph.c + 0.5)) * roundingMult;
    const newMask = easeOut(smoothStart(sloping * p.onset[1], roundingForOctave * p.onset[1]));
    combiMask = powInv(combiMask, p.detail) * newMask;
    strength *= p.gain;
    freq *= p.lacunarity;
    roundingMult *= p.rounding[3];
  }
  erosionRidge = magnitude > 0 ? dh / magnitude : 0;
  return dh - 0.65 * magnitude;
}
