import * as THREE from 'three';
import { fogSunUniforms } from './sky.ts';
import { RENDER_ORDER } from './order.ts';
import { WAVE_SLOPE, createWaveTexture } from './waveTexture.ts';

/**
 * （island-maker の render/water.ts から、2026-12-01。）strata は無限の世界なので、島全体の高さの地図の代わりに、
 * カメラの周り REGION_SIZE 四方の高さの地図（main.ts が裏の糸で作り、約 1km 動くごとに作り直す）から水深を引く。
 * 地図の外は外洋の深さとして描く。
 */
const SEA_LEVEL = 0;
export const REGION_SIZE = 4096;
export const REGION_N = 257;

const vert = /* glsl */ `
  varying vec3 vWorld;
  #ifdef RIVER
  attribute float aDepth;
  attribute float aEdge;
  attribute float aFade;
  varying float vDepth;
  varying float vEdge;
  varying float vFade;
  #endif

  #include <fog_pars_vertex>

  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorld = wp.xyz;
    #ifdef RIVER
    vDepth = aDepth;
    vEdge = aEdge;
    vFade = aFade;
    #endif
    vec4 mvPosition = viewMatrix * wp;
    gl_Position = projectionMatrix * mvPosition;

    #include <fog_vertex>
  }
`;

/** 海の板の大きさと、三角形 1 枚の大きさ（m）。 */
const SEA_SIZE = 80000;
const SEA_CELL = 400;

const frag = /* glsl */ `
  uniform float uTime;
  uniform vec3 uShallow;
  uniform vec3 uMid;
  uniform vec3 uDeep;
  uniform vec3 uSkyColor;
  uniform vec3 uSunColor;
  uniform vec3 uSunDir;
  uniform float uFoamLight;
  uniform sampler2D uHeightMap;
  uniform float uHeightN;
  uniform float uIslandSize;
  uniform vec2 uRegionOrigin;
  #ifdef COVER
  // 遠景の湖の水面: 細かい段のできているタイルの上では描かない（view/chunks.ts の farMaterial と同じ）
  uniform sampler2D uCover;
  uniform float uCoverSize;
  #endif
  uniform sampler2D uWaves;
  // 風の強さ（render/weather.ts、1 が今まで）。風の波とさざ波の大きさ、沖の白波。
  uniform float uWind;
  varying vec3 vWorld;
  #ifdef RIVER
  varying float vDepth;
  varying float vEdge;
  varying float vFade;
  #endif

  #include <fog_pars_fragment>

  // 波の模様（render/waveTexture.ts）。r,g = 傾き、b = 傾きの 2 乗、a = 高さ。
  // 大きさと向きと流れる向きを変えて 3 回引く。ミップマップで遠くほど均され、
  // 均されて消えた波の傾きは「分散」として残る（照り返しの広がりに使う）。
  void waveLayer(vec2 uv, float gain, inout vec2 slope, inout float variance, inout float height) {
    vec4 t = texture2D(uWaves, uv);
    vec2 s = (t.xy * 2.0 - 1.0) * WAVE_SLOPE;
    float meanSq = t.z * 2.0 * WAVE_SLOPE * WAVE_SLOPE;
    slope += s * gain;
    variance += max(0.0, meanSq - dot(s, s)) * gain * gain;
    height += (t.w - 0.5) * gain;
  }

  // 島の大きな形の高さ（m）。格子の 4 点を読んで双一次で補間する（浮動小数のテクスチャは
  // 端末によって線形補間できないため、自分で混ぜる）。島の外は外洋の深さ。
  float groundAt(vec2 xz) {
    if (uHeightN < 2.0) return -70.0;
    vec2 g = ((xz - uRegionOrigin) / uIslandSize + 0.5) * (uHeightN - 1.0);
    if (g.x < 0.0 || g.y < 0.0 || g.x > uHeightN - 1.0 || g.y > uHeightN - 1.0) return -70.0;
    vec2 i = min(floor(g), vec2(uHeightN - 2.0));
    vec2 f = g - i;
    ivec2 c = ivec2(i);
    float a = texelFetch(uHeightMap, c, 0).r;
    float b = texelFetch(uHeightMap, c + ivec2(1, 0), 0).r;
    float d = texelFetch(uHeightMap, c + ivec2(0, 1), 0).r;
    float e = texelFetch(uHeightMap, c + ivec2(1, 1), 0).r;
    float h = mix(mix(a, b, f.x), mix(d, e, f.x), f.y);
    // 地図の端の 8 マス（約 130m）で外洋の深さへなめらかに（端でいきなり 70m になり、海の色に円弧の境目が出た）。
    float edge = min(min(g.x, g.y), min(uHeightN - 1.0 - g.x, uHeightN - 1.0 - g.y));
    return mix(-70.0, h, smoothstep(0.0, 8.0, edge));
  }

  // 泡の粒。小さい座標だけで引く（スマホ GPU の精度でも崩れないように）。
  float hash12(vec2 p) {
    p = mod(p, 97.0);
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
  }
  float vnoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash12(i), hash12(i + vec2(1.0, 0.0)), f.x),
               mix(hash12(i + vec2(0.0, 1.0)), hash12(i + vec2(1.0, 1.0)), f.x), f.y);
  }

  void main() {
    vec2 p = vWorld.xz;
    #ifdef COVER
    if (texture2D(uCover, (mod(floor(p / uCoverSize), 64.0) + 0.5) / 64.0).r > 0.5) discard;
    #endif

    // 波: 数十 m のうねり、数 m の風の波、数十 cm のさざ波。大きさの比を整数にしない（繰り返しが揃わない）。
    // 流れる速さは実際の波（長いほど速い）に寄せつつ、テクスチャが滑って見えない程度に抑える。
    vec2 slope = vec2(0.0);
    float variance = 0.0006;
    float height = 0.0;
    waveLayer(p / 337.0 + uTime * vec2(0.0072, 0.0031), 0.3, slope, variance, height);
    // 風の波とさざ波は風で大きく（無風 0.3 で鏡のように凪ぎ、強風 3 で荒れる）。うねりは遠くから来るので風に関係なくそのまま。
    float windSea = clamp(0.4 + 0.6 * uWind, 0.5, 2.2);
    waveLayer(mat2(0.8, -0.6, 0.6, 0.8) * p / 61.0 + uTime * vec2(-0.021, 0.013), 0.35 * windSea, slope, variance, height);
    waveLayer(mat2(0.28, 0.96, -0.96, 0.28) * p / 17.3 + uTime * vec2(0.047, -0.031), 0.3 * windSea, slope, variance, height);
    vec3 n = normalize(vec3(-slope.x, 1.0, -slope.y));

    vec3 viewDir = normalize(cameraPosition - vWorld);
    float facing = clamp(dot(n, viewDir), 0.0, 1.0);
    float fres = pow(1.0 - facing, 3.0);

    // 水深で色を変える。浅瀬は明るいエメラルドで底が透け、深みは濃い青に沈む。
    #ifdef RIVER
    // 川の帯（render/riverMesh.ts）: 水深は川の断面から（中央が深く、岸で 0）。島の粗い高さの地図（16m）には細い川が
    // 彫られていないので、地図から測ると水深 0 になり、透明になって途切れて見えた。
    float depth = vDepth * max(0.0, 1.0 - vEdge * vEdge);
    #else
    float depth = max(0.0, vWorld.y - groundAt(p));
    #endif
    // 色は光の吸収（Beer–Lambert）で（2026-11-30）。水は赤を一番早く、緑、青の順に吸うので、色ごとに水深で指数に暗くなり、
    // 浅瀬のエメラルド → 青緑 → 深い青へ、どこにも境目なく移る。前は「0.4〜7m・7〜45m」の決まった区間で切り替えていて、
    // 急に深くなる棚で区間が数 m に詰まり、海の色に激しい区切りが出た（利用者の指摘）。
    // 色を決める水深だけ、まわり ±28m を平均してなめらかに（16m の地図の段も消える）。白波と透け具合は正確な水深のまま。
    #ifdef RIVER
    float colorDepth = depth;
    #else
    float colorDepth = 0.0;
    for (int k = 0; k < 5; k++) {
      vec2 o = k == 0 ? vec2(0.0) : k == 1 ? vec2(28.0, 0.0) : k == 2 ? vec2(-28.0, 0.0) : k == 3 ? vec2(0.0, 28.0) : vec2(0.0, -28.0);
      colorDepth += max(0.0, vWorld.y - groundAt(p + o)) * (k == 0 ? 0.4 : 0.15);
    }
    #endif
    vec3 trans = exp(-colorDepth * vec3(0.11, 0.06, 0.045));
    vec3 body = uDeep + (mix(uShallow, uMid, 0.25) - uDeep) * trans;
    // 湖と川（海面より高い水）: 暗い緑がかった色で、光を早く吸う（2026-11-30）。森の湖は水に溶けた植物の成分で暗く、
    // 緑や茶色がかる。海と同じ色では、エメラルドの湖になって明るすぎた（利用者「湖ってこんなに青いの？」）。
    // 明るさは時刻の明るさ（uDeep に掛かっている）に合わせる。
    float inland = step(0.5, vWorld.y);
    vec3 dayK = uDeep / vec3(0.0103, 0.0782, 0.2016);
    vec3 lakeDeep = vec3(0.012, 0.03, 0.028) * dayK.b;
    vec3 lakeShallow = vec3(0.13, 0.15, 0.09) * dayK.b;
    vec3 lakeBody = lakeDeep + (lakeShallow - lakeDeep) * exp(-colorDepth * vec3(0.55, 0.38, 0.42));
    body = mix(body, lakeBody, inland);
    body *= mix(0.85, 1.0, facing);
    // うねりの山は少し明るく、谷は少し暗く（遠くでは均されて消える）。
    body *= 1.0 + height * 0.25 * smoothstep(3.0, 15.0, depth);
    vec3 col = mix(body, uSkyColor, clamp(fres * 1.1, 0.0, 0.85));

    // 太陽の照り返し。波の面の傾きが、太陽を目に返す向きにどれだけ散っているかで決める
    // （傾きの分布を正規分布とみなす。Bruneton et al. 2010）。近くでは面ごとに光り、
    // 遠くでは均された波の分散で広がって、太陽の下に光の道ができる。
    vec3 h = normalize(uSunDir + viewDir);
    vec2 zeta = h.xz / max(h.y, 0.05) + slope;
    float glint = exp(-0.5 * dot(zeta, zeta) / variance) / (6.2832 * variance);
    float schlick = 0.02 + 0.98 * pow(1.0 - clamp(dot(viewDir, h), 0.0, 1.0), 5.0);
    col += uSunColor * min(glint * schlick * 0.35, 3.0);

    // 波打ち際の泡: 水際から数 m の帯と、岸へ寄せてくる白波の筋。
    // **水深ではなく、水際からの距離で置く。** 水深で「0.1〜1.4m」と決めると、遠浅の浜では
    // その帯が数十 m に広がり、砂浜に白い影が染み出して見えた（利用者の指摘）。
    // 距離は 水深 ÷ 海底の傾き で見積もる。傾きを引くのは浅い所だけ（深い所は泡が無いので飛ばす）。
    // 水深 0 のちょうど上には置かない。地面との描き合いで泡ごとちらつく。
    float foam = 0.0;
    float grain = 0.5;
    #ifdef RIVER
    if (false) {
    #else
    if (depth < 4.0) {
    #endif
      float probe = uIslandSize / (uHeightN - 1.0) * 0.5;
      vec2 grad = vec2(
        groundAt(p + vec2(probe, 0.0)) - groundAt(p - vec2(probe, 0.0)),
        groundAt(p + vec2(0.0, probe)) - groundAt(p - vec2(0.0, probe))
      ) / (2.0 * probe);
      float shore = depth / max(length(grad), 0.02);
      grain = vnoise(p * 0.18 + vec2(uTime * 0.25, -uTime * 0.18));
      float band = smoothstep(0.08, 0.3, depth) * (1.0 - smoothstep(2.5 + grain * 3.0, 6.0 + grain * 3.0, shore));
      float surf = sin(shore * 0.42 - uTime * 0.6 + grain * 3.0); // 0.6: 寄せる周期 約 10.5 秒（world/wind.ts の WAVE_PERIOD と同じ）
      float lines = smoothstep(0.78, 0.97, surf) * smoothstep(3.0, 7.0, shore) * (1.0 - smoothstep(14.0, 26.0, shore))
        * smoothstep(0.2, 0.5, depth) * (1.0 - smoothstep(0.9, 1.8, depth));
      foam = clamp(max(band * (0.55 + 0.45 * grain), lines * 0.55), 0.0, 1.0);
      // 波が寄せるのは海だけ。川と湖（海面より高い水）では、岸にうっすらした縁だけ残す。
      // 海と同じ泡を立てると、川の両岸が白い土手のように見えた。
      if (vWorld.y > 0.5) foam = band * (1.0 - smoothstep(0.8, 2.0, shore)) * 0.3;
    }
    // 沖の白波（風が強い日だけ）: 波の山の上に、ゆっくり流れるまだらで白く砕ける。川と湖には立てない。
    #ifndef RIVER
    if (vWorld.y < 0.5 && uWind > 1.3) {
      float caps = smoothstep(1.3, 2.8, uWind)
        * smoothstep(0.62, 0.85, vnoise(p * 0.045 + vec2(uTime * 0.06, -uTime * 0.04)))
        * smoothstep(0.05, 0.3, height)
        * smoothstep(1.0, 4.0, depth);
      foam = max(foam, caps * 0.75);
    }
    #endif
    // 白波は光で照らされた色（夜は暗い。前は昼夜とも同じ白で、夜の海に白波だけ光って見えた。issue #12）。
    col = mix(col, vec3(0.95, 0.97, 0.98) * uFoamLight, foam * 0.85);

    // 浅いほど透けて底が見える。深い所と、斜めから見た所は映り込みで不透明に近づく。
    // 透け具合も、なめらかにした水深で（棚の縁で、透けた明るい海底から不透明な深い水へ急に変わらないように）。
    float alpha = mix(0.45, 0.94, 1.0 - exp(-colorDepth * 0.18));
    alpha = max(alpha, fres * 0.95);
    alpha = max(alpha, foam * 0.9);
    // 水深 0 に近づくほど透明にする。水面と地面の深度がほぼ同じ帯は、どちらが手前か
    // 描くたびに入れ替わる。そこで水を消しておけば、ちらつきが見えない。
    alpha *= smoothstep(0.0, 0.12, depth);
    #ifdef RIVER
    // 川の端（海・湖・本流へ流れ込む所、湖から出る所）は透明にして向こうの水面へ溶かす（render/riverMesh.ts）。
    alpha *= vFade;
    #endif
    gl_FragColor = vec4(col, alpha);

    // three の標準マテリアルと同じ順序。霧の色は出力色空間で渡ってくるため最後。
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    #include <fog_fragment>
  }
`;

/** 平らな水面の波の模様（1 画素）。本物の模様は少し後で差し替える。 */
function flatWaves(): THREE.DataTexture {
  const t = new THREE.DataTexture(new Uint8Array([128, 128, 0, 128]), 1, 1, THREE.RGBAFormat);
  t.needsUpdate = true;
  setTimeout(() => {
    if (shared) {
      const real = createWaveTexture();
      shared.uniforms.uWaves.value = real;
      t.dispose();
    }
  }, 50);
  return t;
}

function col(hex: number): THREE.Color {
  return new THREE.Color().setHex(hex, THREE.SRGBColorSpace);
}

/**
 * 水の材質。海の板と、チャンクごとの内陸水面（湖）が**同じものを共有する**。
 *
 * 別々に作ると、波・色・透明度・描画順のどれかがいつかずれる。
 * この材質は頂点の世界座標だけから波と映り込みを作るので、
 * カメラ追従の板でも、湖の形をした三角形でも、そのまま動く。
 */
let shared: THREE.ShaderMaterial | null = null;

export function waterMaterial(
  sunDirection: THREE.Vector3,
  skyHorizon: number,
  sunHex: number,
): THREE.ShaderMaterial {
  if (!shared) {
    shared = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        // 浅瀬のエメラルド → 中くらいの青緑 → 深い青。
        uShallow: { value: col(0x5fd3c4) },
        uMid: { value: col(0x1f9bb0) },
        uDeep: { value: col(0x1a4f7c) },
        // 島の大きな形の高さ（水深を求める）。島ができるまでは空で、全部を深い海として描く。
        uHeightMap: { value: null as THREE.Texture | null },
        uHeightN: { value: 0 },
        uIslandSize: { value: REGION_SIZE },
        uRegionOrigin: { value: new THREE.Vector2() },
        // 波の模様は最初のコマの後で作る（issue #36: FFT で 0.1 秒ほどかかり、開いた直後の固まる時間に足されていた）。
        // それまでの一瞬は平らな水面（傾き 0・高さ半分の 1 画素）。
        uWaves: { value: flatWaves() },
        uSkyColor: { value: col(skyHorizon) },
        uSunColor: { value: col(sunHex) },
        uSunDir: { value: sunDirection.clone() },
        // 白波の明るさ（main.ts が時刻で入れる。夜は暗く）。
        uFoamLight: { value: 1 },
        ...THREE.UniformsLib.fog,
        ...fogSunUniforms,
      },
      vertexShader: vert,
      fragmentShader: `#define WAVE_SLOPE ${WAVE_SLOPE.toFixed(3)}\n${frag}`,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      fog: true,
      // **深度をずらす補正（polygonOffset）は使わない。** stroll では水際のちらつきを
      // 抑えるため水を奥へずらしていたが、ずらし量は斜めから見るほど大きくなる。
      // 広い海の板を見渡すと数 m ぶん奥へずれ、水深 1〜5m の浅瀬の海底が水面を
      // 突き抜けてちらついた（利用者の指摘）。代わりにシェーダーが自分の下の水深を知り、
      // 水深 0 に近づくほど透明にして、水と地面が描き合う帯そのものを見えなくする。
    });
  }
  return shared;
}

/** 遠景の湖の水面: 同じ uniform（同じ物）に、細かい段の地図で描かない処理を足したもの。 */
export function coveredWaterMaterial(cover: THREE.Texture, coverSize: number): THREE.ShaderMaterial {
  const base = shared!;
  return new THREE.ShaderMaterial({
    uniforms: { ...base.uniforms, uCover: { value: cover }, uCoverSize: { value: coverSize } },
    defines: { COVER: 1 },
    vertexShader: base.vertexShader,
    fragmentShader: base.fragmentShader,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    fog: true,
  });
}

let river: THREE.ShaderMaterial | null = null;
/**
 * 川の帯の材質。湖・海と同じ uniform（同じ物）を使い、水深だけを頂点から受け取る（RIVER）。
 * 先に waterMaterial() が呼ばれていること。
 */
export function riverWaterMaterial(): THREE.ShaderMaterial {
  if (!river && shared) {
    river = new THREE.ShaderMaterial({
      uniforms: shared.uniforms,
      defines: { RIVER: 1 },
      vertexShader: shared.vertexShader,
      fragmentShader: shared.fragmentShader,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      fog: true,
    });
  }
  return river!;
}

/** 時間を進める。材質を共有しているので、呼ぶのは 1 か所でよい。 */
export function updateWaterTime(elapsed: number): void {
  if (shared) shared.uniforms.uTime.value = elapsed;
}

export class Water {
  /** チャンクごとの内陸水面（湖）も同じものを使う。 */
  readonly material: THREE.ShaderMaterial;
  private mesh: THREE.Mesh;

  constructor(scene: THREE.Scene, sunDirection: THREE.Vector3, skyHorizon: number, sunHex: number) {
    this.material = waterMaterial(sunDirection, skyHorizon, sunHex);

    // 島を遠くから見渡しても海が切れないよう、霧で消える距離より十分大きく取る。
    // **1 枚の巨大な三角形にしないこと。** 80km の三角形 2 枚では画素ごとの深度の補間誤差が
    // 大きく、浅瀬で水面と海底の勝ち負けが揺れた。SEA_CELL 四方の三角形に分ける。
    const segments = Math.round(SEA_SIZE / SEA_CELL);
    const geo = new THREE.PlaneGeometry(SEA_SIZE, SEA_SIZE, segments, segments);
    geo.rotateX(-Math.PI / 2);
    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.position.y = SEA_LEVEL;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = RENDER_ORDER.water;
    this.mesh.userData.cost = '海';
    scene.add(this.mesh);
  }

  /** カメラの周りの高さの地図を渡す（水深で色と泡を変えるため）。中心 (ox, oz)。 */
  setHeightMap(height: Float32Array, n: number, ox: number, oz: number): void {
    (this.material.uniforms.uRegionOrigin.value as THREE.Vector2).set(ox, oz);
    const u = this.material.uniforms;
    (u.uHeightMap.value as THREE.Texture | null)?.dispose();
    const tex = new THREE.DataTexture(height, n, n, THREE.RedFormat, THREE.FloatType);
    tex.magFilter = THREE.NearestFilter;
    tex.minFilter = THREE.NearestFilter;
    tex.needsUpdate = true;
    u.uHeightMap.value = tex;
    u.uHeightN.value = n;
  }

  update(camera: THREE.Camera, elapsed: number): void {
    updateWaterTime(elapsed);
    // 波は世界座標で計算しているので、面をずらしても模様は動かない。
    // 三角形の大きさの刻みでだけ動かす。少しずつ動かすと、三角形の中の深度の誤差の出方が
    // 毎フレーム変わり、動いている間だけ水際がガタついた（止まると直った）。
    this.mesh.position.x = Math.round(camera.position.x / SEA_CELL) * SEA_CELL;
    this.mesh.position.z = Math.round(camera.position.z / SEA_CELL) * SEA_CELL;
  }

}
