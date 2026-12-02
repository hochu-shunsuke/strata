import * as THREE from 'three';
import { CONCAVITY_GLSL, concavityUniforms } from '../concavity.ts';
import { injectIslandLight } from '../trees/islandLight.ts';

/**
 * （terra の render/grassLayers.ts から、2026-11-29。高さは草の地図と一緒に焼いた高さのテクスチャから、光は島の焼き込んだ光、
 * 霧は island maker の霧。）
 *
 * 草の描き方（render/grass.ts が世界で、treeLab と同じ比較ページ /grass.html が使う）。4 通り:
 *  A 今:          葉を 1 本ずつ。株の中心から外へ傾く・面は真上・明暗は控えめ
 *  B Tsushima 式: 葉を 1 本ずつ。ボロノイの株が背丈・向き・色をまとめて変える・曲線で曲げる・面の向きを幅の方向に丸める・
 *                 真横を向いた葉は画面上で太らせる・根元の暗さと面の向きは遠くほど消す（Ghost of Tsushima の GDC 2021、Unity-Grass、GodotGrass）
 *  C 草の板:      草の絵を描いた板を十字に組んで並べる（GPU Gems 7 章の古典。軽い・ふわっとする）
 *  D シェル:      地面に沿った薄い層を 12 枚重ね、層ごとに葉の断面を抜く（芝生のような短い草。Shadow of the Colossus の毛と同じ）
 * どれも、どこに何が生えるかは草の地図（gCover: 量・背丈・乾き・花）と地面の色（albedo）から。花は共通。
 */

export type GrassStyle = 'A' | 'B' | 'C' | 'D';

export const GRASS_STYLES: { id: GrassStyle; name: string; note: string }[] = [
  { id: 'A', name: 'A 今', note: '葉を 1 本ずつ。株の中心から外へ傾く・面は真上・明暗は控えめ' },
  { id: 'B', name: 'B Tsushima 式', note: '株が背丈・向き・色をまとめて変える・曲線で曲げる・面を丸める・真横の葉は太らせる・遠くは根元の暗さを消す' },
  { id: 'C', name: 'C 草の板', note: '草の絵を描いた板を十字に組む。軽く、ふわっとする（近くでは板らしさが見える）' },
  { id: 'D', name: 'D シェル', note: '地面に沿った薄い層を重ねる。芝生のような短い草（背の高い草は苦手）' },
];

/** 草を生やす元: 草の地図・地面の色・地面の高さ（2m 間隔）・その範囲。 */
export interface GrassSource {
  cover: THREE.Texture;
  albedo: THREE.Texture;
  height: THREE.Texture;
  rect: THREE.Vector3;
}

/** 地形が「草を遠くから見た色」に切り替える距離（render/terrain.ts）。 */
/** ?grass= で草の高さを比べる（倍率、2026-11-30、体の大きさの見直し）。 */
const GRASS_TRY = Number(new URLSearchParams(location.search).get('grass')) || 1;

export const grassFarUniforms = {
  uGrassR: { value: 1 },
};

export const grassUniforms = {
  uTime: { value: 0 },
  uSunView: { value: new THREE.Vector3(0, 1, 0) },
  uSunCol: { value: new THREE.Color(1, 1, 1) },
};

const COVER_GLSL = /* glsl */ `
uniform sampler2D uCover;
uniform sampler2D uAlbedo;
uniform vec3 uBakeRect;
vec2 bakeUv(vec2 xz) { return (xz - uBakeRect.xy) / uBakeRect.z; }
${CONCAVITY_GLSL}
// 描いている地面の色（凹みの明暗も地面と同じに掛ける: A が明暗の素、gen/grassMap.ts）
vec3 groundAlbedo(vec2 xz) { vec4 a = texture2D(uAlbedo, bakeUv(xz)); return a.rgb * concavityShade(a.a); }
// 乱数は sin を使わない（Dave Hoskins の hash）。座標は 2048 格子で折り返して小さく保つ。sin(大きな数) はスマホの GPU で
// 精度が足りず、葉の向き・傾きが列や輪にそろって規則的に見えた（2026-11-29、Android）。
float gHash(vec2 c, float s) { vec3 p = fract(vec3(mod(c, 2048.0), s) * vec3(0.1031, 0.1030, 0.0973)); p += dot(p, p.yzx + 33.33); return fract((p.x + p.y) * p.z); }
// 層の継ぎ目: 内側の層は外へ 85〜100% で数を減らし、外側の層は同じ帯で数を増やす（背丈は縮めない。縮めると継ぎ目が輪に見えた）。
// 一番外側の層だけ、半径の 55〜100% で背丈と数をゆっくり減らす。
float ringKeep(vec2 cell, float dist) {
  float k = 1.0;
  if (uInner > 0.0) k *= step(gHash(cell, 41.0), clamp((dist / uInner - 0.85) / 0.15, 0.0, 1.0));
  if (uLast < 0.5) k *= step(clamp((dist / uRadius - 0.85) / 0.15, 0.0, 1.0), gHash(cell, 42.0));
  else k *= step(gHash(cell, 43.0), 1.0 - smoothstep(uRadius * 0.55, uRadius, dist) * 0.7);
  return k * step(dist, uRadius);
}
float ringShrink(float dist) {
  return uLast > 0.5 ? 1.0 - smoothstep(uRadius * 0.55, uRadius, dist) : 1.0;
}
uniform sampler2D uGHeight;
float groundH(vec2 xz) { return texture2D(uGHeight, bakeUv(xz)).r; }
`;

/** 葉の形: segs 節。aT は根元 0 → 先 1（先の方に頂点を寄せる）、aSide は左右。 */
function bladeGeometry(segs: number): THREE.InstancedBufferGeometry {
  const t: number[] = [];
  const side: number[] = [];
  for (let k = 0; k < segs; k++) {
    const u = k / segs;
    const v = 1 - (1 - u) * (1 - u) * 0.3 - (1 - u) * 0.7;
    t.push(v, v);
    side.push(-1, 1);
  }
  t.push(1);
  side.push(0);
  const idx: number[] = [];
  for (let k = 0; k < segs - 1; k++) {
    const b = k * 2;
    idx.push(b, b + 1, b + 2, b + 1, b + 3, b + 2);
  }
  const b = (segs - 1) * 2;
  idx.push(b, b + 1, b + 2);
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(t.length * 3), 3));
  g.setAttribute('aT', new THREE.Float32BufferAttribute(t, 1));
  g.setAttribute('aSide', new THREE.Float32BufferAttribute(side, 1));
  g.setIndex(idx);
  return g;
}

/** 草の板: 十字の 2 枚（8 頂点）。aSide は -0.5..0.5、aT は 0..1、aQuad は 0 / 1。 */
function cardGeometry(): THREE.InstancedBufferGeometry {
  const side: number[] = [];
  const t: number[] = [];
  const quad: number[] = [];
  const uv: number[] = [];
  for (let q = 0; q < 2; q++) {
    for (const [sx, ty] of [[-0.5, 0], [0.5, 0], [-0.5, 1], [0.5, 1]]) {
      side.push(sx);
      t.push(ty);
      quad.push(q);
      uv.push(sx + 0.5, ty);
    }
  }
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(8 * 3), 3));
  g.setAttribute('aSide', new THREE.Float32BufferAttribute(side, 1));
  g.setAttribute('aT', new THREE.Float32BufferAttribute(t, 1));
  g.setAttribute('aQuad', new THREE.Float32BufferAttribute(quad, 1));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex([0, 1, 2, 1, 3, 2, 4, 5, 6, 5, 7, 6]);
  return g;
}

/** 花の形: 茎と、5 枚の花びらの星。 */
function flowerGeometry(): THREE.InstancedBufferGeometry {
  const part: number[] = [];
  const ang: number[] = [];
  const t: number[] = [];
  for (const [p, a, tt] of [[0, -1, 0], [0, 1, 0], [0, -1, 1], [0, 1, 1]]) {
    part.push(p);
    ang.push(a);
    t.push(tt);
  }
  part.push(1);
  ang.push(0);
  t.push(1);
  for (let k = 0; k < 10; k++) {
    part.push(2);
    ang.push(((Math.floor(k / 2) + (k % 2 ? 0.28 : -0.28)) / 5) * Math.PI * 2);
    t.push(1);
  }
  const idx = [0, 1, 2, 1, 3, 2];
  for (let k = 0; k < 5; k++) idx.push(4, 5 + k * 2, 6 + k * 2);
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(part.length * 3), 3));
  g.setAttribute('aPart', new THREE.Float32BufferAttribute(part, 1));
  g.setAttribute('aAng', new THREE.Float32BufferAttribute(ang, 1));
  g.setAttribute('aT', new THREE.Float32BufferAttribute(t, 1));
  g.setIndex(idx);
  return g;
}

/** シェル: カメラの周りの格子の板を、層の数だけ重ねる（層はインスタンスの番号）。 */
function shellGeometry(radius: number, segs: number, layers: number): THREE.InstancedBufferGeometry {
  const pg = new THREE.PlaneGeometry(radius * 2, radius * 2, segs, segs).rotateX(-Math.PI / 2);
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', pg.attributes.position);
  g.setIndex(pg.index);
  g.instanceCount = layers;
  return g;
}

/** 草の板の絵: 根元から生える葉を 30 本（白黒、根元は暗い）。 */
let cardTex: THREE.CanvasTexture | null = null;
function grassCardTexture(): THREE.CanvasTexture {
  if (cardTex) return cardTex;
  const S = 256;
  const c = document.createElement('canvas');
  c.width = S;
  c.height = S;
  const g = c.getContext('2d')!;
  let seed = 7;
  const R = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 34; i++) {
    const x0 = S * (0.15 + 0.7 * R());
    const h = S * (0.45 + 0.5 * R());
    const lean = (R() - 0.5) * S * 0.35;
    const w = S * (0.012 + 0.012 * R());
    const grad = g.createLinearGradient(0, S, 0, S - h);
    const top = 190 + Math.floor(R() * 60);
    grad.addColorStop(0, 'rgb(120,120,120)');
    grad.addColorStop(1, `rgb(${top},${top},${top})`);
    g.fillStyle = grad;
    g.beginPath();
    g.moveTo(x0 - w, S);
    g.quadraticCurveTo(x0 + lean * 0.3, S - h * 0.6, x0 + lean, S - h);
    g.quadraticCurveTo(x0 + lean * 0.3 + w, S - h * 0.6, x0 + w, S);
    g.fill();
  }
  cardTex = new THREE.CanvasTexture(c);
  cardTex.colorSpace = THREE.SRGBColorSpace;
  cardTex.anisotropy = 4;
  return cardTex;
}

const BLADE_A = /* glsl */ `

  float id = float(gl_InstanceID);
  float iz = floor(id / uN);
  float ix = id - iz * uN;
  vec2 cell = uOrigin + vec2(ix, iz) - floor(uN * 0.5);
  vec2 xz = (cell + vec2(gHash(cell, 1.0), gHash(cell, 2.0))) * uSpacing;
  vec4 cov = texture2D(uCover, bakeUv(xz));
  float dist = length(xz - uCam.xz);
  // 量で間引く。遠いほど少なく細かく、縁では背丈を 0 へ（境目が見えないように）。
  // 外側の層は内側の円を描かない。縁では背丈を 0 へ（境目が見えないように）。
  float fade = ringShrink(dist);
  float keep = step(gHash(cell, 3.0), min(1.0, cov.r * 1.35)) * ringKeep(cell, dist);
  // 背丈: 草の地図の背丈（m）× ばらつき。群れて背の高い所と低い所ができるよう、ゆっくりした揺らぎも掛ける。
  float clump = 0.65 + 0.7 * gHash(floor(xz / 3.0), 9.0);
  float H = cov.g * 1.25 * ${GRASS_TRY.toFixed(3)} * (0.6 + 0.8 * gHash(cell, 4.0)) * clump * keep * fade;
  // 株: 1.2m の升ごとに株の中心があり、葉はそこから外へ傾く（1 本ずつ無秩序に傾くと、無精髭のようにざらついた）。
  vec2 tuftCell = floor(xz / 1.2);
  vec2 tuft = (tuftCell + vec2(gHash(tuftCell, 21.0), gHash(tuftCell, 22.0))) * 1.2;
  vec2 outward = xz - tuft;
  float ol = length(outward);
  outward = ol > 0.01 ? outward / ol : vec2(1.0, 0.0);
  float yaw = gHash(cell, 5.0) * 6.2831853;
  vec2 dir = vec2(cos(yaw), sin(yaw));
  vec2 lean = outward * (0.2 + 0.3 * gHash(cell, 6.0));
  // 動かさない（利用者の指定）。
  float t = aT;
  vec2 off = lean * t * t * H;
  // 幅: 画面で 1.5 画素より細くならないように（遠くの葉が途切れた線になってちらつかない）。
  float minW = dist * uPxAngle * 0.75;
  float w = max((0.03 + 0.045 * cov.g) * uWidth, minW) * (1.0 - t * 0.8) * (H > 0.0 ? 1.0 : 0.0);
  float base = groundH(xz) - 0.04;
  gPos = vec3(xz.x + dir.x * aSide * w + off.x, base + t * H * (1.0 - 0.25 * dot(lean, lean)), xz.y + dir.y * aSide * w + off.y);
  // 面の向きは地面の向き（ほぼ真上）にそろえる。葉ごとに向きを変えると明るさがばらばらの点々になった。
  gNrm = vec3(0.0, 1.0, 0.0);
  // 色: 真下の地面の色から。明暗の差は小さく（根元 0.75 → 先 1.1）、乾いた所は先が枯れ草色。
  vec3 ground = groundAlbedo(xz);
  float v = 0.93 + 0.14 * gHash(cell, 8.0);
  vec3 tipC = mix(ground * 1.1, vec3(0.42, 0.36, 0.17), cov.b * 0.6);
  vGCol = mix(ground * 0.75, tipC, smoothstep(0.0, 1.0, t)) * v;
  vGXZ = xz;
  vec3 objectNormal = gNrm;
`;

/** B: Tsushima 式。 */
const BLADE_B = /* glsl */ `
  float id = float(gl_InstanceID);
  float iz = floor(id / uN);
  float ix = id - iz * uN;
  vec2 cell = uOrigin + vec2(ix, iz) - floor(uN * 0.5);
  vec2 xz = (cell + vec2(gHash(cell, 1.0), gHash(cell, 2.0))) * uSpacing;
  // 草の量で消える葉は、重い計算（株を 9 か所から探す）の前に飛ばす（2026-11-30。森の中は草が少なく、
  // 背丈 0 の葉の形まで毎回計算してスマホで 8fps 落ちていた）。株へ寄せる前の位置で見るので、少し甘めに判定する。
  float preCov = texture2D(uCover, bakeUv(xz)).r;
  // 草の量で間引くときは 1 本ずつではなく、2.6m のなめらかな斑ごと（2026-11-30）。1 本ずつ同じ確率で間引くと、
  // 草の少ない森の下で暗い地面にまばらな葉が均一に散り、無精髭のように見えた（利用者の指摘）。
  // 少ない所は「草の無い所と、密な株の固まり」に分かれる（本物の林床）。斑はなめらかに補間して、四角く並ばないように。
  vec2 pg = xz / 2.6;
  vec2 pi = floor(pg);
  vec2 pf = pg - pi;
  pf = pf * pf * (3.0 - 2.0 * pf);
  float blob = mix(mix(gHash(pi, 31.0), gHash(pi + vec2(1.0, 0.0), 31.0), pf.x), mix(gHash(pi + vec2(0.0, 1.0), 31.0), gHash(pi + vec2(1.0, 1.0), 31.0), pf.x), pf.y);
  // 4 点の補間は真ん中に寄るので、広げて 0..1 にならす（草の総量が大きく変わらないように）。
  blob = clamp((blob - 0.5) * 1.8 + 0.5, 0.0, 1.0);
  float pick = mix(blob, gHash(cell, 3.0), 0.2);
  // 本数で消すのは草の本当に少ない所だけ（量 0.3 でほぼ全部残る）。少ない所は背丈を縮めて溶かす（下の H）。
  if (pick >= min(1.0, smoothstep(0.02, 0.3, preCov) + 0.12)) {
    gPos = vec3(xz.x, -1.0e5, xz.y);
    gNrm = vec3(0.0, 1.0, 0.0);
    vGCol = vec3(0.0);
    vGXZ = xz;
  } else {
  // 株（ボロノイ）: 1.4m の升の株の中心のうち一番近いもの。株が背丈・向き・色をまとめて決める。
  vec2 gc = floor(xz / 1.4);
  float best = 1e9;
  vec2 cc = xz;
  vec2 cid = gc;
  for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
    vec2 c = gc + vec2(float(i), float(j));
    vec2 p = (c + vec2(gHash(c, 21.0), gHash(c, 22.0))) * 1.4;
    float d = dot(p - xz, p - xz);
    if (d < best) { best = d; cc = p; cid = c; }
  }
  xz = mix(xz, cc, 0.2);
  vec4 cov = texture2D(uCover, bakeUv(xz));
  float dist = length(xz - uCam.xz);
  float keep = step(pick, smoothstep(0.02, 0.3, cov.r)) * ringKeep(cell, dist);
  // 草の端（砂地との境・森の下）は、本数ではなく背丈で溶かす（2026-11-30。他のゲームと同じ。まばらな葉が散ると無精髭に見えた）。
  float edgeH = mix(0.25, 1.0, smoothstep(0.05, 0.6, cov.r));
  float clumpH = 0.7 + 0.6 * gHash(cid, 23.0);
  float H = cov.g * 1.25 * ${GRASS_TRY.toFixed(3)} * clumpH * (0.75 + 0.5 * gHash(cell, 4.0)) * keep * edgeH * ringShrink(dist);
  // 向き: 株で揃える（6 割）。傾き: 株の中心から外へ、株ごとの曲がり。
  float yaw = mix(gHash(cell, 5.0), gHash(cid, 24.0), 0.6) * 6.2831853;
  vec2 dir = vec2(cos(yaw), sin(yaw));
  vec2 out2 = xz - cc;
  float ol = length(out2);
  out2 = ol > 0.01 ? out2 / ol : dir;
  float bend = 0.25 + 0.4 * gHash(cid, 26.0);
  float t = aT;
  vec2 off = out2 * bend * t * t * H;
  float base = groundH(xz) - 0.04;
  // 真横を向いた葉は画面上で太らせる（細い線になって途切れない）。遠くは 1.5 画素より細くしない。
  vec3 toCam = normalize(uCam - vec3(xz.x, base + H * 0.5, xz.y));
  vec3 faceN = vec3(-dir.y, 0.0, dir.x);
  float edgeOn = 1.0 - abs(dot(faceN, toCam));
  float w = max((0.035 + 0.04 * cov.g) * uWidth * (1.0 + edgeOn * 1.2), dist * uPxAngle * 0.75) * (1.0 - t * 0.85) * (H > 0.0 ? 1.0 : 0.0);
  gPos = vec3(xz.x + dir.x * aSide * w + off.x, base + t * H * (1.0 - 0.3 * bend * bend), xz.y + dir.y * aSide * w + off.y);
  // 面の向き: 幅の方向に丸め（葉に厚み）、遠くほど地面の向き（真上）へ（ちらつきを消す）。
  vec3 n = normalize(faceN * sign(dot(faceN, toCam)) * 0.45 + vec3(dir.x, 0.0, dir.y) * aSide * 0.45 + vec3(0.0, 0.8, 0.0));
  n = normalize(mix(n, vec3(0.0, 1.0, 0.0), smoothstep(4.0, 25.0, dist)));
  // 根元は地面と同じ面の向き（斜面で地面と同じ明るさになり、根元が地面に溶ける）。先へ向かって葉の向きへ。
  float gs = 2.0;
  vec3 terrN = normalize(vec3(groundH(xz - vec2(gs, 0.0)) - groundH(xz + vec2(gs, 0.0)), 2.0 * gs, groundH(xz - vec2(0.0, gs)) - groundH(xz + vec2(0.0, gs))));
  gNrm = normalize(mix(terrN, n, smoothstep(0.0, 0.7, t)));
  // 色: 地面の色 × 株ごとのばらつき。根元の暗さは遠くで消す。乾いた所は先が枯れ草色、先は少し黄色く。
  // 2026-11-30: 根元は地面と同じ色（uAlbedo は描いている地面の色そのもの、render/grass/islandGrass.ts）。
  // 前は根元を 6 割に暗くし、株ごとの明暗も大きく、明るい地面に暗い葉の棘が浮いて無精髭に見えた（利用者の指摘）。
  // 差は先の方だけ、少し明るく。株ごとのばらつきも小さく。
  vec3 ground = groundAlbedo(xz) * (0.95 + 0.1 * gHash(cid, 25.0));
  vec3 tipC = mix(ground * vec3(1.07, 1.07, 0.97), vec3(0.42, 0.36, 0.17), cov.b * 0.6);
  vGCol = mix(ground, tipC, t * t);
  vGXZ = xz;
  }
  vec3 objectNormal = gNrm;
`;

/** C: 草の板（十字）。 */
const CARD_VERTEX = /* glsl */ `
  float id = float(gl_InstanceID);
  float iz = floor(id / uN);
  float ix = id - iz * uN;
  vec2 cell = uOrigin + vec2(ix, iz) - floor(uN * 0.5);
  vec2 xz = (cell + vec2(gHash(cell, 1.0), gHash(cell, 2.0))) * uSpacing;
  vec4 cov = texture2D(uCover, bakeUv(xz));
  float dist = length(xz - uCam.xz);
  float fade = ringShrink(dist);
  float keep = step(gHash(cell, 3.0), min(1.0, cov.r * 1.2)) * ringKeep(cell, dist);
  float H = cov.g * 1.3 * (0.7 + 0.6 * gHash(cell, 4.0)) * keep * fade;
  float yaw = gHash(cell, 5.0) * 6.2831853 + aQuad * 1.5707963;
  vec2 dir = vec2(cos(yaw), sin(yaw));
  float W = H * 1.4 * uWidth;
  float base = groundH(xz) - 0.05;
  gPos = vec3(xz.x + dir.x * aSide * W, base + aT * H, xz.y + dir.y * aSide * W);
  gNrm = vec3(0.0, 1.0, 0.0);
  vec3 ground = groundAlbedo(xz);
  vec3 tipC = mix(ground * 1.12, vec3(0.42, 0.36, 0.17), cov.b * 0.6);
  float ao = mix(mix(0.7, 1.0, aT), 1.0, smoothstep(6.0, 25.0, dist));
  vGCol = mix(ground, tipC, aT) * ao * 1.25;
  vGXZ = xz;
  vec3 objectNormal = gNrm;
`;

/** D: シェル（層はインスタンスの番号）。板はカメラの格子に揃えて動かす（模様が泳がないように）。 */
const SHELL_VERTEX = /* glsl */ `
  float layer = (float(gl_InstanceID) + 1.0) / uLayers;
  vec2 snap = floor(uCam.xz / uSpacing) * uSpacing;
  vec2 xz = position.xz + snap;
  vec4 cov = texture2D(uCover, bakeUv(xz));
  float dist = length(xz - uCam.xz);
  float fade = 1.0 - smoothstep(uRadius * 0.7, uRadius, dist);
  float H = min(cov.g, 0.45) * 0.7 * fade;
  float base = groundH(xz) - 0.03;
  gPos = vec3(xz.x, base + layer * H, xz.y);
  gNrm = vec3(0.0, 1.0, 0.0);
  vec3 ground = groundAlbedo(xz);
  vGCol = mix(ground * 0.7, mix(ground * 1.12, vec3(0.42, 0.36, 0.17), cov.b * 0.6), layer);
  vGXZ = xz;
  vShell = vec3(layer, cov.r * step(0.001, H), 0.0);
  vec3 objectNormal = gNrm;
`;

const SHELL_FRAGMENT = /* glsl */ `
  {
    // 層ごとに葉の断面を抜く: 0.12m の升に 1 本、先ほど細く。草の量で間引く。
    vec2 g = vGXZ / 0.12;
    vec2 c = floor(g);
    vec2 f = fract(g) - 0.5 - (vec2(gHash(c, 31.0), gHash(c, 32.0)) - 0.5) * 0.5;
    float hgt = 0.55 + 0.45 * gHash(c, 33.0);
    if (gHash(c, 34.0) > vShell.y * 1.2 || vShell.x > hgt || length(f) > 0.42 * (1.0 - vShell.x / hgt)) discard;
  }
`;

const BLADE_FLOWER = /* glsl */ `

  float id = float(gl_InstanceID);
  float iz = floor(id / uN);
  float ix = id - iz * uN;
  vec2 cell = uOrigin + vec2(ix, iz) - floor(uN * 0.5);
  vec2 xz = (cell + vec2(gHash(cell, 11.0), gHash(cell, 12.0))) * uSpacing;
  vec4 cov = texture2D(uCover, bakeUv(xz));
  float dist = length(xz - uCam.xz);
  float fade = 1.0 - smoothstep(uRadius * 0.75, uRadius, dist);
  // 群れて咲く: 4m の升ごとの揺らぎが大きい所だけ。
  float group = smoothstep(0.45, 0.8, gHash(floor(xz / 4.0), 13.0));
  float keep = step(gHash(cell, 14.0), cov.a * cov.r * group * 1.6);
  float H = (0.18 + 0.25 * gHash(cell, 15.0)) * keep * fade * (0.6 + 0.6 * cov.g);
  float r = (0.035 + 0.03 * gHash(cell, 16.0)) * (H > 0.0 ? 1.0 : 0.0);
  float base = groundH(xz) - 0.02;
  vec3 top = vec3(xz.x, base + H, xz.y);
  float yaw = gHash(cell, 17.0) * 6.2831853;
  if (aPart < 0.5) {
    // 茎: カメラを向いた細い板。
    vec3 toCam = normalize(uCam - top);
    vec3 side = normalize(cross(vec3(0.0, 1.0, 0.0), toCam));
    gPos = mix(vec3(xz.x, base, xz.y), top, aT) + side * aAng * 0.006;
    gNrm = normalize(toCam + vec3(0.0, 1.0, 0.0));
  } else if (aPart < 1.5) {
    gPos = top + vec3(0.0, 0.012, 0.0);
    gNrm = vec3(0.0, 1.0, 0.0);
  } else {
    float a = aAng + yaw;
    gPos = top + vec3(cos(a) * r, -0.008, sin(a) * r);
    gNrm = vec3(0.0, 1.0, 0.0);
  }
  // 色: 暖かい草地（白・黄・紫・桃）、高山（青・白・黄・赤紫）、湿った所（黄・紫）。中心は黄色。
  float pick = gHash(floor(xz / 4.0), 18.0);
  float cold = smoothstep(0.55, 0.85, 1.0 - cov.g * 1.6);
  vec3 warmC = pick < 0.3 ? vec3(0.9, 0.9, 0.85) : pick < 0.55 ? vec3(0.95, 0.78, 0.12) : pick < 0.8 ? vec3(0.55, 0.35, 0.8) : vec3(0.95, 0.55, 0.7);
  vec3 alpC = pick < 0.35 ? vec3(0.3, 0.45, 0.95) : pick < 0.6 ? vec3(0.92, 0.92, 0.9) : pick < 0.8 ? vec3(0.98, 0.82, 0.15) : vec3(0.8, 0.3, 0.6);
  // 色は sRGB で書いたので線形へ。
  vec3 petal = pow(mix(warmC, alpC, cold), vec3(2.2));
  vec3 stem = groundAlbedo(xz) * 0.8;
  vGCol = aPart < 0.5 ? stem : aPart < 1.5 ? vec3(0.89, 0.52, 0.02) : petal * 0.8;
  vGXZ = xz;
  vec3 objectNormal = gNrm;
`;

export interface GrassLayer {
  mesh: THREE.Mesh;
  uniforms: Record<string, THREE.IUniform>;
  spacing: number;
}

function makeLayer(scene: THREE.Scene, src: GrassSource, kind: GrassStyle | 'flower', geo: THREE.InstancedBufferGeometry, spacing: number, radius: number, inner = 0, width = 1, layers = 0, last = true): GrassLayer {
  const n = Math.ceil((radius * 2) / spacing);
  if (kind !== 'D') geo.instanceCount = n * n;
  const uniforms: Record<string, THREE.IUniform> = {
    uGHeight: { value: src.height },
    uCover: { value: src.cover },
    uAlbedo: { value: src.albedo },
    uBakeRect: { value: src.rect },
    uOrigin: { value: new THREE.Vector2() },
    uSpacing: { value: spacing },
    uN: { value: n },
    uRadius: { value: radius },
    uInner: { value: inner },
    uWidth: { value: width },
    uPxAngle: { value: 0.001 },
    uLayers: { value: layers },
    uLast: { value: last ? 1 : 0 },
    uCam: { value: new THREE.Vector3() },
  };
  const mat = new THREE.MeshLambertMaterial({ side: THREE.DoubleSide, map: kind === 'C' ? grassCardTexture() : null, alphaTest: kind === 'C' ? 0.5 : 0 });
  const vertex = kind === 'A' ? BLADE_A : kind === 'B' ? BLADE_B : kind === 'C' ? CARD_VERTEX : kind === 'D' ? SHELL_VERTEX : BLADE_FLOWER;
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, uniforms, grassUniforms, concavityUniforms);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', `#include <common>
        uniform vec2 uOrigin;
        uniform float uSpacing, uN, uRadius, uTime, uInner, uWidth, uPxAngle, uLayers, uLast, uWind;
        uniform vec3 uCam;
        ${COVER_GLSL}
        attribute float aT;
        attribute float aSide;
        attribute float aQuad;
        attribute float aPart;
        attribute float aAng;
        varying vec3 vGCol;
        varying vec2 vGXZ;
        varying vec3 vShell;
        vec3 gPos; vec3 gNrm;`)
      .replace('#include <beginnormal_vertex>', vertex)
      // 風（render/weather.ts の uWind）: 先ほど大きく、木と同じ向きにそよぐ。突風が草原を渡る（木の揺れと同じ式）。
      .replace(
        '#include <begin_vertex>',
        `vec3 transformed = gPos;
        {
          float gGust = 0.5 + 0.5 * sin(uTime * 0.55 - gPos.x * 0.006 - gPos.z * 0.004);
          float gSway = (0.05 + 0.05 * sin(uTime * 1.7 + dot(gPos.xz, vec2(0.23, 0.19)))) * (0.35 + gGust * 0.9) * uWind;
          transformed.xz += vec2(0.84, 0.55) * gSway * aT * aT;
        }`,
      )
      .replace('#include <fog_vertex>', '#ifdef USE_FOG\n  vFogDepth = - mvPosition.z;\n  vFogWorld = transformed;\n#endif');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>\nvarying vec3 vGCol;\nvarying vec2 vGXZ;\nvarying vec3 vShell;\nuniform vec3 uSunView;\nuniform vec3 uSunCol;\nfloat gHash(vec2 c, float s) { vec3 p = fract(vec3(mod(c, 2048.0), s) * vec3(0.1031, 0.1030, 0.0973)); p += dot(p, p.yzx + 33.33); return fract((p.x + p.y) * p.z); }`)
      .replace('#include <clipping_planes_fragment>', `${kind === 'D' ? SHELL_FRAGMENT : ''}\n#include <clipping_planes_fragment>`)
      .replace('#include <color_fragment>', 'diffuseColor.rgb *= vGCol;')
      .replace('#include <normal_fragment_begin>', THREE.ShaderChunk.normal_fragment_begin.replace('float faceDirection = gl_FrontFacing ? 1.0 : - 1.0;', 'float faceDirection = 1.0;'))

      .replace(
        '#include <opaque_fragment>',
        'outgoingLight += islandLightAt(vGXZ).x * diffuseColor.rgb * diffuseColor.rgb * uSunCol * pow(max(dot(normalize(-vViewPosition), uSunView), 0.0), 4.0) * 1.2;\n#include <opaque_fragment>',
      );
    // 島に焼き込んだ光（山の影・空の見え方）を、葉の根元の位置で。
    injectIslandLight(sh, 'vGXZ');
  };
  mat.customProgramCacheKey = () => `island-grass-${kind}`;
  // 面の向きは頂点シェーダーで作る（gNrm）。形に normal が無いと three は面ごとの角ばった陰影（FLAT_SHADED）に切り替え、
  // gNrm が捨てられて、縦に立った葉の面が日を受けず草が地面の 2 割ほどの明るさに沈んでいた（2026-11-29）。
  if (!geo.getAttribute('normal')) geo.setAttribute('normal', new THREE.Float32BufferAttribute(new Float32Array(geo.getAttribute('position').count * 3), 3));
  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.receiveShadow = true;
  mesh.castShadow = false;
  // 木と岩の影を草も受ける（#63）。受けないと、影の中で草だけが明るく浮いた
  mesh.receiveShadow = true;
  mesh.userData.cost = kind === 'flower' ? '花' : '草';
  scene.add(mesh);
  return { mesh, uniforms, spacing };
}

/** 作り方ごとの層を作る。返す半径は「草を遠くから見た色」に切り替える距離。 */
export function buildGrassLayers(scene: THREE.Scene, src: GrassSource, style: GrassStyle, coarse: boolean): { layers: GrassLayer[]; radius: number } {
  const layers: GrassLayer[] = [];
  // 3 層: 近くは密に、中は間隔と幅を 2.2 倍、外は 4.5 倍。
  // 2026-11-30 に広げた（利用者「草も範囲を拡大したい」）: スマホ 10/20/40 → 12/28/60m、PC 15/40/80 → 18/50/100m。
  // 草の地図（render/grass/islandGrass.ts、416m 四方）は中心から 104m まで必ずある。
  const nearR = coarse ? 12 : 18;
  const midR = coarse ? 28 : 50;
  const farR = coarse ? 60 : 100;
  if (style === 'A' || style === 'B') {
    const sp = coarse ? 0.26 : 0.2;
    const segs = style === 'B' ? 5 : 3;
    layers.push(makeLayer(scene, src, style, bladeGeometry(segs), sp, nearR, 0, 1, 0, false));
    layers.push(makeLayer(scene, src, style, bladeGeometry(segs), sp * 2.2, midR, nearR, 2.2, 0, false));
    layers.push(makeLayer(scene, src, style, bladeGeometry(3), sp * 4.5, farR, midR, 4.5, 0, true));
  } else if (style === 'C') {
    layers.push(makeLayer(scene, src, 'C', cardGeometry(), coarse ? 0.55 : 0.45, farR, 0, 1));
  } else {
    const r = coarse ? 14 : 24;
    const segs = coarse ? 70 : 120;
    layers.push(makeLayer(scene, src, 'D', shellGeometry(r, segs, 12), (r * 2) / segs, r, 0, 1, 12));
  }
  layers.push(makeLayer(scene, src, 'flower', flowerGeometry(), 0.8, coarse ? 28 : 50));
  return { layers, radius: style === 'D' ? (coarse ? 14 : 24) : farR };
}

/** カメラに合わせて並べ直す。 */
export function updateGrassLayers(layers: GrassLayer[], camera: THREE.Camera, renderer: THREE.WebGLRenderer): void {
  const cam = camera as THREE.PerspectiveCamera;
  const px = (2 * Math.tan(THREE.MathUtils.degToRad(cam.fov) / 2)) / Math.max(1, renderer.domElement.height);
  for (const l of layers) {
    (l.uniforms.uOrigin.value as THREE.Vector2).set(Math.floor(camera.position.x / l.spacing), Math.floor(camera.position.z / l.spacing));
    (l.uniforms.uCam.value as THREE.Vector3).copy(camera.position);
    l.uniforms.uPxAngle.value = px;
  }
}
