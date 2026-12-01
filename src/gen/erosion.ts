import { hash1 } from './rng.ts';

/**
 * 侵食の模様（issue #57）。Rune Skovbo Johansen「Fast and Gorgeous Erosion Filter」（2026-03、
 * https://blog.runevision.com/2026/03/fast-and-gorgeous-erosion-filter.html）の考え方を、説明から自分で書いたもの（コードは写していない）。
 *
 * 地面の傾きの向きに沿って走る縞（溝と尾根）を、升目ごとにずらした中心で作って近くの升目どうし混ぜる。
 * 細かい段（オクターブ）では、前の段までの傾きを足した向きに縞を作るので、沢が枝分かれする。
 * 平らな所（傾きが小さい所）と、前の段の尾根・谷の筋の上では、細かい段を弱める（平地に模様を出さない・尾根を鋭く残す）。
 * 点ごとに計算できる（チャンクに分けても継ぎ目が出ない）。
 *
 * 決定性: 縞は三角関数の代わりに、周期の三角波をなめらかにした多項式で作る（sin/cos を使わない: docs/traps.md）。
 */

/** 周期 1 の「cos らしい」波（t の小数部で、+1 → −1 → +1）と、その傾き（t について）。 */
function wave(t: number, out: { c: number; s: number }): void {
  const f = t - Math.floor(t); // 0..1
  // 0..0.5 で 1 → −1、0.5..1 で −1 → 1 を 3 次でなめらかに
  const u = f < 0.5 ? f * 2 : (1 - f) * 2; // 0..1..0
  const k = u * u * (3 - 2 * u);
  out.c = 1 - 2 * k;
  // 傾き dc/dt
  // 傾きは振れ幅 1 にそろえた「sin らしい」値（c と s で円の上の点になるように）
  out.s = (f < 0.5 ? 1 : -1) * 4 * u * (1 - u);
}

const tmp = { c: 0, s: 0 };

export interface ErosionParams {
  /** 一番大きい段の升目の大きさ（m） */
  cell: number;
  /** 段の数 */
  octaves: number;
  /** 一番大きい段の深さ（m） */
  amp: number;
  /** 細かい段を急な所だけに残す強さ（整数。大きいほど平らな所の細かい模様が消える。pow を使わないため整数） */
  detail: number;
  /** この傾きで模様が出きる（m/m） */
  fullSlope: number;
  /** 段ごとの深さの減り方（0.5 で、どの段も同じ傾き。小さいほど細かい段が弱い） */
  gain: number;
  /** 沢の深さの上限（升目の大きさに対して）。本物の沢は間隔の 1〜2 割の深さ */
  depthPerCell: number;
}

/**
 * (x, z) での侵食の高さの足し分（m）。gx・gz は元の地面の傾き（m/m）。
 */
export function erosion(seed: number, x: number, z: number, gx: number, gz: number, p: ErosionParams): number {
  let h = 0;
  let sx = gx, sz = gz; // 向きに使う傾き（元の地面 ＋ これまでの段の溝）
  let mask = 1;
  let amp = p.amp, cell = p.cell;
  for (let o = 0; o < p.octaves; o++) {
    const slope = Math.sqrt(sx * sx + sz * sz);
    // 平らな所は向きが決まらない → 模様を弱める（ease_out）
    const t = Math.min(1, slope / p.fullSlope);
    const m = 1 - (1 - t) * (1 - t);
    let inv1 = 1;
    for (let k = 0; k < p.detail; k++) inv1 *= 1 - mask;
    mask = (1 - inv1) * m;
    if (mask < 0.02) break;
    // 縞は傾きの向き（d）に沿って走り、横切る向き（n）に並ぶ
    const inv = slope > 1e-6 ? 1 / slope : 0;
    const dx = sx * inv, dz = sz * inv;
    const nx = -dz, nz = dx;
    const gi = Math.floor(x / cell), gj = Math.floor(z / cell);
    let C = 0, S = 0, W = 0;
    for (let dj = -1; dj <= 1; dj++)
      for (let di = -1; di <= 1; di++) {
        const id = Math.imul(gi + di, 73856093) ^ Math.imul(gj + dj, 19349663) ^ Math.imul(o + 1, 83492791);
        const qx = (gi + di + hash1(seed, id)) * cell, qz = (gj + dj + hash1(seed + 1, id)) * cell;
        const ex = x - qx, ez = z - qz;
        const d2 = (ex * ex + ez * ez) / (cell * cell);
        if (d2 >= 2.25) continue;
        const w0 = 1 - d2 / 2.25;
        const w = w0 * w0 * w0;
        // 縞の位置: 中心を通る尾根から、横切る向きに測る（1 升目に縞 1 本）
        wave((ex * nx + ez * nz) / cell, tmp);
        C += w * tmp.c;
        S += w * tmp.s;
        W += w;
      }
    if (W <= 0) break;
    C /= W;
    S /= W;
    // 混ぜると振れ幅が縮むので、長さを 2 倍して 1 で切る（半分より長いものだけ元に戻す）
    const len = Math.sqrt(C * C + S * S);
    if (len > 1e-6) {
      const f = Math.min(1, len * 2) / len;
      C *= f;
      S *= f;
    }
    const a = Math.min(amp, cell * p.depthPerCell);
    h += a * C * mask;
    // 次の段の向き: 溝の傾きを足す（溝はまっすぐに: 傾きは符号だけ使う）
    const slopeAcross = (a / cell) * (S >= 0 ? 1 : -1) * 2;
    sx += nx * slopeAcross * mask;
    sz += nz * slopeAcross * mask;
    amp *= p.gain;
    cell *= 0.5;
  }
  return h;
}
