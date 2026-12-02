import { Biome, type BiomePick } from './biome.ts';
import { biomeAt, colorAt } from './color.ts';
import { ConcavityGrid } from './concavity.ts';
import { type Terrain, newColumn } from './terrain.ts';

/**
 * 草の地図（render/grass/、issue #7）: x0・z0 から step m おき n×n 点の、草の量・背丈・乾き・花（cover RGBA）、
 * 地面の色（albedo RGB、葉の根元を地面に溶かす。A は凹みの明暗の素: 地面と同じ明暗を草にも掛ける）、地面の高さ。裏の糸で作る（地表の高さに 3D の密度を引くので重い）。
 */
const AMOUNT: Record<Biome, [amount: number, height: number, dry: number, flower: number]> = {
  [Biome.Ocean]: [0, 0, 0, 0],
  [Biome.SnowyPeaks]: [0, 0, 0, 0],
  [Biome.Tundra]: [0.45, 0.25, 0.5, 0.05],
  [Biome.Taiga]: [0.4, 0.35, 0.15, 0.02],
  [Biome.Meadow]: [1, 0.6, 0.15, 0.5],
  [Biome.Forest]: [0.55, 0.4, 0.1, 0.1],
  [Biome.Swamp]: [0.9, 1, 0.05, 0.05],
  [Biome.Savanna]: [0.85, 0.8, 0.8, 0.05],
  [Biome.Jungle]: [0.6, 0.7, 0, 0.1],
  [Biome.Desert]: [0.04, 0.3, 0.9, 0],
  [Biome.Badlands]: [0.08, 0.3, 0.7, 0],
};

export interface GrassMap {
  cover: Float32Array;
  albedo: Float32Array;
  heights: Float32Array;
}

const pick: BiomePick = { a: Biome.Meadow, b: Biome.Meadow, mix: 0 };

export function buildGrassMap(t: Terrain, x0: number, z0: number, n: number, step: number): GrassMap {
  const heights = new Float32Array(n * n), cover = new Float32Array(n * n * 4), albedo = new Float32Array(n * n * 4);
  const col = newColumn();
  const clim = { t: 0, hum: 0, c: 0, e: 0, slope: 0, ridge: 0 };
  const lake = new Float32Array(n * n);
  const T = new Float32Array(n * n * 6);
  for (let j = 0; j < n; j++)
    for (let i = 0; i < n; i++) {
      const x = x0 + i * step, z = z0 + j * step, k = j * n + i;
      t.column(x, z, col);
      heights[k] = t.surfaceHeight(x, z, col);
      lake[k] = col.lake;
      T[k * 6] = col.t;
      T[k * 6 + 1] = col.hum;
      T[k * 6 + 2] = col.c;
      T[k * 6 + 3] = col.e;
      T[k * 6 + 4] = col.slope;
      T[k * 6 + 5] = col.ridge;
    }
  const tmp = new Float32Array(3);
  const cg = new ConcavityGrid(t, x0, z0, x0 + (n - 1) * step, z0 + (n - 1) * step);
  for (let j = 0; j < n; j++)
    for (let i = 0; i < n; i++) {
      const k = j * n + i, x = x0 + i * step, z = z0 + j * step, y = heights[k];
      const hx = heights[j * n + Math.min(n - 1, i + 1)] - heights[j * n + Math.max(0, i - 1)];
      const hz = heights[Math.min(n - 1, j + 1) * n + i] - heights[Math.max(0, j - 1) * n + i];
      const ny = (2 * step) / Math.sqrt(hx * hx + hz * hz + 4 * step * step);
      clim.t = T[k * 6];
      clim.hum = T[k * 6 + 1];
      clim.c = T[k * 6 + 2];
      clim.e = T[k * 6 + 3];
      clim.slope = T[k * 6 + 4];
      clim.ridge = T[k * 6 + 5];
      colorAt(t.seed, x, y, z, ny, clim, tmp, 0);
      albedo[k * 4] = tmp[0];
      albedo[k * 4 + 1] = tmp[1];
      albedo[k * 4 + 2] = tmp[2];
      albedo[k * 4 + 3] = cg.at(x, z);
      biomeAt(x, z, clim, pick);
      const [amt, gh, dry, flower] = AMOUNT[pick.a];
      // 岩（急な所）・雪（寒い所）・浜と水の中・湖には生やさない
      const steep = Math.min(1, Math.max(0, (ny - 0.78) / 0.1));
      const snow = clim.t < -0.6 ? 0 : 1;
      const wet = y < 1.8 || (lake[k] === lake[k] && y < lake[k] + 0.3) ? 0 : 1;
      cover[k * 4] = amt * steep * snow * wet;
      cover[k * 4 + 1] = gh;
      cover[k * 4 + 2] = dry;
      cover[k * 4 + 3] = flower;
    }
  return { cover, albedo, heights };
}
