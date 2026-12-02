import { type ClimateAt, SURF, surfaceAt } from './color.ts';
import { CONCAVITY_STEP, ConcavityGrid, concavityOf } from './concavity.ts';
import type { Noised3 } from './noise.ts';
import { TREE_CLIMATE_STEP, placeTrees } from './trees.ts';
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
  /** 地面の層（頂点ごとに SURF 個: gen/color.ts の surfaceAt） */
  surface: Float32Array;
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

/**
 * 凹みの明暗の格子（gen/concavity.ts）。チャンクの面の頂点（x0-4..x0+68）を覆う 16m の点で測る。
 * 角の column（x0-4 から 4m おき）と重なる点は、それを使う（16m の点は 4 つおきの角）
 */
function concavityGrid(t: Terrain, cols: Column[], x0: number, z0: number): ConcavityGrid {
  return new ConcavityGrid(t, x0 - 4, z0 - 4, x0 + CHUNK + 4, z0 + CHUNK + 4, (x, z) => {
    const i = (x - x0 + 4) / CXZ, j = (z - z0 + 4) / CXZ;
    return i >= 0 && i < 19 && j >= 0 && j < 19 ? cols[j * 19 + i] : undefined;
  });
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
// 遠景の段 1 の点は、凹みの明暗の格子の点そのもの（近くのチャンクと同じ値になる前提: gen/concavity.ts）
if (farTileSize(1) / FN !== CONCAVITY_STEP) throw new Error('遠景の段 1 の点の間隔と、凹みの明暗の格子がずれた');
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
  const surface = new Float32Array(M * M * SURF);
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
      surfaceAt(t.seed, x0 + lx, y, z0 + lz, ny, clim[k], surface, (o / 3) * SURF);
      if (level === 1) surface[(o / 3) * SURF + 12] = coarseAt(h, P, p - 1, q - 1) - y;
      // 凹みの明暗: 段 1 の点は 16m の格子の点そのもので、隣の点の高さも持っている（近くのチャンクと同じ値）。
      // 段 2 は自分の点（64m 離れた点）で測る（gen/concavity.ts）
      surface[(o / 3) * SURF + 13] = concavityOf(y, h[k - 1], h[k + 1], h[k - P], h[k + P], step);
    }
  const indices = new Uint32Array(FN * FN * 6);
  let n = 0;
  for (let q = 0; q < FN; q++)
    for (let p = 0; p < FN; p++) {
      const a = q * M + p, b = a + 1, c = a + M, d = c + 1;
      indices[n++] = a; indices[n++] = c; indices[n++] = b;
      indices[n++] = b; indices[n++] = c; indices[n++] = d;
    }
  // 遠景の段 1（2.6km まで）にも木（写真の板）。近くのチャンクの木の一部（場所だけで決まる順番の上位）を、同じ位置・種類・高さで（#65）。
  // 気候の格子（16m）はこの段の点そのもの（x = x0 + (p-1)×16）
  let trees: Float32Array = noTrees();
  if (level === 1) {
    const i0 = x0 / TREE_CLIMATE_STEP - 1, j0 = z0 / TREE_CLIMATE_STEP - 1;
    trees = placeTrees(t, x0, z0, size, (i, j) => clim[(j - j0) * P + (i - i0)], 1);
  }
  // 縁の垂れ幕（一段粗い遠景との割れ目を塞ぐ）
  const sp = Array.from(positions), sn = Array.from(normals), sc = Array.from(surface), si = Array.from(indices);
  skirts(sp, sn, sc, si, step * 1.5);
  return { positions: new Float32Array(sp), normals: new Float32Array(sn), surface: new Float32Array(sc), indices: new Uint32Array(si), trees, ...lakeWater(lk, h, FN, step, 0, 0, P, 1) };
}

/**
 * 段 1 の点 (p, q)（0..FN）の、一段粗い段 2 の面の高さ（#63 継ぎ目）。段 2 は 64m（段 1 の 4 点）おきの点を、段 1 と同じ切り方の
 * 三角形でつないだ面。段 1 の外の縁はこの高さへ寄せて描く（render/groundMaterial.ts の morph）。寄せないと、段 2 が段 1 より高い所で
 * 視線が段 1 の縁の上と段 2 の面の下（細かい段の上なので描かない）の間を抜け、継ぎ目から下の海が細い線に見えた。
 * h は buildFar の高さ（P 列、点 p の高さは h[(q+1)*P + p+1]）。
 */
function coarseAt(h: Float32Array, P: number, p: number, q: number): number {
  const i = Math.min(3, p >> 2), j = Math.min(3, q >> 2);
  const u = (p - i * 4) / 4, v = (q - j * 4) / 4;
  const at = (pi: number, qj: number) => h[(qj + 1) * P + pi + 1];
  const ha = at(i * 4, j * 4), hb = at(i * 4 + 4, j * 4), hc = at(i * 4, j * 4 + 4), hd = at(i * 4 + 4, j * 4 + 4);
  // 三角形は (a, c, b) と (b, c, d): 対角線は b–c
  return u + v <= 1 ? ha + (hb - ha) * u + (hc - ha) * v : hd + (hc - hd) * (1 - u) + (hb - hd) * (1 - v);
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
  const surface = new Float32Array(M * M * SURF);
  const cg = concavityGrid(t, cols, x0, z0);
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
      surfaceAt(t.seed, x0 + lx, y, z0 + lz, ny, climateAt(cols, lx, lz, clTmp), surface, (o / 3) * SURF);
      surface[(o / 3) * SURF + 13] = cg.at(x0 + lx, z0 + lz);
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
  return { positions, normals, surface, indices, trees: noTrees(), ...lakeWater(lk, hh, 16, CXZ, 0, 0, 19, 1) };
}

// ---------- 3D の密度（surface nets） ----------

function build3d(t: Terrain, cx: number, cz: number): ChunkMesh {
  const x0 = cx * CHUNK, z0 = cz * CHUNK;
  const cols = corners(t, x0, z0);
  // 高さと伸びは 2m の点ごとに直接計算する（p = 0..N+4、x = x0 + (p-2)*2）。4m の角から双線形でつなぐと、格子に斜めの
  // 尖った尾根が 4m ごとのジグザグ（のこぎりの歯）になった（#57）。偶数番目の点は角と同じ場所なので角の値を使う
  const P = N + 5;
  const hp = new Float32Array(P * P), sp = new Float32Array(P * P);
  {
    const c2 = newColumn();
    for (let q = 0; q < P; q++)
      for (let p = 0; p < P; p++) {
        const c = (p & 1) === 0 && (q & 1) === 0 ? cols[(q >> 1) * 19 + (p >> 1)] : t.column(x0 + (p - 2) * V, z0 + (q - 2) * V, c2);
        hp[q * P + p] = c.h;
        sp[q * P + p] = c.s;
      }
  }
  // 縦の範囲: ノイズは地面を上へ最大 S×reachUp、下へ S×reachDown しか動かさない（地面の下は坂が 4 倍）。格子に揃える。
  // 範囲を狭く見積もると、上が切れて平らな塊と穴になる（一度踏んだ）。
  let lo = Infinity, hi = -Infinity;
  for (let k = 0; k < P * P; k++) {
    lo = Math.min(lo, hp[k] - t.reachDown * sp[k] - 4);
    hi = Math.max(hi, hp[k] + t.reachUp * sp[k] + 4);
  }
  // 氷山の頂（最大 34m）と底は 2m の点の間に入ることがあるので、範囲を広げておく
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
  const NY = (ymax - ymin) / V + 1;
  const d = new Float32Array(P * P * NY);
  const idx = (p: number, q: number, r: number) => (r * P + q) * P + p;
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
  // 面の頂点: 符号が変わる箱ごとに 1 つ（辺の交点の平均）。使う箱は 0..N+2（面を 1 マス外まで: 下の四角形を参照）。
  const C = P - 1; // 箱の数（横）
  const vid = new Int32Array(C * C * (NY - 1)).fill(-1);
  const cid = (i: number, j: number, k: number) => (k * C + j) * C + i;
  const pos: number[] = [], nor: number[] = [], colArr: number[] = [];
  const EDGES = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];
  const cd = new Float32Array(8);
  const tmp = new Float32Array(SURF);
  const cg = concavityGrid(t, cols, x0, z0);

  for (let k = 0; k < NY - 1; k++)
    for (let j = 0; j <= N + 2; j++)
      for (let i = 0; i <= N + 2; i++) {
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
        {
          // 2m の点の高さから、双線形で高さと傾き（角の 4m の値だと、崖の向きが升目に揃った）。
          // 一番近い点の値をそのまま使うと、頂点の高さとずれて坂の折れ（地面の下 4 倍）の側が頂点ごとに入れ替わり、点々の模様になった
          const gx = Math.min(P - 1.001, Math.max(0, fx)), gz = Math.min(P - 1.001, Math.max(0, fz));
          const pi = Math.floor(gx), qi = Math.floor(gz), u = gx - pi, v = gz - qi;
          const k00 = qi * P + pi, k10 = k00 + 1, k01 = k00 + P, k11 = k01 + 1;
          hs.h = (hp[k00] + (hp[k10] - hp[k00]) * u) * (1 - v) + (hp[k01] + (hp[k11] - hp[k01]) * u) * v;
          hs.s = (sp[k00] + (sp[k10] - sp[k00]) * u) * (1 - v) + (sp[k01] + (sp[k11] - sp[k01]) * u) * v;
          hs.hx = ((hp[k10] - hp[k00]) * (1 - v) + (hp[k11] - hp[k01]) * v) / V;
          hs.hz = ((hp[k01] - hp[k00]) * (1 - u) + (hp[k11] - hp[k10]) * u) / V;
          hs.sx = ((sp[k10] - sp[k00]) * (1 - v) + (sp[k11] - sp[k01]) * v) / V;
          hs.sz = ((sp[k01] - sp[k00]) * (1 - u) + (sp[k11] - sp[k10]) * u) / V;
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
        surfaceAt(t.seed, x0 + lx, ly, z0 + lz, ny, climateAt(cols, lx, lz, clTmp), tmp, 0);
        // 凹みの明暗は地表（一番上の岩）の曲がり。張り出しの下（天井）には当てない
        tmp[13] = ny < -0.15 ? 0 : cg.at(x0 + lx, z0 + lz);
        for (let c = 0; c < SURF; c++) colArr.push(tmp[c]);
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
  // 四角形はチャンクの外へ 1 マス（2m）ずつはみ出して出す。面の頂点は箱の中に置かれるので、ちょうどで切ると
  // 縁がチャンクの境より内側で終わり、遠景が描かない境の外側との間に隙間ができて空が白い線に見えた（#57）。
  // 隣も近くのチャンクなら、はみ出した分は隣とまったく同じ三角形・同じ色なので見た目は変わらない
  for (let k = 0; k < NY - 1; k++)
    for (let q = 1; q <= N + 2; q++)
      for (let p = 1; p <= N + 2; p++) {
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
  // 木: 気候の格子（16m）は角（x0-4 から 4m おき）の 4 つおき（x = 16i は角の番号 (16i - x0 + 4) / 4）
  const trees = placeTrees(t, x0, z0, CHUNK, (i, j) => cols[((j * TREE_CLIMATE_STEP - z0 + 4) / CXZ) * 19 + (i * TREE_CLIMATE_STEP - x0 + 4) / CXZ]);
  skirts(pos, nor, colArr, ind, SKIRT_NEAR);
  return {
    trees,
    ...lakeWater(lk, hh, 16, CXZ, 0, 0, 19, 1),
    positions: new Float32Array(pos),
    normals: new Float32Array(nor),
    surface: new Float32Array(colArr),
    indices: new Uint32Array(ind),
  };
}

/**
 * 縁の垂れ幕（スカート）: メッシュの縁（三角形 1 つだけが使う辺）から真下へ depth m の壁を垂らす。
 * 近くのチャンク（2m）と遠景（16m・64m）は同じ場所でも高さが少し違い、境目の隙間から奥の空が白い線に見えた（#57）。
 * 地形の LOD の割れ目の定番の塞ぎ方。隣も同じ細かさなら壁は地面の下に隠れる
 */
const SKIRT_NEAR = 24;
function skirts(pos: number[], nor: number[], col: number[], ind: number[], depth: number): void {
  const use = new Map<number, number>();
  const K = 1048576;
  const key = (a: number, b: number) => (a < b ? a * K + b : b * K + a);
  for (let i = 0; i < ind.length; i++) {
    const k = key(ind[i], ind[i - (i % 3) + ((i % 3) + 1) % 3]);
    use.set(k, (use.get(k) ?? 0) + 1);
  }
  const n = ind.length;
  for (let t = 0; t < n; t += 3)
    for (let e = 0; e < 3; e++) {
      const a = ind[t + e], b = ind[t + ((e + 1) % 3)];
      if (use.get(key(a, b)) !== 1) continue;
      // 三角形の向きで a → b。隣の面は b → a で回るので、壁は b, a, a', b'
      const a2 = pos.length / 3;
      pos.push(pos[a * 3], pos[a * 3 + 1] - depth, pos[a * 3 + 2], pos[b * 3], pos[b * 3 + 1] - depth, pos[b * 3 + 2]);
      nor.push(nor[a * 3], nor[a * 3 + 1], nor[a * 3 + 2], nor[b * 3], nor[b * 3 + 1], nor[b * 3 + 2]);
      for (let c = 0; c < SURF; c++) col.push(col[a * SURF + c]);
      for (let c = 0; c < SURF; c++) col.push(col[b * SURF + c]);
      const b2 = a2 + 1;
      ind.push(b, a, a2, b, a2, b2);
    }
}
