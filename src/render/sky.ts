import * as THREE from 'three';
import { MOON_COLOR, atmosphereAt, moonLight, sunDirectionAt } from './timeOfDay.ts';
import { RENDER_ORDER } from './order.ts';
import { MIST_LAND_GLSL, installWeatherUniforms } from './weather.ts';

/** 水平面への投影が急になる地平付近は、雲を朝もやへ溶かし切る。 */
export const CLOUD_HORIZON_FADE_START = 0.075;
export const CLOUD_HORIZON_FADE_END = 0.22;

const vert = /* glsl */ `
  varying vec3 vDir;
  void main() {
    vDir = position;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const frag = /* glsl */ `
  uniform vec3 uZenith;
  uniform vec3 uHorizon;
  uniform vec3 uGround;
  uniform vec3 uSunColor;
  uniform vec3 uSunDir;
  uniform vec2 uCloudSeed;
  uniform float uCloudTime;
  uniform float uCloudAmount;
  uniform float uCloudLow;
  uniform float uCloudHigh;
  uniform float uCloudScale;
  uniform float uCloudPeak;
  uniform vec3 uCloudLight;
  uniform float uCloudShade;
  uniform float uNight;
  uniform vec3 uMoonDir;
  uniform vec3 uFogCol;
  uniform vec3 uFogSunDir;
  uniform vec3 uFogSunHaze;
  uniform float uFogHazeK;
  uniform float uMistDensity;
  uniform float uMistBase;
  uniform float uMistFalloff;
  uniform float uMistBright;
  ${MIST_LAND_GLSL}
  varying vec3 vDir;

  // 値ノイズ。テクスチャを使わずに雲を作るため。
  //
  // 大きな座標へ 100 以上の定数を掛けて fract を取る方式は使わない。
  // スマホ GPU の mediump では値が丸まるか上限を越え、雲に亀裂や段階的な動きが出る。
  // 座標を小さい周期へ収め、小数の範囲で完結するハッシュにする。
  float hash21(vec2 p) {
    p = mod(p, 71.0);
    vec3 p3 = fract(
      vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973)
      + vec3(uCloudSeed, uCloudSeed.x)
    );
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
  }
  float vnoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    float a = hash21(i);
    float b = hash21(i + vec2(1.0, 0.0));
    float c = hash21(i + vec2(0.0, 1.0));
    float d = hash21(i + vec2(1.0, 1.0));
    return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
  }
  float cloudFbm(vec2 p) {
    float s = 0.0;
    float a = 0.5;
    for (int i = 0; i < 5; i++) {
      s += vnoise(p) * a;
      // 拡大しながら少し回して、格子に沿った縞が出ないようにする。
      p = mat2(0.86, -0.51, 0.51, 0.86) * p * 2.03 + 1.7;
      a *= 0.5;
    }
    return s;
  }

  void main() {
    vec3 d = normalize(vDir);

    // 天頂へ向かうほど濃い青に。指数を寝かせて地平付近を広く取る。
    // 指数を上げるほど地平の淡い色が狭まり、青が広がる。
    float t = pow(clamp(d.y, 0.0, 1.0), 0.45);
    vec3 col = mix(uHorizon, uZenith, t);

    // 地平線より下は霞んだ地面色へ落として、遠景と繋げる。
    col = mix(col, uGround, smoothstep(0.0, -0.12, d.y));

    // 夜: 星と月（terra の render/sky.ts から、2026-11-30。雲より先に描き、雲に隠れる）。
    // 値は小さい範囲に収める（スマホの mediump で崩れないよう。星の升は 289 で折り返す）。
    if (uNight > 0.001 && d.y > -0.02) {
      // 星の大きさ（2026-11-30、利用者「小さい」）: 升を 220 → 150 に粗くし、1 つを大きく（0.06〜0.18 → 0.1〜0.26）。
      // 数が減らないよう、星を置く升の割合を 1.5% → 2.5% に。
      vec3 sp = d * 150.0;
      vec3 cell = floor(sp);
      vec3 fr = sp - cell;
      float hsh = fract(sin(dot(mod(cell, 289.0), vec3(12.9898, 78.233, 37.719))) * 43758.5453);
      if (hsh > 0.975) {
        vec3 c = vec3(fract(hsh * 13.7), fract(hsh * 71.3), fract(hsh * 37.1)) * 0.6 + 0.2;
        float dist = length(fr - c);
        float size = 0.1 + 0.16 * fract(hsh * 91.7);
        float twinkle = 0.75 + 0.25 * sin(uCloudTime * 900.0 + hsh * 60.0);
        float star = smoothstep(size, 0.0, dist) * (0.4 + 1.6 * fract(hsh * 7.3)) * twinkle;
        col += vec3(0.85, 0.9, 1.0) * star * uNight * smoothstep(0.0, 0.15, d.y);
      }
      // 天の川の帯は入れない（夜空に対して大きすぎる、と利用者）。
      // 月: 円盤とにじみ。向きは夜の光（Sky.setTime の sunDirection）と同じなので、海の照り返しの真上に出る。
      float md = dot(d, uMoonDir);
      float disk = smoothstep(0.99975, 0.99985, md);
      col = mix(col, vec3(2.4, 2.45, 2.5) * (0.85 + 0.15 * vnoise(d.xz * 900.0)), disk * uNight * smoothstep(-0.02, 0.03, uMoonDir.y));
      col += vec3(0.25, 0.3, 0.42) * pow(max(md, 0.0), 300.0) * 0.6 * uNight;
    }

    // 雲。視線を「一定の高さの水平な板」に投影して模様を引く。
    // 板までの距離が d.y で決まるので、地平に近いほど模様が伸びて遠近が出る。
    //
    // d.y を途中で固定すると、その円周から下で同じ模様が縦に伸び、
    // 自分を中心にした雲の端として見える。投影が急になる前に朝もやへ
    // 滑らかに溶かし、描く範囲では本来の d.y をそのまま使う。
    float horizonFade = smoothstep(
      ${CLOUD_HORIZON_FADE_START.toFixed(3)},
      ${CLOUD_HORIZON_FADE_END.toFixed(3)},
      d.y
    );
    if (horizonFade > 0.001) {
      vec2 cp = (d.xz / d.y) * uCloudScale
              + vec2(uCloudTime, uCloudTime * 0.35);
      float n = cloudFbm(cp);
      float thick = smoothstep(uCloudLow, uCloudHigh, n);
      // **縁は白（1.0）より明るく振る。** トーンマッピングは 0.8 付近を潰すので、
      // 白止まりだと明るい空に埋もれて雲が見えない（一度これで見えなかった）。
      // 逆に厚い芯は光が通らないので暗い。この明暗が雲の形を作る。
      float bright = mix(uCloudPeak, uCloudShade, thick);
      vec3 cloudCol = mix(vec3(bright), uHorizon * uCloudShade, thick * 0.55) * uCloudLight;
      // 太陽の側だけ縁が暖かく光る。
      cloudCol += uSunColor * pow(max(dot(d, uSunDir), 0.0), 5.0) * 0.32;
      col = mix(col, cloudCol, thick * horizonFade * uCloudAmount);
    }

    // 太陽の方向だけ地平が暖かくなる。
    float sd = max(dot(d, uSunDir), 0.0);
    col += uSunColor * pow(sd, 4.0) * 0.18 * (1.0 - t);
    col += uSunColor * pow(sd, 64.0) * 0.35;
    col += uSunColor * pow(sd, 2200.0) * 3.0;

    gl_FragColor = vec4(col, 1.0);

    #include <tonemapping_fragment>
    #include <colorspace_fragment>

    // 靄（render/weather.ts）: 空にも地形と同じ靄をかける。かけないと、霧の中でも後ろの空だけ青く残り、
    // 霧の色に塗られた山が空に切り抜きの輪郭で見えた（利用者 2026-11-30）。空は無限に遠いので、
    // 視線の上の靄を空の果てまで積む: 上向きなら 濃さ × (−G(目の高さ)) / 上向きの傾き、水平と下向きは靄で埋まる。
    if (uMistDensity > 0.0) {
      float mistH = max(uMistFalloff, 1.0);
      float mistY0 = cameraPosition.y - uMistBase;
      float mistG0 = mistY0 > 0.0 ? mistH * exp(-mistY0 / mistH) : mistH - mistY0;
      // 陸か海かは、視線の先 4km までで数える（空は無限に遠いが、靄は目の近くの低い所にしか無い）。
      float mistAmount = uMistDensity * mistG0 / max(d.y, 1e-4) * mistLandRay(cameraPosition, cameraPosition + d * 4000.0, uMistBase, mistH);
      float mistFactor = 1.0 - exp(-mistAmount);
      float fogSun = max(dot(d, uFogSunDir), 0.0);
      vec3 fogTint = mix(uFogCol, uFogSunHaze, pow(fogSun, 6.0) * uFogHazeK);
      vec3 mistTint = mix(fogTint, vec3(max(max(fogTint.r, fogTint.g), fogTint.b) * 1.15), uMistBright);
      gl_FragColor.rgb = mix(gl_FragColor.rgb, mistTint, mistFactor);
    }
  }
`;

/** sRGB の 16 進を three の作業色空間へ。 */
function col(hex: number): THREE.Color {
  return new THREE.Color().setHex(hex, THREE.SRGBColorSpace);
}

export interface SkyPreset {
  zenith: number;
  horizon: number;
  ground: number;
  sun: number;
  /** 太陽の仰角（度）。低いほど面の向きによる明暗の差が開く。 */
  elevation: number;
  /** 太陽の方位（度）。 */
  azimuth: number;
  sunIntensity: number;
  ambientSky: number;
  ambientGround: number;
  ambientIntensity: number;
  fogDensity: number;
  /** 雲の濃さ 0..1。0 で快晴。 */
  cloudAmount: number;
  /** 雲が出始める / 濃くなる ノイズの値。差を詰めると輪郭が硬くなる。 */
  cloudLow: number;
  cloudHigh: number;
  /** 雲の細かさ。大きいほど小さい雲が沢山出る。 */
  cloudScale: number;
  /** 雲の縁の明るさ。1.0（白）を超えて振ること。下の解説を参照。 */
  cloudPeak: number;
  /** 雲の芯の暗さ。1.0 で暗くならない。 */
  cloudShade: number;
  /** 雲が流れる速さ。 */
  cloudDrift: number;
  /** この高さより上は霧が普通の濃さに戻る（m）。 */
  fogHeightTop: number;
  /** 海抜 0m での霧の増し方。1.0 なら濃さが 2 倍。 */
  fogHeightBoost: number;
}

/**
 * 朝もや。太陽を低くして面ごとの明暗を開き、低い土地に靄を溜める。
 *
 * 仰角を 34° から 13° に下げたぶん、平らな地面が受ける光は 1/2.5 になる。
 * sunIntensity を上げているのはそれを戻すため。結果として「平らな面は控えめ、
 * 太陽を向いた斜面は強く」となり、同じ地形でも起伏が読めるようになる。
 */
export const MORNING: SkyPreset = {
  // **空を白くしすぎないこと。** 以前は地平を 0xf2e4dc（ほぼ白）にしていて、
  // 実際に描かれる輝度が仰角 5〜64° で 0.87〜0.72 とほぼ白飛びの帯に入り、
  // ACES がその辺りを潰すので雲を足しても差が出なかった（差 0.007）。
  //
  // **地平の色は 3 か所で使い回されている** ── 空の地平・霧・水面の映り込み。
  // ここが白いと空も遠景も水も同時に濁る。逆にここを落とすと 3 つとも直る。
  //
  // 実際に描かれる色で測った値（輝度 / 青み。青みは 青−赤 で 0.15 以上なら青い空）:
  //   仰角  5°  0.67 / 0.26      35°  0.52 / 0.47
  //   仰角 17°  0.60 / 0.35      70°  0.41 / 0.63
  //   遠景（霧）0.73 / 0.16   ← 0.84 / 0.02 だったのを落とした
  zenith: 0x2a5fae,
  horizon: 0x86a3b8,
  ground: 0x8a9aa2,
  // 低い朝日。淡い金。
  sun: 0xffd9a8,
  elevation: 13,
  azimuth: 128,
  sunIntensity: 4.2,
  ambientSky: 0xa9c8e8,
  ambientGround: 0x6f6d58,
  // 環境光を下げて、太陽に仕事をさせる。下げすぎると朝の柔らかさが消える。
  ambientIntensity: 0.85,
  // 400m で約 14%、1200m で約 75% 霞む。以前は 400m で 5% しか霞まず、
  // 遠くの山が手前の丘と同じ濃さで描かれて奥行きが潰れていた。
  fogDensity: 0.00095,
  // 朝の薄い雲。空の半分ほどを覆うが、輪郭は柔らかく取る。
  // 濃くしすぎると光が沈んで、せっかくの低い朝日が効かなくなる。
  // 雲の有無を一点でも探す測り方では、ほぼ曇天でも「全面雲ではない」と誤判定する。
  // 200 世界 × 8 方向の画面占有率と最大連結領域を測り、scale / low を決めている。
  // 見える雲の占有率は平均 20%、p90 40%、p99 58%。連結領域の p99 は 56%。
  cloudAmount: 0.85,
  cloudLow: 0.54,
  cloudHigh: 0.82,
  cloudScale: 0.44,
  cloudDrift: 0.0022,
  cloudPeak: 2.3,
  cloudShade: 0.42,
  fogHeightTop: 32,
  fogHeightBoost: 1.1,
};

// ---------------------------------------------------------------------------
// 高さで濃くなる霧
//
// three の霧は距離だけで決まるので、低い土地に朝もやを溜められない。
// 霧の計算そのもの（ShaderChunk）を差し替えて、断片の「高さ」も見るようにする。
//
// 差し替えを 1 か所に集めているのは、地形・植生・水面がそれぞれ別のマテリアルで、
// 材質ごとに足すと 3 か所が独立に同じ判断をすることになるため。ここだけで決める。
//
// 触るときの注意:
//  - 濃さと高さは**シェーダに直接埋め込んでいる**。uniform にすると three が
//    霧の uniform を配る仕組み（scene.fog 由来の色と濃さだけ）に乗らず、
//    マテリアルによって値が届いたり届かなかったりする。
//  - 太陽の向きと朝日の色も埋め込む（霞が太陽の側で明るむ）。空の sunDirection と同じ式。
//  - 使えるのは `position` と `modelMatrix` だけ。水面は独自の頂点シェーダで
//    `transformed` を持たない。`instanceMatrix` は植生（InstancedMesh）にしか無い。
//  - FogExp2 前提で書いている（線形の Fog に変えると fogDensity が来ず落ちる）。
//    scene.fog をこのファイルで作っているので、対応関係はここで閉じている。
// ---------------------------------------------------------------------------
let heightFogInstalled = false;

/** 太陽の側の霞が、朝日の色へ寄る強さ（0..1）。 */
const SUN_HAZE_STRENGTH = 0.6;

/**
 * 光を受けない自作の材質（水・遠目の木の板）の霧の霞（太陽の向き・色・強さ）。Sky.setTime が時刻で入れる。
 * 前はここが朝の値で固定で、夜でも海の朝日の方角だけ地平線が暖かく光っていた（issue #12）。
 * 材質の uniforms に `...fogSunUniforms` で足す。足していない材質は 0（霞なし）になる。
 */
export const fogSunUniforms = {
  uFogSunDir: { value: new THREE.Vector3(0, 1, 0) },
  uFogSunHaze: { value: new THREE.Color(1, 1, 1) },
  uFogHazeK: { value: 0 },
};

function installHeightFog(preset: SkyPreset): void {
  if (heightFogInstalled) return;
  heightFogInstalled = true;
  installWeatherUniforms();
  // 自作の材質の霞の初めの値（時刻が入るまで）。霧の色は出力の色空間（sRGB）で混ぜるので、太陽の色も sRGB のまま。
  const el = THREE.MathUtils.degToRad(preset.elevation);
  const az = THREE.MathUtils.degToRad(preset.azimuth);
  fogSunUniforms.uFogSunDir.value.set(Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az));
  fogSunUniforms.uFogSunHaze.value.setHex(preset.sun);
  fogSunUniforms.uFogHazeK.value = SUN_HAZE_STRENGTH;

  THREE.ShaderChunk.fog_pars_vertex = /* glsl */ `
    #ifdef USE_FOG
      varying float vFogDepth;
      varying vec3 vFogWorld;
    #endif
  `;

  THREE.ShaderChunk.fog_vertex = /* glsl */ `
    #ifdef USE_FOG
      vFogDepth = - mvPosition.z;
      vec4 fogWorldPos = vec4( position, 1.0 );
      #ifdef USE_INSTANCING
        fogWorldPos = instanceMatrix * fogWorldPos;
      #endif
      vFogWorld = ( modelMatrix * fogWorldPos ).xyz;
    #endif
  `;

  THREE.ShaderChunk.fog_pars_fragment = /* glsl */ `
    #ifdef USE_FOG
      uniform vec3 fogColor;
      uniform float fogDensity;
      varying float vFogDepth;
      varying vec3 vFogWorld;
      uniform vec3 uFogSunDir;
      uniform vec3 uFogSunHaze;
      uniform float uFogHazeK;
      uniform float uMistDensity;
      uniform float uMistBase;
      uniform float uMistFalloff;
      uniform float uMistBright;
      ${MIST_LAND_GLSL}
    #endif
  `;

  THREE.ShaderChunk.fog_fragment = /* glsl */ `
    #ifdef USE_FOG
      // 低い土地ほど霧が濃い。丘は靄の上に抜け、水際と低地に残る。
      float fogLow = 1.0 - smoothstep( 0.0, ${preset.fogHeightTop.toFixed(1)}, vFogWorld.y );
      float fogD = fogDensity * ( 1.0 + ${preset.fogHeightBoost.toFixed(2)} * fogLow );
      float fogFactor = 1.0 - exp( - fogD * fogD * vFogDepth * vFogDepth );
      // 太陽の方を向くほど、霞が朝日の色に明るむ（空気の粒が光を前へ散らすため）。
      // 背を向けた側は青い霞のまま。遠くの山が、太陽の側では金色に、反対側では青く溶ける。
      // 太陽の向きと色は、光を受ける材質なら太陽の光（時間で動く、Sky.setTime）から読む。受けない材質は朝の値のまま。
      // three の標準の、光を受ける材質だけ（自作の材質は平行光の数が 1 以上でも directionalLights を持たない）。
      #if NUM_DIR_LIGHTS > 0 && ( defined( LAMBERT ) || defined( STANDARD ) || defined( PHONG ) || defined( TOON ) )
        vec3 fogSunDir = normalize( ( vec4( directionalLights[ 0 ].direction, 0.0 ) * viewMatrix ).xyz );
        vec3 fogLc = directionalLights[ 0 ].color;
        float fogLm = max( max( fogLc.r, fogLc.g ), max( fogLc.b, 1e-3 ) );
        vec3 fogSunHaze = pow( fogLc / fogLm, vec3( 1.0 / 2.2 ) );
        float fogHazeK = ${SUN_HAZE_STRENGTH.toFixed(2)} * clamp( fogLm / 3.0, 0.0, 1.0 );
      #else
        vec3 fogSunDir = uFogSunDir;
        vec3 fogSunHaze = uFogSunHaze;
        float fogHazeK = uFogHazeK;
      #endif
      float fogSun = max( dot( normalize( vFogWorld - cameraPosition ), fogSunDir ), 0.0 );
      vec3 fogTint = mix( fogColor, fogSunHaze, pow( fogSun, 6.0 ) * fogHazeK );
      gl_FragColor.rgb = mix( gl_FragColor.rgb, fogTint, fogFactor );
      // 靄（render/weather.ts）: 底の高さから上へ指数で薄くなる層を、視線に沿って積み上げる（閉じた式）。
      // 上から見下ろすと谷や浜の低い所に白く溜まり、中に立てば近くまで霞む。濃さは底より下では一定。
      if ( uMistDensity > 0.0 ) {
        vec3 mistRay = vFogWorld - cameraPosition;
        float mistL = length( mistRay );
        float mistH = max( uMistFalloff, 1.0 );
        // 濃さ ρ(y) = exp(-max(y - 底, 0) / 厚み) の原始関数 G。底より下は ρ = 1 なので G = y - 底 - 厚み（底で続く）。
        float mistY0 = cameraPosition.y - uMistBase;
        float mistY1 = vFogWorld.y - uMistBase;
        float mistG0 = mistY0 > 0.0 ? - mistH * exp( - mistY0 / mistH ) : mistY0 - mistH;
        float mistG1 = mistY1 > 0.0 ? - mistH * exp( - mistY1 / mistH ) : mistY1 - mistH;
        float mistDy = mistY1 - mistY0;
        // 視線に沿った平均の濃さ。高さがほぼ同じなら真ん中の高さの濃さ（0 で割らない）。
        float mistMid = 0.5 * ( mistY0 + mistY1 );
        float mistAvg = abs( mistDy ) > 0.25 ? ( mistG1 - mistG0 ) / mistDy : exp( - max( mistMid, 0.0 ) / mistH );
        // 陸の霧は陸の上だけ（render/weather.ts の陸の地図）。海霧はどこにでも。
        float mistFactor = 1.0 - exp( - uMistDensity * mistL * max( mistAvg, 0.0 ) * mistLandRay( cameraPosition, vFogWorld, uMistBase, mistH ) );
        vec3 mistTint = mix( fogTint, vec3( max( max( fogTint.r, fogTint.g ), fogTint.b ) * 1.15 ), uMistBright );
        gl_FragColor.rgb = mix( gl_FragColor.rgb, mistTint, mistFactor );
      }
    #endif
  `;
}

/**
 * 空・光・霧をまとめて管理する。
 * 空のドームはカメラに追従させるので、どこまで歩いても抜けない。
 */
/** 今の光（Sky.setTime が書く）。遠目の写真の木など、three の光を使わない材質が読む。強さは掛けてある。 */
export const skyLight = {
  dir: new THREE.Vector3(0, 1, 0),
  color: new THREE.Color(1, 1, 1),
  sky: new THREE.Color(0.6, 0.7, 0.8),
  ground: new THREE.Color(0.3, 0.3, 0.25),
  /** 日に透ける葉の色（強さを掛ける前の太陽の色）。 */
  trans: new THREE.Color(1, 1, 1),
};

/**
 * 影の地図の縁の 15% で影を薄めて消す（three の影は地図の外で急に切れ、木の影の並びがカメラの周りの四角で途切れて見えた）。
 * three の影の関数の戻り値だけを書き換える（全部の材質に効く）。
 */
let edgeFaded = false;
function fadeShadowEdge(): void {
  if (edgeFaded) return;
  edgeFaded = true;
  const src = THREE.ShaderChunk.shadowmap_pars_fragment;
  const from = 'return mix( 1.0, shadow, shadowIntensity );';
  // 点光源の影（getPointShadow、座標の意味が違う）は触らない
  const cut = src.indexOf('float getPointShadow');
  const head = cut < 0 ? src : src.slice(0, cut), tail = cut < 0 ? '' : src.slice(cut);
  if (!head.includes(from)) return;
  // 強さが 0（高く飛んでいる間）なら影の地図を引かずに抜ける（引くと葉の重なりの多い木で重かった）
  const head2 = head.split('float shadow = 1.0;').join('float shadow = 1.0;\n\t\t\tif ( shadowIntensity <= 0.0 ) return 1.0;');
  THREE.ShaderChunk.shadowmap_pars_fragment = head2.split(from).join(
    'vec2 shadowEdge = min( shadowCoord.xy, 1.0 - shadowCoord.xy );\n\t\t\treturn mix( 1.0, shadow, shadowIntensity * smoothstep( 0.0, 0.15, min( shadowEdge.x, shadowEdge.y ) ) );',
  ) + tail;
}

/** 影の地図が光の向きに見る奥行き（m、中心から前後）。高い山の影も入る */
const SHADOW_REACH = 2500;

export class Sky {
  readonly sunDirection = new THREE.Vector3();
  private mesh: THREE.Mesh;
  private material: THREE.ShaderMaterial;
  private sunLight: THREE.DirectionalLight;
  private ambient: THREE.HemisphereLight;
  private drift: number;

  constructor(scene: THREE.Scene, preset: SkyPreset = MORNING, cloudSeed = 0) {
    // マテリアルが 1 つも作られる前に済ませる。シェーダは最初の描画で組まれるので
    // ここで十分だが、霧を持つのはこのクラスなので置き場所もここに揃えている。
    installHeightFog(preset);

    this.drift = preset.cloudDrift;

    const el = THREE.MathUtils.degToRad(preset.elevation);
    const az = THREE.MathUtils.degToRad(preset.azimuth);
    this.sunDirection.set(
      Math.cos(el) * Math.sin(az),
      Math.sin(el),
      Math.cos(el) * Math.cos(az),
    );

    this.material = new THREE.ShaderMaterial({
      uniforms: {
        uZenith: { value: col(preset.zenith) },
        uHorizon: { value: col(preset.horizon) },
        uGround: { value: col(preset.ground) },
        uSunColor: { value: col(preset.sun) },
        uSunDir: { value: this.sunDirection.clone() },
        // 世界ごとにハッシュをずらす。大きな座標を足すと低精度 GPU で雲の動きが
        // 数秒おきの段階移動になるため、0..1 の小さい salt として渡す。
        uCloudSeed: { value: new THREE.Vector2(
          (cloudSeed & 0xffff) / 0xffff,
          ((cloudSeed >>> 16) & 0xffff) / 0xffff,
        ) },
        uCloudTime: { value: 0 },
        uCloudAmount: { value: preset.cloudAmount },
        uCloudLow: { value: preset.cloudLow },
        uCloudHigh: { value: preset.cloudHigh },
        uCloudScale: { value: preset.cloudScale },
        uCloudPeak: { value: preset.cloudPeak },
        uCloudLight: { value: new THREE.Color(1, 1, 1) },
        uCloudShade: { value: preset.cloudShade },
        uNight: { value: 0 },
        uMoonDir: { value: new THREE.Vector3(0, -1, 0) },
        // 靄の色（地形の霧と同じ: 霧の色と、太陽の側の霞）。靄の濃さは weatherUniforms が全部の材質に配る。
        // three が地形などへ渡す霧の色は出力の色（sRGB）に直してある。空も同じにしないと靄だけ暗く出て、山が切り抜きに見えた。
        uFogCol: { value: col(preset.horizon).convertLinearToSRGB() },
        ...fogSunUniforms,
      },
      vertexShader: vert,
      fragmentShader: frag,
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
    });

    this.mesh = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 16), this.material);
    this.mesh.scale.setScalar(6000);
    this.mesh.frustumCulled = false;
    // 最初に描いて、あとから地形で上書きさせる。
    this.mesh.renderOrder = RENDER_ORDER.sky;
    this.mesh.userData.cost = '空';
    scene.add(this.mesh);

    this.sunLight = new THREE.DirectionalLight(col(preset.sun), preset.sunIntensity);
    this.sunLight.position.copy(this.sunDirection).multiplyScalar(500);
    scene.add(this.sunLight);
    scene.add(this.sunLight.target);

    this.ambient = new THREE.HemisphereLight(
      col(preset.ambientSky),
      col(preset.ambientGround),
      preset.ambientIntensity,
    );
    scene.add(this.ambient);

    // 霧の色は地平線と揃える。遠景が空に溶けて奥行きが出る。
    scene.fog = new THREE.FogExp2(col(preset.horizon), preset.fogDensity);
  }

  /**
   * 時刻（時、0..24）で太陽・空・光・霧を決める（render/timeOfDay.ts の表、terra から）。夜は月の光（太陽の反対側）。
   * sunDirection は光の来る向き（昼は太陽、夜は月）。地面の影の焼き込み・水の照り返しはこれを使う。
   */
  setTime(hour: number, fog: THREE.FogExp2): { elevation: number; fog: number } {
    const sun = new THREE.Vector3();
    const { elevation } = sunDirectionAt(hour, sun);
    const atmo = atmosphereAt(elevation);
    const moon = moonLight(elevation);
    const u = this.material.uniforms;
    (u.uZenith.value as THREE.Color).copy(atmo.zenith);
    (u.uHorizon.value as THREE.Color).copy(atmo.horizon);
    // strata: 地形は 10km で終わり、その先の地平線の下に空のドームの「地面側」が見える。地平の色に揃えて帯を出さない
    (u.uGround.value as THREE.Color).copy(atmo.horizon);
    (u.uSunColor.value as THREE.Color).copy(atmo.sun);
    (u.uSunDir.value as THREE.Vector3).copy(sun);
    (u.uCloudLight.value as THREE.Color).copy(atmo.cloud);
    // 星は太陽が地平の 4° 下を越えたら出始め、12° 下で一番よく見える（terra と同じ）。月は夜の光と同じ向き。
    u.uNight.value = THREE.MathUtils.smoothstep(-elevation, 4, 12);
    // 月は太陽の反対の方角で、高さは 12〜35° に収める（2026-11-30）。真反対のままだと真夜中に頭の真上（60° 以上）へ行き、
    // 地平線を見ていると月も海の照り返しも見えなかった（利用者「月が消えた」「水面に映ってない」）。
    const moonEl = THREE.MathUtils.degToRad(THREE.MathUtils.clamp(-elevation, 12, 35));
    const flat = Math.hypot(sun.x, sun.z) || 1;
    (u.uMoonDir.value as THREE.Vector3).set((-sun.x / flat) * Math.cos(moonEl), Math.sin(moonEl), (-sun.z / flat) * Math.cos(moonEl));
    if (moon > atmo.sunIntensity * 0.25) {
      // 夜: 月（太陽の反対側の高い所）から青白い光。
      this.sunDirection.copy(u.uMoonDir.value as THREE.Vector3);
      this.sunLight.color.copy(MOON_COLOR);
      this.sunLight.intensity = moon;
    } else {
      this.sunDirection.copy(sun.y > 0.02 ? sun : sun.clone().setY(0.02).normalize());
      this.sunLight.color.copy(atmo.sun);
      this.sunLight.intensity = atmo.sunIntensity;
    }
    this.ambient.color.copy(atmo.ambientSky);
    this.ambient.groundColor.copy(atmo.ambientGround);
    this.ambient.intensity = atmo.ambientIntensity;
    skyLight.dir.copy(this.sunDirection);
    skyLight.color.copy(this.sunLight.color).multiplyScalar(this.sunLight.intensity);
    skyLight.sky.copy(atmo.ambientSky).multiplyScalar(atmo.ambientIntensity);
    skyLight.ground.copy(atmo.ambientGround).multiplyScalar(atmo.ambientIntensity);
    skyLight.trans.copy(moon > atmo.sunIntensity * 0.25 ? MOON_COLOR : atmo.sun).multiplyScalar(moon > atmo.sunIntensity * 0.25 ? 0.3 : 1);
    // 自作の材質（水・遠目の木の板）の霞も、光を受ける材質と同じ決め方で（太陽の向き・色、強さは光の強さ / 3）。夜は 0。
    fogSunUniforms.uFogSunDir.value.copy(sun);
    const lm = Math.max(atmo.sun.r, atmo.sun.g, atmo.sun.b, 1e-3);
    fogSunUniforms.uFogSunHaze.value.setRGB(atmo.sun.r / lm, atmo.sun.g / lm, atmo.sun.b / lm).convertLinearToSRGB();
    fogSunUniforms.uFogHazeK.value = SUN_HAZE_STRENGTH * Math.min(1, (lm * atmo.sunIntensity) / 3);
    fog.color.copy(atmo.horizon);
    (u.uFogCol.value as THREE.Color).copy(fog.color).convertLinearToSRGB();
    // 霧の濃さは呼ぶ側（高度で変える）が、この倍率を掛ける。
    return { elevation, fog: atmo.fog };
  }

  /**
   * 近くの影（#63）: 太陽の影をカメラの周り radius m に、size² の影の地図で。遠くの山の影は焼き込みの光の地図（#40）が受け持つ。
   * 地図の 1 画素は 2×radius / size m（PC 280m / 2048 で 0.27m: 木の葉の房と岩の凹凸が影を落とす細かさ）。
   */
  private shadowTexel = 0;
  enableShadow(radius: number, size: number): void {
    fadeShadowEdge();
    const l = this.sunLight;
    l.castShadow = true;
    l.shadow.mapSize.set(size, size);
    const c = l.shadow.camera;
    c.left = -radius;
    c.right = radius;
    c.top = radius;
    c.bottom = -radius;
    c.near = 1;
    c.far = SHADOW_REACH * 2;
    c.updateProjectionMatrix();
    // 日が斜めに当たる面に縞（影のにきび）が出ないように、法線の向きへ 3 画素ずらして引く（1.5 画素では夕方の斜面に斜めの縞が出た）
    this.shadowTexel = (2 * radius) / size;
    l.shadow.normalBias = this.shadowTexel * 3;
    l.shadow.bias = -0.0002;
  }

  /** 近くの影の強さ（0..1）。0 のときは影の地図を描かなくてよい（main.ts が shadowMap.autoUpdate を切る） */
  setShadowStrength(k: number): void {
    this.sunLight.shadow.intensity = k;
  }

  /** 空ドームと日光をカメラに追従させ、雲を流す。 */
  update(camera: THREE.Camera, elapsed = 0): void {
    this.material.uniforms.uCloudTime.value = elapsed * this.drift;
    this.mesh.position.copy(camera.position);
    if (this.shadowTexel > 0) {
      // 影の地図は毎コマ描き直さない（#63 重さ: 本物の木を全部描くので、歩くだけで 1 コマ 3.7ms 重かった）。
      // 木も太陽もほとんど動かないので、カメラが 40m 動いたか、太陽が 0.2° 動いたか、1 秒たったときだけ中心を動かして描き直す。
      // 地図は半径 150m なので、40m 動いても前の 110m は地図の中にある
      const moved = camera.position.distanceToSquared(this.shadowFrom) > 40 * 40;
      if (!moved && this.sunDirection.dot(this.shadowSun) > 0.999994 && elapsed - this.shadowAt < 1) return;
      this.shadowFrom.copy(camera.position);
      this.shadowSun.copy(this.sunDirection);
      this.shadowAt = elapsed;
      this.shadowDirty = true;
    }
    const c = this.lightCenter.copy(camera.position);
    if (this.shadowTexel > 0) {
      // 影の地図の中心を、光から見た面の上で 1 画素の格子に揃える。揃えないと、動くたびに影の縁が画素の中で揺れてちらつく。
      // 向きは three の影のカメラ（lookAt、上は +y）と同じ: 右 = 上 × 光の向き
      const d = this.sunDirection;
      const right = this.lightRight.set(d.z, 0, -d.x);
      if (right.lengthSq() < 1e-6) right.set(1, 0, 0);
      right.normalize();
      const up = this.lightUp.crossVectors(d, right);
      const t = this.shadowTexel;
      const a = Math.round(c.dot(right) / t) * t, b = Math.round(c.dot(up) / t) * t, w = c.dot(d);
      c.copy(right).multiplyScalar(a).addScaledVector(up, b).addScaledVector(d, w);
    }
    this.sunLight.target.position.copy(c);
    this.sunLight.position.copy(c).addScaledVector(this.sunDirection, this.shadowTexel > 0 ? SHADOW_REACH : 500);
  }
  private readonly lightCenter = new THREE.Vector3();
  private readonly shadowFrom = new THREE.Vector3(1e9, 0, 0);
  private readonly shadowSun = new THREE.Vector3();
  private shadowAt = -1e9;
  private shadowDirty = false;
  /** 影の地図を描き直す時か（一度読むと戻る）。main.ts が renderer.shadowMap.needsUpdate に渡す */
  takeShadowDirty(): boolean {
    const d = this.shadowDirty;
    this.shadowDirty = false;
    return d;
  }
  private readonly lightRight = new THREE.Vector3();
  private readonly lightUp = new THREE.Vector3();

}
