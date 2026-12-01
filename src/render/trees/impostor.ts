import * as THREE from 'three';
import { ISLAND_LIGHT_PARS, islandLightUniforms } from './islandLight.ts';
import { fogSunUniforms, skyLight } from '../sky.ts';
import type { TreeParts } from './generate.ts';
import { leafTexture, treeLod } from './materials.ts';
import type { SpeciesSpec } from './species.ts';

/**
 * 写真の木（インポスター、terra の src/trees/impostor.ts から、2026-11-29）: 木を 8 方向 × 3 段（横・斜め上・ほぼ真上）から撮り、
 * 遠目の木（render/farForest.ts）では 1 枚の板としてカメラへ向けて描く。色と面の向きを別々に撮り、描くときに今の光で照らす
 * （時間帯が変わっても合う）。島の焼き込んだ光（山の影・空の見え方）も根元の位置で引く。
 */

export const FRAMES = 8;
/** 撮る高さ（度）: 横・斜め上・ほぼ真上。上から見たときは上から撮った写真を使う（横の写真だと暗い側面が見えた）。 */
const ELEVATIONS = [0, 40, 75];
const ROWS = ELEVATIONS.length;
const PX = 128;

export interface Impostor {
  texture: THREE.Texture;
  /** 板の幅（木の高さ 1 に対して）。 */
  width: number;
}

export function bakeImpostor(renderer: THREE.WebGLRenderer, sp: SpeciesSpec, parts: TreeParts): Impostor {
  // 撮る枠は正方形で、木の中心（高さ 0.5）を真ん中に。斜めから見ても入るよう少し広め。
  const width = Math.max(1, parts.radius * 2.2) * 1.25;
  const target = new THREE.WebGLRenderTarget(PX * FRAMES, PX * ROWS * 2, { samples: 4 });
  target.texture.colorSpace = THREE.NoColorSpace;
  target.texture.generateMipmaps = true;
  target.texture.minFilter = THREE.LinearMipmapLinearFilter;
  const scene = new THREE.Scene();
  const tex = leafTexture(sp.leaf, 'cluster');
  const albedo = (map: THREE.Texture | null) => new THREE.ShaderMaterial({
    uniforms: { map: { value: map }, uMode: { value: 0 } },
    vertexShader: /* glsl */ `
      attribute vec3 color;
      varying vec3 vColor; varying vec3 vN; varying vec2 vUv;
      void main() { vColor = color; vN = normalize(mat3(modelMatrix) * normal); vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D map; uniform int uMode;
      varying vec3 vColor; varying vec3 vN; varying vec2 vUv;
      void main() {
        vec4 t = ${map ? 'texture2D(map, vUv)' : 'vec4(1.0)'};
        if (t.a < 0.45) discard;
        // 0: 色、1: 法線（0..1 に詰める）。葉の絵は sRGB のテクスチャなので、読んだ時点で線形になっている
        // （ここでさらに 2.2 乗すると二重に暗くなり、遠くの木だけ暗く見えた）。
        if (uMode == 0) gl_FragColor = vec4(vColor * t.rgb, 1.0);
        else gl_FragColor = vec4(normalize(vN) * 0.5 + 0.5, 1.0);
      }
    `,
    side: THREE.DoubleSide,
  });
  const mats = [albedo(null), albedo(tex)];
  scene.add(new THREE.Mesh(parts.bark, mats[0]));
  scene.add(new THREE.Mesh(parts.leaves, mats[1]));
  const cam = new THREE.OrthographicCamera(-width / 2, width / 2, width / 2, -width / 2, 0.01, 10);
  const prevTarget = renderer.getRenderTarget();
  const prevClear = renderer.getClearColor(new THREE.Color());
  const prevAlpha = renderer.getClearAlpha();
  renderer.setRenderTarget(target);
  renderer.setClearColor(0x000000, 0);
  renderer.clear();
  for (let mode = 0; mode < 2; mode++) {
    for (const m of mats) m.uniforms.uMode.value = mode;
    for (let r = 0; r < ROWS; r++) {
      const el = THREE.MathUtils.degToRad(ELEVATIONS[r]);
      for (let f = 0; f < FRAMES; f++) {
        const a = (f / FRAMES) * Math.PI * 2;
        cam.position.set(Math.sin(a) * Math.cos(el) * 3, 0.5 + Math.sin(el) * 3, Math.cos(a) * Math.cos(el) * 3);
        cam.lookAt(0, 0.5, 0);
        const y = (mode * ROWS + r) * PX;
        target.viewport.set(f * PX, y, PX, PX);
        target.scissor.set(f * PX, y, PX, PX);
        target.scissorTest = true;
        renderer.setRenderTarget(target);
        renderer.render(scene, cam);
      }
    }
  }
  target.scissorTest = false;
  renderer.setRenderTarget(prevTarget);
  renderer.setClearColor(prevClear, prevAlpha);
  for (const m of mats) m.dispose();
  return { texture: target.texture, width };
}


/**
 * 遠目の木の材質。height は木の高さ（m、行列の大きさ 1 のとき）。coverage は飛んでいる間に近くの本物の木を描いている所
 * （そこでは描かない、farForest と同じ）。
 */
export function impostorMaterial(imp: Impostor, height: number, coverage: { uCoverage: THREE.IUniform; uCoverageOn: THREE.IUniform }): THREE.ShaderMaterial {
  const w = (imp.width * height).toFixed(4);
  return new THREE.ShaderMaterial({
    uniforms: {
      ...THREE.UniformsLib.fog,
      ...fogSunUniforms,
      ...islandLightUniforms,
      ...coverage,
      uTex: { value: imp.texture },
      uRealR: treeLod.uRealR,
      uSunDir: { value: skyLight.dir },
      uSunCol: { value: skyLight.color },
      uSky: { value: skyLight.sky },
      uGround: { value: skyLight.ground },
      uTransCol: { value: skyLight.trans },
      // 細かい木と明るさを合わせる倍率（realTrees.ts が起動時に測って入れる）。
      uBright: { value: 1 },
    },
    vertexShader: /* glsl */ `
      #define FRAMES ${FRAMES}.0
      #define ROWS ${ROWS}.0
      varying vec2 vUv; varying vec3 vTint; varying vec3 vR; varying vec3 vF; varying vec2 vTreeXZ; varying vec3 vWP;
      varying float vFogDepth; varying vec3 vFogWorld;
      uniform float uRealR;
      void main() {
        // 根元の世界座標（チャンクの木は群れの位置からの相対なので modelMatrix を掛ける）。
        vec3 ip = (modelMatrix * vec4(instanceMatrix[3][0], instanceMatrix[3][1], instanceMatrix[3][2], 1.0)).xyz;
        float sz = length(instanceMatrix[1].xyz);
        vec3 R = normalize(instanceMatrix[0].xyz);
        vec3 F = normalize(instanceMatrix[2].xyz);
        vec3 center = ip + vec3(0.0, 0.5 * ${height.toFixed(4)} * sz, 0.0);
        vec3 toCam = normalize(cameraPosition - center);
        float az = atan(dot(toCam, R), dot(toCam, F));
        float f = mod(floor(az / 6.2831853 * FRAMES + 0.5), FRAMES);
        float elev = degrees(asin(clamp(toCam.y, -1.0, 1.0)));
        float row = elev < 20.0 ? 0.0 : elev < 57.5 ? 1.0 : 2.0;
        vec3 right = normalize(cross(vec3(0.0, 1.0, 0.0), toCam));
        vec3 upv = cross(toCam, right);
        vec3 wp = center + (right * position.x + upv * position.y) * ${w} * sz;
        vUv = vec2((f + position.x + 0.5) / FRAMES, (row + position.y + 0.5) / (ROWS * 2.0));
        #ifdef USE_INSTANCING_COLOR
          vTint = instanceColor;
        #else
          vTint = vec3(1.0);
        #endif
        vR = R; vF = F;
        vTreeXZ = ip.xz;
        // strata: 近く（uRealR より内）は本物の木が描くので、板は画面の外へ出して描かない
        if (distance(ip.xz, cameraPosition.xz) < uRealR) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
        vFogWorld = wp;
        vWP = wp;
        vec4 mv = viewMatrix * vec4(wp, 1.0);
        vFogDepth = -mv.z;
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: /* glsl */ `
      #include <common>
      #include <fog_pars_fragment>
      ${ISLAND_LIGHT_PARS}
      uniform sampler2D uTex; uniform vec3 uSunDir, uSunCol, uSky, uGround, uTransCol; uniform float uBright;
      uniform sampler2D uCoverage; uniform float uCoverageOn;
      varying vec2 vUv; varying vec3 vTint; varying vec3 vR; varying vec3 vF; varying vec2 vTreeXZ; varying vec3 vWP;
      void main() {
        // strata: 使わない（近くの本物の木と遠目の板は、距離で分けて描く）
        if (uCoverageOn > 0.5 && texture2D(uCoverage, vec2(0.5)).r > 2.0) discard;
        vec4 a = texture2D(uTex, vUv);
        if (a.a < 0.5) discard;
        // 葉の向きの写真も、縁では背景（透明な黒）と混ざっている。色と同じく透けの量で割ってから戻す
        // （割らないと縁と遠く（縮小した絵）で向きが下へずれ、明るさが近くの木と合わなかった）。
        vec4 nt = texture2D(uTex, vUv + vec2(0.0, 0.5));
        vec3 nl = nt.xyz / max(nt.a, 0.001) * 2.0 - 1.0;
        vec3 n = normalize(vR * nl.x + vec3(0.0, nl.y, 0.0) + vF * nl.z);
        vec3 alb = a.rgb / max(a.a, 0.001) * vTint * uBright;
        // 近くの木（Lambert）と同じ光: (空と地面の光 × 空の見え方 + 日光 × cosθ × 日なた) × 色 / π ＋ 日に透ける葉。
        vec2 lit = islandLightAt(vTreeXZ);
        // 地面・近くの木と同じ（render/islandLight.ts の islandLightApply）: 影の中は直接光を減らし、空の青い光を 45% 足す
        // （足さないと、山の影の中の遠目の木だけが周りより暗く沈んだ）。
        float shade = 1.0 - lit.x;
        vec3 irr = mix(uGround, uSky, n.y * 0.5 + 0.5) * mix(1.0, lit.y, 0.8) * (1.0 + shade * 0.45)
          + uSunCol * max(dot(n, uSunDir), 0.0) * (1.0 - shade * 0.85);
        vec3 col = alb * irr * RECIPROCAL_PI;
        vec3 V = normalize(cameraPosition - vWP);
        col += lit.x * alb * alb * uTransCol * pow(max(dot(-V, uSunDir), 0.0), 4.0) * 1.2;
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
        #include <fog_fragment>
      }
    `,
    fog: true,
  });
}

export function impostorGeometry(): THREE.BufferGeometry {
  // 中心が原点の板（木の中心に置いて、カメラへ向ける）。
  return new THREE.PlaneGeometry(1, 1);
}
