import { colorAt } from './color.ts';
import { type Column, type Terrain, newColumn, squeeze } from './terrain.ts';

/**
 * 1 チャンク（64m 四方）の面を作る。高さマップ版と 3D 版（surface nets）。
 * どちらも密度・高さを「横 4m・縦 8m の粗い格子」で引いて補間する（Minecraft と同じ重さの工夫）。
 * 格子は世界の座標に揃えてあるので、隣のチャンクと同じ値になり、継ぎ目が閉じる。
 */
export const CHUNK = 64;
const V = 2; // 面の細かさ（m）
const N = CHUNK / V; // 32
const CXZ = 4; // 格子（横）
const CY = 4; // 格子（縦）。8m だと、ノイズの補間の折れ目で崖に横縞の陰影が出た

export type Mode = 'height' | '3d';

export interface ChunkMesh {
  positions: Float32Array;
  normals: Float32Array;
  colors: Float32Array;
  indices: Uint32Array;
}

/** 格子の角（x0-4 から 4m おきに 19 本）の column。 */
function corners(t: Terrain, x0: number, z0: number): Column[] {
  const cols: Column[] = [];
  for (let j = 0; j < 19; j++) for (let i = 0; i < 19; i++) cols.push(t.column(x0 - 4 + i * CXZ, z0 - 4 + j * CXZ, newColumn()));
  return cols;
}

export function buildChunk(t: Terrain, mode: Mode, cx: number, cz: number): ChunkMesh {
  return mode === 'height' ? buildHeight(t, cx, cz) : build3d(t, cx, cz);
}

/** 遠景の段 level（1, 2, …）のタイルの大きさ（m）。1 段で 4 倍。 */
export const farTileSize = (level: number) => CHUNK * 4 ** level;

/**
 * 遠景のタイル（一覧 A10・G2）: 地表の高さだけを粗い升目で引いた面。張り出しは描かない。
 * 1 枚 16×16 の四角（level 1: 256m 四方・16m おき、level 2: 1024m 四方・64m おき）。
 * 升目の幅は、画面の上でだいたい同じ細かさになるよう距離に合わせた（近くの 3D は 2m）。
 */
const FN = 16;
export function buildFar(t: Terrain, level: number, tx: number, tz: number): ChunkMesh {
  const size = farTileSize(level);
  const step = size / FN;
  const x0 = tx * size, z0 = tz * size;
  const P = FN + 3; // 法線のため 1 つ外側まで（p = 0..N+2、x = x0 + (p-1)*step）
  const h = new Float32Array(P * P);
  const tt = new Float32Array(P * P), mm = new Float32Array(P * P);
  const col = newColumn();
  for (let q = 0; q < P; q++)
    for (let p = 0; p < P; p++) {
      const x = x0 + (p - 1) * step, z = z0 + (q - 1) * step;
      t.column(x, z, col);
      h[q * P + p] = t.surfaceHeight(x, z, col);
      tt[q * P + p] = col.t;
      mm[q * P + p] = col.mesa;
    }
  const M = FN + 1;
  const positions = new Float32Array(M * M * 3);
  const normals = new Float32Array(M * M * 3);
  const colors = new Float32Array(M * M * 3);
  for (let q = 1; q <= M; q++)
    for (let p = 1; p <= M; p++) {
      const o = ((q - 1) * M + (p - 1)) * 3;
      const k = q * P + p;
      const y = h[k];
      const lx = (p - 1) * step, lz = (q - 1) * step;
      positions[o] = lx;
      positions[o + 1] = y;
      positions[o + 2] = lz;
      let nx = h[k - 1] - h[k + 1], nz = h[k - P] - h[k + P], ny = 2 * step;
      const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
      nx /= len; ny /= len; nz /= len;
      normals[o] = nx;
      normals[o + 1] = ny;
      normals[o + 2] = nz;
      colorAt(t.seed, x0 + lx, y, z0 + lz, ny, tt[k], mm[k], colors, o);
    }
  const indices = new Uint32Array(FN * FN * 6);
  let n = 0;
  for (let q = 0; q < FN; q++)
    for (let p = 0; p < FN; p++) {
      const a = q * M + p, b = a + 1, c = a + M, d = c + 1;
      indices[n++] = a; indices[n++] = c; indices[n++] = b;
      indices[n++] = b; indices[n++] = c; indices[n++] = d;
    }
  return { positions, normals, colors, indices };
}

// ---------- 高さマップ ----------

function buildHeight(t: Terrain, cx: number, cz: number): ChunkMesh {
  const x0 = cx * CHUNK, z0 = cz * CHUNK;
  const cols = corners(t, x0, z0);
  const hc = new Float32Array(19 * 19);
  for (let k = 0; k < cols.length; k++) {
    const i = k % 19, j = (k - i) / 19;
    hc[k] = t.surfaceHeight(x0 - 4 + i * CXZ, z0 - 4 + j * CXZ, cols[k]);
  }
  // 2m の点（p = 0..N+2、x = x0 + (p-1)*2）へ補間
  const P = N + 3;
  const h = new Float32Array(P * P);
  for (let q = 0; q < P; q++)
    for (let p = 0; p < P; p++) {
      const fx = ((p - 1) * V + 4) / CXZ, fz = ((q - 1) * V + 4) / CXZ;
      const i = Math.min(17, Math.floor(fx)), j = Math.min(17, Math.floor(fz));
      const u = fx - i, w = fz - j;
      const a = hc[j * 19 + i], b = hc[j * 19 + i + 1], c = hc[(j + 1) * 19 + i], d = hc[(j + 1) * 19 + i + 1];
      h[q * P + p] = (a + (b - a) * u) * (1 - w) + (c + (d - c) * u) * w;
    }
  const M = N + 1;
  const positions = new Float32Array(M * M * 3);
  const normals = new Float32Array(M * M * 3);
  const colors = new Float32Array(M * M * 3);
  for (let q = 1; q <= M; q++)
    for (let p = 1; p <= M; p++) {
      const o = ((q - 1) * M + (p - 1)) * 3;
      const y = h[q * P + p];
      const lx = (p - 1) * V, lz = (q - 1) * V;
      positions[o] = lx;
      positions[o + 1] = y;
      positions[o + 2] = lz;
      let nx = h[q * P + p - 1] - h[q * P + p + 1], nz = h[(q - 1) * P + p] - h[(q + 1) * P + p], ny = 2 * V;
      const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
      nx /= len; ny /= len; nz /= len;
      normals[o] = nx;
      normals[o + 1] = ny;
      normals[o + 2] = nz;
      const col = cols[Math.round((lz + 4) / CXZ) * 19 + Math.round((lx + 4) / CXZ)];
      colorAt(t.seed, x0 + lx, y, z0 + lz, ny, col.t, col.mesa, colors, o);
    }
  const indices = new Uint32Array(N * N * 6);
  let n = 0;
  for (let q = 0; q < N; q++)
    for (let p = 0; p < N; p++) {
      const a = q * M + p, b = a + 1, c = a + M, d = c + 1;
      indices[n++] = a; indices[n++] = c; indices[n++] = b;
      indices[n++] = b; indices[n++] = c; indices[n++] = d;
    }
  return { positions, normals, colors, indices };
}

// ---------- 3D の密度（surface nets） ----------

function build3d(t: Terrain, cx: number, cz: number): ChunkMesh {
  const x0 = cx * CHUNK, z0 = cz * CHUNK;
  const cols = corners(t, x0, z0);
  // 縦の範囲: ノイズは地面を上へ最大 S×reachUp、下へ S×reachDown しか動かさない（地面の下は坂が 4 倍）。格子に揃える。
  // 範囲を狭く見積もると、上が切れて平らな塊と穴になる（一度踏んだ）。
  let lo = Infinity, hi = -Infinity;
  for (const c of cols) {
    lo = Math.min(lo, c.h - t.reachDown * c.s - 4);
    hi = Math.max(hi, c.h + t.reachUp * c.s + 4);
  }
  const ymin = Math.floor(lo / CY) * CY - CY;
  const ymax = Math.ceil(hi / CY) * CY + CY;
  const NYC = (ymax - ymin) / CY + 1;
  // 粗い格子では 3D ノイズだけを引く（高さの坂の部分は点ごとに正確に: Terrain.finish）
  const dc = new Float32Array(19 * 19 * NYC);
  for (let j = 0; j < 19; j++)
    for (let i = 0; i < 19; i++) {
      const x = x0 - 4 + i * CXZ, z = z0 - 4 + j * CXZ;
      for (let k = 0; k < NYC; k++) dc[(k * 19 + j) * 19 + i] = t.noise3(x, ymin + k * CY, z);
    }
  // 2m の点（p = 0..N+4、x = x0 + (p-2)*2）へ三線形補間
  const P = N + 5;
  const NY = (ymax - ymin) / V + 1;
  const d = new Float32Array(P * P * NY);
  const idx = (p: number, q: number, r: number) => (r * P + q) * P + p;
  // 2m の点ごとの高さと伸び（角から双線形）
  const hp = new Float32Array(P * P), sp = new Float32Array(P * P);
  for (let q = 0; q < P; q++) {
    const fz = q / 2, j = Math.min(17, Math.floor(fz)), v = fz - j;
    for (let p = 0; p < P; p++) {
      const fx = p / 2, i = Math.min(17, Math.floor(fx)), u = fx - i;
      const a = cols[j * 19 + i], b = cols[j * 19 + i + 1], c = cols[(j + 1) * 19 + i], e = cols[(j + 1) * 19 + i + 1];
      hp[q * P + p] = (a.h + (b.h - a.h) * u) * (1 - v) + (c.h + (e.h - c.h) * u) * v;
      sp[q * P + p] = (a.s + (b.s - a.s) * u) * (1 - v) + (c.s + (e.s - c.s) * u) * v;
    }
  }
  for (let r = 0; r < NY; r++) {
    const fy = (r * V) / CY;
    const k = Math.min(NYC - 2, Math.floor(fy)), w = fy - k;
    const y = ymin + r * V;
    for (let q = 0; q < P; q++) {
      const fz = q / 2; // ((q-2)*2 + 4) / 4
      const j = Math.min(17, Math.floor(fz)), v = fz - j;
      for (let p = 0; p < P; p++) {
        const fx = p / 2;
        const i = Math.min(17, Math.floor(fx)), u = fx - i;
        const a0 = (k * 19 + j) * 19 + i, a1 = a0 + 19 * 19;
        const c00 = dc[a0] + (dc[a0 + 1] - dc[a0]) * u;
        const c01 = dc[a0 + 19] + (dc[a0 + 20] - dc[a0 + 19]) * u;
        const c10 = dc[a1] + (dc[a1 + 1] - dc[a1]) * u;
        const c11 = dc[a1 + 19] + (dc[a1 + 20] - dc[a1 + 19]) * u;
        const lower = c00 + (c01 - c00) * v, upper = c10 + (c11 - c10) * v;
        d[idx(p, q, r)] = squeeze(t.finish(y, hp[q * P + p], sp[q * P + p], lower + (upper - lower) * w));
      }
    }
  }
  // 面の頂点: 符号が変わる箱ごとに 1 つ（辺の交点の平均）。使う箱は 1..N+1。
  const C = P - 1; // 箱の数（横）
  const vid = new Int32Array(C * C * (NY - 1)).fill(-1);
  const cid = (i: number, j: number, k: number) => (k * C + j) * C + i;
  const pos: number[] = [], nor: number[] = [], colArr: number[] = [];
  const EDGES = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];
  const cd = new Float32Array(8);
  const tmp = new Float32Array(3);
  const grad = (p: number, q: number, r: number, g: number[]) => {
    const pp = Math.min(P - 1, p + 1), pm = Math.max(0, p - 1);
    const qp = Math.min(P - 1, q + 1), qm = Math.max(0, q - 1);
    const rp = Math.min(NY - 1, r + 1), rm = Math.max(0, r - 1);
    g[0] += (d[idx(pp, q, r)] - d[idx(pm, q, r)]) / (pp - pm);
    g[1] += (d[idx(p, q, rp)] - d[idx(p, q, rm)]) / (rp - rm);
    g[2] += (d[idx(p, qp, r)] - d[idx(p, qm, r)]) / (qp - qm);
  };
  for (let k = 0; k < NY - 1; k++)
    for (let j = 1; j <= N + 1; j++)
      for (let i = 1; i <= N + 1; i++) {
        let mask = 0;
        for (let c = 0; c < 8; c++) {
          const v = d[idx(i + (c & 1), j + ((c >> 1) & 1), k + (c >> 2))];
          cd[c] = v;
          if (v > 0) mask |= 1 << c;
        }
        if (mask === 0 || mask === 255) continue;
        let sx = 0, sy = 0, sz = 0, cnt = 0;
        for (const [a, b] of EDGES) {
          const da = cd[a], db = cd[b];
          if (da > 0 === db > 0) continue;
          const s = da / (da - db);
          sx += (a & 1) + ((b & 1) - (a & 1)) * s;
          sz += ((a >> 1) & 1) + (((b >> 1) & 1) - ((a >> 1) & 1)) * s;
          sy += (a >> 2) + ((b >> 2) - (a >> 2)) * s;
          cnt++;
        }
        const fx = i + sx / cnt, fz = j + sz / cnt, fy = k + sy / cnt;
        const g = [0, 0, 0];
        for (let c = 0; c < 8; c++) grad(i + (c & 1), j + ((c >> 1) & 1), k + (c >> 2), g);
        // 法線は岩から空気へ（密度が下がる向き）
        let nx = -g[0], ny = -g[1], nz = -g[2];
        const len = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
        nx /= len; ny /= len; nz /= len;
        const lx = (fx - 2) * V, ly = ymin + fy * V, lz = (fz - 2) * V;
        vid[cid(i, j, k)] = pos.length / 3;
        pos.push(lx, ly, lz);
        nor.push(nx, ny, nz);
        const col = cols[Math.min(18, Math.max(0, Math.round((lz + 4) / CXZ))) * 19 + Math.min(18, Math.max(0, Math.round((lx + 4) / CXZ)))];
        colorAt(t.seed, x0 + lx, ly, z0 + lz, ny, col.t, col.mesa, tmp, 0);
        colArr.push(tmp[0], tmp[1], tmp[2]);
      }
  // 四角形: このチャンクが持つ点（p, q が 2..N+1）から出る辺ごと
  const ind: number[] = [];
  const quad = (a: number, b: number, c: number, e: number, solidLow: boolean, axis: 0 | 1 | 2) => {
    if (a < 0 || b < 0 || c < 0 || e < 0) return;
    // 向き: 面の法線が「岩 → 空気」の向きに合うように
    const ax = pos[b * 3] - pos[a * 3], ay = pos[b * 3 + 1] - pos[a * 3 + 1], az = pos[b * 3 + 2] - pos[a * 3 + 2];
    const bx = pos[c * 3] - pos[a * 3], by = pos[c * 3 + 1] - pos[a * 3 + 1], bz = pos[c * 3 + 2] - pos[a * 3 + 2];
    const n = [ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx][axis];
    const want = solidLow ? 1 : -1;
    if (n * want >= 0) ind.push(a, b, c, a, c, e);
    else ind.push(a, c, b, a, e, c);
  };
  for (let k = 0; k < NY - 1; k++)
    for (let q = 2; q <= N + 1; q++)
      for (let p = 2; p <= N + 1; p++) {
        const d0 = d[idx(p, q, k)];
        const s0 = d0 > 0;
        if (k >= 1) {
          if (s0 !== d[idx(p + 1, q, k)] > 0) quad(vid[cid(p, q - 1, k - 1)], vid[cid(p, q, k - 1)], vid[cid(p, q, k)], vid[cid(p, q - 1, k)], s0, 0);
          if (s0 !== d[idx(p, q + 1, k)] > 0) quad(vid[cid(p - 1, q, k - 1)], vid[cid(p, q, k - 1)], vid[cid(p, q, k)], vid[cid(p - 1, q, k)], s0, 2);
        }
        if (s0 !== d[idx(p, q, k + 1)] > 0) quad(vid[cid(p - 1, q - 1, k)], vid[cid(p, q - 1, k)], vid[cid(p, q, k)], vid[cid(p - 1, q, k)], s0, 1);
      }
  return {
    positions: new Float32Array(pos),
    normals: new Float32Array(nor),
    colors: new Float32Array(colArr),
    indices: new Uint32Array(ind),
  };
}
