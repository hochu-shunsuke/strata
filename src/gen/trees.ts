import { Biome, type BiomePick } from './biome.ts';
import { type ClimateAt, biomeAt } from './color.ts';
import { Perlin } from './noise.ts';
import { hash1 } from './rng.ts';
import { type Terrain, newColumn } from './terrain.ts';

/**
 * 木の置き方（一覧 E1、issue #7）。Minecraft の飾りの置き方と同じ考え方: 候補の点ごとに「数・まれさ・高さ・バイオーム」で絞る。
 * 8m の升目ごとに 1 つ候補を置き、バイオームの密度と、森の中の空き地（ノイズ）で残すか決める。点ごとに決まる（隣のチャンクを見ない）。
 */
export const TREE_KINDS = ['round', 'keyaki', 'sugi', 'pine', 'poplar', 'acacia', 'birch', 'dead', 'shrub', 'palm', 'cactus'] as const;
export const K_ROUND = 0, K_KEYAKI = 1, K_SUGI = 2, K_PINE = 3, K_POPLAR = 4;
/** 地方の木（#41） */
export const K_ACACIA = 5, K_BIRCH = 6, K_DEAD = 7, K_SHRUB = 8, K_PALM = 9, K_CACTUS = 10;
/** 1 本あたりの数（x, y, z, 向き, 大きさ, 種類）。x・z はチャンクの中の位置。 */
export const TREE_STRIDE = 6;

interface Rule {
  density: number;
  /** [種類, 割合] */
  kinds: [number, number][];
  scale: number;
}
const RULES: Partial<Record<Biome, Rule>> = {
  // 地方に合った木（#41: 熱帯やサバンナに温帯の木が生えていた）
  [Biome.Forest]: { density: 0.45, kinds: [[K_ROUND, 0.4], [K_KEYAKI, 0.2], [K_BIRCH, 0.2], [K_POPLAR, 0.1], [K_SHRUB, 0.1]], scale: 1 },
  [Biome.Taiga]: { density: 0.5, kinds: [[K_SUGI, 0.7], [K_PINE, 0.1], [K_BIRCH, 0.15], [K_DEAD, 0.05]], scale: 1 },
  [Biome.Jungle]: { density: 0.65, kinds: [[K_ROUND, 0.45], [K_KEYAKI, 0.2], [K_PALM, 0.2], [K_SHRUB, 0.15]], scale: 1.2 },
  [Biome.Meadow]: { density: 0.035, kinds: [[K_ROUND, 0.35], [K_POPLAR, 0.2], [K_BIRCH, 0.2], [K_SHRUB, 0.25]], scale: 1 },
  [Biome.Savanna]: { density: 0.03, kinds: [[K_ACACIA, 0.8], [K_SHRUB, 0.12], [K_DEAD, 0.08]], scale: 1 },
  [Biome.Swamp]: { density: 0.25, kinds: [[K_ROUND, 0.4], [K_DEAD, 0.25], [K_POPLAR, 0.15], [K_SHRUB, 0.2]], scale: 0.8 },
  [Biome.Tundra]: { density: 0.015, kinds: [[K_SUGI, 0.4], [K_DEAD, 0.2], [K_SHRUB, 0.4]], scale: 0.5 },
  [Biome.SnowyPeaks]: { density: 0.004, kinds: [[K_SUGI, 1]], scale: 0.45 },
  [Biome.Desert]: { density: 0.008, kinds: [[K_CACTUS, 0.85], [K_DEAD, 0.15]], scale: 1 },
  [Biome.Badlands]: { density: 0.01, kinds: [[K_CACTUS, 0.5], [K_DEAD, 0.3], [K_SHRUB, 0.2]], scale: 1 },
};
/** 暖かい海辺（海抜 1.5〜6m、気温 0.3 より上）は椰子。砂漠・メサの浜にも少し */
const PALM_COAST = { density: 0.12, top: 6, warm: 0.3 };
/** これより急な所（大きな尺度の傾き cl.slope）には木を置かない */
const MAX_SLOPE = 0.65;

const glade = new Perlin(0x61ade);
const pick: BiomePick = { a: Biome.Meadow, b: Biome.Meadow, mix: 0 };
const col = newColumn();

/** 木の候補の升目（m）。木の本当の置き場所はこの升目の 1 つだけ（#65）。 */
export const TREE_CELL = 8;
/**
 * 木を残すか決める気候の格子（m、世界の座標に揃える）。近くのチャンクも遠景も、この格子の点の column を同じ式で補間する（#65）。
 * 近くのチャンクの角（4m）・遠景の段 1 の点（16m）のどちらにも含まれるので、新しく column を引かない。
 * 前は近くが 4m の角から、遠景が 16m の一番近い点から引いていて、同じ候補でも残すかどうかが段で変わった
 */
export const TREE_CLIMATE_STEP = 16;
/**
 * 段ごとに描く木（#65）: 段 0（近くのチャンク）の木のうち、場所だけで決まる順番（far rank）が keep より小さいものだけ。
 * 遠くの段は置き直さず一部を描くので、近づくと間に木が増えるだけで、見えていた木は動かない。
 * 数が減る分、大きく描く（scale ≈ √(1/keep): 葉の面積で近くと同じ混み具合に）。
 * 1/4 では遠くの森が薄すぎた（利用者、2026-12-02）
 */
export const TREE_LEVELS = [
  { keep: 1, scale: 1 },
  { keep: 1 / 2, scale: 1.4 },
] as const;
/**
 * まばらなバイオーム（密度がこれより小さい: 草原・サバンナ・湿地など）は、遠くの段でも間引かない（keep = 1）。
 * もともと本数が少なく、間引くと遠くで木が無くなったように見える。判定はバイオームの決まりだけ（どの段でも同じ）
 */
const FAR_SPARSE = 0.4;
/** 気候の格子の点 (i, j)（世界の番号: x = i × TREE_CLIMATE_STEP）の値。 */
export type ClimateLattice = (i: number, j: number) => ClimateAt;

const clTree: ClimateAt = { t: 0, hum: 0, c: 0, e: 0, slope: 0, ridge: 0 };

/**
 * (x0, z0) から size m 四方の木（段 level）。x0・z0・size は TREE_CLIMATE_STEP の倍数。
 * 気候と傾きは、気候の格子 lattice から双線形で（どの段でも同じ点の値・同じ重み・同じ式なので、同じ候補は同じ結果になる）。
 * 傾きは大きな尺度の傾き（cl.slope、±24m）: 格子の細かさで測ると段ごとに変わる。
 * 地面の高さは地表の高さ（一番上の岩）。張り出しの下には木を置かない。返す x・z は (x0, z0) からの位置。
 */
export function placeTrees(t: Terrain, x0: number, z0: number, size: number, lattice: ClimateLattice, level = 0): Float32Array {
  const out: number[] = [];
  const { keep, scale: levelScale } = TREE_LEVELS[level];
  const n = size / TREE_CELL;
  const g0x = x0 / TREE_CELL, g0z = z0 / TREE_CELL;
  const per = TREE_CLIMATE_STEP / TREE_CELL; // 気候の格子 1 つに候補の升目 2 つ
  const seed = t.seed ^ 0x7ee5;
  const cl = clTree;
  for (let j = 0; j < n; j++)
    for (let i = 0; i < n; i++) {
      // 番号・乱数・位置は世界の升目の番号 (gx, gz) だけから（タイルの原点に依らない）
      const gx = g0x + i, gz = g0z + j;
      const id = Math.imul(gx, 73856093) ^ Math.imul(gz, 19349663);
      // 遠くの段でも残る順番（位置だけで決まる）。段 0 は keep = 1 なので全部通る
      const rank = hash1(seed + 6, id);
      const r0 = hash1(seed, id), r1 = hash1(seed + 1, id), r2 = hash1(seed + 2, id), r3 = hash1(seed + 3, id), r4 = hash1(seed + 4, id);
      const f1 = 0.1 + r1 * 0.8, f2 = 0.1 + r2 * 0.8;
      const x = (gx + f1) * TREE_CELL, z = (gz + f2) * TREE_CELL;
      // 気候の格子の升目と、その中の位置（升目の番号と f だけから: どの段でも同じ値）
      const li = Math.floor(gx / per), lj = Math.floor(gz / per);
      const u = (gx - li * per + f1) / per, v = (gz - lj * per + f2) / per;
      const a = lattice(li, lj), b = lattice(li + 1, lj), c = lattice(li, lj + 1), d = lattice(li + 1, lj + 1);
      const w00 = (1 - u) * (1 - v), w10 = u * (1 - v), w01 = (1 - u) * v, w11 = u * v;
      cl.t = a.t * w00 + b.t * w10 + c.t * w01 + d.t * w11;
      cl.hum = a.hum * w00 + b.hum * w10 + c.hum * w01 + d.hum * w11;
      cl.c = a.c * w00 + b.c * w10 + c.c * w01 + d.c * w11;
      cl.e = a.e * w00 + b.e * w10 + c.e * w01 + d.e * w11;
      cl.slope = a.slope * w00 + b.slope * w10 + c.slope * w01 + d.slope * w11;
      cl.ridge = a.ridge * w00 + b.ridge * w10 + c.ridge * w01 + d.ridge * w11;
      biomeAt(x, z, cl, pick);
      const rule = RULES[pick.a];
      if (!rule) continue;
      if (rank >= (rule.density < FAR_SPARSE ? 1 : keep)) continue;
      // 森の中の空き地と、木の多い所（数百 m のまだら）。寒くなるほど減る（森林限界）
      const patch = 0.55 + 0.6 * glade.noise2(x / 260, z / 260);
      const cold = cl.t < -0.5 ? Math.max(0, 1 - (-0.5 - cl.t) / 0.25) : 1;
      // 暖かい海辺は、どのバイオームでも椰子の分だけ多く残す（高さはまだ分からないので、まず緩く通して後で絞る）
      const coastWarm = cl.c < -0.05 && cl.t > PALM_COAST.warm;
      const keepP = Math.min(1, rule.density + (coastWarm ? PALM_COAST.density : 0)) * Math.max(0, patch) * cold;
      if (r0 > keepP) continue;
      if (cl.slope > MAX_SLOPE) continue;
      // 雪崩の通り道: 雪の降る山の、急な山腹の沢には木が育たない（森の中に縦の筋ができる）。寒い尾根は風で育たない（#57）
      if (cl.t < 0.15 && cl.slope > 0.5 && cl.ridge < -0.35 + glade.noise2(x / 40, z / 40) * 0.15) continue;
      if (cl.t < -0.3 && cl.ridge > 0.45) continue;
      t.column(x, z, col);
      const y = t.surfaceHeight(x, z, col);
      if (y < 1.5) continue;
      if (col.lake === col.lake && y < col.lake + 0.5) continue;
      let acc = 0, kind = rule.kinds[0][0];
      const palm = y < PALM_COAST.top && cl.t > PALM_COAST.warm;
      // 海辺の分で通った候補が海辺でなかったら落とす（内陸の密度は元のまま）
      if (!palm && coastWarm && r0 > Math.min(1, rule.density) * Math.max(0, patch) * cold) continue;
      for (const [k, w] of rule.kinds) {
        acc += w;
        if (r3 <= acc) {
          kind = k;
          break;
        }
      }
      if (palm) kind = K_PALM;
      out.push(x - x0, y - 0.3, z - z0, r4 * 6.2832, rule.scale * (0.75 + 0.55 * hash1(seed + 5, id)) * levelScale, kind);
    }
  return new Float32Array(out);
}
