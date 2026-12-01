import * as THREE from 'three';

/**
 * 光の地図（issue #40）: カメラの周り LIGHT_SIZE 四方の [太陽が当たる割合, 空が見える割合]。
 * island-maker の render/islandLight.ts と同じ名前・同じ使い方（地面・木・草・遠目の木の板が同じものを引く）。
 * 島全体の代わりに、カメラの周りを裏の糸で作り（gen/lighting.ts）、1.5km 動くか太陽が 1° 動いたら作り直す（main.ts）。
 * 地図の外は両方 1（日なた・空が全部見える）。
 * 影は直接光だけに、空の見え方は環境光だけに掛ける。影の中でも空の光は届くので真っ黒にはならない。
 */
const SHADOW_FILL = 0.15;
const SHADOW_SKY = 0.6;
// island-maker は 0.8。昼の雪山で谷が黒い汚れに見えたので弱める（#40）
const SKY_STRENGTH = 0.5;

export const islandLightUniforms = {
  uIslandLightPrev: { value: null as THREE.DataTexture | null },
  uIslandLightMix: { value: 1 },
  uIslandLight: { value: null as THREE.DataTexture | null },
  uIslandLightN: { value: 2 },
  uIslandLightOn: { value: 0 },
  /** 地図の中心と大きさ（m）。前の地図の分も持つ（混ぜる間） */
  uLightRect: { value: new THREE.Vector3(0, 0, 1) },
  uLightRectPrev: { value: new THREE.Vector3(0, 0, 1) },
};

export const ISLAND_LIGHT_PARS = /* glsl */ `
  uniform sampler2D uIslandLight;
  uniform sampler2D uIslandLightPrev;
  uniform float uIslandLightMix;
  uniform float uIslandLightN;
  uniform float uIslandLightOn;
  uniform vec3 uLightRect;
  uniform vec3 uLightRectPrev;
  vec2 lightSample(sampler2D tex, vec3 rect, vec2 xz) {
    vec2 uv = (xz - rect.xy) / rect.z + 0.5;
    // 地図の端の 1 割で日なたへ溶かす（端で影がぷつりと切れないように）
    vec2 e = min(uv, 1.0 - uv);
    float edge = smoothstep(0.0, 0.1, min(e.x, e.y));
    if (edge <= 0.0) return vec2(1.0);
    uv = (uv * (uIslandLightN - 1.0) + 0.5) / uIslandLightN;
    return mix(vec2(1.0), texture2D(tex, uv).rg, edge);
  }
  vec2 islandLightAt(vec2 xz) {
    if (uIslandLightOn <= 0.0) return vec2(1.0);
    vec2 lit = lightSample(uIslandLight, uLightRect, xz);
    if (uIslandLightMix < 1.0) lit = mix(lightSample(uIslandLightPrev, uLightRectPrev, xz), lit, uIslandLightMix);
    return mix(vec2(1.0), lit, uIslandLightOn);
  }
`;

function islandLightApply(xz: string): string {
  return /* glsl */ `
    vec2 islandLit = islandLightAt(${xz});
    float islandShade = 1.0 - islandLit.x;
    reflectedLight.directDiffuse *= 1.0 - islandShade * ${(1 - SHADOW_FILL).toFixed(2)};
    reflectedLight.indirectDiffuse *= mix(1.0, islandLit.y, ${SKY_STRENGTH.toFixed(2)})
      * (1.0 + islandShade * ${SHADOW_SKY.toFixed(2)});
  `;
}

/** Lambert 系の材質のシェーダーに、光の地図を差し込む。xz は断片シェーダーで使える世界座標の式。 */
export function injectIslandLight(shader: THREE.WebGLProgramParametersWithUniforms, xz: string): void {
  Object.assign(shader.uniforms, islandLightUniforms);
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <common>', `#include <common>\n${ISLAND_LIGHT_PARS}`)
    .replace('#include <aomap_fragment>', `${islandLightApply(xz)}\n#include <aomap_fragment>`);
}

/** 新しい光の地図（n×n、RG）を、前の地図から 1.5 秒かけて混ぜて切り替える。 */
export function setLightField(data: Uint8Array, n: number, cx: number, cz: number, size: number): void {
  const u = islandLightUniforms;
  if (u.uIslandLight.value) {
    u.uIslandLightPrev.value?.dispose();
    u.uIslandLightPrev.value = u.uIslandLight.value;
    u.uLightRectPrev.value.copy(u.uLightRect.value);
    u.uIslandLightMix.value = 0;
  }
  const tex = new THREE.DataTexture(data, n, n, THREE.RGFormat, THREE.UnsignedByteType);
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.unpackAlignment = 1;
  tex.needsUpdate = true;
  u.uIslandLight.value = tex;
  u.uIslandLightN.value = n;
  u.uLightRect.value.set(cx, cz, size);
  if (!u.uIslandLightPrev.value) u.uLightRectPrev.value.set(cx, cz, size);
}

/** 毎フレーム: 最初の地図はゆっくり浮かび上がらせ、作り直しは混ぜて切り替える。 */
export function updateLightField(dt: number): void {
  const u = islandLightUniforms;
  if (u.uIslandLight.value && u.uIslandLightOn.value < 1) u.uIslandLightOn.value = Math.min(1, u.uIslandLightOn.value + dt / 0.6);
  if (u.uIslandLightMix.value < 1) u.uIslandLightMix.value = Math.min(1, u.uIslandLightMix.value + dt / 1.5);
}
