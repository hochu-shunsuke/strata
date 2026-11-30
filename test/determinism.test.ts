/**
 * 生成が決まった結果を返すか（docs/traps.md「決定性」）。固定シードのチャンクの指紋を比べる。
 * 地形の式を意図して変えたときは、画面で確かめてから EXPECT を更新する。
 */
import { buildChunk, buildFar } from '../src/gen/chunk.ts';
import { Terrain } from '../src/gen/terrain.ts';

function fnv(arr: Float32Array | Uint32Array): string {
  const u = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
  let h = 2166136261;
  for (let i = 0; i < u.length; i++) h = Math.imul(h ^ u[i], 16777619);
  return (h >>> 0).toString(16);
}

const t = new Terrain(12345);
const out: string[] = [];
for (const mode of ['height', '3d'] as const)
  for (const [cx, cz] of [[0, 0], [7, -3], [-20, 11]]) {
    const m = buildChunk(t, mode, cx, cz);
    out.push(`${mode} ${cx},${cz} ${fnv(m.positions)} ${fnv(m.indices)}`);
  }
for (const [lv, tx, tz] of [[1, 2, -1], [2, -1, 0]]) {
  const m = buildFar(t, lv, tx, tz);
  out.push(`far${lv} ${tx},${tz} ${fnv(m.positions)} ${fnv(m.indices)}`);
}
// 2 回作って同じか
const again = new Terrain(12345);
for (const mode of ['height', '3d'] as const) {
  const a = buildChunk(t, mode, 3, 4), b = buildChunk(again, mode, 3, 4);
  if (fnv(a.positions) !== fnv(b.positions)) throw new Error(`${mode}: 同じシードで違う結果`);
}
const EXPECT = process.env.UPDATE ? null : (await import('./determinism.expected.json', { with: { type: 'json' } }).catch(() => null))?.default;
if (!EXPECT) {
  const fs = await import('node:fs');
  fs.writeFileSync(new URL('./determinism.expected.json', import.meta.url), JSON.stringify(out, null, 2) + '\n');
  console.log('指紋を書いた:\n' + out.join('\n'));
} else {
  const diff = out.filter((l, i) => l !== EXPECT[i]);
  if (diff.length) throw new Error('生成が変わった:\n' + diff.join('\n'));
  console.log(`PASS  決定性 ${out.length} チャンク`);
}
