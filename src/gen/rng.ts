/**
 * 乱数とハッシュ。生成はこれだけを使う（Math.random は使わない）。
 * Math.imul と整数のビット演算だけなので、どの端末・エンジンでも同じ値になる（docs/traps.md「決定性」）。
 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 文字列のシード → 32bit（FNV-1a）。 */
export function seedFromString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** シードと番号から、別の流れの種を作る（ノイズごとに種を分けるため。混ぜ忘れると全世界で同じ模様になる）。 */
export function subSeed(seed: number, salt: number): number {
  let h = Math.imul(seed ^ Math.imul(salt + 0x9e3779b9, 0x85ebca6b), 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** 整数の座標 → 0..1（地層の色選びなど）。 */
export function hash1(seed: number, i: number): number {
  let h = Math.imul(seed ^ Math.imul(i, 0x27d4eb2d), 0x165667b1);
  h ^= h >>> 15;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  return (h >>> 0) / 4294967296;
}
