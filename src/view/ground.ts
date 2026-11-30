import type { Terrain } from '../gen/terrain.ts';
import { newColumn } from '../gen/terrain.ts';

/**
 * 地面との関係（issue #19）。3D の密度なので「1 地点に高さ 1 つ」とは決めつけない:
 * 張り出しの下では、足元を下へ探して最初の岩に立つ。地表の高さ（一番上の岩）は、上空からの安全高度だけに使う。
 * 画面側で直接計算する（密度は 1 点数十 µs。毎フレーム数点なら軽い）。チャンクの面は補間した密度なので、最大で数十 cm ずれる。
 */
const col = newColumn();

export function inRock(t: Terrain, x: number, y: number, z: number): boolean {
  return t.density(x, y, z, t.column(x, z, col)) > 0;
}

/** (x, y, z) から下へ探して、最初の岩の上面の高さ。maxDrop m 下までに無ければ null。 */
export function groundBelow(t: Terrain, x: number, y: number, z: number, maxDrop = 400): number | null {
  const c = t.column(x, z, col);
  if (t.density(x, y, z, c) > 0) return null; // すでに岩の中
  let prev = y;
  for (let d = 1; d <= maxDrop; d += d < 16 ? 1 : 4) {
    const yy = y - d;
    if (t.density(x, yy, z, c) > 0) {
      let lo = yy, hi = prev;
      for (let i = 0; i < 6; i++) {
        const m = (lo + hi) / 2;
        if (t.density(x, m, z, c) > 0) lo = m;
        else hi = m;
      }
      return (lo + hi) / 2;
    }
    prev = yy;
  }
  return null;
}

/** 地表（一番上の岩）の高さ。海の上では海面。 */
export function topSurface(t: Terrain, x: number, z: number): number {
  return Math.max(0, t.surfaceHeight(x, z, t.column(x, z, col)));
}
