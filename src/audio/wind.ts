/**
 * 風の強さ（植生と音で共有する、2026-11-29）。今は音（audio/soundscape.ts）だけが使う。
 * 草と木の揺れを足すときは、同じ値で揺らす（見た目と音がずれないように）。表示専用なので決定性の決まりの外。
 *
 * 突風: 周期の割り切れない遅い波を重ねて、7〜40 秒ごとに強まる。0..1。
 */
export function gustAt(t: number): number {
  const a = Math.sin(t * 0.157) * 0.5 + Math.sin(t * 0.0613 + 1.7) * 0.35 + Math.sin(t * 0.431 + 0.4) * 0.15;
  const g = 0.5 + 0.5 * a;
  return g * g * (3 - 2 * g);
}

/**
 * 浜に寄せる波の周期（秒）。render/water.ts の岸の泡 `sin(shore * 0.42 - uTime * 0.6)` と同じ（約 10.5 秒）。
 * 前の 4.8 秒は「ザザーンが早すぎる」（利用者、2026-11-29）。外洋から届くうねりは 8〜14 秒が多い。
 */
export const WAVE_PERIOD = (2 * Math.PI) / 0.6;
