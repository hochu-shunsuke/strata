/**
 * 遠景の段 1 の木が、近くのチャンクの木の一部そのものか（#65）。近づくと木が入れ替わらないことを守る。
 * 段 1 の木 = 近くの木のうち、場所だけで決まる順番が keep より小さいもの（位置・高さ・向き・種類が同じ。大きさは段の倍率）。
 */
import { buildChunk, buildFar } from '../src/gen/chunk.ts';
import { hash1 } from '../src/gen/rng.ts';
import { TREE_CELL, TREE_LEVELS, TREE_STRIDE as S } from '../src/gen/trees.ts';
import { Terrain } from '../src/gen/terrain.ts';

const t = new Terrain(12345);
const seed = t.seed ^ 0x7ee5;
const { keep, scale } = TREE_LEVELS[1];
let expect = 0, got = 0, same = 0;
// 森・海岸・山を含むように散らしたタイル（256m）
for (const [tx, tz] of [[0, 0], [7, -3], [-20, 11], [31, 18], [-9, -27], [14, 40]]) {
  const want = new Map<string, number[]>();
  for (let cz = tz * 4; cz < tz * 4 + 4; cz++)
    for (let cx = tx * 4; cx < tx * 4 + 4; cx++) {
      const tr = buildChunk(t, '3d', cx, cz).trees;
      for (let i = 0; i < tr.length; i += S) {
        const x = cx * 64 + tr[i], z = cz * 64 + tr[i + 2];
        const gx = Math.floor(x / TREE_CELL), gz = Math.floor(z / TREE_CELL);
        if (hash1(seed + 6, Math.imul(gx, 73856093) ^ Math.imul(gz, 19349663)) >= keep) continue;
        want.set(`${gx},${gz}`, [x, tr[i + 1], z, tr[i + 3], tr[i + 4], tr[i + 5]]);
      }
    }
  expect += want.size;
  const f = buildFar(t, 1, tx, tz).trees;
  for (let i = 0; i < f.length; i += S) {
    got++;
    const x = tx * 256 + f[i], z = tz * 256 + f[i + 2];
    const w = want.get(`${Math.floor(x / TREE_CELL)},${Math.floor(z / TREE_CELL)}`);
    if (w && Math.abs(w[0] - x) < 1e-3 && Math.abs(w[2] - z) < 1e-3 && w[1] === f[i + 1] && w[3] === f[i + 3] && w[5] === f[i + 5] && Math.abs(w[4] * scale - f[i + 4]) < 1e-5) same++;
  }
}
if (expect === 0) throw new Error('木の無いタイルだけを見ている');
if (got !== expect || same !== expect) throw new Error(`段 1 の木が近くの木の一部になっていない: 期待 ${expect} 本、段 1 ${got} 本、一致 ${same} 本`);
console.log(`PASS  段 1 の木 ${got} 本がみな近くの木と同じ`);
