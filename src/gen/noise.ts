import { mulberry32 } from './rng.ts';

/**
 * 勾配ノイズ（Perlin の改良版）。四則演算と floor だけで書く（sin・exp・pow を使わない＝端末で差が出ない）。
 * 出力はおおよそ -1..1。
 */
export class Perlin {
  readonly p = new Uint8Array(512);

  constructor(seed: number) {
    const r = mulberry32(seed);
    const a = new Uint8Array(256);
    for (let i = 0; i < 256; i++) a[i] = i;
    for (let i = 255; i > 0; i--) {
      const j = Math.floor(r() * (i + 1));
      const t = a[i];
      a[i] = a[j];
      a[j] = t;
    }
    for (let i = 0; i < 512; i++) this.p[i] = a[i & 255];
  }

  noise2(x: number, y: number): number {
    const p = this.p;
    const fx = Math.floor(x), fy = Math.floor(y);
    const X = fx & 255, Y = fy & 255;
    x -= fx;
    y -= fy;
    const u = fade(x), v = fade(y);
    const aa = p[p[X] + Y], ab = p[p[X] + Y + 1], ba = p[p[X + 1] + Y], bb = p[p[X + 1] + Y + 1];
    const x1 = lerp(u, grad2(aa, x, y), grad2(ba, x - 1, y));
    const x2 = lerp(u, grad2(ab, x, y - 1), grad2(bb, x - 1, y - 1));
    return lerp(v, x1, x2) * 1.4;
  }

  noise3(x: number, y: number, z: number): number {
    const p = this.p;
    const fx = Math.floor(x), fy = Math.floor(y), fz = Math.floor(z);
    const X = fx & 255, Y = fy & 255, Z = fz & 255;
    x -= fx;
    y -= fy;
    z -= fz;
    const u = fade(x), v = fade(y), w = fade(z);
    const A = p[X] + Y, AA = p[A] + Z, AB = p[A + 1] + Z;
    const B = p[X + 1] + Y, BA = p[B] + Z, BB = p[B + 1] + Z;
    return lerp(
      w,
      lerp(v, lerp(u, grad3(p[AA], x, y, z), grad3(p[BA], x - 1, y, z)), lerp(u, grad3(p[AB], x, y - 1, z), grad3(p[BB], x - 1, y - 1, z))),
      lerp(v, lerp(u, grad3(p[AA + 1], x, y, z - 1), grad3(p[BA + 1], x - 1, y, z - 1)), lerp(u, grad3(p[AB + 1], x, y - 1, z - 1), grad3(p[BB + 1], x - 1, y - 1, z - 1))),
    );
  }
}

const fade = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);
const lerp = (t: number, a: number, b: number) => a + t * (b - a);

function grad2(h: number, x: number, y: number): number {
  switch (h & 7) {
    case 0: return x + y;
    case 1: return -x + y;
    case 2: return x - y;
    case 3: return -x - y;
    case 4: return x;
    case 5: return -x;
    case 6: return y;
    default: return -y;
  }
}

function grad3(h: number, x: number, y: number, z: number): number {
  const hh = h & 15;
  const u = hh < 8 ? x : y;
  const v = hh < 4 ? y : hh === 12 || hh === 14 ? x : z;
  return ((hh & 1) === 0 ? u : -u) + ((hh & 2) === 0 ? v : -v);
}

/** オクターブを重ねる（周波数 2 倍・振幅 1/2）。振幅の合計で割って -1..1 に保つ。オクターブごとに少しずらして原点の模様を消す。 */
export function fbm2(n: Perlin, x: number, y: number, octaves: number): number {
  let sum = 0, amp = 1, norm = 0, f = 1;
  for (let i = 0; i < octaves; i++) {
    sum += amp * n.noise2(x * f + i * 17.31, y * f - i * 9.73);
    norm += amp;
    amp *= 0.5;
    f *= 2;
  }
  return sum / norm;
}

export function fbm3(n: Perlin, x: number, y: number, z: number, octaves: number): number {
  let sum = 0, amp = 1, norm = 0, f = 1;
  for (let i = 0; i < octaves; i++) {
    sum += amp * n.noise3(x * f + i * 17.31, y * f + i * 5.17, z * f - i * 9.73);
    norm += amp;
    amp *= 0.5;
    f *= 2;
  }
  return sum / norm;
}

/** 値と傾き（ノイズ空間での偏微分）。 */
export interface Noised {
  v: number;
  dx: number;
  dy: number;
}

const G2X = [1, -1, 1, -1, 1, -1, 0, 0];
const G2Y = [1, 1, -1, -1, 0, 0, 1, -1];

/** 傾きつきの 2D 勾配ノイズ（noise2 と同じ値）。侵食の模様に使う。四則演算と floor だけ。 */
export function noised2(n: Perlin, x: number, y: number, out: Noised): Noised {
  const p = n.p;
  const fx = Math.floor(x), fy = Math.floor(y);
  const X = fx & 255, Y = fy & 255;
  const tx = x - fx, ty = y - fy;
  const u = tx * tx * tx * (tx * (tx * 6 - 15) + 10);
  const v = ty * ty * ty * (ty * (ty * 6 - 15) + 10);
  const du = 30 * tx * tx * (tx * (tx - 2) + 1);
  const dv = 30 * ty * ty * (ty * (ty - 2) + 1);
  const ha = p[p[X] + Y] & 7, hb = p[p[X + 1] + Y] & 7, hc = p[p[X] + Y + 1] & 7, hd = p[p[X + 1] + Y + 1] & 7;
  const gax = G2X[ha], gay = G2Y[ha], gbx = G2X[hb], gby = G2Y[hb];
  const gcx = G2X[hc], gcy = G2Y[hc], gdx = G2X[hd], gdy = G2Y[hd];
  const va = gax * tx + gay * ty;
  const vb = gbx * (tx - 1) + gby * ty;
  const vc = gcx * tx + gcy * (ty - 1);
  const vd = gdx * (tx - 1) + gdy * (ty - 1);
  const k = va - vb - vc + vd;
  out.v = (va + u * (vb - va) + v * (vc - va) + u * v * k) * 1.4;
  out.dx = (gax + u * (gbx - gax) + v * (gcx - gax) + u * v * (gax - gbx - gcx + gdx) + du * (vb - va + v * k)) * 1.4;
  out.dy = (gay + u * (gby - gay) + v * (gcy - gay) + u * v * (gay - gby - gcy + gdy) + dv * (vc - va + u * k)) * 1.4;
  return out;
}

const tmpN: Noised = { v: 0, dx: 0, dy: 0 };

/**
 * 侵食の模様（Inigo Quilez の「傾きで細部を弱める fBm」）。オクターブごとに、それまでの傾きが大きい所ほど
 * 細かい起伏を弱める。急な斜面はなめらかに、尾根と谷はくっきりして、削られた山の形になる。点ごとに計算できる。
 * オクターブの間は 37° 回して重ねる（格子の向きを揃えない）。出力はおおよそ -1..1。
 */
export function erodedFbm(n: Perlin, x: number, y: number, octaves: number): number {
  let a = 0, b = 1, norm = 0, dx = 0, dy = 0;
  let px = x, py = y;
  for (let i = 0; i < octaves; i++) {
    const r = noised2(n, px + i * 17.31, py - i * 9.73, tmpN);
    dx += r.dx;
    dy += r.dy;
    a += (b * r.v) / (1 + dx * dx + dy * dy);
    norm += b;
    b *= 0.5;
    const qx = 0.8 * px - 0.6 * py, qy = 0.6 * px + 0.8 * py;
    px = qx * 2;
    py = qy * 2;
  }
  return (a / norm) * 1.6;
}

/** 3D の勾配の表（grad3 と同じ向き）。 */
const G3: number[][] = [];
for (let h = 0; h < 16; h++) {
  const hh = h;
  const g = (x: number, y: number, z: number) => {
    const u = hh < 8 ? x : y;
    const v = hh < 4 ? y : hh === 12 || hh === 14 ? x : z;
    return ((hh & 1) === 0 ? u : -u) + ((hh & 2) === 0 ? v : -v);
  };
  G3.push([g(1, 0, 0), g(0, 1, 0), g(0, 0, 1)]);
}

/** 値と傾き（3D）。 */
export interface Noised3 {
  v: number;
  dx: number;
  dy: number;
  dz: number;
}

/** 傾きつきの 3D 勾配ノイズ（noise3 と同じ値）。面の向き（法線）を、補間せずに正確に求めるのに使う。 */
export function noised3(n: Perlin, x: number, y: number, z: number, out: Noised3): Noised3 {
  const p = n.p;
  const fx = Math.floor(x), fy = Math.floor(y), fz = Math.floor(z);
  const X = fx & 255, Y = fy & 255, Z = fz & 255;
  const tx = x - fx, ty = y - fy, tz = z - fz;
  const u = tx * tx * tx * (tx * (tx * 6 - 15) + 10), v = ty * ty * ty * (ty * (ty * 6 - 15) + 10), w = tz * tz * tz * (tz * (tz * 6 - 15) + 10);
  const du = 30 * tx * tx * (tx * (tx - 2) + 1), dv = 30 * ty * ty * (ty * (ty - 2) + 1), dw = 30 * tz * tz * (tz * (tz - 2) + 1);
  const A = p[X] + Y, AA = p[A] + Z, AB = p[A + 1] + Z;
  const B = p[X + 1] + Y, BA = p[B] + Z, BB = p[B + 1] + Z;
  const ga = G3[p[AA] & 15], gb = G3[p[BA] & 15], gc = G3[p[AB] & 15], gd = G3[p[BB] & 15];
  const ge = G3[p[AA + 1] & 15], gf = G3[p[BA + 1] & 15], gg = G3[p[AB + 1] & 15], gh = G3[p[BB + 1] & 15];
  const dot = (g: number[], a: number, b: number, c: number) => g[0] * a + g[1] * b + g[2] * c;
  const va = dot(ga, tx, ty, tz), vb = dot(gb, tx - 1, ty, tz), vc = dot(gc, tx, ty - 1, tz), vd = dot(gd, tx - 1, ty - 1, tz);
  const ve = dot(ge, tx, ty, tz - 1), vf = dot(gf, tx - 1, ty, tz - 1), vg = dot(gg, tx, ty - 1, tz - 1), vh = dot(gh, tx - 1, ty - 1, tz - 1);
  const k0 = vb - va, k1 = vc - va, k2 = ve - va, k3 = va - vb - vc + vd, k4 = va - vc - ve + vg, k5 = va - vb - ve + vf, k6 = -va + vb + vc - vd + ve - vf - vg + vh;
  out.v = va + u * k0 + v * k1 + w * k2 + u * v * k3 + v * w * k4 + w * u * k5 + u * v * w * k6;
  const grad = (i: number) =>
    ga[i] + u * (gb[i] - ga[i]) + v * (gc[i] - ga[i]) + w * (ge[i] - ga[i]) +
    u * v * (ga[i] - gb[i] - gc[i] + gd[i]) + v * w * (ga[i] - gc[i] - ge[i] + gg[i]) + w * u * (ga[i] - gb[i] - ge[i] + gf[i]) +
    u * v * w * (-ga[i] + gb[i] + gc[i] - gd[i] + ge[i] - gf[i] - gg[i] + gh[i]);
  out.dx = grad(0) + du * (k0 + v * k3 + w * k5 + v * w * k6);
  out.dy = grad(1) + dv * (k1 + u * k3 + w * k4 + u * w * k6);
  out.dz = grad(2) + dw * (k2 + u * k5 + v * k4 + u * v * k6);
  return out;
}

const tmp3: Noised3 = { v: 0, dx: 0, dy: 0, dz: 0 };

/** fbm3 と同じ値と、その傾き（入力の座標について）。 */
export function fbm3d(n: Perlin, x: number, y: number, z: number, octaves: number, out: Noised3): Noised3 {
  let sum = 0, dx = 0, dy = 0, dz = 0, amp = 1, norm = 0, f = 1;
  for (let i = 0; i < octaves; i++) {
    const r = noised3(n, x * f + i * 17.31, y * f + i * 5.17, z * f - i * 9.73, tmp3);
    sum += amp * r.v;
    dx += amp * f * r.dx;
    dy += amp * f * r.dy;
    dz += amp * f * r.dz;
    norm += amp;
    amp *= 0.5;
    f *= 2;
  }
  out.v = sum / norm;
  out.dx = dx / norm;
  out.dy = dy / norm;
  out.dz = dz / norm;
  return out;
}
