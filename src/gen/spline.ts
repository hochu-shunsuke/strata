/**
 * 入れ子のスプライン（docs/minecraft-worldgen.md「2D の値から 3D の形へ」）。
 * 点は [位置, 値, 傾き]。値には数のほかに別のスプラインを入れられる → 「大陸度ごとに、侵食度ごとに、峰と谷で」の多次元の表になる。
 * 区間は 3 次のエルミート補間。傾き 0 の点だけだと smoothstep と同じで、最大傾斜は平均の 1.5 倍になる（docs/traps.md）。
 */
export interface Climate {
  /** 大陸度 */
  c: number;
  /** 侵食度 */
  e: number;
  /** ねじれ */
  w: number;
  /** 峰と谷（ねじれを折り返したもの） */
  pv: number;
}

export type SplineValue = number | Spline;
export type Point = readonly [at: number, value: SplineValue, slope: number];

export class Spline {
  readonly coord: keyof Climate;
  readonly points: readonly Point[];

  constructor(coord: keyof Climate, points: readonly Point[]) {
    this.coord = coord;
    this.points = points;
  }

  at(cl: Climate): number {
    const x = cl[this.coord];
    const p = this.points;
    const n = p.length - 1;
    if (x <= p[0][0]) return val(p[0][1], cl) + p[0][2] * (x - p[0][0]);
    if (x >= p[n][0]) return val(p[n][1], cl) + p[n][2] * (x - p[n][0]);
    let i = 0;
    while (x > p[i + 1][0]) i++;
    const [x0, v0s, d0] = p[i];
    const [x1, v1s, d1] = p[i + 1];
    const v0 = val(v0s, cl), v1 = val(v1s, cl);
    const dx = x1 - x0;
    const t = (x - x0) / dx;
    const t2 = t * t, t3 = t2 * t;
    return (2 * t3 - 3 * t2 + 1) * v0 + (t3 - 2 * t2 + t) * d0 * dx + (-2 * t3 + 3 * t2) * v1 + (t3 - t2) * d1 * dx;
  }
}

const val = (v: SplineValue, cl: Climate) => (typeof v === 'number' ? v : v.at(cl));

export const spline = (coord: keyof Climate, points: readonly Point[]) => new Spline(coord, points);
