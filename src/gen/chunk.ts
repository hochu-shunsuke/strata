import { type ClimateAt, colorAt } from './color.ts';
import type { Noised3 } from './noise.ts';
import { placeTrees } from './trees.ts';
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
  /** 湖の水面（無ければ空） */
  waterPositions: Float32Array;
  waterIndices: Uint32Array;
  /** 木（gen/trees.ts の TREE_STRIDE ずつ。近くのチャンクだけ） */
  trees: Float32Array;
}
/** 木の無いチャンク（毎回新しく作る: 裏の糸から送ると中身が手放され、使い回すと 2 回目の送信で落ちる） */
const noTrees = () => new Float32Array(0);

/**
 * 湖の水面: 升目の 4 隅が同じ湖の円の中で、どこかの隅の地面が水面より下なら、水面の高さに四角を出す。
 * 縁では地面が水面より高いので、四角は地面の下に隠れる。
 * lake[k]・h[k] は (n+1)² の升目の点（k = j*(n+1)+i）、step は升目の幅、ox・oz は点 0 のチャンク内の位置。
 */
function lakeWater(lake: ArrayLike<number>, h: ArrayLike<number>, n: number, step: number, ox: number, oz: number, stride = n + 1, i0 = 0): { waterPositions: Float32Array; waterIndices: Uint32Array } {
  const pos: number[] = [], ind: number[] = [];
  for (let j = i0; j < i0 + n; j++)
    for (let i = i0; i < i0 + n; i++) {
      const a = j * stride + i, b = a + 1, c = a + stride, d = c + 1;
      const L = lake[a];
      if (L !== L || lake[b] !== L || lake[c] !== L || lake[d] !== L) continue;
      if (Math.min(h[a], h[b], h[c], h[d]) > L) continue;
      const v = pos.length / 3;
      const x = ox + (i - i0) * step, z = oz + (j - i0) * step;
      pos.push(x, L, z, x + step, L, z, x, L, z + step, x + step, L, z + step);
      ind.push(v, v + 2, v + 1, v + 1, v + 2, v + 3);
    }
  return { waterPositions: new Float32Array(pos), waterIndices: new Uint32Array(ind) };
}

/** 格子の角（x0-4 から 4m おきに 19 本）の column。 */
function corners(t: Terrain, x0: number, z0: number): Column[] {
  const cols: Column[] = [];
  for (let j = 0; j < 19; j++) for (let i = 0; i < 19; i++) cols.push(t.column(x0 - 4 + i * CXZ, z0 - 4 + j * CXZ, newColumn()));
  return cols;
}

/** 角（x0-4 から 4m おき）の column から、チャンク内の点 (lx, lz) の気候を双線形で。バイオームの境を升目に揃えない。 */
function climateAt(cols: Column[], lx: number, lz: number, out: ClimateAt): ClimateAt {
  const fx = Math.min(17.999, Math.max(0, (lx + 4) / CXZ)), fz = Math.min(17.999, Math.max(0, (lz + 4) / CXZ));
  const i = Math.floor(fx), j = Math.floor(fz), u = fx - i, v = fz - j;
  const a = cols[j * 19 + i], b = cols[j * 19 + i + 1], c = cols[(j + 1) * 19 + i], d = cols[(j + 1) * 19 + i + 1];
  const w00 = (1 - u) * (1 - v), w10 = u * (1 - v), w01 = (1 - u) * v, w11 = u * v;
  out.t = a.t * w00 + b.t * w10 + c.t * w01 + d.t * w11;
  out.hum = a.hum * w00 + b.hum * w10 + c.hum * w01 + d.hum * w11;
  out.c = a.c * w00 + b.c * w10 + c.c * w01 + d.c * w11;
  out.e = a.e * w00 + b.e * w10 + c.e * w01 + d.e * w11;
  out.slope = a.slope * w00 + b.slope * w10 + c.slope * w01 + d.slope * w11;
  out.ridge = a.ridge * w00 + b.ridge * w10 + c.ridge * w01 + d.ridge * w11;
  return out;
}
const clTmp: ClimateAt = { t: 0, hum: 0, c: 0, e: 0, slope: 0, ridge: 0 };
const ng: Noised3 = { v: 0, dx: 0, dy: 0, dz: 0 };
const hsOut = { h: 0, s: 1, hx: 0, hz: 0, sx: 0, sz: 0 };
/** 角の column から、点 (lx, lz) の高さ h・伸び s と、その傾き（双線形）。 */
function hsAt(cols: Column[], lx: number, lz: number) {
  const fx = Math.min(17.999, Math.max(0, (lx + 4) / CXZ)), fz = Math.min(17.999, Math.max(0, (lz + 4) / CXZ));
  const i = Math.floor(fx), j = Math.floor(fz), u = fx - i, v = fz - j;
  const a = cols[j * 19 + i], b = cols[j * 19 + i + 1], c = cols[(j + 1) * 19 + i], d = cols[(j + 1) * 19 + i + 1];
  const o = hsOut;
  o.h = (a.h + (b.h - a.h) * u) * (1 - v) + (c.h + (d.h - c.h) * u) * v;
  o.s = (a.s + (b.s - a.s) * u) * (1 - v) + (c.s + (d.s - c.s) * u) * v;
  o.hx = ((b.h - a.h) * (1 - v) + (d.h - c.h) * v) / CXZ;
  o.hz = ((c.h - a.h) * (1 - u) + (d.h - b.h) * u) / CXZ;
  o.sx = ((b.s - a.s) * (1 - v) + (d.s - c.s) * v) / CXZ;
  o.sz = ((c.s - a.s) * (1 - u) + (d.s - b.s) * u) / CXZ;
  return o;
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
  const clim: ClimateAt[] = [];
  const lk = new Float32Array(P * P);
  const col = newColumn();
  for (let q = 0; q < P; q++)
    for (let p = 0; p < P; p++) {
      const x = x0 + (p - 1) * step, z = z0 + (q - 1) * step;
      t.column(x, z, col);
      h[q * P + p] = t.surfaceHeight(x, z, col);
      clim[q * P + p] = { t: col.t, hum: col.hum, c: col.c, e: col.e, slope: col.slope, ridge: col.ridge };
      lk[q * P + p] = col.lake;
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
      colorAt(t.seed, x0 + lx, y, z0 + lz, ny, clim[k], colors, o);
    }
  const indices = new Uint32Array(FN * FN * 6);
  let n = 0;
  for (let q = 0; q < FN; q++)
    for (let p = 0; p < FN; p++) {
      const a = q * M + p, b = a + 1, c = a + M, d = c + 1;
      indices[n++] = a; indices[n++] = c; indices[n++] = b;
      indices[n++] = b; indices[n++] = c; indices[n++] = d;
    }
  // 遠景の段 1（2.6km まで）にも木（写真の板）を 16m の升目で置く。森が近くのチャンクの縁で円く途切れないように
  let trees: Float32Array = noTrees();
  if (level === 1) {
    const near = (lx: number, lz: number) => Math.min(P - 1, Math.max(0, Math.round(lz / step) + 1)) * P + Math.min(P - 1, Math.max(0, Math.round(lx / step) + 1));
    trees = placeTrees(t, tx, tz, size, (lx, lz) => clim[near(lx, lz)], (lx, lz) => {
      const k = near(lx, lz);
      const gx = (h[Math.min(k + 1, h.length - 1)] - h[Math.max(k - 1, 0)]) / (2 * step), gz = (h[Math.min(k + P, h.length - 1)] - h[Math.max(k - P, 0)]) / (2 * step);
      return Math.sqrt(gx * gx + gz * gz);
    }, 16);
  }
  return { positions, normals, colors, indices, trees, ...lakeWater(lk, h, FN, step, 0, 0, P, 1) };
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
      colorAt(t.seed, x0 + lx, y, z0 + lz, ny, climateAt(cols, lx, lz, clTmp), colors, o);
    }
  const indices = new Uint32Array(N * N * 6);
  let n = 0;
  for (let q = 0; q < N; q++)
    for (let p = 0; p < N; p++) {
      const a = q * M + p, b = a + 1, c = a + M, d = c + 1;
      indices[n++] = a; indices[n++] = c; indices[n++] = b;
      indices[n++] = b; indices[n++] = c; indices[n++] = d;
    }
  // 湖: 角（4m）の升目で
  const lk = new Float32Array(19 * 19), hh = new Float32Array(19 * 19);
  for (let k = 0; k < cols.length; k++) {
    lk[k] = cols[k].lake;
    hh[k] = hc[k];
  }
  return { positions, normals, colors, indices, trees: noTrees(), ...lakeWater(lk, hh, 16, CXZ, 0, 0, 19, 1) };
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
  // 氷山の頂（最大 34m）と底は角の値に入らないことがあるので、範囲を広げておく
  if (cols.some((c) => c.sharp)) {
    lo = Math.min(lo, -45);
    hi = Math.max(hi, 45);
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
  // 2m の点ごとの高さと伸び（角から双線形）。細かい崖のある形（氷山）があるチャンクは、2m の点ごとに直接計算する
  const hp = new Float32Array(P * P), sp = new Float32Array(P * P);
  const sharp = cols.some((c) => c.sharp);
  if (sharp) {
    const c2 = newColumn();
    for (let q = 0; q < P; q++)
      for (let p = 0; p < P; p++) {
        t.column(x0 + (p - 2) * V, z0 + (q - 2) * V, c2);
        hp[q * P + p] = c2.h;
        sp[q * P + p] = c2.s;
      }
  } else for (let q = 0; q < P; q++) {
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
        const lx = (fx - 2) * V, ly = ymin + fy * V, lz = (fz - 2) * V;
        // 法線は岩から空気へ（密度が下がる向き）。格子の補間した密度の差で求めると、4m の周期で向きが揺れ、
        // 雪と岩の境が点々の模様になった。3D ノイズの傾きは正確に、高さの坂の傾きは角の値から求める。
        const hs = hsAt(cols, lx, lz);
        if (sharp) {
          // 2m の高さの差から傾き（角の 4m の値だと、崖の向きが升目に揃った）
          const pi = Math.min(P - 2, Math.max(1, Math.round(fx))), qi = Math.min(P - 2, Math.max(1, Math.round(fz)));
          hs.h = hp[qi * P + pi];
          hs.s = sp[qi * P + pi];
          hs.hx = (hp[qi * P + pi + 1] - hp[qi * P + pi - 1]) / (2 * V);
          hs.hz = (hp[(qi + 1) * P + pi] - hp[(qi - 1) * P + pi]) / (2 * V);
          hs.sx = hs.sz = 0;
        }
        const a = (hs.h - ly) / hs.s;
        const kk = a < 0 ? 1 : 4;
        t.noise3Grad(x0 + lx, ly, z0 + lz, ng);
        const gax = (hs.hx - a * hs.sx) / hs.s, gaz = (hs.hz - a * hs.sz) / hs.s, gay = -1 / hs.s;
        let nx = -(kk * gax + ng.dx), ny = -(kk * gay + ng.dy), nz = -(kk * gaz + ng.dz);
        const len = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
        nx /= len; ny /= len; nz /= len;
        vid[cid(i, j, k)] = pos.length / 3;
        pos.push(lx, ly, lz);
        nor.push(nx, ny, nz);
        colorAt(t.seed, x0 + lx, ly, z0 + lz, ny, climateAt(cols, lx, lz, clTmp), tmp, 0);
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
  const lk = new Float32Array(19 * 19), hh = new Float32Array(19 * 19);
  for (let k = 0; k < cols.length; k++) {
    lk[k] = cols[k].lake;
    hh[k] = cols[k].h;
  }
  const cl2: ClimateAt = { t: 0, hum: 0, c: 0, e: 0, slope: 0, ridge: 0 };
  const trees = placeTrees(t, cx, cz, CHUNK, (lx, lz) => climateAt(cols, lx, lz, cl2), (lx, lz) => {
    const g = hsAt(cols, lx, lz);
    return Math.sqrt(g.hx * g.hx + g.hz * g.hz);
  });
  return {
    trees,
    ...lakeWater(lk, hh, 16, CXZ, 0, 0, 19, 1),
    positions: new Float32Array(pos),
    normals: new Float32Array(nor),
    colors: new Float32Array(colArr),
    indices: new Uint32Array(ind),
  };
}
