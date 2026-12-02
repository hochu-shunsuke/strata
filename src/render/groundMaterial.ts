import * as THREE from 'three';
import { BAND_M, GRAVEL_RGB, MESA_M, MESA_SCALE, SNOW_RGB, bandTable } from '../gen/color.ts';
import { NOISE_CELLS, createNoiseTexture } from './noiseTexture.ts';
import { injectIslandLight } from './trees/islandLight.ts';

/**
 * 地面の材質（#63）。頂点は「何がどれだけあるか」だけを持つ（gen/color.ts の surfaceAt）:
 *   color = 土台の色、rock = 岩の色、layers = 岩・がれ・雪・メサの帯の量、strata = 堆積岩の度合い・地層の面の高さ。
 * 色と模様はここで画素ごとに決める。
 *   - 岩・がれ・雪の境目は、世界座標のノイズで揺らしてから切る。頂点で混ぜ切ると、境が 2m（遠景は 16m・64m）の
 *     格子の階段とぼやけになった（docs/traps.md「地面の色を面や頂点の単位で混ぜ切らない」）
 *   - 地層の帯（5.5m ごとの明るさ）は、地層の面の高さから画素ごとに引く。頂点で引くと 2m の点の上下で帯が跳び、
 *     崖に黒い縦筋とまだらが出た
 *   - 細かい質感: 草のまだら、岩の凹凸、がれの粒、雪のうねり。明るさと法線の両方を揺らす
 * ノイズは起動時に作ったテクスチャから 3 方向で引く（triplanar。崖で縦の筋にならない）。
 * 遠くの細かすぎる模様はミップマップが均す。近くと遠景で同じ材質なので、色が揃う。
 * stroll の render/terrainMaterial.ts と同じ考え。表示専用なので決定性の決まりの外。
 */

let noise: THREE.DataTexture | null = null;
const bandCache = new Map<number, THREE.DataTexture>();
function bandTexture(seed: number): THREE.DataTexture {
  let t = bandCache.get(seed);
  if (t) return t;
  t = new THREE.DataTexture(bandTable(seed), 256, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.wrapS = THREE.RepeatWrapping;
  t.wrapT = THREE.ClampToEdgeWrapping;
  // 1 本ずつ引いて、境の滑らかさと遠くでの均しはシェーダーで決める（bandAt）。
  // 近い帯の幅が数画素のとき、ミップマップはまだ効かず、最近傍のくっきりした帯が細い縞の模様に見えた
  t.magFilter = THREE.NearestFilter;
  t.minFilter = THREE.NearestFilter;
  t.generateMipmaps = false;
  t.needsUpdate = true;
  bandCache.set(seed, t);
  return t;
}

/** メサの帯の平均の色（0..1。帯が画素より細い遠くで使う） */
function mesaMean(seed: number): THREE.Vector4 {
  const d = bandTexture(seed).image.data as Uint8Array;
  const m = [0, 0, 0, 0];
  for (let i = 0; i < 256; i++) for (let c = 0; c < 4; c++) m[c] += d[i * 4 + c] / 255 / 256;
  return new THREE.Vector4(m[0], m[1], m[2], m[3]);
}

const PARS_VERTEX = /* glsl */ `
  attribute vec3 rock;
  attribute vec4 layers;
  attribute vec2 strata;
  attribute float morph;
  uniform vec2 uMorph;
  varying vec3 vRock;
  varying vec4 vLayers;
  varying vec2 vStrata;
  varying vec3 vGPos;
  varying vec3 vGNormal;
`;

const VERTEX = /* glsl */ `
  #ifdef MORPH
  // 遠景の段 1 の外側は、一段粗い段 2 の面へ寄せる（継ぎ目を閉じる: gen/chunk.ts の coarseAt）
  transformed.y += morph * smoothstep(uMorph.x, uMorph.y, length((modelMatrix * vec4(transformed, 1.0)).xz - cameraPosition.xz));
  #endif
  vRock = rock;
  vLayers = layers;
  vStrata = strata;
  vGPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
  vGNormal = normalize(mat3(modelMatrix) * objectNormal);
`;

const PARS_FRAGMENT = /* glsl */ `
  #define NOISE_CELLS ${NOISE_CELLS.toFixed(1)}
  #define BAND_M ${BAND_M.toFixed(2)}
  #define MESA_M ${MESA_M.toFixed(2)}
  #define MESA_SCALE ${MESA_SCALE.toFixed(4)}
  uniform sampler2D uNoise;
  uniform sampler2D uBands;
  uniform vec3 uSnow;
  uniform vec3 uGravel;
  uniform vec4 uMesaMean;
  varying vec3 vRock;
  varying vec4 vLayers;
  varying vec2 vStrata;
  varying vec3 vGPos;
  varying vec3 vGNormal;

  // 1 マス cell（m）の大きさで 4 つの独立なノイズ（中心 0）を、面の向きに合わせて 3 方向から引いて混ぜる（triplanar）。
  vec4 groundNoise(vec3 pos, vec3 w, float cell, mat2 turn) {
    float s = 1.0 / (cell * NOISE_CELLS);
    vec3 p = pos * s;
    // 重みのほとんど無い向きは引かない（緩い地面は真上だけ。画素の多くはここ）
    vec4 v = w.y > 0.02 ? texture2D(uNoise, turn * p.xz) * w.y : vec4(0.0);
    if (w.z > 0.02) v += texture2D(uNoise, turn * p.xy + 0.37) * w.z;
    if (w.x > 0.02) v += texture2D(uNoise, turn * p.zy + 0.71) * w.x;
    return v / max(w.x * step(0.02, w.x) + w.y * step(0.02, w.y) + w.z * step(0.02, w.z), 1e-3) - 0.5;
  }
  // 境目を揺らしてから切る。量が 0 や 1 の所は揺らさない
  float groundCut(float amount, float wobble, float soft) {
    return smoothstep(0.5 - soft, 0.5 + soft, amount + wobble * 4.0 * amount * (1.0 - amount));
  }
  // 帯の表を番号 idx（1 本 = 1）で引く。境は 1 画素の幅だけ滑らかにし、帯が 1 画素より細くなる遠くでは平均の値へ寄せる
  vec4 bandAt(float idx, vec4 mean) {
    float w = fwidth(idx);
    float i = floor(idx), f = idx - i;
    vec4 a = texture2D(uBands, vec2((mod(i, 256.0) + 0.5) / 256.0, 0.5));
    vec4 b = texture2D(uBands, vec2((mod(i + 1.0, 256.0) + 0.5) / 256.0, 0.5));
    vec4 v = mix(a, b, smoothstep(1.0 - min(w, 0.5), 1.0, f));
    return mix(v, mean, smoothstep(0.25, 0.8, w));
  }
  // 画素ごとの高さの揺らぎ（m）から法線を曲げる（Mikkelsen の手法: 座標の微分だけで済む）
  vec3 groundBump(vec3 pos, vec3 n, float height) {
    vec3 sx = dFdx(pos);
    vec3 sy = dFdy(pos);
    vec3 r1 = cross(sy, n);
    vec3 r2 = cross(n, sx);
    float det = dot(sx, r1);
    vec2 dh = vec2(dFdx(height), dFdy(height));
    vec3 grad = sign(det) * (dh.x * r1 + dh.y * r2);
    return normalize(abs(det) * n - grad);
  }
`;

const COLOR_FRAGMENT = /* glsl */ `
  vec3 gN = normalize(vGNormal);
  float up = gN.y;
  vec3 tw = pow(abs(gN), vec3(4.0));
  tw /= tw.x + tw.y + tw.z;
  // 3 つの大きさで 4 つずつ。大きさの比を整数にせず、向きも回して繰り返しを揃えない
  vec4 nA = groundNoise(vGPos, tw, 21.0, mat2(1.0, 0.0, 0.0, 1.0));
  vec4 nB = groundNoise(vGPos, tw, 5.3, mat2(0.8, -0.6, 0.6, 0.8));
  // 細かい模様（1.45m）は 600m より先ではミップマップで均されて消えるので引かない（遠景は全部）
  #ifdef FAR
  vec4 nC = vec4(0.0);
  #else
  float camDist = length(vGPos - cameraPosition);
  vec4 nC = camDist < 600.0 ? groundNoise(vGPos, tw, 1.45, mat2(0.28, 0.96, -0.96, 0.28)) * (1.0 - smoothstep(400.0, 600.0, camDist)) : vec4(0.0);
  #endif
  // 境目の揺らぎ: 数十 m のまとまりと、数 m の細かいぎざぎざ
  float wobble = nA.r * 0.55 + nB.r * 0.35 + nC.r * 0.18;

  // 岩: 頂点の量に、画素の急さを少し足す（かなり急な所だけ）
  // 岩の境は数十 m の揺らぎを弱く: 量が 0.5 の前後で広く続く緩い山腹が、大きなまだら（迷彩の模様）になった。
  // 岩は傾きと尾根に従って出るもので、境のぎざぎざは数 m の大きさ
  float rockMask = groundCut(clamp(vLayers.x + smoothstep(0.6, 0.42, up) * 0.3, 0.0, 1.0), nA.r * 0.2 + nB.r * 0.4 + nC.r * 0.25, 0.16);
  float screeMask = groundCut(vLayers.y, wobble * 0.8 + nC.g * 0.35, 0.2);
  // 雪: 量に加えて、画素の向きでも急な所は落とす（崖の筋に雪が残らない）
  float snowMask = groundCut(vLayers.z * smoothstep(0.45, 0.65, up), wobble * 0.8 - 0.03, 0.08);

  // 土台（草・土・砂）: 1〜30m のまだら。明るい所は少し黄みへ
  float grain = nA.g * 0.5 + nB.g * 0.35 + nC.g * 0.3;
  vec3 ground = vColor.rgb * (1.0 + grain * 0.35);
  ground *= vec3(1.0 + nA.g * 0.1, 1.0 + nA.g * 0.04, 1.0 - nA.g * 0.08);

  // 岩: 地層ごとの明るさ（画素ごと。層の面を少し揺らして、定規で引いた線にしない）。塊の岩（花崗岩）は層が薄い
  // 岩もがれも無い画素（草・雪）では帯を引かない
  float layerB = rockMask + screeMask > 0.0 ? bandAt((vStrata.y + nB.b * 1.5 + nC.b * 0.4) / BAND_M, vec4(0.5)).a : 0.5;
  // 岩の反射率は 0.2〜0.35（花崗岩・石灰岩）。頂点の色（草に合わせて 3 割暗くしてある）では雪の横で黒く沈んだ
  vec3 rockCol = 1.3 * vRock * mix(1.0, 0.86 + layerB * 0.24, 0.35 + 0.65 * vStrata.x);
  // 割れ目と凹凸: 大きなまだら・数 m の塊・細かいざらつき
  rockCol *= 1.0 + nA.a * 0.2 + nB.b * 0.16 + nC.b * 0.12;
  // メサの帯（色の帯を画素ごとに）
  if (vLayers.w > 0.001 && rockMask + screeMask > 0.0) {
    vec3 mesa = bandAt((vGPos.y + nA.g * 6.0) / MESA_M, uMesaMean).rgb * MESA_SCALE;
    rockCol = mix(rockCol, mesa * (1.0 + nC.b * 0.12), vLayers.w);
  }
  // がれ: 岩を明るく砕いた色。細かい粒
  vec3 screeCol = (rockCol * 1.08 + uGravel) * 0.5 * (1.0 + nC.a * 0.3 + nB.a * 0.12);
  // 雪: ほぼ白。風に削られた細かいうねり
  vec3 snowCol = uSnow * (1.0 + nA.a * 0.05 + nB.a * 0.03);

  vec3 albedo = mix(ground, rockCol, rockMask);
  albedo = mix(albedo, screeCol, screeMask);
  albedo = mix(albedo, snowCol, snowMask);
  diffuseColor.rgb *= albedo;

  // 法線を曲げる高さの揺らぎ（m）。岩は凹凸を強く、がれは細かく、雪はなめらか。
  // 1 画素に入る地面の幅より細かい凹凸は消す（色はミップマップが均すが、高さの微分は均されず、
  // 地面を浅い角度で見たときに細かい斜めの縞が出た）
  // 浅い角度では画素の 2×2 の差から測る傾きが粗く、凹凸がそのまま縞になるので、向きでも弱める
  float footprint = length(fwidth(vGPos));
  // 遠景は凹凸を描かないので、近くのチャンクも 600m（近くの半径 640m の手前）までに消す（境が弧の形に見えた）
  float graze = smoothstep(0.08, 0.35, abs(dot(gN, normalize(cameraPosition - vGPos))));
  #ifndef FAR
  graze *= 1.0 - smoothstep(350.0, 600.0, camDist);
  #endif
  vec4 hA = nA * graze * (1.0 - smoothstep(1.5, 5.0, footprint));
  vec4 hB = nB * graze * (1.0 - smoothstep(0.4, 1.2, footprint));
  vec4 hC = nC * graze * (1.0 - smoothstep(0.1, 0.35, footprint));
  float hardK = max(rockMask * (1.0 - screeMask), 0.0);
  float groundHeight = mix(
    mix(hB.g * 0.22 + hC.g * 0.08, hA.a * 0.9 + hB.b * 0.45 + hC.b * 0.16, hardK),
    hA.a * 0.35 + hB.a * 0.1,
    snowMask
  );
  groundHeight = mix(groundHeight, hC.a * 0.12 + hB.a * 0.1, screeMask * (1.0 - snowMask));
`;

export interface GroundOptions {
  seed: number;
  /** 断片シェーダーの宣言と、main の先頭（遠景で細かい段の上を描かない判定）。vGPos を使える */
  fragmentPars?: string;
  fragmentStart?: string;
  uniforms?: Record<string, THREE.IUniform>;
  cacheKey: string;
  /** 遠景（細かい模様と凹凸を省く） */
  far?: boolean;
  /** 一段粗い段の面へ寄せ始める・寄せ終わるカメラからの横の距離（m） */
  morph?: [number, number];
}

export function groundMaterial(o: GroundOptions): THREE.MeshLambertMaterial {
  const m = new THREE.MeshLambertMaterial({ vertexColors: true });
  m.onBeforeCompile = (sh) => {
    noise ??= createNoiseTexture();
    sh.uniforms.uNoise = { value: noise };
    sh.uniforms.uBands = { value: bandTexture(o.seed) };
    sh.uniforms.uSnow = { value: new THREE.Vector3(...SNOW_RGB) };
    sh.uniforms.uGravel = { value: new THREE.Vector3(...GRAVEL_RGB) };
    sh.uniforms.uMesaMean = { value: mesaMean(o.seed) };
    if (o.uniforms) Object.assign(sh.uniforms, o.uniforms);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', `#include <common>\n${PARS_VERTEX}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${VERTEX}`);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>\n${PARS_FRAGMENT}\n${o.fragmentPars ?? ''}`)
      .replace('void main() {', `void main() {\n${o.fragmentStart ?? ''}`)
      .replace('#include <color_fragment>', COLOR_FRAGMENT)
      // 遠景（数百 m より先）では画素の凹凸は見分けられないので法線を曲げない
      .replace('#include <normal_fragment_maps>', '#include <normal_fragment_maps>\n#ifndef FAR\n  normal = groundBump(-vViewPosition, normal, groundHeight);\n#endif');
    if (o.far) sh.fragmentShader = '#define FAR\n' + sh.fragmentShader;
    if (o.morph) {
      sh.uniforms.uMorph = { value: new THREE.Vector2(...o.morph) };
      sh.vertexShader = '#define MORPH\n' + sh.vertexShader;
    }
    // 山の影と空の見え方（#40）
    injectIslandLight(sh, 'vGPos.xz');
  };
  m.customProgramCacheKey = () => `ground-${o.cacheKey}`;
  return m;
}
