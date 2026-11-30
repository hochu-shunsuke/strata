import { Biome, type BiomePick, pickBiome } from '../gen/biome.ts';
import { type Terrain, newColumn } from '../gen/terrain.ts';

/**
 * 音（island-maker の audio/soundscape.ts）が地形に聞くこと（高さ・湖・森の覆い・足元・川）に、strata の地形で答える窓口。
 * 音は表示と同じく決定性の決まりの外。重い 3D の密度は引かず、だいたいの高さ（column の h）で答える。
 * strata の川は「谷の帯の底に入った海の水」なので、海と区別して川の音にする（海だと浜の波の音になった）。
 */
export interface SoundTerrain {
  heightAt(x: number, z: number): number;
  waterLevelAt(x: number, z: number): number;
  lakeLevelAt(x: number, z: number): number;
  coverAt(x: number, z: number, h: number, t: number, m: number): { snow: number; sand: number; bare: number; canopy: number; grass: number };
  temperatureAt(x: number, z: number, h: number): number;
  moistureAt(x: number, z: number): number;
  riverSoundAt(x: number, z: number, reach: number, out: Float32Array): Float32Array;
}

// 森の覆いは、木の置き方（gen/trees.ts）の密度に合わせ、森の縁（鹿の居場所）が出るよう草原にも少し
const CANOPY: Partial<Record<Biome, number>> = { [Biome.Forest]: 0.45, [Biome.Taiga]: 0.5, [Biome.Jungle]: 0.7, [Biome.Swamp]: 0.25, [Biome.Meadow]: 0.06, [Biome.Savanna]: 0.05 };
const GRASS: Partial<Record<Biome, number>> = { [Biome.Meadow]: 1, [Biome.Savanna]: 0.8, [Biome.Forest]: 0.5, [Biome.Taiga]: 0.35, [Biome.Swamp]: 0.8, [Biome.Jungle]: 0.5, [Biome.Tundra]: 0.4 };

export function soundTerrain(t: Terrain): SoundTerrain {
  const col = newColumn();
  const pick: BiomePick = { a: Biome.Meadow, b: Biome.Meadow, mix: 0 };
  const at = (x: number, z: number) => t.column(x, z, col);
  const isRiver = (x: number, z: number) => {
    const c = at(x, z);
    return c.pv < -0.94 && c.c > -0.12 && c.h < 0.5;
  };
  return {
    // 川筋は「陸」として返す（海の音にしない）。川の水の上は足元を水にするため、高さは 0 に寄せる
    heightAt: (x, z) => {
      const c = at(x, z);
      if (c.pv < -0.94 && c.c > -0.12 && c.h < 0.5) return 0;
      return c.h;
    },
    waterLevelAt: (x, z) => {
      const c = at(x, z);
      return c.lake === c.lake ? c.lake : -Infinity;
    },
    lakeLevelAt: (x, z) => {
      const c = at(x, z);
      return c.lake === c.lake ? c.lake : -Infinity;
    },
    coverAt: (x, z, h) => {
      const c = at(x, z);
      pickBiome(c.t, c.hum, c.c, c.e, pick);
      return {
        snow: c.t < -0.6 ? 1 : 0,
        sand: pick.a === Biome.Desert || h < 2.5 ? 1 : 0,
        bare: pick.a === Biome.Badlands || pick.a === Biome.SnowyPeaks ? 0.6 : 0,
        canopy: CANOPY[pick.a] ?? 0,
        grass: GRASS[pick.a] ?? 0,
      };
    },
    temperatureAt: (x, z) => at(x, z).t,
    moistureAt: (x, z) => at(x, z).hum,
    // 川の音: 周りの点のうち川筋のものから、大きさと向き（重心）と一番近い距離。out = [大きさ, 向き x, 向き z, 距離, 早瀬らしさ]
    riverSoundAt: (x, z, reach, out) => {
      out.fill(0);
      out[3] = Infinity;
      for (let k = 0; k < 16; k++) {
        const a = (k / 16) * Math.PI * 2;
        for (const r of [0, 12, 30, 60, 110, reach]) {
          if (r === 0 && k > 0) continue;
          const dx = Math.cos(a) * r, dz = Math.sin(a) * r;
          if (!isRiver(x + dx, z + dz)) continue;
          const w = 12 / (8 + r * r * 0.02);
          out[0] += w;
          out[1] += dx * w;
          out[2] += dz * w;
          if (r < out[3]) out[3] = r;
        }
      }
      if (out[0] > 0) {
        out[1] /= out[0];
        out[2] /= out[0];
      }
      return out;
    },
  };
}
