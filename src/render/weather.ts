import * as THREE from 'three';

/** 陸の地図が無い間の 1 画素（どこも陸 = 今までどおり）。 */
const WHITE = new THREE.DataTexture(new Uint8Array([255]), 1, 1, THREE.RedFormat);
WHITE.needsUpdate = true;

/**
 * （island-maker の render/weather.ts から、2026-12-01。島の陸の地図は外した。）
 * 天気（issue #16、2026-11-30 実験中）。霧（低い土地に溜まる靄）と風の強さ。
 * 見た目と音で同じ値を使う（風の強さは木の揺れ・草の揺れ・風の音に同時に効く）。表示専用なので決定性の決まりの外。
 *
 * 値は全部の材質に同じ uniform として配る（下の installWeatherUniforms）。霧の計算は sky.ts の霧の差し込みの中にある。
 * 実験ページ /weather.html のつまみがここを書き換える。
 */
export const weatherUniforms = {
  /** 靄の濃さ（1/m、靄の底での値）。0 で靄なし。 */
  uMistDensity: { value: 0 },
  /** 靄の底の高さ（m、海抜）。ここより下は同じ濃さ。 */
  uMistBase: { value: 0 },
  /** 靄の厚み（m）。底から上へこの高さごとに 1/e へ薄くなる。 */
  uMistFalloff: { value: 25 },
  /** 靄の白さ 0..1（0 は霧の色のまま、1 で明るい白に寄せる）。 */
  uMistBright: { value: 0.5 },
  /** 風の強さ。1 が今までの揺れ。0 で無風、3 で強風。 */
  uWind: { value: 1 },
  /** 陸の地図（内陸で 1、海岸で 0、海の上は 0）。島の外も 0。 */
  uMistLand: { value: WHITE as THREE.Texture },
  /** 陸だけに出す強さ。1 で陸の霧（朝もや・谷の霧。海の上は晴れる）、0 で海にも一面（海霧）。 */
  uMistLandK: { value: 1 },
};

/**
 * 視線に沿った陸の割合（0..1）。陸の地図を両端を含む 5 か所で引き、靄の濃い低い所ほど重く数える（靄の量は高さで決まり、
 * 陸か海かは場所で決まる、と分けて近似する）。uMistLandK が 0 なら 1（どこにでも出る）。
 */
export const MIST_LAND_GLSL = /* glsl */ `
  uniform sampler2D uMistLand;
  uniform float uMistLandK;
  // strata（無限の世界）: 島全体の陸の地図は作れないので、どこも陸として扱う（陸だけの霧は海の上にも薄く出る）
  float mistLandAt(vec2 xz) {
    return texture2D(uMistLand, vec2(0.5)).r;
  }
  float mistLandRay(vec3 a, vec3 b, float base, float H) {
    if (uMistLandK <= 0.0) return 1.0;
    float m = 0.0;
    float w = 0.0;
    // 両端（目と視線の先）を必ず含める。靄が一番濃いのはたいてい低い端なので、端を外すと
    // 空から島の奥の海を見たとき、島の上空の点だけで「陸」と数えて海の上に白い塊が出た（利用者 2026-11-30）。
    for (int i = 0; i < 5; i++) {
      vec3 p = mix(a, b, float(i) / 4.0);
      float rho = exp(-max(p.y - base, 0.0) / H) + 1e-4;
      m += rho * mistLandAt(p.xz);
      w += rho;
    }
    return mix(1.0, m / w, uMistLandK);
  }
`;

/** 音など JS 側が読む風の強さ（weatherUniforms.uWind と同じ値）。 */
export function windStrength(): number {
  return weatherUniforms.uWind.value;
}

/**
 * 靄を自前で描く材質（遠くの島）のための GLSL。地形の霧（sky.ts の fog_fragment）と同じ式・同じ色。
 * 出力の色（sRGB）にした後で呼ぶ。fogCol は出力の色の霧の色、uFogSun* は sky.ts の fogSunUniforms。
 */
export const MIST_GLSL = /* glsl */ `
  uniform float uMistDensity;
  uniform float uMistBase;
  uniform float uMistFalloff;
  uniform float uMistBright;
  uniform vec3 uFogSunDir;
  uniform vec3 uFogSunHaze;
  uniform float uFogHazeK;
  ${MIST_LAND_GLSL}
  vec3 applyMist(vec3 col, vec3 wp, vec3 fogCol) {
    if (uMistDensity <= 0.0) return col;
    vec3 ray = wp - cameraPosition;
    float L = length(ray);
    float H = max(uMistFalloff, 1.0);
    float y0 = cameraPosition.y - uMistBase;
    float y1 = wp.y - uMistBase;
    float g0 = y0 > 0.0 ? -H * exp(-y0 / H) : y0 - H;
    float g1 = y1 > 0.0 ? -H * exp(-y1 / H) : y1 - H;
    float dy = y1 - y0;
    float avg = abs(dy) > 0.25 ? (g1 - g0) / dy : exp(-max(0.5 * (y0 + y1), 0.0) / H);
    float k = 1.0 - exp(-uMistDensity * L * max(avg, 0.0) * mistLandRay(cameraPosition, wp, uMistBase, H));
    float sun = max(dot(ray / max(L, 1e-3), uFogSunDir), 0.0);
    vec3 tint = mix(fogCol, uFogSunHaze, pow(sun, 6.0) * uFogHazeK);
    tint = mix(tint, vec3(max(max(tint.r, tint.g), tint.b) * 1.15), uMistBright);
    return mix(col, tint, k);
  }
`;

let installed = false;

/**
 * どの材質のシェーダーにも weatherUniforms を足す。材質ごとに onBeforeCompile で足すと、
 * 地形・木・草・水・遠目の板と何か所も独立に同じことを書くことになり、足し忘れた材質だけ霧が出ない。
 * Material の onBeforeCompile を包んで 1 か所で配る（それぞれの材質の onBeforeCompile はそのまま後で呼ぶ）。
 *
 * three はシェーダーの作り分けの鍵に onBeforeCompile の文字列（toString）を使う。包んだ関数の toString は
 * 元の関数のものを返す（返さないと、別の材質が同じシェーダーを使い回して壊れる）。
 */
export function installWeatherUniforms(): void {
  if (installed) return;
  installed = true;
  const proto = THREE.Material.prototype as unknown as { onBeforeCompile: (shader: THREE.WebGLProgramParametersWithUniforms, renderer: THREE.WebGLRenderer) => void };
  const base = proto.onBeforeCompile;
  const own = new WeakMap<object, typeof base>();
  Object.defineProperty(proto, 'onBeforeCompile', {
    configurable: true,
    get(this: object) {
      const fn = own.get(this) ?? base;
      const wrapped = function (this: unknown, shader: THREE.WebGLProgramParametersWithUniforms, renderer: THREE.WebGLRenderer) {
        Object.assign(shader.uniforms, weatherUniforms);
        fn.call(this, shader, renderer);
      };
      wrapped.toString = () => fn.toString();
      return wrapped;
    },
    set(this: object, fn: typeof base) {
      own.set(this, fn);
    },
  });
}
