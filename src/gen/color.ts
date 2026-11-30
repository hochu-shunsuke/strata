import { hash1 } from './rng.ts';

/**
 * 地面の色（見た目だけの層。決定性の決まりの外なので Math.pow も使ってよい）。
 * 形とは分けて作る（docs/minecraft-worldgen.md「地面の層」）。
 */
const lin = (hex: number): [number, number, number] => [
  Math.pow(((hex >> 16) & 255) / 255, 2.2),
  Math.pow(((hex >> 8) & 255) / 255, 2.2),
  Math.pow((hex & 255) / 255, 2.2),
];
const SAND = lin(0xd6c69b);
const SEABED = lin(0x9c8c66);
const GRASS = lin(0x5d8a3c);
const DRY = lin(0xa39a55);
const ROCK = lin(0x7f776d);
const ROCK_DARK = lin(0x5f5952);
const SNOW = lin(0xf2f4f6);
const MESA_TOP = lin(0xc99a62);
const BANDS = [0xc2643a, 0xd98a52, 0xe8c08a, 0xa0472c, 0xe2d2b0, 0xb5703f, 0xcf7a45].map(lin);

const sstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

export function colorAt(seed: number, x: number, y: number, z: number, ny: number, t: number, mesa: number, out: Float32Array, o: number): void {
  // 揺らぎ（整数ハッシュの安い模様）
  const jit = hash1(seed, (Math.floor(x / 6) * 73856093) ^ (Math.floor(z / 6) * 19349663)) - 0.5;
  let r: number, g: number, b: number;
  // 草地（暑いと乾いた草）
  const dry = sstep(0.15, 0.6, t);
  r = GRASS[0] + (DRY[0] - GRASS[0]) * dry;
  g = GRASS[1] + (DRY[1] - GRASS[1]) * dry;
  b = GRASS[2] + (DRY[2] - GRASS[2]) * dry;
  // 台地の上は赤い砂
  if (mesa > 0) {
    const m = sstep(0.3, 0.8, mesa);
    r += (MESA_TOP[0] - r) * m;
    g += (MESA_TOP[1] - g) * m;
    b += (MESA_TOP[2] - b) * m;
  }
  // 岩（急な所）。台地では地層の帯
  const rockK = 1 - sstep(0.68, 0.82, ny);
  if (rockK > 0) {
    let rr: number, rg: number, rb: number;
    if (mesa > 0.3) {
      // 帯の厚さは一定にせず、帯ごとの色を乱数で選ぶ（同じ色が続くと厚い帯になる。規則的な縞を避ける: docs/traps.md）
      const band = Math.floor((y + jit * 3) / 6);
      const c = BANDS[Math.floor(hash1(seed ^ 0x5bd1e995, band) * BANDS.length)];
      rr = c[0];
      rg = c[1];
      rb = c[2];
    } else {
      const d = 0.5 + jit;
      rr = ROCK[0] + (ROCK_DARK[0] - ROCK[0]) * d;
      rg = ROCK[1] + (ROCK_DARK[1] - ROCK[1]) * d;
      rb = ROCK[2] + (ROCK_DARK[2] - ROCK[2]) * d;
    }
    r += (rr - r) * rockK;
    g += (rg - g) * rockK;
    b += (rb - b) * rockK;
  }
  // 浜と海底
  const beach = (1 - sstep(1, 3.5, y)) * sstep(0.6, 0.8, ny);
  if (beach > 0) {
    const c = y < -1 ? SEABED : SAND;
    r += (c[0] - r) * beach;
    g += (c[1] - g) * beach;
    b += (c[2] - b) * beach;
  }
  // 雪（寒いほど低くまで）
  const snowLine = 230 - t * 120 + jit * 20;
  const snow = sstep(snowLine - 10, snowLine + 10, y) * sstep(0.5, 0.7, ny);
  if (snow > 0) {
    r += (SNOW[0] - r) * snow;
    g += (SNOW[1] - g) * snow;
    b += (SNOW[2] - b) * snow;
  }
  const v = 1 + jit * 0.12;
  out[o] = r * v;
  out[o + 1] = g * v;
  out[o + 2] = b * v;
}
