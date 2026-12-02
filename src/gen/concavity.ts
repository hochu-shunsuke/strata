import { type Column, type Terrain, newColumn } from './terrain.ts';

/**
 * 凹みの明暗（#74）: 地形の曲がりから、凹みを暗く・出っ張りを明るくする（擬似 AO。island-maker の islandSurface.ts と同じ式）。
 * 影を落とさずに、谷筋・沢・窪み・尾根の形を読ませる。
 *
 * 曲がりは世界共通の 16m の格子の点で、地表の高さ（Terrain.surfaceHeight）から測り、点の間は遠景の段 1 と同じ三角形でつなぐ。
 * チャンクの細かさで測ると、細かさが変わるたびに明暗が跳ぶ（docs/traps.md「色を決める傾きと曲がりは、決まった間隔で測る」）。
 * 16m にした理由:
 *   - 焼き込みの光の地図（24m）は 50m より細かい凹みを描けない。16m の格子は 32m の凹みから描けるので、その間を埋める
 *   - 遠景の段 1 の頂点（16m おき）がちょうど格子の点になる。近くのチャンクと段 1 はまったく同じ値を同じ格子でつなぐので、
 *     640m の継ぎ目で明暗の模様が変わらない。段 1 は自分の点の高さをそのまま使えて、生成が重くならない
 *   - 地形の細かい形（3D ノイズの一番細かい段 15m、谷底の帯 30m 以上）は 16m の格子でほぼ拾える
 * 遠景の段 2（64m おき）は 16m の格子の値を拾うと間引きの模様（エイリアシング）になるので、自分の点（64m 離れた点）で測る。
 * 曲がりの単位をそろえて（下の concavityOf）、同じ形には同じ明暗を返す。細かい凹みは均される（ミップマップと同じ考え）。
 *
 * 生成なので決定性の決まりを守る（四則演算と abs だけ）。
 */
export const CONCAVITY_STEP = 16;
/**
 * 強さ。island-maker の式（5.3m の格子・強さ 6）を strata の険しい所（シード strata の 4000, 3000）に当てたときと同じ分布になる値:
 * 陸の 12% が 1 割以上暗く、14% が 5% 以上明るい（island-maker の式では 13% と 13.7%）。16m で測ると細かい凹みが均されるので、
 * 6 のままだと 18% / 21% と強すぎ、曲がりの単位をそろえた 2 では 3% / 3% と弱すぎた。
 * 画面で見比べる強さは表示の側で掛ける（?ao=、render/concavity.ts）
 */
const GAIN = 4;

/**
 * 点の高さ h と、D m 離れた 4 点の高さから、明暗の素（−1 凹み 〜 +1 出っ張り。g / (1 + |g|) で柔らかく飽和させる）。
 * 曲がり（周りより高い量 ÷ 間隔）は滑らかな形では間隔に比例して大きくなるので、16m で測った値にそろえる（× 16 / D）。
 */
export function concavityOf(h: number, xm: number, xp: number, zm: number, zp: number, D: number): number {
  const g = (GAIN * CONCAVITY_STEP * (4 * h - xm - xp - zm - zp)) / (4 * D * D);
  return g / (1 + Math.abs(g));
}

/**
 * 世界の 16m の格子の点の、明暗の素。範囲 [x0, x1] × [z0, z1] のどの点でも at() で双線形に引ける。
 * known(x, z) は、もう計算してある column（チャンクの角）を返す（無ければ undefined）。column を作り直さないため。
 */
export class ConcavityGrid {
  private readonly i0: number;
  private readonly j0: number;
  private readonly n: number;
  private readonly m: number;
  private readonly k: Float32Array;

  constructor(t: Terrain, x0: number, z0: number, x1: number, z1: number, known?: (x: number, z: number) => Column | undefined) {
    const S = CONCAVITY_STEP;
    // 明暗の素が要る点は i0..i0+n-1。高さはその 1 つ外側まで
    this.i0 = Math.floor(x0 / S);
    this.j0 = Math.floor(z0 / S);
    this.n = Math.floor(x1 / S) + 2 - this.i0;
    this.m = Math.floor(z1 / S) + 2 - this.j0;
    const W = this.n + 2, H = this.m + 2;
    const h = new Float32Array(W * H);
    const col = newColumn();
    for (let b = 0; b < H; b++)
      for (let a = 0; a < W; a++) {
        const x = (this.i0 - 1 + a) * S, z = (this.j0 - 1 + b) * S;
        const c = known?.(x, z) ?? t.column(x, z, col);
        h[b * W + a] = t.surfaceHeight(x, z, c);
      }
    this.k = new Float32Array(this.n * this.m);
    for (let b = 0; b < this.m; b++)
      for (let a = 0; a < this.n; a++) {
        const o = (b + 1) * W + a + 1;
        this.k[b * this.n + a] = concavityOf(h[o], h[o - 1], h[o + 1], h[o - W], h[o + W], S);
      }
  }

  /**
   * 世界の点 (x, z) の明暗の素。格子の升目を遠景の段 1 のメッシュと同じ三角形（対角線は右上 b と左下 c を結ぶ: gen/chunk.ts の buildFar）
   * に切って、平面でつなぐ。双線形でつなぐと、段 1 の面が同じ所で見せる値と升目の中で最大 1 割ずれた（測った値）
   */
  at(x: number, z: number): number {
    const fx = Math.min(this.n - 1.000001, Math.max(0, x / CONCAVITY_STEP - this.i0));
    const fz = Math.min(this.m - 1.000001, Math.max(0, z / CONCAVITY_STEP - this.j0));
    const i = Math.floor(fx), j = Math.floor(fz), u = fx - i, v = fz - j;
    const o = j * this.n + i, k = this.k;
    const a = k[o], b = k[o + 1], c = k[o + this.n], d = k[o + this.n + 1];
    return u + v <= 1 ? a + (b - a) * u + (c - a) * v : d + (c - d) * (1 - u) + (b - d) * (1 - v);
  }
}
