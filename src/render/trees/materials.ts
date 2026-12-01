import * as THREE from 'three';
import { mulberry32 } from '../../gen/rng.ts';
import { injectIslandLight, islandLightUniforms, ISLAND_LIGHT_PARS } from './islandLight.ts';
import type { LeafKind } from './species.ts';

/**
 * terra の木の材質（terra の src/trees/materials.ts から、2026-11-29）。葉の房の絵（その場で描く、外部アセットなし）と、
 * 幹・葉の材質。光は島に焼き込んだ光（山の影と空の見え方、render/islandLight.ts）を木の根元の位置で引く。
 * 葉は日に透ける（太陽の側から見ると、葉の色を 2 度通った濃い緑で明るむ）。
 * 揺れは terra と同じ（2026-11-30 に足した。前は静止で、利用者「terra だと揺れてた」）。
 */

const SIZE = 256;

/** 葉が「不透明」とみなされる境目（材質の alphaTest と同じ）。 */
const ALPHA_CUT = 0.45;

/**
 * 縮めた版（ミップマップ）を自分で作り、どの大きさでも「葉が占める面積」が変わらないよう不透明さを補正する。
 * 普通に縮めると輪郭がぼけて半透明になり、遠くの葉の向こうが点々に透けた（夜は白い縁に見えた）。
 */
function coverageMips(base: HTMLCanvasElement): HTMLCanvasElement[] {
  const coverage = (d: Uint8ClampedArray, scale: number) => {
    let c = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i] * scale > ALPHA_CUT * 255) c++;
    return c / (d.length / 4);
  };
  const g0 = base.getContext('2d')!;
  const target = coverage(g0.getImageData(0, 0, base.width, base.height).data, 1);
  const mips = [base];
  let prev = base;
  while (prev.width > 1) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, prev.width >> 1);
    c.height = Math.max(1, prev.height >> 1);
    const g = c.getContext('2d')!;
    g.imageSmoothingQuality = 'high';
    g.drawImage(prev, 0, 0, c.width, c.height);
    const img = g.getImageData(0, 0, c.width, c.height);
    // 面積が元と同じになる倍率を二分探索で。
    let lo = 0.5, hi = 8;
    for (let k = 0; k < 14; k++) {
      const mid = (lo + hi) / 2;
      if (coverage(img.data, mid) < target) lo = mid; else hi = mid;
    }
    const sc = (lo + hi) / 2;
    for (let i = 3; i < img.data.length; i += 4) img.data[i] = Math.min(255, img.data[i] * sc);
    g.putImageData(img, 0, 0);
    mips.push(c);
    prev = c;
  }
  return mips;
}

function canvasTex(draw: (g: CanvasRenderingContext2D) => void): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = SIZE;
  c.height = SIZE;
  const g = c.getContext('2d')!;
  draw(g);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.mipmaps = coverageMips(c) as unknown as typeof t.mipmaps;
  t.generateMipmaps = false;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.anisotropy = 4;
  return t;
}

function leaf(g: CanvasRenderingContext2D, x: number, y: number, ang: number, len: number, wid: number, tone: number) {
  g.save();
  g.translate(x, y);
  g.rotate(ang);
  g.fillStyle = `rgb(${tone},${tone},${tone})`;
  g.beginPath();
  g.moveTo(0, 0);
  g.quadraticCurveTo(wid, -len * 0.45, 0, -len);
  g.quadraticCurveTo(-wid, -len * 0.45, 0, 0);
  g.fill();
  // 葉脈（少し暗く）。
  g.strokeStyle = `rgba(0,0,0,0.18)`;
  g.lineWidth = 1;
  g.beginPath();
  g.moveTo(0, 0);
  g.lineTo(0, -len * 0.9);
  g.stroke();
  g.restore();
}

const cache = new Map<string, THREE.CanvasTexture>();

/** 葉の絵。kind × 'twig'（小枝に数枚）/ 'cluster'（20 枚ほどの房）。 */
export function leafTexture(kind: LeafKind, style: 'twig' | 'cluster'): THREE.CanvasTexture {
  const key = `${kind}-${style}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const R = mulberry32(kind.length * 31 + style.length);
  const t = canvasTex((g) => {
    if (kind === 'palm') {
      // 椰子の小葉（2026-11-30）: 軸（下の縁、v=0）から先（上の縁、v=1）へ伸びる葉を、横に並べる。
      // 先へ流れるよう斜めにし、横は継ぎ目なくつながる（左右にはみ出した分を反対側にも描く）。
      // 2026-11-30: 小葉は幅が広く先まであまり細らない刃の形で、隣と少し重なるくらい密に並べる
      // （細い小葉の間から向こうが透けて見えた、と利用者。本物の葉は小葉が隙間なく並んで 1 枚の羽に見える）。
      const N = 6;
      // 幅: 0.62 は太すぎた（利用者）。根元で隣とほぼ接するくらい。
      const half = (SIZE / N) * 0.5;
      for (let i = 0; i < N; i++) {
        const x0 = ((i + 0.5) / N) * SIZE + (R() - 0.5) * 6;
        const slant = SIZE * (0.3 + 0.06 * R());
        const tip = SIZE * (0.02 + 0.05 * R());
        const tone = 165 + Math.floor(R() * 90);
        for (const off of [-SIZE, 0, SIZE]) {
          const x = x0 + off;
          g.fillStyle = `rgb(${tone},${tone},${tone})`;
          g.beginPath();
          g.moveTo(x - half, SIZE);
          g.lineTo(x - half * 0.85 + slant * 0.55, SIZE * 0.42);
          g.quadraticCurveTo(x - half * 0.4 + slant * 0.85, SIZE * 0.15, x + slant, tip);
          g.quadraticCurveTo(x + half * 0.5 + slant * 0.8, SIZE * 0.2, x + half * 0.9 + slant * 0.55, SIZE * 0.42);
          g.lineTo(x + half, SIZE);
          g.closePath();
          g.fill();
          // 中の筋（少し暗く）。
          g.strokeStyle = `rgb(${tone - 45},${tone - 45},${tone - 45})`;
          g.lineWidth = 1.5;
          g.beginPath();
          g.moveTo(x, SIZE);
          g.quadraticCurveTo(x + slant * 0.45, SIZE * 0.45, x + slant, tip + SIZE * 0.04);
          g.stroke();
        }
      }
    } else if (kind === 'broad') {
      const count = style === 'twig' ? 9 : 26;
      g.strokeStyle = 'rgb(90,80,70)';
      g.lineWidth = 3;
      g.beginPath();
      g.moveTo(SIZE / 2, SIZE);
      g.lineTo(SIZE / 2, SIZE * 0.25);
      g.stroke();
      for (let i = 0; i < count; i++) {
        const a = R() * Math.PI * 2;
        const d = Math.sqrt(R()) * SIZE * (style === 'twig' ? 0.28 : 0.34);
        const x = SIZE / 2 + Math.cos(a) * d * (style === 'twig' ? 0.6 : 1);
        const y = SIZE / 2 + Math.sin(a) * d - (style === 'twig' ? SIZE * 0.05 : 0);
        leaf(g, x, y, a + Math.PI / 2 + (R() - 0.5), SIZE * (style === 'twig' ? 0.24 : 0.17), SIZE * 0.07, 170 + Math.floor(R() * 85));
      }
    } else {
      // 針葉: 枝から細い葉が束で出る（杉は短く密に、松は長く房に）。
      g.strokeStyle = 'rgb(90,80,70)';
      g.lineWidth = 3;
      g.beginPath();
      g.moveTo(SIZE / 2, SIZE);
      g.lineTo(SIZE / 2, SIZE * 0.08);
      g.stroke();
      // 杉（needle）は 2026-11-30 から、1 枚を大きくした代わりに、軸から左右へ小枝が分かれた房（杉の葉の塊）を描く。
      // 小枝ごとに短い針葉を密に付ける（板の枚数を 4 割にしても、近くの細かさを絵で保つ）。
      if (kind === 'needle') {
        for (let b = 0; b < 7; b++) {
          const y0 = SIZE * (0.18 + 0.1 * b + 0.04 * R());
          const side = b % 2 ? -1 : 1;
          const blen = SIZE * (0.3 - 0.025 * b) * (0.8 + 0.4 * R());
          const ba = side * (0.75 + 0.25 * R());
          const ex = SIZE / 2 + Math.sin(ba) * blen;
          const ey = y0 - Math.cos(ba) * blen;
          g.strokeStyle = 'rgb(110,100,85)';
          g.lineWidth = 2;
          g.beginPath();
          g.moveTo(SIZE / 2, y0);
          g.lineTo(ex, ey);
          g.stroke();
          for (let i = 0; i < 60; i++) {
            const t = R();
            const x = SIZE / 2 + (ex - SIZE / 2) * t;
            const y = y0 + (ey - y0) * t;
            const a = ba + (R() < 0.5 ? -1 : 1) * (0.6 + 0.5 * R());
            const len = SIZE * (0.035 + 0.03 * R()) * (1 - t * 0.4);
            const tone = 150 + Math.floor(R() * 105);
            g.strokeStyle = `rgb(${tone},${tone},${tone})`;
            g.lineWidth = 2.2;
            g.beginPath();
            g.moveTo(x, y);
            g.lineTo(x + Math.sin(a) * len, y - Math.cos(a) * len);
            g.stroke();
          }
        }
      }
      const n = kind === 'pad' ? 140 : 160;
      for (let i = 0; i < n; i++) {
        const y = SIZE * (0.1 + 0.85 * R());
        const side = R() < 0.5 ? -1 : 1;
        const len = SIZE * (kind === 'pad' ? 0.25 + 0.15 * R() : 0.06 + 0.06 * R()) * (1 - (y / SIZE) * 0.35);
        const ang = side * (0.5 + 0.6 * R()) - (kind === 'needle' ? 0.25 : 0);
        const tone = 160 + Math.floor(R() * 95);
        g.strokeStyle = `rgb(${tone},${tone},${tone})`;
        g.lineWidth = kind === 'pad' ? 2 : 2.5;
        g.beginPath();
        g.moveTo(SIZE / 2, y);
        g.lineTo(SIZE / 2 + Math.sin(ang) * len, y - Math.cos(ang) * len);
        g.stroke();
      }
    }
  });
  // 椰子の小葉の帯は u が軸に沿って繰り返す。
  if (kind === 'palm') t.wrapS = THREE.RepeatWrapping;
  cache.set(key, t);
  return t;
}


/**
 * 揺れ（terra の src/trees/materials.ts の WIND）: 高さの 2 乗で幹がしなり、葉は細かく震える。突風が森を渡る（world/wind.ts の gustAt と同じ式）。
 * aSway は根元 0 → 枝先 1。terra は木の高さを 1 とした形に置くときの倍率を掛けるが、ここは形を m で持つので、
 * 高さ uTreeH で割って同じ揺れ方にする（揺れ幅は木の高さに比例）。
 */
const wind = (leaf: boolean) => /* glsl */ `
  #include <begin_vertex>
  {
    #ifdef USE_INSTANCING
      vec3 ip = vec3(instanceMatrix[3][0], instanceMatrix[3][1], instanceMatrix[3][2]);
    #else
      vec3 ip = vec3(0.0);
    #endif
    vec3 wp = (modelMatrix * vec4(ip, 1.0)).xyz;
    float ph = dot(wp.xz, vec2(0.031, 0.017));
    float gust = 0.5 + 0.5 * sin(uTime * 0.55 - wp.x * 0.006 - wp.z * 0.004);
    // 揺れ幅は風の強さ（render/weather.ts の uWind、1 が今までの揺れ）に比例。
    float sway = (sin(uTime * 1.3 + ph) * 0.6 + sin(uTime * 2.1 + ph * 1.7) * 0.3) * (0.35 + gust * 0.9) * uWind;
    float yn = max(position.y, 0.0) / uTreeH;
    float bend = yn * yn * uTreeH;
    transformed.x += sway * 0.02 * bend;
    transformed.z += sway * 0.013 * bend;
    ${
      // 葉だけ細かく震わせる（面の向きに沿って動かす）。幹と枝にかけると、太さが膨らんだりしぼんだりして見えた（利用者の指摘、2026-11-30）。
      leaf ? 'transformed += normal * sin(uTime * 5.0 + dot(position / uTreeH, vec3(37.0, 53.0, 29.0)) + ph) * 0.004 * uTreeH * aSway * (0.4 + 0.6 * uWind);' : ''
    }
  }
`;

/** 根元の位置（木の根元の世界座標）を断片シェーダーへ渡し、島の光を差し込む。height は形の高さ（m、揺れの尺度）。 */
function patch(mat: THREE.Material, translucent: boolean, height: number): void {
  const uTreeH = { value: Math.max(1, height) };
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.uTime = treeSun.uTime;
    sh.uniforms.uTreeH = uTreeH;
    sh.uniforms.uRealR = treeLod.uRealR;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uTime;\nuniform float uWind;\nuniform float uTreeH;\nuniform float uRealR;\nattribute float aSway;\nvarying vec2 vTreeXZ;')
      .replace(
        '#include <begin_vertex>',
        // strata: 本物の木は uRealR より遠いと描かない（形を根元の 1 点に潰す）。その先は写真の板（impostor.ts）が描く。
        // 距離は高さも入れた 3D（横だけだと、上空から見下ろしても真下の木を本物で描いていた: #39）
        `${wind(translucent)}\nvec3 treeBase = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;\nvTreeXZ = treeBase.xz;\nif (distance(treeBase, cameraPosition) > uRealR) transformed = vec3(0.0);`,
      );
    sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\nvarying vec2 vTreeXZ;');
    injectIslandLight(sh, 'vTreeXZ');
    if (translucent) {
      sh.uniforms.uSunView = treeSun.uSunView;
      sh.uniforms.uSunCol = treeSun.uSunCol;
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform vec3 uSunView;\nuniform vec3 uSunCol;')
        // 葉の面の向きは「樹冠の外向き」で持たせてある。両面描画の裏側で向きを反転させない（反転すると、上から見て
        // 裏を向いた葉の板が日の当たらない面になり、木が黒く見えた）。この時点では chunk はまだ #include のままなので、
        // 展開した中身を書き換えて差し込む（中の 1 行を直接書き換えても効かなかった）。
        .replace('#include <normal_fragment_begin>', THREE.ShaderChunk.normal_fragment_begin.replace('float faceDirection = gl_FrontFacing ? 1.0 : - 1.0;', 'float faceDirection = 1.0;'))
        .replace(
          '#include <opaque_fragment>',
          'outgoingLight += islandLightAt(vTreeXZ).x * diffuseColor.rgb * diffuseColor.rgb * uSunCol * pow(max(dot(normalize(-vViewPosition), uSunView), 0.0), 4.0) * 1.2;\n#include <opaque_fragment>',
        );
    }
  };
  mat.customProgramCacheKey = () => `island-terra-tree-${translucent ? 1 : 0}`;
}

/** 本物の木と写真の板の境の距離（m）。シェーダーが毎コマ距離を見て片方だけ描く（並べ直しを減らすため、strata 2026-12-01）。 */
export const treeLod = { uRealR: { value: 220 } };

/** 日に透ける葉の光（main.ts が毎コマ、視点の座標系での光の向きと色を入れる）。 */
export const treeSun = {
  /** 揺れの時刻（秒、main.ts が毎コマ入れる）。 */
  uTime: { value: 0 },
  uSunView: { value: new THREE.Vector3(0, 1, 0) },
  uSunCol: { value: new THREE.Color(1, 0.9, 0.75) },
};

export function barkMaterial(height: number): THREE.Material {
  const m = new THREE.MeshLambertMaterial({ vertexColors: true });
  patch(m, false, height);
  return m;
}

export function leafMaterial(tex: THREE.Texture, height: number): THREE.Material {
  // alpha to coverage は使わない（葉の向こうが点々に透け、夜は白い縁に見えた。terra）。縁は面積を保ったミップマップで。
  const m = new THREE.MeshLambertMaterial({ vertexColors: true, map: tex, alphaTest: ALPHA_CUT, side: THREE.DoubleSide });
  patch(m, true, height);
  return m;
}

export { ISLAND_LIGHT_PARS, islandLightUniforms };
