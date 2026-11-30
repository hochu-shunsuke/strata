import { buildChunk, buildFar, type Mode } from './chunk.ts';
import { Terrain } from './terrain.ts';

/** チャンクを作る裏の糸。生成にかかった時間も返す（比較ページで測る）。 */
let terrain: Terrain | null = null;

export interface Job {
  id: number;
  seed: number;
  /** 近くのチャンク（height / 3d）か、遠景（far、level 段） */
  mode: Mode | 'far';
  level: number;
  cx: number;
  cz: number;
  amp: number;
}

self.onmessage = (e: MessageEvent<Job>) => {
  const j = e.data;
  if (!terrain || terrain.seed !== j.seed || terrain.amp !== j.amp) terrain = new Terrain(j.seed, j.amp);
  const t0 = performance.now();
  const m = j.mode === 'far' ? buildFar(terrain, j.level, j.cx, j.cz) : buildChunk(terrain, j.mode, j.cx, j.cz);
  const ms = performance.now() - t0;
  (self as unknown as Worker).postMessage({ id: j.id, ms, ...m }, [m.positions.buffer, m.normals.buffer, m.colors.buffer, m.indices.buffer, m.waterPositions.buffer, m.waterIndices.buffer]);
};
