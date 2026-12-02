import { type Noised3, Perlin, erodedFbm, fbm2, fbm3, fbm3d } from './noise.ts';
import { EROSION_DEFAULTS, type ErosionParams, erosion, erosionRidge } from './erosion.ts';
import { LAKE_CELL, Lakes } from './lake.ts';
import { hash1, subSeed } from './rng.ts';
import { Strata } from './strata.ts';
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
/**
 * 侵食の模様の設定（gen/erosion.ts。Advanced Terrain Erosion Filter）。一番大きい沢の間隔 500m、段ごとに間隔は半分・深さは 0.35 倍。
 * 沢の横の傾きは段ごとに「深さ × 2π / 間隔 × 0.5」で、5 段で 1 段目の 2.8 倍まで重なる。本物の沢の側面も崩れない角度で止まるので、
 * 重なった横の傾きが EROSION_SLOPE を越えないよう、1 段目の深さに上限を置く（前は 100m で 1.75 まで重なり、針と刃が並んだ。#57）
 */
const EROSION_SLOPE = 0.55;
/** 侵食の模様の向き・効かせ方を測る幅（m）。 */
const EROSION_STENCIL = 128;
const EROSION_SCALE = 500;
const EROSION_GAIN = 0.35;
const EROSION_DEPTH_MAX = (() => {
  let sum = 0;
  for (let o = 0, r = 1; o < EROSION_DEFAULTS.octaves; o++, r *= EROSION_GAIN * EROSION_DEFAULTS.lacunarity) sum += r;
  return (EROSION_SLOPE * EROSION_SCALE) / (2 * Math.PI * EROSION_DEFAULTS.gullyWeight * sum);
})();
const EROSION_OF = (amp: number): ErosionParams => ({ ...EROSION_DEFAULTS, scale: EROSION_SCALE, strength: Math.min(amp * 0.5, EROSION_DEPTH_MAX) / EROSION_SCALE, gain: EROSION_GAIN });

/**
 * 斜面の傾きの上限（tan、#57）。threshold hillslope（Montgomery & Brandon 2002 ほか）: 隆起の速い山では、斜面は崩れずに保てる角度
 * （岩で 30〜40°）で止まり、どの点も「周りの低い点 ＋ その角度 × 距離」より高くなれない。
 * スプラインは高さを pv の単位で決めるが、pv が 1m あたりに進む量は場所で 8 倍違い（|∇pv| p10 0.0006・p99 0.0048）、
 * 同じ形が緩い坂にも壁にもなっていた（元の形の 45° 超の 93% が pv 由来）。点ごとの見積もり（谷までの距離 = 値 / 傾き）は
 * ノイズの細かい段で傾きが揺れて効かなかったので、世界共通の 32m 格子で実際に周りの点との差を見る（Terrain.lowered）。
 */
const HILLSLOPE = 0.7;
/** 谷底の帯の半分の幅（m）: 谷の線からここまでは谷底（川）の高さ。 */
const VALLEY_HALF = 10;
/** 谷底の帯で戻す深さの上限（m）。 */
const VALLEY_FILL = 24;
/** 傾きの上限を見る格子の間隔（m）。 */
const LAT = 32;
/** 格子をまとめた塊（8×8 = 256m）。塊ごとの一番低い点で、遠くの塊を調べずに飛ばす。 */
const BLK = 8;
/** 元の形の一番低い値（フィヨルドの底、m）。これより低い点は無いので、ここから届かない距離より先は見ない。 */
const BASE_MIN = -150;
/** 見る半径の限り（格子の数、2,560m）: 元の形が 1,712m までなら厳密（HILLSLOPE × 半径 ＋ BASE_MIN）。 */
const LAT_MAX = 80;
/** 自分の塊から見た塊のずれと、そこまでの最短の距離（m、近い順）。 */
const BLK_OFFS: { bi: number; bj: number; d: number }[] = [];
{
  const n = Math.ceil(LAT_MAX / BLK) + 1;
  for (let bj = -n; bj <= n; bj++)
    for (let bi = -n; bi <= n; bi++) {
      const gx = Math.max(0, Math.abs(bi) * BLK - (BLK - 1)), gz = Math.max(0, Math.abs(bj) * BLK - (BLK - 1));
      const d = Math.sqrt(gx * gx + gz * gz) * LAT;
      if (d <= LAT_MAX * LAT) BLK_OFFS.push({ bi, bj, d });
    }
  BLK_OFFS.sort((p, q) => p.d - q.d);
}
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
  [1.05, spline('e', [[-1, 200, 0], [-0.45, 130, 0], [0, 40, 0], [0.25, 5, 0]]), 0],
]);

/**
 * 縦の伸び（m）。3D ノイズが地面をどれだけ動かすか（地面の上で ±1.1 × 伸び）。
 * 山・海岸の丘は 8m まで: 前は 14〜30m で、60m 大の丸いこぶが雪の斜面じゅうに出た（「3D のきもい荒さ」#57）。
 * 本物の山の細かい形は層になった岩の段や岩場で、丸い塊ではない（岩の形は質感の段で作る）。台地の縁だけは張り出しを残す
 */
const STRETCH = spline('c', [
  // 海と浅瀬は小さく（3D ノイズのこぶが浅い海底から顔を出して、砂の小島が点々と出た）
  [-0.3, 3, 0],
  [-0.15, 3, 0],
  [-0.1, spline('e', [[-1, spline('pv', [[-1, 2, 0], [-0.85, 4, 0], [0, 6, 0], [1, 8, 0]]), 0], [0, 6, 0], [1, 4, 0]]), 0],
  [
    0.2,
    spline('e', [
      [-1, spline('pv', [[-1, 2, 0], [-0.85, 4, 0], [0, 6, 0], [1, 8, 0]]), 0],
      [-0.4, spline('pv', [[-1, 2, 0], [-0.85, 4, 0], [1, 6, 0]]), 0],
      [0, spline('pv', [[-1, 2, 0], [-0.85, 8, 0]]), 0],
      [0.25, 10, 0],
      [0.4, 10, 0],
      [1, 5, 0],
    ]),
    0,
  ],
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
  /** 細かい崖のある形（氷山）の所か（chunk.ts が高さを 2m ごとに直接計算する） */
  sharp: boolean;
  /** この点が湖の円の中なら水面の高さ（m）、外なら NaN */
  lake: number;
  /** 元の形の大きな尺度の傾き（±24m、m/m）。地面の色に使う */
  slope: number;
  /** 尾根と沢（−1 沢の底 〜 +1 尾根）。侵食の模様から。地面の色に使う */
  ridge: number;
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
  private readonly n3: Perlin;
  private readonly nErode: Perlin;
  private readonly nH: Perlin;
  private readonly nDune: Perlin;
  private readonly nIsle: Perlin;
  private readonly lakes: Lakes;
  private readonly baseTmp = newColumn();
  readonly seed: number;
  readonly strata: Strata;
  private readonly cl: Climate = { c: 0, e: 0, w: 0, pv: 0 };

  /** 3D ノイズの強さ（比較用に変えられる） */
  readonly amp: number;

  /** 3D ノイズが地面を上へ・下へ動かせる最大（伸び S に掛ける）。fBm は ±1 を越えないので amp で決まる。 */
  readonly reachUp: number;
  readonly reachDown: number;

  constructor(seed: number, amp = NOISE_AMP) {
    this.seed = seed;
    this.strata = new Strata(seed);
    this.amp = amp;
    this.reachUp = amp * 1.05;
    this.reachDown = (amp * 1.05) / 4;
    this.nC = new Perlin(subSeed(seed, 1));
    this.nE = new Perlin(subSeed(seed, 2));
    this.nW = new Perlin(subSeed(seed, 3));
    this.nT = new Perlin(subSeed(seed, 4));
    this.nWarp = new Perlin(subSeed(seed, 5));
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
    // 谷の間隔: 起伏の大きい内陸ほど広く（3.2km → 8km）。本物の大山脈は谷の間隔も広く、起伏 ≒ 間隔 × 斜面の傾き。
    // どこでも 3.2km だと、内陸の高い山（起伏 900〜1,300m）は谷に対して高すぎ、傾きの上限が山脈の 35% で形を削って
    // 平らな三角の面ばかりになった（#57）。2 つの大きさのノイズを混ぜ、混ぜた所で振れ幅が減らないよう割り戻す
    const tw = ss01(0.15, 0.7, cl.c);
    const wS = fbm2(this.nW, wx / 3200, wz / 3200, 3), wB = fbm2(this.nW, wx / 8000 + 17.3, wz / 8000 - 41.9, 3);
    // 谷の線を中くらいの揺らぎで曲げる（まっすぐ長い峡谷の壁にしない）
    cl.w = ((wS * (1 - tw) + wB * tw) / Math.sqrt((1 - tw) * (1 - tw) + tw * tw)) * 1.5 + fbm2(this.nW, x / 420 + 50.3, z / 420 - 7.1, 3) * 0.02;
    // 峰と谷 = ねじれの折り返し（三角波）。w = 0 の線が谷、|w| = 2/3 が峰。
    // 角の丸い絶対値で折る。そのまま |x| で折ると峰の線が V 字の角になり、strata の高さ（1,000m 以上）では
    // ナイフのように薄い刃 → 厚みのない壁になった（#57）。Minecraft は高さが小さいので角が目立たない
    const sabs = (v: number, e: number) => Math.sqrt(v * v + e * e) - e;
    cl.pv = 1 - sabs(3 * sabs(cl.w, 0.02) - 2, 0.12);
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
  /** フィヨルドの地方の重み（region）と、谷の帯の重み（fj）。 */
  private fjordWeights(tb: number, cl: Climate): { region: number; fj: number } {
    const region = ss01(-0.15, -0.45, tb) * ss01(-0.1, -0.4, cl.e) * ss01(0.35, 0.1, cl.c) * ss01(-0.12, -0.05, cl.c);
    return { region, fj: region * ss01(-0.8, -0.95, cl.pv) };
  }

  /**
   * フィヨルド（氷河が谷を U 字に削り、後で海が入る、#41）。元の形（格子）の側で足し、傾きの上限を通す。
   * 前は上限の後で足していて、谷の外を 180m 持ち上げる段が pv の狭い幅にでき、歯の並んだ壁になった（#57）。
   * 谷の外の山を持ち上げて壁を高くする。谷は海に近いほど深く（内陸 -30m → 海の近く -140m）、入口に浅い段（敷居）。
   * 海に近いほど深いので、海岸を横切る谷は海とつながったフィヨルドに、内陸で閉じた谷は細長い湖になる（氷河の谷の湖。実在する）
   */
  private fjord(h: number, tb: number, cl: Climate): number {
    const { region, fj } = this.fjordWeights(tb, cl);
    if (region <= 0.01) return h;
    h += 180 * region * (1 - ss01(-0.55, -0.9, cl.pv));
    if (fj > 0.01) {
      const deep = -30 - 110 * ss01(0.25, -0.02, cl.c);
      const sill = 1 - 0.75 * ss01(-0.02, -0.07, cl.c) * ss01(-0.12, -0.08, cl.c); // 入口の敷居（浅く）
      h += (deep * sill - h) * fj;
    }
    return h;
  }

  /** 気温の土台（高さで下げる前）。 */
  private tempBase(x: number, z: number): number {
    return fbm2(this.nT, x / 15000, z / 15000, 3) * 1.9 + 0.12;
  }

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
    // ---- 砂丘（風が砂を運び、風下に崩れる）----
    // 断面は左右非対称: 風上はなだらかに上がり、風下の滑り面は安息角（約 34°）で落ちる。尾根は風に直角。
    // 高さ 20〜40m・間隔 約 300m（エルグ）。尾根の線は数百 m の揺らぎで曲げ、尾根に沿って高さを変える（ところどころ途切れる）。
    // 乾いて暑い平原だけ（台地＝メサの範囲に出すと地層の色になった）。
    const dune = ss(-0.35, -0.6, hb) * ss(0.45, 0.7, tb) * ss(0.45, 0.65, cl.e) * ss(-0.08, 0.05, cl.c) * ss(-0.8, -0.6, cl.pv);
    if (weights) weights.dune = dune;
    if (dune > 0.01) {
      const L = 300;
      const warp = fbm2(this.nWarp, x / 700 + 7.3, z / 700 - 2.9, 3) * 0.6;
      // 風は北東から（尾根は北西〜南東に並ぶ）
      const along = (x * 0.8 + z * 0.6) / L + warp;
      const u = along - Math.floor(along); // 0..1（0 が谷、LEE で尾根）
      const H = (20 + 20 * (0.5 + 0.5 * fbm2(this.nDune, x / 2500, z / 2500, 2))) * (0.55 + 0.45 * (0.5 + 0.5 * this.nDune.noise2((-x * 0.6 + z * 0.8) / 600, along * 0.3)));
      // 滑り面の幅 = 高さ ÷ tan34° ≈ 1.48H（m）→ 位相での幅
      const lee = Math.min(0.45, (1.48 * H) / L);
      const top = 1 - lee;
      let prof: number;
      if (u < top) {
        const k = u / top;
        prof = k * k * (1.6 - 0.6 * k); // 風上: なだらかに上がり、尾根の手前で少し丸く
      } else {
        const k = (u - top) / lee;
        prof = 1 - k; // 風下: 一定の傾き（安息角）
      }
      // 細かい砂の筋（風紋の大きいもの）
      const ripple = 1 - Math.abs(this.nDune.noise2(x / 35 + 11.1, z / 90));
      h += dune * (H * prof + 1.2 * ripple);
    }
    // ---- フィヨルド（氷河が谷を U 字に削り、後で海が入る）----
    // 谷の外の山を持ち上げて壁を高くする。谷は海に近いほど深く（内陸 -30m → 海の近く -140m）、入口に浅い段（敷居）。
    // 谷の帯を削る。海に近いほど深いので、海岸を横切る谷は海とつながったフィヨルドに、内陸で閉じた谷は細長い湖になる
    // （氷河の谷の湖。実在する）。海岸の向きに沿った入り江の線を引く案は、向きが場所ごとに回って同心円の模様になったのでやめた
    // 形そのものは元の形の側（fjord()）で作り、傾きの上限を通す。ここでは重みだけ
    if (weights) weights.fjord = this.fjordWeights(tb, cl).fj;
    // ---- 多島海（削られた丘の地形が、海面の上昇で沈む）----
    // 島をノイズで散らすのをやめ、尾根が一方向にそろった丘の地形を作って沈める。島は沈んだ丘の頂で、尾根に沿って細長く並ぶ。
    const shallow = ss(-0.6, -0.4, cl.c) * ss(0.05, -0.15, cl.c);
    if (shallow > 0.01) {
      const arch = ss(0.35, 0.55, fbm2(this.nDune, x / 9000 - 40.1, z / 9000 + 12.7, 3));
      if (weights) weights.arch = arch * shallow;
      if (arch > 0.01) {
        // 尾根の向きは海岸線に沿う向き（ここでは北西〜南東に固定し、揺らぎで曲げる）
        const w2 = fbm2(this.nIsle, x / 1500, z / 1500, 2) * 300;
        const ridge = 1 - Math.abs(fbm2(this.nIsle, (x * 0.6 - z * 0.8 + w2) / 420, (x * 0.8 + z * 0.6) / 1600, 3));
        const hills = ridge * ridge * 95 + erodedFbm(this.nErode, x / 500, z / 500, 4) * 22;
        const submerge = 55;
        h += (hills - submerge - h) * arch * shallow;
      }
    }
    // ---- 氷山（棚氷が割れ目で割れて流れ出す）----
    // 割れ目の多角形（ボロノイ）: 縁はまっすぐで角がある。頂は平らで少し傾く。大きな板はまれ、小さなかけらは多い。
    const coldSea = ss(-0.3, -0.6, tb) * ss(-0.3, -0.45, cl.c);
    if (weights) weights.ice = coldSea;
    if (coldSea > 0.01) {
      let berg = -Infinity;
      for (const [C, chance, topMin, topMax, salt] of [[320, 0.12, 18, 34, 0x1e0], [110, 0.3, 5, 16, 0x2e0]] as const) {
        const v = this.voronoi(x, z, C, salt);
        if (hash1(this.seed ^ salt, v.id) > chance * coldSea) continue;
        // 割れ目の幅（隣のかけらとのすき間）。縁から 3m で崖を立てる
        const gap = C * 0.06;
        const edge = v.edge - gap;
        if (edge <= 0) continue;
        const top = topMin + (topMax - topMin) * hash1(this.seed ^ (salt + 1), v.id);
        const tilt = (hash1(this.seed ^ (salt + 2), v.id) - 0.5) * 0.06;
        const tz = top + tilt * (x - v.cx) - tilt * 0.5 * (z - v.cz);
        berg = Math.max(berg, -30 + (tz + 30) * ss(0, 3, edge));
      }
      if (berg > h) h = berg;
    }
    return h;
  }

  /**
   * ボロノイ（割れ目の多角形）: 升目 C ごとに 1 つの点。一番近い点の番号・位置と、縁（2 番目に近い点との境）までのおよその距離。
   * 境までの距離は (d2 − d1) / 2 で近似する（境が直線になる）。
   */
  private voronoi(x: number, z: number, C: number, salt: number): { id: number; cx: number; cz: number; edge: number } {
    const gi = Math.floor(x / C), gj = Math.floor(z / C);
    let d1 = Infinity, d2 = Infinity, id = 0, cx = 0, cz = 0;
    for (let dj = -1; dj <= 1; dj++)
      for (let di = -1; di <= 1; di++) {
        const k = Math.imul(gi + di, 73856093) ^ Math.imul(gj + dj, 19349663);
        const px = (gi + di + 0.1 + 0.8 * hash1(this.seed ^ (salt + 7), k)) * C, pz = (gj + dj + 0.1 + 0.8 * hash1(this.seed ^ (salt + 8), k)) * C;
        const d = Math.sqrt((x - px) * (x - px) + (z - pz) * (z - pz));
        if (d < d1) {
          d2 = d1;
          d1 = d;
          id = k;
          cx = px;
          cz = pz;
        } else if (d < d2) d2 = d;
      }
    return { id, cx, cz, edge: (d2 - d1) / 2 };
  }

  /** 元の形（だいたいの高さ ＋ 峰の荒さ）だけ。侵食の模様の傾きを測るのに使う。climate() の使い回しの値を書き換える */
  // 傾きの上限の下げる量と塊の最低点は求めるのが重く、まれにしか引かないので、追い出さない Map に持つ
  private readonly latLow = new Map<number, number>();
  private readonly latBlk = new Map<number, number>();

  /**
   * 格子の値の入れ物（#63 重さ）: 番号 (i, j) を散らした場所に 1 つだけ持つ（ぶつかったら上書き）。Map の数値の鍵より数倍速い。
   * 値は格子だけで決まるので、入れ物にあってもなくても結果は同じ（決定性に影響しない）
   */
  private readonly gridCache = new GridCache();
  // 元の形は傾きの上限の計算（lowerAt）が広く引くので、追い出さない Map に持つ。直接写像の入れ物にしたら、
  // 画面側（飛ぶ高さ・音）で追い出しと計算し直しが続き、速く飛ぶと重くなった（#63）
  private readonly latBase = new Map<number, number>();

  /** 格子点 (i, j) の元の形（OFFSET）。climate() の入れ物を書き換えるので、呼ぶ側は値を写してから使う。 */
  private baseAt(i: number, j: number): number {
    const key = i * 4194304 + j;
    let v = this.latBase.get(key);
    if (v === undefined) {
      if (this.latBase.size > 600000) this.latBase.clear();
      const cl = this.climate(i * LAT, j * LAT);
      v = this.fjord(OFFSET.at(cl), this.tempBase(i * LAT, j * LAT), cl);
      this.latBase.set(key, v);
    }
    return v;
  }

  /** 格子点 (i, j) の、傾きの上限まで下げた高さ（baseAt ＋ lowerAt）。shape() が 1 点で 16 回引く */
  private gridAt(i: number, j: number): number {
    const c = this.gridCache, k = c.slot(i, j);
    if (c.i[k] === i && c.j[k] === j && c.ok[k]) return c.v[k];
    const v = this.baseAt(i, j) + this.lowerAt(i, j);
    c.put(k, i, j, v);
    return v;
  }

  /** 塊 (bi, bj)（格子 8×8）の元の形の一番低い値。 */
  private blockMin(bi: number, bj: number): number {
    const key = bi * 4194304 + bj;
    let v = this.latBlk.get(key);
    if (v === undefined) {
      if (this.latBlk.size > 100000) this.latBlk.clear();
      v = Infinity;
      for (let j = 0; j < BLK; j++) for (let i = 0; i < BLK; i++) v = Math.min(v, this.baseAt(bi * BLK + i, bj * BLK + j));
      this.latBlk.set(key, v);
    }
    return v;
  }

  /**
   * 格子点 (i, j) を、傾きの上限まで下げる量（m、0 以下）: min(どの点 q の元の形 ＋ HILLSLOPE × 距離) − 自分の元の形。
   * 半径で打ち切ると、遠くの低い点が半径を出入りする所で下げる量が飛び、新しい崖になった（32m で 130m）。
   * そこで近い塊から順に、塊の一番低い点でも今の最小を下回れない塊は飛ばし、外洋の底からも届かない距離で止める（厳密）。
   * 値は格子だけで決まるので、どのチャンクから求めても同じ
   */
  private lowerAt(i: number, j: number): number {
    const key = i * 4194304 + j;
    let v = this.latLow.get(key);
    if (v === undefined) {
      if (this.latLow.size > 600000) this.latLow.clear();
      const h0 = this.baseAt(i, j);
      // 氷河が削った岩の壁（フィヨルドの地方）は急に立てる（50°）
      const S = HILLSLOPE + 0.5 * this.fjordWeights(this.tempBase(i * LAT, j * LAT), this.climate(i * LAT, j * LAT)).region;
      let best = h0;
      const bi0 = Math.floor(i / BLK), bj0 = Math.floor(j / BLK);
      for (let k = 0; k < BLK_OFFS.length; k++) {
        const o = BLK_OFFS[k];
        const rise = S * o.d;
        if (BASE_MIN + rise >= best) break;
        const bi = bi0 + o.bi, bj = bj0 + o.bj;
        if (this.blockMin(bi, bj) + rise >= best) continue;
        for (let jj = 0; jj < BLK; jj++)
          for (let ii = 0; ii < BLK; ii++) {
            const qi = bi * BLK + ii, qj = bj * BLK + jj;
            const c = this.baseAt(qi, qj) + S * LAT * Math.sqrt((qi - i) * (qi - i) + (qj - j) * (qj - j));
            if (c < best) best = c;
          }
      }
      v = best - h0;
      this.latLow.set(key, v);
    }
    return v;
  }

  /**
   * 元の形: 格子の「傾きの上限まで下げた高さ」を 3 次の B スプラインでつないだもの。
   * 格子より細かい形（スプラインが狭い値の幅で作る段: 海岸の帯・谷の縁）は残さない。前は点ごとの元の形に下げる量だけを足していて、
   * 32m より細い急な帯が傾きの上限をすり抜け、メッシュの 4m の格子で階段のぎざぎざになった（#57）。
   * 細かい形は、傾きに上限のある作り（谷底の帯 valleyFloor・侵食の模様）だけが足す
   */
  private shape(x: number, z: number): number {
    const fx = x / LAT, fz = z / LAT;
    const i0 = Math.floor(fx), j0 = Math.floor(fz);
    const u = fx - i0, v = fz - j0;
    const wu = [...bspline(u)], wv = bspline(v);
    let s = 0;
    for (let b = 0; b < 4; b++) {
      let row = 0;
      for (let a = 0; a < 4; a++) {
        const i = i0 - 1 + a, j = j0 - 1 + b;
        row += wu[a] * this.gridAt(i, j);
      }
      s += wv[b] * row;
    }
    return s;
  }

  /** 湖を掘る前の column。 */
  private baseColumn(x: number, z: number, out: Column): Column {
    const s0 = this.shape(x, z);
    let h = s0;
    // 谷底の帯: 格子でならした形では、細い川筋・谷底が埋まる。谷の線（w = 0 と |w| = 4/3）までの距離 d（m）を w / |∇w| で見積もり
    // （線の近くでだけ正確。遠くで使うと見積もりが揺れて崖になった）、線の上ではスプラインの谷底の高さ hV まで下げ、
    // 埋まった深さの 2 倍の幅でなだらかに元へ戻す（坂は 1.5 × 深さ / 幅 ≦ 0.75）。直すのは格子より細い分（24m まで）だけ:
    // 広く深い谷は格子の形が持っている。深い所まで削ると幅が 100m を越え、距離の見積もりの揺れが坂に出た
    const wx = this.climate(x + 8, z).w, wz = this.climate(x, z + 8).w;
    const cl = this.climate(x, z);
    {
      const gw = Math.sqrt((wx - cl.w) * (wx - cl.w) + (wz - cl.w) * (wz - cl.w)) / 8;
      const aw = Math.abs(cl.w);
      const d = Math.min(aw, Math.abs(aw - 4 / 3)) / Math.max(gw, 1e-7);
      const pv = cl.pv;
      cl.pv = -1;
      const hV = OFFSET.at(cl);
      cl.pv = pv;
      const depth = Math.min(VALLEY_FILL, h - hV);
      if (depth > 0) {
        const W = Math.max(30, depth * 2);
        const t = Math.min(1, Math.max(0, (d - VALLEY_HALF) / W));
        h -= depth * (1 - t * t * (3 - 2 * t));
      }
    }
    // 元の形の傾き（±24m）: 地面の色（大きな尺度の急さ）に使う。
    // 侵食の模様の向きと効かせ方は、もっと広く（±128m）測った傾きと曲がりから決める。模様を左右するものが模様より速く変わると、
    // 縞の位置や効き方が数 m で跳んで、ひれ（杭の列）や急な段になった（#57。±16m・±24m で踏んだ）。
    // shape() は climate() の入れ物を書き換えるので、値を写して戻す
    const c0 = cl.c, e0 = cl.e, w0 = cl.w, pv0 = cl.pv;
    const gx = (this.shape(x + 24, z) - this.shape(x - 24, z)) / 48;
    const gz = (this.shape(x, z + 24) - this.shape(x, z - 24)) / 48;
    const R = EROSION_STENCIL;
    const sxp = this.shape(x + R, z), sxm = this.shape(x - R, z), szp = this.shape(x, z + R), szm = this.shape(x, z - R);
    const sxz = this.shape(x + R, z + R);
    const ex = (sxp - sxm) / (2 * R), ez = (szp - szm) / (2 * R);
    const hxx = (sxp - 2 * s0 + sxm) / (R * R), hzz = (szp - 2 * s0 + szm) / (R * R), hxz = (sxz - sxp - szp + s0) / (R * R);
    const curv = Math.sqrt(hxx * hxx + hzz * hzz + 2 * hxz * hxz);
    cl.c = c0;
    cl.e = e0;
    cl.w = w0;
    cl.pv = pv0;
    out.slope = Math.sqrt(gx * gx + gz * gz);
    out.ridge = pv0 < -1 ? -1 : pv0 > 1 ? 1 : pv0;
    const det = DETAIL.at(cl);
    if (det > 0.5) {
      // 溝と尾根の目標は「峰と谷」（谷 −1 → 溝、峰 +1 → 尾根）
      h += erosion(this.seed ^ 0xe205, x, z, ex, ez, curv, pv0, EROSION_OF(det));
      out.ridge = erosionRidge;
    }
    // 岩場の段（差別侵食、gen/strata.ts）: 層のある岩の地方の、急な山腹だけ。谷底と緩い所には出さない
    const ledge = this.strata.sedimentary(x, z) * ss01(0.3, 0.6, out.slope) * ss01(-0.75, -0.5, pv0);
    if (ledge > 0.01) h += this.strata.offset(this.strata.level(x, h, z), ledge, x, z);
    // 気候に合わせた形の飾り（砂丘・フィヨルド・多島海・氷山、#41）。気温は高さで下げる前のもの
    const tb = fbm2(this.nT, x / 15000, z / 15000, 3) * 1.9 + 0.12;
    const hb = fbm2(this.nH, x / 11000, z / 11000, 3) * 1.7;
    h = this.landforms(x, z, h, tb, hb, cl);
    out.h = h;
    out.s = Math.max(3, STRETCH.at(cl));
    // 崖の縁が 4m の格子より細かい形（氷山）がある所。チャンクは高さを 2m の点ごとに直接計算する（縁が縦にぎざぎざになった）
    out.sharp = ss01(-0.3, -0.6, tb) * ss01(-0.3, -0.45, cl.c) > 0.01;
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

export const newColumn = (): Column => ({ h: 0, s: 1, t: 0, hum: 0, sharp: false, lake: NaN, slope: 0, ridge: 0, c: 0, e: 0, pv: 0 });

/** 一様な 3 次 B スプラインの重み（4 点、足して 1、どれも 0 以上）。 */
const bsw = [0, 0, 0, 0];
function bspline(t: number): number[] {
  const t2 = t * t, t3 = t2 * t, m = 1 - t;
  bsw[0] = (m * m * m) / 6;
  bsw[1] = (3 * t3 - 6 * t2 + 4) / 6;
  bsw[2] = (-3 * t3 + 3 * t2 + 3 * t + 1) / 6;
  bsw[3] = t3 / 6;
  return bsw;
}

const ss01 = (a: number, b: number, v: number) => {
  const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** 格子の値の直接写像の入れ物（既定 2^18 か所）。 */
class GridCache {
  readonly i: Int32Array;
  readonly j: Int32Array;
  readonly v: Float64Array;
  readonly ok: Uint8Array;
  private readonly mask: number;
  constructor(bits = 18) {
    const n = 1 << bits;
    this.i = new Int32Array(n);
    this.j = new Int32Array(n);
    this.v = new Float64Array(n);
    this.ok = new Uint8Array(n);
    this.mask = n - 1;
  }
  slot(i: number, j: number): number {
    return (Math.imul(i, 73856093) ^ Math.imul(j, 19349663)) & this.mask;
  }
  put(k: number, i: number, j: number, v: number): void {
    this.i[k] = i;
    this.j[k] = j;
    this.v[k] = v;
    this.ok[k] = 1;
  }
}
