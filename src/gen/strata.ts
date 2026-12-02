import { fcos, fsin } from './erosion.ts';
import { Perlin } from './noise.ts';
import { subSeed } from './rng.ts';

/**
 * 地層（#57 岩場の形）。形（terrain.ts）と色（color.ts）が同じ式を使い、段と色の帯を揃える。
 *
 * 成り立ち: 堆積岩は厚さの違う層が積み重なり、地殻の動きで少し傾いている。急な山腹では、硬い層は崩れにくく崖として残り、
 * 柔らかい層は削れて緩い棚になる（差別侵食。グランドキャニオン・ドロミテの段々）。花崗岩のような塊の岩には層が無く、なめらかな一枚岩になる。
 *
 * 形は「傾いた地層の面の高さ s」の周期関数で高さを波打たせる: h' = h − Σ k T sin(2π s / T) / 2π。
 * 傾きは元の (1 − Σ k cos) 倍で、崖では 1.8 倍・棚では 0.2 倍。段はなめらか（折れ目なし）で、横の幅は 4m の格子の数倍
 * なので、メッシュの階段（歯）にならない（docs/traps.md）。
 */
// 層は厚く（48m）: 段の横の周期は 傾き 0.6 で 80m。遠景（16m おき）でも描け、近くと遠景で段が出たり消えたりしない
// （22m では近くのチャンクだけに段が並び、四角い継ぎ目になった）。本物の崖の帯も数十〜数百 m
const T1 = 48;
const T2 = 29;
const K1 = 0.55;
const K2 = 0.12;

export class Strata {
  private readonly n: Perlin;
  constructor(seed: number) {
    this.n = new Perlin(subSeed(seed, 41));
  }

  /** 堆積岩の度合い（0 = 花崗岩などの塊の岩、1 = 層のある岩）。地方ごと（7km のまだら）。 */
  sedimentary(x: number, z: number): number {
    const v = this.n.noise2(x / 7000 + 3.7, z / 7000 - 8.1);
    const t = Math.min(1, Math.max(0, (v + 0.05) / 0.3));
    return t * t * (3 - 2 * t);
  }

  /** 傾いた地層の面の高さ（m）。地層は地方ごとに数度（最大 7°）傾く。 */
  level(x: number, y: number, z: number): number {
    const dx = this.n.noise2(x / 9000 + 1.1, z / 9000) * 0.12, dz = this.n.noise2(x / 9000, z / 9000 + 7.3) * 0.12;
    return y + x * dx + z * dz;
  }

  /**
   * 層の位相（周期 1 で 1 層）。層の厚さを高さで揺らし（約 38〜58m）、同じ厚さの縞にしない。
   * 位相の進み方は常に正（1/T1 ± 0.6/T1）なので、層の順番は崩れない
   */
  private phase(s: number): number {
    return s / T1 + 0.6 * this.n.noise2(s / 140 + 0.37, 19.1) * (140 / T1) / (2 * Math.PI) * 0.9;
  }

  /** 層ごとの崖の強さ（0.25〜1）。硬い層が厚く続く所と、ほとんど段の無い所がある。横にも数百 m で変わる。 */
  private amp(s: number, x: number, z: number): number {
    const v = this.n.noise2(s / 90 - 5.3, 3.3) * 0.8 + this.n.noise2(x / 600 + 9.1, z / 600 - 2.7) * 0.6;
    const t = Math.min(1, Math.max(0, (v + 0.4) / 0.9));
    return 0.25 + 0.75 * t * t * (3 - 2 * t);
  }

  /** 段の高さの足し分（m）。k は効かせる強さ（0..1）。 */
  offset(s: number, k: number, x: number, z: number): number {
    const p = this.phase(s);
    const a = this.amp(s, x, z);
    return (-k * a * (K1 * T1 * fsin(2 * Math.PI * p) + K2 * T2 * fsin(2 * Math.PI * p * (T1 / T2) + 1.3))) / (2 * Math.PI);
  }

  /** 硬さ（−1 柔らかい棚 〜 +1 硬い崖）。段の傾きの倍率の向き。色に使う。 */
  hardness(s: number, x: number, z: number): number {
    const p = this.phase(s);
    return (-(K1 * fcos(2 * Math.PI * p) + K2 * fcos(2 * Math.PI * p * (T1 / T2) + 1.3)) / (K1 + K2)) * this.amp(s, x, z);
  }
}
