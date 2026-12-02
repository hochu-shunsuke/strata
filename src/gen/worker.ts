import { buildChunk, buildFar, type Mode } from './chunk.ts';
import { SURF } from './color.ts';
import { Terrain, newColumn } from './terrain.ts';
import { buildGrassMap } from './grassMap.ts';
import { bakeLighting } from './lighting.ts';

/** チャンクを作る裏の糸。生成にかかった時間も返す（比較ページで測る）。 */
let terrain: Terrain | null = null;

export interface Job {
  id: number;
  seed: number;
  /** 近くのチャンク（height / 3d）か、遠景（far、level 段） */
  mode: Mode | 'far' | 'region' | 'grass' | 'light';
  /** 光の地図（mode: 'light'）: 太陽へ向かう向き */
  sun?: [number, number, number];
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
  if (j.mode === 'light') {
    // 光の地図（render/trees/islandLight.ts）。中心 (cx, cz)、j.level 点四方、24m おき。高さは地表の高さの代わりにだいたいの高さ
    const n = j.level, step = 24, h = new Float32Array(n * n), col = newColumn();
    for (let q = 0; q < n; q++)
      for (let p = 0; p < n; p++) h[q * n + p] = terrain.column(j.cx + (p - (n - 1) / 2) * step, j.cz + (q - (n - 1) / 2) * step, col).h;
    const lit = bakeLighting(h, n, step, j.sun!);
    (self as unknown as Worker).postMessage({ id: j.id, ms: performance.now() - t0, light: lit.data }, [lit.data.buffer]);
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
  const { surf8, surfF } = packSurface(m.surface);
  const ms = performance.now() - t0;
  const { surface: _s, ...rest } = m;
  void _s;
  (self as unknown as Worker).postMessage({ id: j.id, ms, ...rest, surf8, surfF }, [m.positions.buffer, m.normals.buffer, surf8.buffer, surfF.buffer, m.indices.buffer, m.waterPositions.buffer, m.waterIndices.buffer, m.trees.buffer]);
};

/**
 * 地面の層（SURF 個の小数）を GPU へ送る形に詰める（#63 重さ）。0..1 の 11 個（色・量・堆積岩の度合い）と凹みの明暗は 8bit に、
 * 地層の面の高さと粗い段までの差は小数のまま。小数のまま送ると 1 点 76 バイトになり、速く飛ぶとチャンクを送る量で重くなった。
 * 色は平方根で詰める（暗い色の段が目立たないように。シェーダーで 2 乗して戻す: render/groundMaterial.ts）
 */
function packSurface(f: Float32Array): { surf8: Uint8Array; surfF: Float32Array } {
  const n = f.length / SURF;
  const surf8 = new Uint8Array(n * 12), surfF = new Float32Array(n * 2);
  for (let v = 0; v < n; v++) {
    const o = v * SURF;
    for (let c = 0; c < 11; c++) {
      const x = Math.min(1, Math.max(0, f[o + c]));
      surf8[v * 12 + c] = Math.round((c < 6 ? Math.sqrt(x) : x) * 255);
    }
    // 凹みの明暗の素（−1..1）は、0 がちょうど 128 になるよう 1..255 に（平らな所で明るさをずらさない）
    surf8[v * 12 + 11] = 128 + Math.round(Math.min(1, Math.max(-1, f[o + 13])) * 127);
    surfF[v * 2] = f[o + 11];
    surfF[v * 2 + 1] = f[o + 12];
  }
  return { surf8, surfF };
};
