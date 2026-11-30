import type * as THREE from 'three';

/**
 * island-maker の「島に焼き込んだ光」（山の影と空の見え方）の代わり。strata は無限の世界なので焼き込みが無い:
 * どこも日なたで、空が全部見えるとして扱う（木の材質のシェーダーを書き換えずに済むよう、同じ名前を残す）。
 */
export const islandLightUniforms = {};
export const ISLAND_LIGHT_PARS = /* glsl */ `
  vec2 islandLightAt(vec2 xz) { return vec2(1.0, 1.0); }
`;
export function injectIslandLight(shader: THREE.WebGLProgramParametersWithUniforms, _xz: string): void {
  shader.fragmentShader = shader.fragmentShader.replace('#include <common>', `#include <common>\n${ISLAND_LIGHT_PARS}`);
}
