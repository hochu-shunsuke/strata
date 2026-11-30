import { buildChunk, buildFar, type Mode } from './chunk.ts';
import { Terrain, newColumn } from './terrain.ts';
import { buildGrassMap } from './grassMap.ts';

/** チャンクを作る裏の糸。生成にかかった時間も返す（比較ページで測る）。 */
let terrain: Terrain | null = null;

export interface Job {
  id: number;
  seed: number;
  /** 近くのチャンク（height / 3d）か、遠景（far、level 段） */
  mode: Mode | 'far' | 'region' | 'grass';
  level: number;
  cx: number;
  cz: number;
  amp: number;
}

self.onmessage = (e: MessageEvent<Job>) => {
  const j = e.data;
  if (!terrain || terrain.seed !== j.seed || terrain.amp !== j.amp) terrain = new Terrain(j.seed, j.amp);
  const t0 = performance.now();
  if (j.mode === 'grass') {
    // 草の地図（gen/grassMap.ts）。(cx, cz) は左上の点、j.level 点四方、2m おき
    const g = buildGrassMap(terrain, j.cx, j.cz, j.level, 2);
    (self as unknown as Worker).postMessage({ id: j.id, ms: performance.now() - t0, grass: g }, [g.cover.buffer, g.albedo.buffer, g.heights.buffer]);
    return;
  }
  if (j.mode === 'region') {
    // 水深のための、カメラの周りの高さの地図（render/water.ts）。中心 (cx, cz)、j.level 点四方、16m おき
    const n = j.level, step = 16, h = new Float32Array(n * n), col = newColumn();
    for (let q = 0; q < n; q++)
      for (let p = 0; p < n; p++) {
        const x = j.cx + (p - (n - 1) / 2) * step, z = j.cz + (q - (n - 1) / 2) * step;
        h[q * n + p] = terrain.column(x, z, col).h;
      }
    (self as unknown as Worker).postMessage({ id: j.id, ms: performance.now() - t0, heights: h }, [h.buffer]);
    return;
  }
  const m = j.mode === 'far' ? buildFar(terrain, j.level, j.cx, j.cz) : buildChunk(terrain, j.mode, j.cx, j.cz);
  const ms = performance.now() - t0;
  (self as unknown as Worker).postMessage({ id: j.id, ms, ...m }, [m.positions.buffer, m.normals.buffer, m.colors.buffer, m.indices.buffer, m.waterPositions.buffer, m.waterIndices.buffer, m.trees.buffer]);
};
