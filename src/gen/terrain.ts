import { type Noised3, Perlin, erodedFbm, fbm2, fbm3, fbm3d } from './noise.ts';
import { LAKE_CELL, Lakes } from './lake.ts';
import { hash1, subSeed } from './rng.ts';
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
const JAG_AMP = 90;
/** 世界の天井と底（slide）。飛べる高さの上限にもなる。 */
export const WORLD_TOP = 2000;
export const WORLD_BOTTOM = -96;
const SLIDE = 24;
/** 3D ノイズの強さの標準。上げるほど張り出しが増える（浮く塊は少し増える）。 */
export const NOISE_AMP = 1.1;

/** 谷の帯（pv が -1 に近い所）を川へ落とし、それ以外は rest の高さ（base からの差）を通る pv のスプライン。 */
function valley(base: number, rest: readonly [number, number][]) {
  // 谷の断面: 川（海面の下）→ 低い岸（海面の少し上）→ 谷の斜面が土台まで上がる。
  // 川筋を細い溝にすると、平らな土地に掘った溝に見えた。低地の川は広い谷底にあり、岸は低い。
  // 台地では、同じ断面が「谷底 → 崖 → 台地の上」の峡谷になる。
  // 内陸（土台が高い所）では、谷底を海面まで落とさず高く残す（全部の谷が海面までの峡谷になるため。#41・のっぺり対策）。
  // 海に近い所（土台 20m 未満）だけ、谷の底に海面の川が入る
  const inl = Math.min(1, Math.max(0, (base - 20) / 40));
  const floor = (v: number) => v + (base * 0.45 - v) * inl;
  return spline('pv', [
    [-1, floor(RIVER), 0],
    [-0.965, floor(-1.5), 0],
    [-0.94, floor(1.2), 0],
    [-0.86, floor(1.2 + Math.max(0, base - 1.2) * 0.3), 0],
    ...rest.map(([pv, h]) => [pv, base + h, 0] as const),
  ]);
}

/** 内陸の高さ: 侵食度で地形の種類を切り替え、それぞれ峰と谷で高さを決める。base は土台の高さ、k は起伏の倍率。 */
function inland(base: number, k: number) {
  return spline('e', [
    // 山脈（削られていない）
    [-1, valley(base, [[-0.6, 25 * k], [-0.2, 110 * k], [0.3, 260 * k], [1, 360 * k]]), 0],
    [-0.45, valley(base, [[-0.6, 15 * k], [-0.1, 70 * k], [0.4, 140 * k], [1, 170 * k]]), 0],
    // 丘陵
    [-0.05, valley(base, [[-0.3, 12 * k], [0.5, 65 * k], [1, 85 * k]]), 0],
    // 台地（谷の帯で一気に川まで落ちる＝峡谷の壁）
    [0.25, valley(base, [[-0.8, 12 * k], [-0.62, 82 * k], [-0.55, 86 * k], [1, 95 * k]]), 0],
    [0.4, valley(base, [[-0.8, 12 * k], [-0.62, 82 * k], [-0.55, 86 * k], [1, 95 * k]]), 0],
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
  // 海岸: 山がち（侵食度が低い）所は海から急に立ち上がる崖、削られた所は浜
  [-0.145, spline('e', [[-1, -5, 0], [-0.3, -1.5, 0]]), 0],
  [-0.13, spline('e', [[-1, 55, 0], [-0.55, 30, 0], [-0.3, 1.5, 0]]), 0],
  [-0.12, spline('e', [[-1, inland(6, 1), 0], [-0.3, inland(3, 0.3), 0]]), 0],
  // 内陸ほど土台を高く（陸の 26% が海抜 20m 未満で、低い所は必ず海の近くだった）。起伏の倍率も上げる（Tectonic の terrain_scale と同じ考え方）
  [0, inland(14, 1.05), 0],
  [0.3, inland(75, 1.8), 0],
  [0.7, inland(150, 2.6), 0],
  // 奥地のまれな大山脈
  [1.05, inland(260, 3.6), 0],
]);

/**
 * 侵食の模様の振れ幅（m、一覧の「Minecraft に無いもの」）。山ほど大きく、谷・川筋・台地の上・平原は小さく。
 * 大きな形（スプライン）はそのまま、その上に 200〜800m の尾根と沢を足す。
 */
const DETAIL = spline('c', [
  [-0.5, 6, 0],
  [-0.15, 4, 0],
  [
    0.05,
    spline('e', [
      [-1, spline('pv', [[-1, 6, 0], [-0.6, 60, 0], [0.2, 150, 0], [1, 200, 0]]), 0],
      [-0.45, spline('pv', [[-1, 5, 0], [-0.6, 40, 0], [1, 90, 0]]), 0],
      [-0.05, spline('pv', [[-1, 4, 0], [-0.6, 10, 0], [1, 22, 0]]), 0],
      [0.25, 5, 0],
      [0.4, 5, 0],
      [0.55, 3, 0],
      [1, 2, 0],
    ]),
    0,
  ],
  [1.05, spline('e', [[-1, 320, 0], [-0.45, 150, 0], [0, 40, 0], [0.25, 5, 0]]), 0],
]);

/** 縦の伸び（m）。3D ノイズが地面をどれだけ動かすか。谷は小さく（川筋をきれいに）、山の峰は大きく。 */
const STRETCH = spline('c', [
  // 海と浅瀬は小さく（3D ノイズのこぶが浅い海底から顔を出して、砂の小島が点々と出た）
  [-0.3, 3, 0],
  [-0.15, 3, 0],
  [-0.1, spline('e', [[-1, spline('pv', [[-1, 2, 0], [-0.85, 4, 0], [0, 12, 0], [1, 30, 0]]), 0], [0, 10, 0], [1, 4, 0]]), 0],
  [
    0.2,
    spline('e', [
      [-1, spline('pv', [[-1, 2, 0], [-0.85, 6, 0], [0, 40, 0], [1, 90, 0]]), 0],
      [-0.4, spline('pv', [[-1, 2, 0], [-0.85, 6, 0], [1, 45, 0]]), 0],
      [0, spline('pv', [[-1, 2, 0], [-0.85, 18, 0]]), 0],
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
  /** 湿り気（-1..1） */
  hum: number;
  /** この点が湖の円の中なら水面の高さ（m）、外なら NaN */
  lake: number;
  /** 2D の値（バイオームの選択に使う） */
  c: number;
  e: number;
  pv: number;
}

export class Terrain {
  private readonly nC: Perlin;
  private readonly nE: Perlin;
  private readonly nW: Perlin;
  private readonly nT: Perlin;
  private readonly nWarp: Perlin;
  private readonly nJag: Perlin;
  private readonly n3: Perlin;
  private readonly nErode: Perlin;
  private readonly nH: Perlin;
  private readonly nDune: Perlin;
  private readonly nIsle: Perlin;
  private readonly lakes: Lakes;
  private readonly baseTmp = { h: 0, s: 1, t: 0, hum: 0, lake: NaN, c: 0, e: 0, pv: 0 };
  readonly seed: number;
  private readonly cl: Climate = { c: 0, e: 0, w: 0, pv: 0 };

  /** 3D ノイズの強さ（比較用に変えられる） */
  readonly amp: number;

  /** 3D ノイズが地面を上へ・下へ動かせる最大（伸び S に掛ける）。fBm は ±1 を越えないので amp で決まる。 */
  readonly reachUp: number;
  readonly reachDown: number;

  constructor(seed: number, amp = NOISE_AMP) {
    this.seed = seed;
    this.amp = amp;
    this.reachUp = amp * 1.05;
    this.reachDown = (amp * 1.05) / 4;
    this.nC = new Perlin(subSeed(seed, 1));
    this.nE = new Perlin(subSeed(seed, 2));
    this.nW = new Perlin(subSeed(seed, 3));
    this.nT = new Perlin(subSeed(seed, 4));
    this.nWarp = new Perlin(subSeed(seed, 5));
    this.nJag = new Perlin(subSeed(seed, 6));
    this.n3 = new Perlin(subSeed(seed, 7));
    this.nErode = new Perlin(subSeed(seed, 8));
    this.nH = new Perlin(subSeed(seed, 9));
    this.nDune = new Perlin(subSeed(seed, 10));
    this.nIsle = new Perlin(subSeed(seed, 11));
    this.lakes = new Lakes(seed, (x, z) => this.baseColumn(x, z, this.baseTmp));
  }

  /** 2D の値。座標を少しゆがめて（domain warp）、等高線が丸くならないようにする。 */
  climate(x: number, z: number): Climate {
    const wx = x + fbm2(this.nWarp, x / 2400, z / 2400, 3) * 450;
    const wz = z + fbm2(this.nWarp, x / 2400 + 31.7, z / 2400 - 12.9, 3) * 450;
    const cl = this.cl;
    // 大きさ: 大陸 13km・侵食（地方）6km・谷の間隔 3.2km。小さいと、どこも同じように凸凹した（2026-12-01）
    cl.c = fbm2(this.nC, wx / 13000, wz / 13000, 5) * 1.6 + 0.08;
    cl.e = fbm2(this.nE, wx / 9000, wz / 9000, 3) * 2.4;
    // 谷の線を中くらいの揺らぎで曲げる（まっすぐ長い峡谷の壁にしない）
    cl.w = fbm2(this.nW, wx / 3200, wz / 3200, 3) * 1.5 + fbm2(this.nW, x / 420 + 50.3, z / 420 - 7.1, 3) * 0.05;
    // 峰と谷 = ねじれの折り返し（三角波）。w = 0 の線が谷、|w| = 2/3 が峰。
    cl.pv = 1 - Math.abs(3 * Math.abs(cl.w) - 2);
    return cl;
  }

  column(x: number, z: number, out: Column): Column {
    this.baseColumn(x, z, out);
    // 湖（一覧 D3）: 近くの区画の湖の円の中なら、お椀の形に掘り、水面の高さを持たせる
    out.lake = NaN;
    const ci = Math.floor(x / LAKE_CELL), cj = Math.floor(z / LAKE_CELL);
    for (let dj = -1; dj <= 1; dj++)
      for (let di = -1; di <= 1; di++) {
        const lk = this.lakes.cell(ci + di, cj + dj);
        if (!lk) continue;
        const dx = x - lk.x, dz = z - lk.z;
        const d2 = dx * dx + dz * dz;
        if (d2 >= lk.r * lk.r) continue;
        // 岸を入り組ませる: 半径をノイズで ±30% 揺らす。基準を 0.7R にして、揺らしても円（R）の外へ出さない
        const wob = fbm2(this.nWarp, x / 130 + 91.7, z / 130 - 33.1, 3);
        const q = (Math.sqrt(d2) / (lk.r * 0.7)) * (1 + 0.3 * wob);
        const floor = lk.level - lk.depth * (1 - q * q);
        const w = q < 0.55 ? 1 : q > 1 ? 0 : 1 - ((q - 0.55) / 0.45) * ((q - 0.55) / 0.45) * (3 - 2 * ((q - 0.55) / 0.45));
        const carved = out.h + (floor - out.h) * w;
        if (carved < out.h) out.h = carved;
        out.s = out.s + (2 - out.s) * w; // 湖の底は 3D ノイズを弱く
        out.lake = lk.level;
      }
    return out;
  }

  /**
   * 気候に合わせた形の飾り（#41、Minecraft に無いもの）。どれも点ごとに計算できる。
   * - 砂丘: 暑く乾いた平らな陸に、風で並んだ砂の波（尾根のノイズを一方向に引き伸ばす。間隔 約 110m、高さ 14m まで）
   * - フィヨルド: 寒い・山がちな・海に近い谷（峰と谷の谷の帯）を、海面より深く U 字に削る。海の水がそのまま入る
   * - 多島海: 浅い海のまれな地方（9km のまだら）に小島を散らす
   * - 氷山: 寒い外洋に、平らな頂の塊（180m の升目に 1 つまで）。色は color.ts が氷にする
   */
  /** 開発用: その点の形の飾りの重み（探す・測る用）。 */
  landformWeights(x: number, z: number): { dune: number; fjord: number; arch: number; ice: number } {
    const cl = { ...this.climate(x, z) };
    const tb = fbm2(this.nT, x / 15000, z / 15000, 3) * 1.9 + 0.12;
    const hb = fbm2(this.nH, x / 11000, z / 11000, 3) * 1.7;
    const w = { dune: 0, fjord: 0, arch: 0, ice: 0 };
    this.landforms(x, z, 0, tb, hb, cl, w);
    return w;
  }

  private landforms(x: number, z: number, h: number, tb: number, hb: number, cl: Climate, weights?: { dune: number; fjord: number; arch: number; ice: number }): number {
    const ss = (a: number, b: number, v: number) => {
      const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
      return t * t * (3 - 2 * t);
    };
    // 砂丘
    // 本物の砂丘の海（エルグ）: 高さ 20〜50m・間隔 300m 前後。サバンナには出さず、もっと乾いて暑い平原（侵食度 0.45 より上。
    // 台地＝メサの範囲に出すと地層の色になった）だけ
    const dune = ss(-0.35, -0.6, hb) * ss(0.45, 0.7, tb) * ss(0.45, 0.65, cl.e) * ss(-0.08, 0.05, cl.c) * ss(-0.8, -0.6, cl.pv);
    if (weights) weights.dune = dune;
    if (dune > 0.01) {
      const warp = fbm2(this.nWarp, x / 500 + 7.3, z / 500 - 2.9, 2) * 0.9;
      const u = (x * 0.8 + z * 0.6) / 300 + warp, v = (-x * 0.6 + z * 0.8) / 1500;
      const crest = 1 - Math.abs(this.nDune.noise2(u, v));
      // 小さな砂の波を重ねる（大きな砂丘の背に、細かい筋）
      const small = 1 - Math.abs(this.nDune.noise2(u * 3.7 + 11.1, v * 2.3));
      const big = 0.6 + 0.4 * fbm2(this.nDune, x / 2500, z / 2500, 2);
      h += dune * (38 * big * crest * crest + 4 * small * small);
    }
    // フィヨルド
    // フィヨルドの地方（寒い・山がち・海に近い）: 谷の外の山を持ち上げて壁を高くし、谷は海面より深く U 字に削る
    const fjRegion = ss(-0.15, -0.45, tb) * ss(-0.1, -0.4, cl.e) * ss(0.35, 0.1, cl.c) * ss(-0.12, -0.05, cl.c);
    const fj = fjRegion * ss(-0.72, -0.92, cl.pv);
    if (weights) weights.fjord = fj;
    if (fjRegion > 0.01) {
      h += 160 * fjRegion * ss(-0.9, -0.55, cl.pv);
      if (fj > 0.01) h += (-55 - h) * fj;
    }
    // 多島海（浅い海の、まれな地方）
    const shallow = ss(-0.6, -0.4, cl.c) * ss(-0.1, -0.2, cl.c);
    if (shallow > 0.01) {
      const arch = ss(0.35, 0.55, fbm2(this.nDune, x / 9000 - 40.1, z / 9000 + 12.7, 3));
      if (arch > 0.01) {
        const isl = fbm2(this.nIsle, x / 650, z / 650, 4);
        if (weights) weights.arch = arch * shallow;
        // 島は緑の丘（平たい砂州にしない）
        const target = -8 + Math.max(0, isl + 0.02) * 220;
        h += (target - h) * arch * shallow;
      }
    }
    // 氷山（寒い外洋）
    const coldSea = ss(-0.3, -0.6, tb) * ss(-0.3, -0.45, cl.c);
    if (weights) weights.ice = coldSea;
    if (coldSea > 0.01) {
      const C = 180, gi = Math.floor(x / C), gj = Math.floor(z / C);
      let berg = -Infinity;
      for (let dj = -1; dj <= 1; dj++)
        for (let di = -1; di <= 1; di++) {
          const id = Math.imul(gi + di, 73856093) ^ Math.imul(gj + dj, 19349663);
          if (hash1(this.seed ^ 0x1ce, id) > 0.22 * coldSea) continue;
          const px = (gi + di + 0.2 + 0.6 * hash1(this.seed ^ 0x1cf, id)) * C, pz = (gj + dj + 0.2 + 0.6 * hash1(this.seed ^ 0x1d0, id)) * C;
          // 卓状の氷山: 頂は平らで、縁は崖。形は楕円（向きと伸びを乱数で）
          const r = 22 + 45 * hash1(this.seed ^ 0x1d1, id), top = 6 + 24 * hash1(this.seed ^ 0x1d2, id);
          const ang = hash1(this.seed ^ 0x1d3, id) * 3.1416, el = 1 + 1.4 * hash1(this.seed ^ 0x1d4, id);
          const ca = 1 - (ang * ang) / 2 + (ang * ang * ang * ang) / 24, sa = ang - (ang * ang * ang) / 6 + (ang * ang * ang * ang * ang) / 120;
          const lx = (x - px) * ca + (z - pz) * sa, lz = -(x - px) * sa + (z - pz) * ca;
          const d = Math.sqrt((lx / el) * (lx / el) + lz * lz);
          if (d < r) berg = Math.max(berg, top * ss(r, r * 0.88, d) - 30 * (1 - ss(r, r * 0.88, d)));
        }
      if (berg > h) h = berg;
    }
    return h;
  }

  /** 湖を掘る前の column。 */
  private baseColumn(x: number, z: number, out: Column): Column {
    const cl = this.climate(x, z);
    const jag = JAG.at(cl);
    let h = OFFSET.at(cl);
    if (jag > 0) {
      // jaggedness × half_negative(荒さのノイズ): 正の側だけ伸ばし、負の側は半分に（ギザギザの峰が上に伸びる）
      const n = fbm2(this.nJag, x / 140, z / 140, 4);
      h += jag * JAG_AMP * (n < 0 ? n * 0.5 : n) * 2;
    }
    // 侵食の模様（尾根と沢）
    const det = DETAIL.at(cl);
    if (det > 0.5) h += det * erodedFbm(this.nErode, x / 900, z / 900, 6);
    // 気候に合わせた形の飾り（砂丘・フィヨルド・多島海・氷山、#41）。気温は高さで下げる前のもの
    const tb = fbm2(this.nT, x / 15000, z / 15000, 3) * 1.9 + 0.12;
    const hb = fbm2(this.nH, x / 11000, z / 11000, 3) * 1.7;
    h = this.landforms(x, z, h, tb, hb, cl);
    out.h = h;
    out.s = Math.max(3, STRETCH.at(cl));
    // 気温は高さで下がる（750m で 1）。湿り気は大きなノイズ。どちらも形には効かない（バイオームの選択だけ、一覧 B1）
    out.t = tb - Math.max(0, h) / 750;
    out.hum = hb;
    out.c = cl.c;
    out.e = cl.e;
    out.pv = cl.pv;
    return out;
  }

  /**
   * 3D のノイズ（base_3d_noise に当たる。-1..1 くらい）。縦横を同じ大きさにする
   * （縦を細かくすると、山が平らな棚の積み重ねになった）。
   */
  noise3(x: number, y: number, z: number): number {
    return fbm3(this.n3, x / 60, y / 60, z / 60, 3) * this.amp;
  }

  /** 3D ノイズの傾き（世界の座標について）。法線を正確に求めるのに使う。 */
  noise3Grad(x: number, y: number, z: number, out: Noised3): Noised3 {
    fbm3d(this.n3, x / 60, y / 60, z / 60, 3, out);
    const k = this.amp / 60;
    out.v *= this.amp;
    out.dx *= k;
    out.dy *= k;
    out.dz *= k;
    return out;
  }

  /**
   * 密度のうち、ノイズでない部分と仕上げ: 4 × quarter_negative(factor × depth) ＋ ノイズ → 上下の端の slide。
   * 地面の所で傾きが折れる（下は 4 倍）ので、粗い格子で補間すると折れ目がぼけて、斜面に規則的な段ができた。
   * チャンクでは、この部分だけを点ごとに正確に計算し、ノイズだけを補間する。
   */
  finish(y: number, h: number, s: number, noise: number): number {
    const a = (h - y) / s;
    let d = (a < 0 ? a : 4 * a) + noise;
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

  /** 密度（正 = 岩）。 */
  density(x: number, y: number, z: number, col: Column): number {
    return this.finish(y, col.h, col.s, this.noise3(x, y, z));
  }

  /**
   * 地表の高さ（一番上の岩、一覧 A10）。式から上の限りを見積もり（ノイズは最大でも伸び S × 1.3 しか持ち上げない）、
   * 4m ずつ下りて岩に当たったら、間を 4 回二分して詰める。高さマップ版・地面に立つ・遠景に使う。
   */
  surfaceHeight(x: number, z: number, col: Column): number {
    let y = Math.min(WORLD_TOP, col.h + col.s * this.reachUp + 4);
    let prev = this.density(x, y, z, col);
    if (prev > 0) return y;
    const floor = col.h - col.s * this.reachDown - 8;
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

export const newColumn = (): Column => ({ h: 0, s: 1, t: 0, hum: 0, lake: NaN, c: 0, e: 0, pv: 0 });
