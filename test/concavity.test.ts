/**
 * 凹みの明暗（#74、gen/concavity.ts）: 近くのチャンクと遠景の段 1 が、同じ場所で同じ値を持つか。
 * 段 1 の頂点は 16m の格子の点そのもの。近くのチャンク・草の地図が引く格子（ConcavityGrid）の値と、ちょうど同じになるはず。
 * 測る間隔がずれると、640m の継ぎ目で明暗の模様が変わる（docs/traps.md「色を決める傾きと曲がりは、決まった間隔で測る」）。
 */
import { buildChunk, buildFar } from '../src/gen/chunk.ts';
import { SURF } from '../src/gen/color.ts';
import { ConcavityGrid } from '../src/gen/concavity.ts';
import { Terrain } from '../src/gen/terrain.ts';

const t = new Terrain(12345);
let nodes = 0, verts = 0, worst = 0;
for (const [tx, tz] of [[2, -1], [-5, 7]]) {
  const far = buildFar(t, 1, tx, tz);
  const x0 = tx * 256, z0 = tz * 256;
  const g = new ConcavityGrid(t, x0, z0, x0 + 256, z0 + 256);
  for (let q = 0; q <= 16; q++)
    for (let p = 0; p <= 16; p++) {
      const a = far.surface[(q * 17 + p) * SURF + 13], b = g.at(x0 + p * 16, z0 + q * 16);
      if (a !== b) throw new Error(`格子の点 (${x0 + p * 16}, ${z0 + q * 16}) で段 1 ${a} と近く ${b} が違う`);
      nodes++;
    }
  // 近くのチャンクの頂点は、段 1 の三角形を同じ所で引いた値と同じ（小数の丸めの差だけ）
  const m = buildChunk(t, '3d', tx * 4 + 1, tz * 4 + 2);
  const cx0 = (tx * 4 + 1) * 64, cz0 = (tz * 4 + 2) * 64;
  for (let v = 0; v < m.positions.length / 3; v++) {
    if (m.normals[v * 3 + 1] < -0.15) continue;
    const x = cx0 + m.positions[v * 3], z = cz0 + m.positions[v * 3 + 2];
    const u0 = (x - x0) / 16, v0 = (z - z0) / 16, p = Math.floor(u0), q = Math.floor(v0), u = u0 - p, w = v0 - q;
    const k = (pp: number, qq: number) => far.surface[(qq * 17 + pp) * SURF + 13];
    const f = u + w <= 1 ? k(p, q) + (k(p + 1, q) - k(p, q)) * u + (k(p, q + 1) - k(p, q)) * w : k(p + 1, q + 1) + (k(p, q + 1) - k(p + 1, q + 1)) * (1 - u) + (k(p + 1, q) - k(p + 1, q + 1)) * (1 - w);
    worst = Math.max(worst, Math.abs(f - m.surface[v * SURF + 13]));
    verts++;
  }
}
if (worst > 1e-5) throw new Error(`近くの頂点と段 1 の面の明暗の素が ${worst} ずれた`);
console.log(`PASS  凹みの明暗 格子の点 ${nodes} 点が段 1 と同じ・近くの頂点 ${verts} 点の差 ${worst.toExponential(1)}`);
