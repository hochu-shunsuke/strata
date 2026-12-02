import { Biome, type BiomePick, pickBiome } from './biome.ts';
import { Perlin } from './noise.ts';
import { mulberry32 } from './rng.ts';
import { Strata } from './strata.ts';

/**
 * 地面の層（一覧 C1〜C3）: Minecraft の material rule と同じく、条件を上から順に見て最初に合ったものを置く。
 *   張り出しの下 → 水の中（海底）→ 浜・岩の岸 → 急な所は岩（メサは地層の帯）→ 雪 → バイオームの地面
 * 境目は面ではなく点ごとに、ノイズで揺らしてから切る（C3: 地表の厚さを揺らす。docs/traps.md「色を混ぜ切らない」）。
 * 見た目だけの層なので、決定性の決まりの外（Math.pow も使う）。色はリアル寄り（空撮の写真の色を目安に）。
 */
type RGB = [number, number, number];
/**
 * sRGB の色 → 線形。空と光を island-maker と同じにしたら（太陽 4.2・ACES）、草が蛍光色に見えたので、
 * 全部の色を 2 割くすませ（灰色へ寄せ）、3 割暗くする（実際の地面の反射率に近づける）。
 */
const lin = (hex: number): RGB => {
  const c = [((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255].map((v) => Math.pow(v, 2.2));
  const g = c[0] * 0.3 + c[1] * 0.55 + c[2] * 0.15;
  return c.map((v) => (v + (g - v) * 0.2) * 0.7) as RGB;
};

/** バイオームごとの地面と岩の色。 */
const GROUND: Record<Biome, RGB> = {
  [Biome.Ocean]: lin(0xb8a57a),
  [Biome.SnowyPeaks]: lin(0x8f8f84),
  [Biome.Tundra]: lin(0x8b8462),
  [Biome.Taiga]: lin(0x3f5636),
  [Biome.Meadow]: lin(0x66843a),
  [Biome.Forest]: lin(0x41602b),
  [Biome.Swamp]: lin(0x4b5530),
  [Biome.Savanna]: lin(0xa89a5c),
  [Biome.Jungle]: lin(0x356a24),
  [Biome.Desert]: lin(0xd6b682),
  [Biome.Badlands]: lin(0xb9774a),
};
const ROCK: Record<Biome, RGB> = {
  [Biome.Ocean]: lin(0x6d6a63),
  [Biome.SnowyPeaks]: lin(0x7c7b78),
  [Biome.Tundra]: lin(0x75716a),
  [Biome.Taiga]: lin(0x6c6963),
  [Biome.Meadow]: lin(0x7d766b),
  [Biome.Forest]: lin(0x6f6a5f),
  [Biome.Swamp]: lin(0x5e594c),
  [Biome.Savanna]: lin(0x8f7a5e),
  [Biome.Jungle]: lin(0x6a6352),
  [Biome.Desert]: lin(0xb38a5c),
  [Biome.Badlands]: lin(0xa45c36),
};
/** 草が岩に負ける傾き（法線の y）。乾いた所ほど岩が出やすい */
const ROCK_AT: Record<Biome, number> = {
  [Biome.Ocean]: 0.8,
  [Biome.SnowyPeaks]: 0.85,
  [Biome.Tundra]: 0.78,
  [Biome.Taiga]: 0.72,
  [Biome.Meadow]: 0.74,
  [Biome.Forest]: 0.7,
  [Biome.Swamp]: 0.7,
  [Biome.Savanna]: 0.78,
  [Biome.Jungle]: 0.66,
  [Biome.Desert]: 0.82,
  [Biome.Badlands]: 0.86,
};
const SAND = lin(0xd8c79e);
const GRAVEL = lin(0x8a857b);
const MUD = lin(0x4f4636);
const SNOW = lin(0xf2f4f7);
const DARK_ROCK = lin(0x4a463f);
const ICE = lin(0xdfeaf2);

/** メサの地層の帯（C2）: シードごとに、帯の色と厚さの並びを作る（同じ色が続くと厚い帯になる。規則的な縞にしない） */
const bandCache = new Map<number, RGB[]>();
const BAND_COLORS = [0xb5653a, 0xc98652, 0xe0b98a, 0x9c4a2e, 0xd9c7a6, 0xa8603c, 0xc4744a, 0x8e4a33].map(lin);
function bands(seed: number): RGB[] {
  let b = bandCache.get(seed);
  if (b) return b;
  const r = mulberry32(seed ^ 0x5bd1e995);
  b = [];
  while (b.length < 96) {
    const c = BAND_COLORS[Math.floor(r() * BAND_COLORS.length)];
    const run = 1 + Math.floor(r() * r() * 4);
    for (let i = 0; i < run; i++) b.push(c);
  }
  bandCache.set(seed, b);
  return b;
}

const tint = new Perlin(0x7a11);
const pick: BiomePick = { a: Biome.Meadow, b: Biome.Meadow, mix: 0 };
const sstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/**
 * その点のバイオーム。境を入り組ませるため、気温と湿り気を数百 m の揺らぎでずらしてから選ぶ
 * （大きく滑らかな値だけだと、境が長い直線に見えた）。地面の色と木の置き方で同じものを使う。
 */
export function biomeAt(x: number, z: number, cl: ClimateAt, out: BiomePick): BiomePick {
  const jt = tint.noise2(x / 380 + 11.3, z / 380) * 0.12 + tint.noise2(x / 95, z / 95 - 4.1) * 0.05;
  const jh = tint.noise2(x / 420 - 7.7, z / 420 + 3.3) * 0.14 + tint.noise2(x / 110 + 2.2, z / 110) * 0.05;
  return pickBiome(cl.t + jt, cl.hum + jh, cl.c, cl.e, out);
}

export interface ClimateAt {
  t: number;
  hum: number;
  c: number;
  e: number;
  /** 大きな尺度の傾き（±24m、m/m） */
  slope: number;
  /** 尾根と沢（−1 沢の底 〜 +1 尾根） */
  ridge: number;
}

function mixInto(out: RGB, c: RGB, k: number): void {
  out[0] += (c[0] - out[0]) * k;
  out[1] += (c[1] - out[1]) * k;
  out[2] += (c[2] - out[2]) * k;
}

/**
 * 頂点ごとの地面の層（#63）。色と模様は画素ごとにシェーダーで決める（render/groundMaterial.ts）。
 * 頂点で色を混ぜ切ると、岩と雪の境・地層の帯が 2m（遠景 16m・64m）の格子の階段とぼやけになった。
 * ここでは「何がどれだけあるか」だけを返し、境目はシェーダーが画素ごとにノイズで揺らしてから切る。
 *   [0..2] 土台の色（草・土・砂・海底）  [3..5] 岩の色（地方の岩の種類 × 層の硬さ。層ごとの明るさは画素ごと）
 *   [6] 岩の量  [7] がれの量  [8] 雪の量  [9] メサの帯の量  [10] 堆積岩の度合い  [11] 傾いた地層の面の高さ（m）
 *   [12] 一段粗い遠景の面までの高さの差（m。遠景の段 1 だけ: gen/chunk.ts の coarseAt。ここでは書かない）
 *   [13] 凹みの明暗の素（−1 凹み 〜 +1 出っ張り。gen/concavity.ts。決まった格子で測るので gen/chunk.ts が書く。ここでは書かない）
 */
export const SURF = 14;
/** 地層 1 枚の厚さ（m）。色の帯の細かさ（形の段は gen/strata.ts の 48m） */
export const BAND_M = 5.5;
/** メサの帯 1 本の厚さ（m） */
export const MESA_M = 2.5;
export const GRAVEL_RGB = GRAVEL;
export const SNOW_RGB = SNOW;

/**
 * 帯の表（256 本・RGBA）: rgb はメサの帯の色、a は地層ごとの明るさ（0..1）。シェーダーが画素ごとに引く。
 * 番号は 256 で折り返す（地層は 1.4km・メサは 640m で一巡。同じ並びが見える距離ではない）。
 */
export function bandTable(seed: number): Uint8Array {
  const r = mulberry32(seed ^ 0x5bd1e995);
  const mesa: RGB[] = [];
  while (mesa.length < 256) {
    const c = BAND_COLORS[Math.floor(r() * BAND_COLORS.length)];
    const run = 1 + Math.floor(r() * r() * 4);
    for (let i = 0; i < run && mesa.length < 256; i++) mesa.push(c);
  }
  const out = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i++) {
    for (let c = 0; c < 3; c++) out[i * 4 + c] = Math.round(Math.min(1, mesa[i][c] * 1.6) * 255);
    out[i * 4 + 3] = Math.round(mulberry32((seed ^ Math.imul(i, 0x2c1b3c6d)) >>> 0)() * 255);
  }
  return out;
}
/** 帯の表の色は 1.6 倍で詰めてある（暗い線形の色が 8bit で段にならないように）。シェーダーで戻す */
export const MESA_SCALE = 1 / 1.6;

const strataCache = new Map<number, Strata>();
function strataOf(seed: number): Strata {
  let s = strataCache.get(seed);
  if (!s) {
    s = new Strata(seed);
    strataCache.set(seed, s);
  }
  return s;
}

/**
 * 岩の色（#57 山の質感）。どれも成り立ちから:
 * - 岩の種類は地方ごと（6km のまだら）: 花崗岩（灰）〜 石灰岩（明るい灰白）〜 片岩（暗い）。乾いた所は赤み（バイオームの岩色）
 * - 地層の硬さ: 硬い層（崖）は明るく張り出す（48m の周期なので頂点で足りる）。層ごとの明るさの違いは画素ごと（シェーダー）
 */
const GRANITE = lin(0x86837c);
const LIMESTONE = lin(0xb0aa9c);
const SCHIST = lin(0x5b5751);
function rockBase(st: Strata, bi: Biome, x: number, y: number, z: number, sed: number, out: Float32Array, o: number): void {
  const b = ROCK[bi];
  // 層のある岩（石灰岩・砂岩）は明るく、塊の岩（花崗岩）は灰色
  const ref = sed > 0.5 ? LIMESTONE : GRANITE;
  const k1 = Math.abs(sed - 0.5) * 2 * 0.6;
  let r = b[0] + (ref[0] - b[0]) * k1, g = b[1] + (ref[1] - b[1]) * k1, bl = b[2] + (ref[2] - b[2]) * k1;
  const dark = sstep(0.35, 0.6, tint.noise2(x / 4000 - 12.2, z / 4000 + 5.5)) * (1 - sed) * 0.7;
  r += (SCHIST[0] - r) * dark;
  g += (SCHIST[1] - g) * dark;
  bl += (SCHIST[2] - bl) * dark;
  const v = 1 + 0.14 * sed * st.hardness(st.level(x, y, z), x, z);
  out[o] = r * v;
  out[o + 1] = g * v;
  out[o + 2] = bl * v;
}

/**
 * 1 つのバイオームの地面の層（#57 山の質感）。上から:
 * 1. 土が載るか: 急な所（およそ 37° より急）は土が保てず岩が出る。大きな尺度で急な山腹・寒い所の尾根（風で土が飛ぶ）も岩
 * 2. がれ（崖錐）: 岩の出る急な山腹の、沢の底の中くらいの傾き（25〜40°）に、上の岩から落ちた石が溜まる
 * 3. 雪: 寒さ（気温は高さで下がる）× 斜面が保てるか（50° 前後より急だと雪崩で落ちる）。
 *    沢には吹き溜まり・雪崩で溜まり、尾根は風で飛ばされる（沢ほど寒い所と同じに扱う）
 * out は SURF のうち [0..9]。
 */
function layered(seed: number, bi: Biome, x: number, y: number, z: number, ny: number, cl: ClimateAt, n1: number, n2: number, out: Float32Array): void {
  const g = GROUND[bi];
  // 草の濃淡（大きなまだら）
  const v = 1 + n1 * 0.14;
  out[0] = g[0] * v;
  out[1] = g[1] * v;
  out[2] = g[2] * v;
  const st = strataOf(seed);
  const sed = st.sedimentary(x, z);
  rockBase(st, bi, x, y, z, sed, out, 3);
  const S = cl.slope, R = cl.ridge;
  // 1. 岩: 土の保てる傾きを、大きな尺度で急な山腹では下げる。寒い尾根は土が薄い
  // 境は広め（±0.09）に量として渡し、画素ごとに細かいノイズで切る（render/groundMaterial.ts）。
  // 狭い境を 23m のノイズでずらしていた頃は、境の近い緩い山腹全体が数十 m の岩と草のまだら（迷彩）になった
  const at = ROCK_AT[bi] + n2 * 0.02 + 0.1 * sstep(0.45, 0.85, S);
  let rockK = 1 - sstep(at - 0.09, at + 0.09, ny);
  const alpine = sstep(-0.25, -0.55, cl.t);
  rockK = Math.max(rockK, alpine * sstep(0.25, 0.65, R + n2 * 0.25));
  out[6] = rockK;
  out[9] = bi === Biome.Badlands ? 1 : 0;
  // 2. がれ: 急な山腹（大きな尺度）× 沢の底 × 中くらいの傾き。
  //    層のある岩の段では、柔らかい層の棚に上の崖から落ちた石が溜まる（草の棚が並ぶと棚田に見えた）
  const shelf = sed * sstep(0.3, 0.6, S) * sstep(0, -0.5, st.hardness(st.level(x, y, z), x, z)) * sstep(0.6, 0.85, ny);
  const scree = Math.max(sstep(0.4, 0.7, S) * sstep(-0.05, -0.45, R + n2 * 0.15) * sstep(0.68, 0.78, ny) * (1 - sstep(0.93, 0.97, ny)), shelf * (0.6 + 0.3 * n2));
  out[7] = bi === Biome.Badlands ? 0 : scree * (0.55 + 0.45 * alpine);
  // 3. 雪の保てる傾き: 30° くらいまでは積もり、40° を越えると雪崩で落ちて岩が出る
  const cold = sstep(-0.68, -0.95, cl.t + n2 * 0.06 + 0.25 * R);
  out[8] = cold * sstep(0.75, 0.87, ny + n2 * 0.04);
}

const LA = new Float32Array(10);
const LB = new Float32Array(10);

/** 点の地面の層（SURF 個）を out[o..] に書く。 */
export function surfaceAt(seed: number, x: number, y: number, z: number, ny: number, cl: ClimateAt, out: Float32Array, o: number): void {
  const n1 = tint.noise2(x / 140 + (seed & 255), z / 140);
  const n2 = tint.noise2(x / 23, z / 23 + y / 17);
  biomeAt(x, z, cl, pick);
  const st = strataOf(seed);
  out[o + 10] = st.sedimentary(x, z);
  out[o + 11] = st.level(x, y, z);
  // 張り出しの下（天井）: 暗い岩
  if (ny < -0.15) {
    for (let c = 0; c < 3; c++) out[o + c] = out[o + 3 + c] = DARK_ROCK[c];
    out[o + 6] = out[o + 7] = out[o + 8] = out[o + 9] = 0;
    return;
  }
  layered(seed, pick.a, x, y, z, ny, cl, n1, n2, LA);
  if (pick.mix > 0.01) {
    layered(seed, pick.b, x, y, z, ny, cl, n1, n2, LB);
    for (let c = 0; c < 10; c++) LA[c] += (LB[c] - LA[c]) * pick.mix;
  }
  // 氷山: 海の地方で海面より上に出た所（寒い海）は氷
  if (cl.c < -0.25 && y > 0.3 && cl.t < -0.25) {
    LA[0] = ICE[0] * (0.92 + n2 * 0.08);
    LA[1] = ICE[1] * (0.92 + n2 * 0.08);
    LA[2] = ICE[2];
    LA[6] = LA[7] = LA[8] = LA[9] = 0;
  }
  // 水の中: 浅い所は砂、深い所は泥。寒い海は砂利。上の層（岩・雪）は水の中では薄れる
  let cover = 0;
  if (y < 0.5) {
    const sea = sstep(0.5, -1.5, y);
    const deep = sstep(-6, -20, y);
    tmpA[0] = SAND[0] + (MUD[0] - SAND[0]) * deep;
    tmpA[1] = SAND[1] + (MUD[1] - SAND[1]) * deep;
    tmpA[2] = SAND[2] + (MUD[2] - SAND[2]) * deep;
    if (cl.t < -0.3) mixInto(tmpA, GRAVEL, 0.7);
    for (let c = 0; c < 3; c++) LA[c] += (tmpA[c] - LA[c]) * sea;
    cover = sea;
  }
  // 浜と岩の岸: 海面のすぐ上の平らな所。山がちな海岸（侵食度が低い）は砂利と岩
  const shore = (1 - sstep(1.2, 3.2 + n2 * 1.2, y)) * sstep(-1.5, 0.5, y) * sstep(0.7, 0.85, ny);
  if (shore > 0 && pick.a !== Biome.Swamp) {
    const rocky = sstep(-0.35, -0.6, cl.e);
    tmpA[0] = SAND[0] + (GRAVEL[0] - SAND[0]) * rocky;
    tmpA[1] = SAND[1] + (GRAVEL[1] - SAND[1]) * rocky;
    tmpA[2] = SAND[2] + (GRAVEL[2] - SAND[2]) * rocky;
    for (let c = 0; c < 3; c++) LA[c] += (tmpA[c] - LA[c]) * shore;
    cover = Math.max(cover, shore);
  }
  for (let c = 6; c < 9; c++) LA[c] *= 1 - cover;
  for (let c = 0; c < 10; c++) out[o + c] = LA[c];
}

const tmpA: RGB = [0, 0, 0];
const one = new Float32Array(SURF);

/**
 * 点の地面の色（頂点の層をシェーダーと同じ順に重ねた、画素の模様の無い色）。草の地図（gen/grassMap.ts）が使う。
 */
export function colorAt(seed: number, x: number, y: number, z: number, ny: number, cl: ClimateAt, out: Float32Array, o: number): void {
  surfaceAt(seed, x, y, z, ny, cl, one, 0);
  const rockK = one[6], screeK = one[7], snowK = one[8], mesa = one[9];
  let r = one[0], g = one[1], b = one[2];
  if (rockK > 0) {
    let rr = one[3], rg = one[4], rb = one[5];
    if (mesa > 0) {
      const bs = bands(seed);
      const k = Math.floor(y / MESA_M);
      const c = bs[((k % bs.length) + bs.length) % bs.length];
      rr += (c[0] - rr) * mesa;
      rg += (c[1] - rg) * mesa;
      rb += (c[2] - rb) * mesa;
    }
    r += (rr - r) * rockK;
    g += (rg - g) * rockK;
    b += (rb - b) * rockK;
  }
  if (screeK > 0) {
    r += ((one[3] * 1.08 + GRAVEL[0]) * 0.5 - r) * screeK;
    g += ((one[4] * 1.08 + GRAVEL[1]) * 0.5 - g) * screeK;
    b += ((one[5] * 1.08 + GRAVEL[2]) * 0.5 - b) * screeK;
  }
  if (snowK > 0) {
    r += (SNOW[0] - r) * snowK;
    g += (SNOW[1] - g) * snowK;
    b += (SNOW[2] - b) * snowK;
  }
  out[o] = r;
  out[o + 1] = g;
  out[o + 2] = b;
}
