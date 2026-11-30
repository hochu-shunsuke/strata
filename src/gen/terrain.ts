import { Perlin, fbm2, fbm3 } from './noise.ts';
import { subSeed } from './rng.ts';
import { type Climate, spline } from './spline.ts';

/**
 * 地形の式（issue #18）。Minecraft と同じつながりの木（docs/minecraft-components.md）、数値はすべて自分で決めたもの。
 *
 *   2D の値（大陸度 c・侵食度 e・ねじれ w → 峰と谷 pv）
 *     → 入れ子のスプライン: offset（だいたいの高さ H、m）・factor（坂の強さ。ここでは逆数の「伸び」S m で持つ）・jaggedness（峰の荒さ）
 *     → depth = (H − y) / D                       … 世界の y の坂 ＋ offset（D は坂の尺度）
 *     → sloped = 4 × quarter_negative( factor × (depth ＋ 荒さ) ) ＋ 3D ノイズ
 *              = 地面の上: (H − y) / S ＋ ノイズ　　地面の下: 4 (H − y) / S ＋ ノイズ
 *     → 上下の端の slide → squeeze                （正 = 岩）
 *
 * quarter_negative × 4 が「地面の下は固く（4 倍の坂）、上は柔らかく」する。ノイズは地面の上に崖・張り出しを足すが、
 * 上へ行くほど坂に勝てなくなるので、浮く塊は地面のすぐ上にしかできず、ほぼ張り出しとつながる。
 */

export const SEA_LEVEL = 0;
/** 川の底（海面より下。谷の帯の底に海の水が入る＝Minecraft と同じ海面の川）。 */
const RIVER = -5;
/** 峰の荒さの振れ幅（m）。 */
const JAG_AMP = 60;
/** 世界の天井と底（slide）。飛べる高さの上限にもなる。 */
export const WORLD_TOP = 640;
export const WORLD_BOTTOM = -96;
const SLIDE = 24;
/** 3D ノイズの強さの標準。上げるほど張り出しが増える（浮く塊は少し増える）。 */
export const NOISE_AMP = 1.5;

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
  [-0.1, spline('e', [[-1, spline('pv', [[-1, 4, 0], [0, 12, 0], [1, 30, 0]]), 0], [0, 10, 0], [1, 4, 0]]), 0],
  [
    0.2,
    spline('e', [
      [-1, spline('pv', [[-1, 6, 0], [0, 40, 0], [1, 90, 0]]), 0],
      [-0.4, spline('pv', [[-1, 6, 0], [1, 45, 0]]), 0],
      [0, 18, 0],
      [0.25, 10, 0],
      [0.4, 10, 0],
      [1, 5, 0],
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

  /** 3D ノイズの強さ（比較用に変えられる） */
  readonly amp: number;

  constructor(seed: number, amp = NOISE_AMP) {
    this.seed = seed;
    this.amp = amp;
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
      // jaggedness × half_negative(荒さのノイズ): 正の側だけ伸ばし、負の側は半分に（ギザギザの峰が上に伸びる）
      const n = fbm2(this.nJag, x / 140, z / 140, 4);
      h += jag * JAG_AMP * (n < 0 ? n * 0.5 : n) * 2;
    }
    out.h = h;
    out.s = Math.max(3, STRETCH.at(cl));
    out.t = fbm2(this.nT, x / 7000, z / 7000, 3) * 1.4 - Math.max(0, h) / 420;
    // 台地: 侵食度が 0.25..0.4 のあたり
    const e = cl.e;
    out.mesa = e < 0.15 || e > 0.5 ? 0 : e < 0.25 ? (e - 0.15) / 0.1 : e < 0.4 ? 1 : (0.5 - e) / 0.1;
    return out;
  }

  /** 3D のノイズ（base_3d_noise に当たる。-1..1 くらい）。縦を横より細かくして、崖と棚を作る。 */
  noise3(x: number, y: number, z: number): number {
    return fbm3(this.n3, x / 90, y / 40, z / 90, 3) * this.amp;
  }

  /** 地面の上下を分けない部分（sloped_cheese）。 */
  sloped(x: number, y: number, z: number, col: Column): number {
    const a = (col.h - y) / col.s; // factor × depth
    return (a < 0 ? a : 4 * a) + this.noise3(x, y, z); // 4 × quarter_negative(a)
  }

  /** 密度（正 = 岩）。粗い格子の点で呼ぶ。squeeze は補間の後（finish）。 */
  density(x: number, y: number, z: number, col: Column): number {
    let d = this.sloped(x, y, z, col);
    // 上下の端の slide: 天井へ近づくほど空気に、底へ近づくほど岩に寄せる
    if (y > WORLD_TOP - SLIDE) {
      const k = Math.min(1, (y - (WORLD_TOP - SLIDE)) / SLIDE);
      d = d + (-1 - d) * k;
    } else if (y < WORLD_BOTTOM + SLIDE) {
      const k = Math.min(1, (WORLD_BOTTOM + SLIDE - y) / SLIDE);
      d = d + (1 - d) * k;
    }
    return d;
  }

  /**
   * 地表の高さ（一番上の岩、一覧 A10）。式から上の限りを見積もり（ノイズは最大でも伸び S × 1.3 しか持ち上げない）、
   * 4m ずつ下りて岩に当たったら、間を 4 回二分して詰める。高さマップ版・地面に立つ・遠景に使う。
   */
  surfaceHeight(x: number, z: number, col: Column): number {
    let y = Math.min(WORLD_TOP, col.h + col.s * 1.3 + 4);
    let prev = this.density(x, y, z, col);
    if (prev > 0) return y;
    const floor = col.h - col.s * 0.4 - 8;
    while (y > floor) {
      const y2 = y - 4;
      const d = this.density(x, y2, z, col);
      if (d > 0) {
        let lo = y2, hi = y;
        for (let i = 0; i < 4; i++) {
          const m = (lo + hi) / 2;
          if (this.density(x, m, z, col) > 0) lo = m;
          else hi = m;
        }
        return (lo + hi) / 2;
      }
      prev = d;
      y = y2;
    }
    return floor;
  }
}

/** squeeze: [-1, 1] に挟んで x/2 − x³/24。符号は変えない（面の位置は同じ）。値を丸めて補間の偏りを抑える。 */
export function squeeze(d: number): number {
  const x = d < -1 ? -1 : d > 1 ? 1 : d;
  return x / 2 - (x * x * x) / 24;
}

export const newColumn = (): Column => ({ h: 0, s: 1, t: 0, mesa: 0 });
