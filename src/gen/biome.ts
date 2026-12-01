/**
 * バイオーム（一覧 B1）。Minecraft と同じく、値の空間の「箱」として決め、点が入る箱か、一番近い箱を選ぶ。
 * 形は決めない（色・植生・地面の層だけ）。数値は自分で決めた。値: 気温 t・湿り気 hum・大陸度 c・侵食度 e（どれも -1..1 くらい）。
 */
export const Biome = {
  Ocean: 0,
  SnowyPeaks: 1,
  Tundra: 2,
  Taiga: 3,
  Meadow: 4,
  Forest: 5,
  Swamp: 6,
  Savanna: 7,
  Jungle: 8,
  Desert: 9,
  Badlands: 10,
} as const;
export type Biome = (typeof Biome)[keyof typeof Biome];

export const BIOME_NAMES = ['ocean', 'snowy peaks', 'tundra', 'taiga', 'meadow', 'forest', 'swamp', 'savanna', 'jungle', 'desert', 'badlands'];

type Range = readonly [number, number];
interface Box {
  b: Biome;
  t: Range;
  hum: Range;
  c: Range;
  e: Range;
}

const ANY: Range = [-9, 9];
const LAND: Range = [-0.14, 9];

const BOXES: readonly Box[] = [
  { b: Biome.Ocean, t: ANY, hum: ANY, c: [-9, -0.14], e: ANY },
  { b: Biome.SnowyPeaks, t: [-9, -0.65], hum: ANY, c: LAND, e: ANY },
  { b: Biome.Tundra, t: [-0.65, -0.2], hum: [-9, -0.05], c: LAND, e: ANY },
  { b: Biome.Taiga, t: [-0.65, -0.1], hum: [-0.05, 9], c: LAND, e: ANY },
  { b: Biome.Meadow, t: [-0.2, 0.35], hum: [-0.45, 0.2], c: LAND, e: ANY },
  { b: Biome.Forest, t: [-0.1, 0.4], hum: [0.2, 9], c: LAND, e: ANY },
  // 湿地は暖かく湿った、平らな（削られた）低地
  { b: Biome.Swamp, t: [0.05, 9], hum: [0.3, 9], c: [-0.14, 0.3], e: [0.35, 9] },
  { b: Biome.Savanna, t: [0.35, 0.65], hum: [-9, 0.15], c: LAND, e: ANY },
  { b: Biome.Jungle, t: [0.4, 9], hum: [0.35, 9], c: LAND, e: ANY },
  // 侵食度はどこでも（砂丘の平原も砂漠に）。台地の範囲はメサの箱の方が深く入るのでメサになる
  { b: Biome.Desert, t: [0.5, 9], hum: [-9, -0.25], c: LAND, e: ANY },
  // メサは暑く乾いた台地（侵食度 0.15..0.5 = 台地の形の所）
  { b: Biome.Badlands, t: [0.35, 9], hum: [-9, 0.1], c: LAND, e: [0.15, 0.5] },
];

const out1 = (v: number, r: Range) => (v < r[0] ? r[0] - v : v > r[1] ? v - r[1] : 0);

export interface BiomePick {
  /** 一番近いバイオーム */
  a: Biome;
  /** 二番目 */
  b: Biome;
  /** b を混ぜる割合（0..0.5）。境目を色で少しぼかす */
  mix: number;
}

/** 箱の中なら距離 0。同じ距離のときは表の前の方（決まった順で決める）。 */
export function pickBiome(t: number, hum: number, c: number, e: number, out: BiomePick): BiomePick {
  let d1 = Infinity, d2 = Infinity;
  let b1: Biome = Biome.Meadow, b2: Biome = Biome.Meadow;
  for (const box of BOXES) {
    const dt = out1(t, box.t), dh = out1(hum, box.hum), dc = out1(c, box.c) * 3, de = out1(e, box.e);
    // 箱の中では、中心に近いほど少し小さくする（重なった箱の境を決める）
    const inside = dt === 0 && dh === 0 && dc === 0 && de === 0;
    let d = dt * dt + dh * dh + dc * dc + de * de;
    if (inside) d = -1 + Math.min(edge(t, box.t), edge(hum, box.hum), edge(e, box.e), edge(c, box.c) * 3);
    if (d < d1) {
      d2 = d1; b2 = b1;
      d1 = d; b1 = box.b;
    } else if (d < d2) {
      d2 = d; b2 = box.b;
    }
  }
  out.a = b1;
  out.b = b2;
  // 差が 0.08 以内なら混ぜ始める
  const gap = d2 - d1;
  out.mix = gap >= 0.15 ? 0 : 0.5 * (1 - gap / 0.15);
  return out;
}

/** 箱の端からの距離の逆（端に近いほど大きい値 → 中心ほど小さい）。 */
function edge(v: number, r: Range): number {
  if (r[0] < -8 && r[1] > 8) return 1;
  const d = Math.min(v - r[0], r[1] - v);
  return -Math.min(1, d);
}
