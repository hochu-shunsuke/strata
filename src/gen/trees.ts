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

const glade = new Perlin(0x61ade);
const pick: BiomePick = { a: Biome.Meadow, b: Biome.Meadow, mix: 0 };
const col = newColumn();

/**
 * チャンク (cx, cz) の木。climate(lx, lz) は角の値から補間した気候、slope(lx, lz) は地面の傾き（|∇h|）。
 * 地面の高さは地表の高さ（一番上の岩）。張り出しの下には木を置かない。
 */
export function placeTrees(
  t: Terrain,
  cx: number,
  cz: number,
  size: number,
  climate: (lx: number, lz: number) => ClimateAt,
  slope: (lx: number, lz: number) => number,
  CELL = 8,
): Float32Array {
  const out: number[] = [];
  // 升目が粗い（遠景）ほど 1 本の割合を上げ、同じ密度に見せる（上限 1）
  const dens = (CELL / 8) * (CELL / 8);
  const n = size / CELL;
  const x0 = cx * size, z0 = cz * size;
  const seed = t.seed ^ 0x7ee5;
  for (let j = 0; j < n; j++)
    for (let i = 0; i < n; i++) {
      const gx = Math.floor(x0 / CELL) + i, gz = Math.floor(z0 / CELL) + j;
      const id = Math.imul(gx, 73856093) ^ Math.imul(gz, 19349663);
      const r0 = hash1(seed, id), r1 = hash1(seed + 1, id), r2 = hash1(seed + 2, id), r3 = hash1(seed + 3, id), r4 = hash1(seed + 4, id);
      const lx = (i + 0.1 + r1 * 0.8) * CELL, lz = (j + 0.1 + r2 * 0.8) * CELL;
      const x = x0 + lx, z = z0 + lz;
      const cl = climate(lx, lz);
      biomeAt(x, z, cl, pick);
      const rule = RULES[pick.a];
      if (!rule) continue;
      // 森の中の空き地と、木の多い所（数百 m のまだら）。寒くなるほど減る（森林限界）
      const patch = 0.55 + 0.6 * glade.noise2(x / 260, z / 260);
      const cold = cl.t < -0.5 ? Math.max(0, 1 - (-0.5 - cl.t) / 0.25) : 1;
      // 暖かい海辺は、どのバイオームでも椰子の分だけ多く残す（高さはまだ分からないので、まず緩く通して後で絞る）
      const coastWarm = cl.c < -0.05 && cl.t > PALM_COAST.warm;
      const keepP = Math.min(1, (rule.density + (coastWarm ? PALM_COAST.density : 0)) * dens) * Math.max(0, patch) * cold;
      if (r0 > keepP) continue;
      if (slope(lx, lz) > 0.65) continue;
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
      if (!palm && coastWarm && r0 > Math.min(1, rule.density * dens) * Math.max(0, patch) * cold) continue;
      for (const [k, w] of rule.kinds) {
        acc += w;
        if (r3 <= acc) {
          kind = k;
          break;
        }
      }
      if (palm) kind = K_PALM;
      // 遠景の升目では 1 本で数本ぶんに見せるため少し大きく
      out.push(lx, y - 0.3, lz, r4 * 6.2832, rule.scale * (0.75 + 0.55 * hash1(seed + 5, id)) * (CELL > 8 ? 1.25 : 1), kind);
    }
  return new Float32Array(out);
}
