import * as THREE from 'three';

/**
 * （terra の render/timeOfDay.ts から、2026-11-29。霧の値は render/sky.ts の霧の文が光から読む。）
 *
 * 時間帯: 時刻から太陽の位置を決め、太陽の高さ（仰角）から空・霞・光の色を決める。
 *
 * 色は太陽の高さの「節」の間を補間する（夜 → 薄明 → 朝焼け → 朝 → 昼）。夕方は朝と同じ節を太陽の高さで通る。
 * 見た目だけの層（世界の形・植生には効かない）。
 */

export interface Atmosphere {
  zenith: THREE.Color;
  horizon: THREE.Color;
  ground: THREE.Color;
  /** 太陽の光の色（強さを掛ける前）。 */
  sun: THREE.Color;
  sunIntensity: number;
  ambientSky: THREE.Color;
  ambientGround: THREE.Color;
  ambientIntensity: number;
  /** 霧の濃さの倍率。 */
  fog: number;
  /** 雲の明るさ（色）。夜は暗く、夕方は暖かい。 */
  cloud: THREE.Color;
  /** 霞が太陽の色に寄る強さ。 */
  haze: number;
}

interface Stop {
  el: number;
  zenith: number;
  horizon: number;
  ground: number;
  sun: number;
  sunI: number;
  ambSky: number;
  ambGround: number;
  ambI: number;
  fog: number;
  cloud: number;
  haze: number;
}

/** 太陽の仰角（度）の節。 */
const STOPS: Stop[] = [
  // 夜も真っ暗にしない（月明かりと夜空の青い光でうっすら見える。月の光は main.ts が太陽と反対側から当てる）。
  { el: -14, zenith: 0x0b1634, horizon: 0x24345a, ground: 0x161d2a, sun: 0x000000, sunI: 0, ambSky: 0x6a86c4, ambGround: 0x252c3a, ambI: 0.85, fog: 1.1, cloud: 0x3a4870, haze: 0 },
  { el: -5, zenith: 0x22346a, horizon: 0x9a7c86, ground: 0x343a48, sun: 0xff7a40, sunI: 0.2, ambSky: 0x7a8cbc, ambGround: 0x34343c, ambI: 0.8, fog: 1.25, cloud: 0x9a8aa0, haze: 0.5 },
  { el: 3, zenith: 0x2f4f8e, horizon: 0xf0a070, ground: 0x6a6a68, sun: 0xff9a52, sunI: 3.2, ambSky: 0x8aa0c8, ambGround: 0x5a5040, ambI: 0.65, fog: 1.3, cloud: 0xffc8a0, haze: 0.85 },
  { el: 13, zenith: 0x2a5fae, horizon: 0x86a3b8, ground: 0x8a9aa2, sun: 0xffd9a8, sunI: 4.2, ambSky: 0xa9c8e8, ambGround: 0x6f6d58, ambI: 0.85, fog: 1.0, cloud: 0xffffff, haze: 0.6 },
  { el: 35, zenith: 0x2e6cc0, horizon: 0x9fbfd6, ground: 0x93a3a8, sun: 0xfff0dc, sunI: 3.6, ambSky: 0xb4d0ec, ambGround: 0x76745e, ambI: 0.95, fog: 0.85, cloud: 0xffffff, haze: 0.35 },
  { el: 70, zenith: 0x2a68c4, horizon: 0xa6c4da, ground: 0x96a6aa, sun: 0xfff6ea, sunI: 3.4, ambSky: 0xb8d4ee, ambGround: 0x7a7862, ambI: 1.0, fog: 0.8, cloud: 0xffffff, haze: 0.25 },
];

const col = (hex: number) => new THREE.Color().setHex(hex, THREE.SRGBColorSpace);

export function atmosphereAt(elevationDeg: number, out?: Atmosphere): Atmosphere {
  const e = Math.max(STOPS[0].el, Math.min(STOPS[STOPS.length - 1].el, elevationDeg));
  let i = 0;
  while (i < STOPS.length - 2 && e > STOPS[i + 1].el) i++;
  const a = STOPS[i];
  const b = STOPS[i + 1];
  const t = (e - a.el) / (b.el - a.el);
  const s = t * t * (3 - 2 * t);
  const mixC = (x: number, y: number, target?: THREE.Color) => (target ?? new THREE.Color()).copy(col(x)).lerp(col(y), s);
  const mixN = (x: number, y: number) => x + (y - x) * s;
  const o = out ?? ({} as Atmosphere);
  o.zenith = mixC(a.zenith, b.zenith, o.zenith);
  o.horizon = mixC(a.horizon, b.horizon, o.horizon);
  o.ground = mixC(a.ground, b.ground, o.ground);
  o.sun = mixC(a.sun, b.sun, o.sun);
  o.sunIntensity = mixN(a.sunI, b.sunI);
  o.ambientSky = mixC(a.ambSky, b.ambSky, o.ambientSky);
  o.ambientGround = mixC(a.ambGround, b.ambGround, o.ambientGround);
  o.ambientIntensity = mixN(a.ambI, b.ambI);
  o.fog = mixN(a.fog, b.fog);
  o.cloud = mixC(a.cloud, b.cloud, o.cloud);
  o.haze = mixN(a.haze, b.haze);
  return o;
}

/**
 * 時刻（0〜24 時）から太陽の向き。6 時に東（方位 90°）から昇り、12 時に南の空で最も高く、18 時に西へ沈む。
 * 方位は three の座標で x = 東、z = 南（MORNING の方位 128° と同じ測り方）。
 */
export function sunDirectionAt(hour: number, out: THREE.Vector3): { elevation: number; dir: THREE.Vector3 } {
  const day = ((hour - 6) / 12) * Math.PI;
  const elevation = Math.sin(day) * 62 - 4;
  const azimuth = 90 + ((hour - 6) / 12) * 180;
  const el = THREE.MathUtils.degToRad(elevation);
  const az = THREE.MathUtils.degToRad(azimuth);
  out.set(Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az));
  return { elevation, dir: out };
}

/** 月の光（太陽が沈んでいる間、太陽と反対側の空から）。強さは太陽の仰角で決まる。 */
export function moonLight(sunElevation: number): number {
  const t = Math.max(0, Math.min(1, (-sunElevation - 3) / 7));
  return t * t * (3 - 2 * t) * 0.9;
}
export const MOON_COLOR = new THREE.Color().setHex(0xa8bce8, THREE.SRGBColorSpace);

/** 霧の計算に渡す共有の値（sky.ts の霧の差し込みが使う）。地形・水・木の材質へ onBeforeCompile で配る。 */
