import { Perlin } from './noise.ts';

/** 色の揺らぎ用のノイズ（見た目だけ。升目の四角が縞に見えないよう、なめらかな模様で揺らす）。 */
const tint = new Perlin(0x7a11);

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
const ROCK = lin(0x7f776d);
const ROCK_DARK = lin(0x5f5952);

const sstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/**
 * 形を見るための仮の色（issue #25）。高さと傾きだけで決める: 草・岩・浜・海底。
 * バイオーム（気温・湿り気）と地層の帯は #5 で入れる（t・mesa はそのとき使う）。
 */
export function colorAt(seed: number, x: number, y: number, z: number, ny: number, _t: number, _mesa: number, out: Float32Array, o: number): void {
  const jit = (tint.noise2(x / 23 + (seed & 255), z / 23) + tint.noise2(x / 7, z / 7 + y / 9) * 0.5) * 0.4;
  let r = GRASS[0], g = GRASS[1], b = GRASS[2];
  const rockK = 1 - sstep(0.68, 0.82, ny);
  if (rockK > 0) {
    const d = 0.5 + jit;
    r += (ROCK[0] + (ROCK_DARK[0] - ROCK[0]) * d - r) * rockK;
    g += (ROCK[1] + (ROCK_DARK[1] - ROCK[1]) * d - g) * rockK;
    b += (ROCK[2] + (ROCK_DARK[2] - ROCK[2]) * d - b) * rockK;
  }
  const beach = (1 - sstep(1, 3.5, y)) * sstep(0.6, 0.8, ny);
  if (beach > 0) {
    const c = y < -1 ? SEABED : SAND;
    r += (c[0] - r) * beach;
    g += (c[1] - g) * beach;
    b += (c[2] - b) * beach;
  }
  const v = 1 + jit * 0.12;
  out[o] = r * v;
  out[o + 1] = g * v;
  out[o + 2] = b * v;
}
