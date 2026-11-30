import { mulberry32, subSeed } from './rng.ts';

/**
 * 海面より高い所の湖（一覧 D3、issue #6）。Minecraft の帯水層の「区画ごとに水の高さを持つ」考え方を地上に使う。
 * 700m の区画ごとに、乱数で湖を置くか決める。湖の水面は、縁（半径 R の円）の一番低い地面より少し下。
 * 円の内側はお椀の形に掘り下げる（形を変えるので、3D・遠景・地面に立つ処理のすべてに同じ湖が出る）。
 * 区画の湖は、その区画の番号とシードと、掘る前の地形だけで決まる（点ごとに計算できる。結果は区画ごとに覚えておく）。
 */
export const LAKE_CELL = 700;

export interface Lake {
  x: number;
  z: number;
  /** 半径（m） */
  r: number;
  /** 水面の高さ（m） */
  level: number;
  /** 中心の深さ（水面から、m） */
  depth: number;
}

/** 掘る前の地形を引く関数（高さ・伸び・湿り気・大陸度・峰と谷）。 */
export type BaseSampler = (x: number, z: number) => { h: number; s: number; hum: number; c: number; pv: number };

export class Lakes {
  private readonly cache = new Map<number, Lake | null>();
  private readonly seed: number;
  private readonly base: BaseSampler;

  constructor(seed: number, base: BaseSampler) {
    this.seed = subSeed(seed, 100);
    this.base = base;
  }

  /** 区画 (i, j) の湖（無ければ null）。 */
  cell(i: number, j: number): Lake | null {
    const key = (i & 0xffff) * 65536 + (j & 0xffff);
    if (this.cache.has(key)) return this.cache.get(key)!;
    if (this.cache.size > 4096) this.cache.clear();
    const lake = this.make(i, j);
    this.cache.set(key, lake);
    return lake;
  }

  private make(i: number, j: number): Lake | null {
    const r = mulberry32(this.seed ^ Math.imul(i, 0x27d4eb2d) ^ Math.imul(j, 0x165667b1));
    const x = (i + 0.25 + r() * 0.5) * LAKE_CELL;
    const z = (j + 0.25 + r() * 0.5) * LAKE_CELL;
    const R = 100 + r() * 170;
    const depth = 4 + r() * 12;
    const pick = r();
    const c0 = this.base(x, z);
    // 湿った所ほど多い（乾いた所 10%、湿った所 45%）。海・川筋・大きな起伏の所には置かない
    const chance = 0.1 + 0.35 * Math.min(1, Math.max(0, (c0.hum + 0.6) / 1.2));
    if (pick > chance || c0.c < -0.1 || c0.pv < -0.85 || c0.s > 20) return null;
    let lo = Infinity, hi = -Infinity;
    for (let k = 0; k < 32; k++) {
      // 円周（三角関数を使わず、正多角形の頂点を回転で作る: 決定性の決まり）
      const [ux, uz] = UNIT[k];
      for (const f of [1, 0.75]) {
        const b = this.base(x + ux * R * f, z + uz * R * f);
        lo = Math.min(lo, b.h);
        hi = Math.max(hi, b.h);
      }
    }
    const level = lo - 0.8;
    // 海面より上・斜面でない・中心が縁より高すぎない（丘の上の穴にしない）
    if (level < 2.5 || hi - lo > R * 0.8 || c0.h > level + 10) return null;
    return { x, z, r: R, level, depth };
  }
}

/** 単位円の 32 等分（回転で作る。cos/sin を使わない）。 */
const UNIT: [number, number][] = (() => {
  // cos(2π/32)・sin(2π/32) を多項式で（決定性: 定数として固定）
  const c = 0.9807852804032304, s = 0.19509032201612825;
  const out: [number, number][] = [];
  let x = 1, z = 0;
  for (let k = 0; k < 32; k++) {
    out.push([x, z]);
    const nx = x * c - z * s;
    z = x * s + z * c;
    x = nx;
  }
  return out;
})();
