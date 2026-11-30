import { Perlin, fbm2, fbm3 } from './noise.ts';
import { subSeed } from './rng.ts';
import { type Climate, spline } from './spline.ts';

/**
 * 地形の式（試作、issue #2）。作りは Minecraft と同じ流れ、数値はすべて自分で決めたもの（docs/minecraft-worldgen.md）。
 *
 *   2D の値（大陸度 c・侵食度 e・ねじれ w → 峰と谷 pv）
 *     → 入れ子のスプラインで「だいたいの高さ H」「縦の伸び S（m）」「荒さ J」
 *     → 3D の密度 = (H − y) / S + 3D ノイズ      （正 = 岩）
 *
 * S が大きい所ほど 3D ノイズが地面を大きく動かし、崖・張り出しが出る。
 * 高さマップ版は同じ式から「張り出しの無い地面」を作る: y = H + S × 3D ノイズ(x, H, z)。
 * 2 つの違いは「張り出しを持てるか」だけになるので、並べて比べられる。
 */

export const SEA_LEVEL = 0;
/** 川の底（海面より下。谷の帯の底に海の水が入る＝Minecraft と同じ海面の川）。 */
const RIVER = -5;
/** 峰の荒さの振れ幅（m）。 */
const JAG_AMP = 70;

/** 谷の帯（pv が -1 に近い所）を川へ落とし、それ以外は rest の高さ（base からの差）を通る pv のスプライン。 */
function valley(base: number, rest: readonly [number, number][]) {
  return spline('pv', [
    [-1, RIVER, 0],
    [-0.82, base - 2, 0],
    ...rest.map(([pv, h]) => [pv, base + h, 0] as const),
  ]);
}

/** 内陸の高さ: 侵食度で地形の種類を切り替え、それぞれ峰と谷で高さを決める。base は土台の高さ、k は起伏の倍率。 */
function inland(base: number, k: number) {
  return spline('e', [
    // 山脈（削られていない）
    [-1, valley(base, [[-0.4, 30 * k], [0.2, 150 * k], [1, 360 * k]]), 0],
    [-0.45, valley(base, [[-0.4, 20 * k], [0.3, 90 * k], [1, 170 * k]]), 0],
    // 丘陵
    [-0.05, valley(base, [[-0.3, 8 * k], [0.5, 50 * k], [1, 65 * k]]), 0],
    // 台地（谷の帯で一気に川まで落ちる＝峡谷の壁）
    [0.25, valley(base, [[-0.55, 85 * k], [1, 95 * k]]), 0],
    [0.4, valley(base, [[-0.55, 85 * k], [1, 95 * k]]), 0],
    // 平原
    [0.55, valley(base, [[0, 6 * k], [1, 14 * k]]), 0],
    [1, valley(base, [[0, 2], [1, 4]]), 0],
  ]);
}

/** だいたいの高さ（m）。 */
const OFFSET = spline('c', [
  [-1, -80, 0],
  [-0.5, -35, 0],
  [-0.22, -8, 0],
  [-0.12, inland(1.5, 0.25), 0],
  [0, inland(6, 0.6), 0],
  [0.3, inland(28, 1), 0],
  [0.7, inland(55, 1.3), 0],
]);

/** 縦の伸び（m）。3D ノイズが地面をどれだけ動かすか。谷は小さく（川筋をきれいに）、山の峰は大きく。 */
const STRETCH = spline('c', [
  [-0.3, 6, 0],
  [-0.1, spline('e', [[-1, spline('pv', [[-1, 4, 0], [0, 10, 0], [1, 26, 0]]), 0], [0, 10, 0], [1, 4, 0]]), 0],
  [
    0.2,
    spline('e', [
      [-1, spline('pv', [[-1, 5, 0], [0, 22, 0], [1, 55, 0]]), 0],
      [-0.4, spline('pv', [[-1, 5, 0], [1, 30, 0]]), 0],
      [0, 14, 0],
      [0.25, 8, 0],
      [0.4, 8, 0],
      [1, 4, 0],
    ]),
    0,
  ],
]);

/** 峰の荒さ（0..1）。削られていない山の、峰の側だけ。 */
const JAG = spline('c', [
  [-0.1, 0, 0],
  [0.05, spline('e', [[-1, spline('pv', [[0, 0, 0], [0.4, 0.6, 0], [1, 1, 0]]), 0], [-0.45, spline('pv', [[0, 0, 0], [1, 0.45, 0]]), 0], [0, 0, 0]]), 0],
]);

export interface Column {
  /** だいたいの高さ（荒さ込み、m） */
  h: number;
  /** 縦の伸び（m） */
  s: number;
  /** 気温（-1..1、高さで下がる） */
  t: number;
  /** 台地らしさ（地層の色に使う、0..1） */
  mesa: number;
}

export class Terrain {
  private readonly nC: Perlin;
  private readonly nE: Perlin;
  private readonly nW: Perlin;
  private readonly nT: Perlin;
  private readonly nWarp: Perlin;
  private readonly nJag: Perlin;
  private readonly n3: Perlin;
  readonly seed: number;
  private readonly cl: Climate = { c: 0, e: 0, w: 0, pv: 0 };

  constructor(seed: number) {
    this.seed = seed;
    this.nC = new Perlin(subSeed(seed, 1));
    this.nE = new Perlin(subSeed(seed, 2));
    this.nW = new Perlin(subSeed(seed, 3));
    this.nT = new Perlin(subSeed(seed, 4));
    this.nWarp = new Perlin(subSeed(seed, 5));
    this.nJag = new Perlin(subSeed(seed, 6));
    this.n3 = new Perlin(subSeed(seed, 7));
  }

  /** 2D の値。座標を少しゆがめて（domain warp）、等高線が丸くならないようにする。 */
  climate(x: number, z: number): Climate {
    const wx = x + fbm2(this.nWarp, x / 1400, z / 1400, 3) * 260;
    const wz = z + fbm2(this.nWarp, x / 1400 + 31.7, z / 1400 - 12.9, 3) * 260;
    const cl = this.cl;
    cl.c = fbm2(this.nC, wx / 5200, wz / 5200, 5) * 1.6 + 0.08;
    cl.e = fbm2(this.nE, wx / 2600, wz / 2600, 4) * 1.7;
    cl.w = fbm2(this.nW, wx / 2200, wz / 2200, 4) * 1.5;
    // 峰と谷 = ねじれの折り返し（三角波）。w = 0 の線が谷、|w| = 2/3 が峰。
    cl.pv = 1 - Math.abs(3 * Math.abs(cl.w) - 2);
    return cl;
  }

  column(x: number, z: number, out: Column): Column {
    const cl = this.climate(x, z);
    const jag = JAG.at(cl);
    let h = OFFSET.at(cl);
    if (jag > 0) {
      // 尾根型のノイズ（1 − |n|）の 2 乗: 尖った峰の稜線
      const r = 1 - Math.abs(fbm2(this.nJag, x / 230, z / 230, 4));
      h += jag * JAG_AMP * r * r;
    }
    out.h = h;
    out.s = Math.max(3, STRETCH.at(cl));
    out.t = fbm2(this.nT, x / 7000, z / 7000, 3) * 1.4 - Math.max(0, h) / 420;
    // 台地: 侵食度が 0.25..0.4 のあたり
    const e = cl.e;
    out.mesa = e < 0.15 || e > 0.5 ? 0 : e < 0.25 ? (e - 0.15) / 0.1 : e < 0.4 ? 1 : (0.5 - e) / 0.1;
    return out;
  }

  /** 3D のノイズ（-1..1 くらい）。横 110m・縦 70m の大きさ。 */
  noise3(x: number, y: number, z: number): number {
    return fbm3(this.n3, x / 110, y / 70, z / 110, 3);
  }

  /** 密度（正 = 岩）。col はその (x, z) の column。 */
  density(x: number, y: number, z: number, col: Column): number {
    return (col.h - y) / col.s + this.noise3(x, y, z);
  }

  /**
   * 3D を本気で使う版の縦の伸び（試作、#2）: 山と峰（もとの伸びが 10m を越える所）だけ最大 3 倍。川筋と平地はそのまま。
   */
  wildStretch(col: Column): number {
    const k = Math.min(1, Math.max(0, (col.s - 10) / 30));
    return col.s * (1 + 2 * k * k * (3 - 2 * k));
  }

  /** 3D を本気で使う版の密度: 伸びを大きく、3D ノイズの縦の大きさを半分（35m）に → 張り出し・えぐれ・アーチ。 */
  densityWild(x: number, y: number, z: number, col: Column): number {
    return (col.h - y) / this.wildStretch(col) + fbm3(this.n3, x / 90, y / 35, z / 90, 3);
  }

  /** 高さマップ版の地面: 張り出しの無い、同じ式の地面。 */
  surfaceHeight(x: number, z: number, col: Column): number {
    return col.h + col.s * this.noise3(x, col.h, z);
  }
}

export const newColumn = (): Column => ({ h: 0, s: 1, t: 0, mesa: 0 });
