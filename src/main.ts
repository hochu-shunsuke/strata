import * as THREE from 'three';
import type { Mode } from './gen/chunk.ts';
import { seedFromString } from './gen/rng.ts';
import { NOISE_AMP, Terrain, newColumn } from './gen/terrain.ts';
import { ChunkField, WorkerPool, farMaterial, nearMaterial } from './view/chunks.ts';
import { setLightField, updateLightField } from './render/trees/islandLight.ts';
import { MORNING, Sky, skyLight } from './render/sky.ts';
import { Forest } from './render/trees/forest.ts';
import { Grass } from './render/grass/grass.ts';
import { topSurface } from './view/ground.ts';
import { AudioEngine } from './audio/engine.ts';
import { type Listener, Soundscape, listenerFrom } from './audio/soundscape.ts';
import { soundTerrain } from './audio/terrainAdapter.ts';
import { Creatures } from './render/creatures.ts';
import { attachStick } from './ui/touch.ts';
import { runBench } from './ui/bench.ts';
import { MOON_COLOR } from './render/timeOfDay.ts';
import { REGION_N, REGION_SIZE, Water, coveredWaterMaterial } from './render/water.ts';
import { type WeatherKind, WeatherCycle } from './render/weatherCycle.ts';
import { FlyControls } from './view/controls.ts';
import { installWeatherUniforms } from './render/weather.ts';

/**
 * 試作: 近くは 3D の密度、遠くは地表の高さの粗い面（issue #19）。
 * URL: #seed  ?r=近くの半径（m）  ?amp=3D ノイズの強さ  ?at=origin（山の前に出ない）
 *      比べるとき: ?a=height&b=3d（左右に並べる。遠景なし）
 */
const q = new URLSearchParams(location.search);
const seedText = location.hash.slice(1) || 'strata';
const seed = seedFromString(seedText);
const modeA = (q.get('a') ?? '3d') as Mode;
const modeB = (q.get('b') ?? '') as Mode | '';
/** 近くの 3D のチャンクの半径（m） */
const nearRadius = Number(q.get('r')) || 640;
/** 3D ノイズの強さ（?amp=1 / 1.5 / 2）。張り出しの量を比べる用。 */
const amp = Number(q.get('amp')) || NOISE_AMP;
const split = modeB !== '';

const renderer = new THREE.WebGLRenderer({ antialias: true });
// 空・霧・光は island-maker と同じ作り（render/sky.ts）。色の仕上げも同じ（ACES）
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.setScissorTest(true);
/** 近くの影（#63）。?off=shadow で切る（比べる・重さを測る用） */
const shadows = !(q.get('off') ?? '').split(',').includes('shadow');
renderer.shadowMap.enabled = shadows;
renderer.shadowMap.type = THREE.PCFShadowMap;
document.body.prepend(renderer.domElement);
if (!split) document.getElementById('divider')!.remove();

const camera = new THREE.PerspectiveCamera(60, 1, 1, 1000);
const terrain = new Terrain(seed, amp);
const col = newColumn();
const h0 = terrain.surfaceHeight(0, 0, terrain.column(0, 0, col));
camera.position.set(0, Math.max(h0, 0) + 140, 0);
// 張り出しは山（縦の伸びが大きい所）にしか出ないので、開いたら一番近い山の前に出る（?at=origin で原点）
let startYaw = 0;
if (q.get('at') !== 'origin' && !q.get('cam')) {
  search: for (let r = 0; r < 12000; r += 160)
    for (let a = 0; a < 6.283; a += 160 / Math.max(160, r)) {
      const x = Math.round(r * Math.cos(a)), z = Math.round(r * Math.sin(a));
      const c = terrain.column(x, z, col);
      if (c.s > 60 && c.h > 120) {
        // 山の 260m 南、少し上から北を見る
        camera.position.set(x, c.h + 60, z + 260);
        startYaw = 0;
        break search;
      }
    }
}

/** 霧の濃さ（FogExp2）。10km 先で空に溶け、2km で 1 割ほど霞む。高く飛ぶほど薄く（下の updateFog）。 */
const FOG = 0.00019;
/**
 * 時刻。勝手には進まない（2026-12-02 利用者の判断: strata は美しい地形を見るもので、生活感の island-maker とは違う。
 * 時間が進むと影が数秒ごとに描き直されて跳んだ）。T で 1 時間進め、Shift+T で戻す（1 秒ほどかけて動かす）。
 * ?hour= で始めの時刻（既定 9 時）。?day= を付けたときだけ、その秒数で 1 日が進む（開発用）
 */
const DAY_SECONDS = Number(q.get('day')) || 0;
let hour = q.has('hour') ? Number(q.get('hour')) : 9;
let hourTarget = hour;
const weather = new WeatherCycle(seed);
if (q.get('weather')) {
  weather.manual = true;
  weather.choose(q.get('weather') as WeatherKind);
}
// 天気の uniform を全部の材質に配る仕掛け（render/weather.ts）は、材質を作る前に入れる。後から入れると、先に作った近くの地面だけ
// 霧の陸の地図（uMistLand）が渡らず、空いた 0 番の場所で影の地図とぶつかって描かれなかった（#63）
installWeatherUniforms();
const nearMat = nearMaterial(seed);
const pool = new WorkerPool(Math.max(2, Math.min(8, (navigator.hardwareConcurrency || 4) - 1)));
/** 遠景の半径（m）。段 1: 256m のタイル、段 2: 1024m のタイル。 */
const FAR1 = 2600, FAR2 = 10000;
const viewDistance = split ? nearRadius : FAR2;
camera.far = viewDistance * 1.2;

function makeScene(mode: Mode) {
  const scene = new THREE.Scene();
  // 空のドーム・太陽と環境の光・高さで濃くなる霧（FogExp2）
  const sky = new Sky(scene, MORNING, seed);
  // スマホは影の地図を小さく（画素は 0.3m に粗くなるが、範囲は同じ）
  if (shadows) sky.enableShadow(150, matchMedia('(pointer: coarse)').matches ? 1024 : 2048);
  const fog = scene.fog as THREE.FogExp2;
  // 海と湖の水面（island-maker の render/water.ts。海の板と湖の面が同じ材質を共有する: docs/traps.md）
  const water = new Water(scene, sky.sunDirection, 0x86a3b8, 0xffd9a8);
  const waterMaterial = water.material;
  const near = new ChunkField(pool, { seed, amp, mode, level: 0, radius: nearRadius, inner: 0, material: nearMat, water: waterMaterial, priority: 0 });
  const fields = [near];
  if (!split) {
    // 遠景（一覧 A10・G2）: 近くの 3D のチャンクの外を、地表の高さだけの粗い面で
    const f1 = new ChunkField(pool, { seed, amp, mode: 'far', level: 1, radius: FAR1, inner: nearRadius * 0.7, material: farMaterial(near.coverage, seed, 3, [FAR1 * 0.72, FAR1]), water: coveredWaterMaterial(near.coverage.texture, near.coverage.tileSize), priority: 1 });
    const f2 = new ChunkField(pool, { seed, amp, mode: 'far', level: 2, radius: FAR2, inner: FAR1 * 0.7, material: farMaterial(f1.coverage, seed, 12), water: coveredWaterMaterial(f1.coverage.texture, f1.coverage.tileSize), priority: 2 });
    fields.push(f1, f2);
  }
  for (const f of fields) scene.add(f.group);
  // 木（近くのチャンクが置いた位置に、近くは本物の形・その先は写真の板）
  const forest = new Forest(renderer);
  scene.add(forest.group);
  // 足元の草と花（スマホは粗く）
  const grass = new Grass(scene, matchMedia('(pointer: coarse)').matches);
  return { scene, fields, water, mode, sky, fog, forest, grass };
}

const sides = [makeScene(modeA)];
/** 開発用: ?off=trees,grass,water,far で部分を描かない（スマホで、どれが重いかを比べる。#39） */
const off = new Set((q.get('off') ?? '').split(',').filter(Boolean));
function setPart(s: (typeof sides)[number], part: string, hide: boolean): void {
  if (hide) off.add(part);
  else off.delete(part);
  if (part === 'trees') s.forest.group.visible = !hide;
  if (part === 'real') s.forest.group.children.forEach((o) => { if (!(((o as THREE.Mesh).material as THREE.Material).type.startsWith('Shader'))) o.visible = !hide; });
  if (part === 'far') s.fields.slice(1).forEach((f) => (f.group.visible = !hide));
  if (part === 'water') s.scene.children.forEach((o) => { if ((o as THREE.Mesh).material === s.water.material) o.visible = !hide; });
  if (part === 'grass' && hide) s.grass.layers.forEach((l) => (l.mesh.visible = false));
}
function applyOff(s: (typeof sides)[number]): void {
  for (const part of [...off]) setPart(s, part, true);
}
if (split) sides.push(makeScene(modeB as Mode));
sides.forEach(applyOff);
(window as unknown as { __sides: unknown; __camera: unknown }).__sides = sides;
(window as unknown as { __camera: unknown }).__camera = camera;
/**
 * 開発用: どの部分が GPU を食っているか（#39）。描いた後に 1 画素読んで GPU が終わるのを待ち、時間を測る。
 * 部分を 1 つずつ消して差を見る。スマホの GPU そのものは測れないので、割合を見る道具。
 */
(window as unknown as { __gpuProfile: () => Record<string, number> }).__gpuProfile = () => {
  const s = sides[0];
  const gl = renderer.getContext();
  const px = new Uint8Array(4);
  const time = () => {
    // 続けて 30 回描いて最後に 1 回だけ待つ（GPU が詰まった速さ = 1 コマの GPU の重さ）
    renderer.render(s.scene, camera);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const t0 = performance.now();
    for (let i = 0; i < 30; i++) renderer.render(s.scene, camera);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    return (performance.now() - t0) / 30;
  };
  const parts: Record<string, THREE.Object3D[]> = {
    trees: [s.forest.group],
    'trees.real': s.forest.group.children.filter((o) => !(o as THREE.Mesh).material || !((o as THREE.Mesh).material as THREE.Material).type.startsWith('Shader')),
    'trees.far': s.forest.group.children.filter((o) => ((o as THREE.Mesh).material as THREE.Material).type.startsWith('Shader')),
    grass: s.grass.layers.map((l) => l.mesh),
    water: s.scene.children.filter((o) => (o as THREE.Mesh).material === s.water.material),
    near: [s.fields[0].group],
    far: s.fields.slice(1).map((f) => f.group),
  };
  const out: Record<string, number> = { all: time() };
  for (const [k, objs] of Object.entries(parts)) {
    const was = objs.map((o) => o.visible);
    objs.forEach((o) => (o.visible = false));
    out[k] = out.all - time();
    objs.forEach((o, i) => (o.visible = was[i]));
  }
  renderer.render(s.scene, camera);
  const info = renderer.info.render;
  out.calls = info.calls;
  out.tris = info.triangles;
  // 木 1 本あたりの三角形（種類ごと: 幹＋葉）
  s.forest.group.children.forEach((o, i) => {
    const m = o as THREE.InstancedMesh;
    const g = m.geometry;
    out[`k${i}`] = (g.index ? g.index.count : g.getAttribute('position').count) / 3;
    out[`k${i}n`] = m.count;
  });
  return out;
};

const controls = new FlyControls(camera, renderer.domElement, terrain);
(window as unknown as { __controls: unknown }).__controls = controls;
controls.yaw = startYaw;
controls.pitch = -0.12;
// 決まった視点（スクリーンショット用）: ?cam=x,y,z,向き(度),見下ろし(度)。向き 0 = 北（-z）
const camQ = q.get('cam');
if (camQ) {
  const [x, y, z, yaw, pitch] = camQ.split(',').map(Number);
  camera.position.set(x, y, z);
  controls.yaw = ((yaw || 0) * Math.PI) / 180;
  controls.pitch = ((pitch || 0) * Math.PI) / 180;
}
// ?walk=1: 地面に立って始める（決まった場所を歩いて見る用）
if (camQ && q.get('walk') === '1') controls.toggleWalk();
if (q.get('hud') === '0') for (const id of ['hudA', 'hudB', 'auto', 'walk']) document.getElementById(id)?.remove();
const autoBtn = document.getElementById('auto');
const walkBtn = document.getElementById('walk');
walkBtn?.addEventListener('click', () => {
  walkBtn.textContent = controls.toggleWalk() ? 'FLY' : 'WALK';
  if (autoBtn) autoBtn.textContent = 'AUTO';
});
autoBtn?.addEventListener('click', () => {
  if (controls.walking && walkBtn) walkBtn.textContent = controls.toggleWalk() ? 'FLY' : 'WALK';
  controls.auto = !controls.auto;
  autoBtn!.textContent = controls.auto ? 'STOP' : 'AUTO';
});

const hud = [document.getElementById('hudA'), document.getElementById('hudB')];
if (!split) hud[1]?.remove();
for (const el of hud) el?.addEventListener('click', () => hud.forEach((h) => h?.classList.toggle('open')));
let frames = 0, fpsT = performance.now(), fps = 0, worst = 0, last = performance.now();
const t0 = performance.now();
let readyMs = 0;

/** 水: 照り返しの向きと色、水の中の明るさを時刻で（island-maker と同じ。夜の海が昼の色のまま光らないように）。 */
const waterBase = { shallow: new THREE.Color(), mid: new THREE.Color(), deep: new THREE.Color(), sun: new THREE.Color(), init: false };
function updateWater(s: (typeof sides)[number], elevation: number): void {
  const wu = s.water.material.uniforms;
  if (!waterBase.init) {
    waterBase.shallow.copy(wu.uShallow.value);
    waterBase.mid.copy(wu.uMid.value);
    waterBase.deep.copy(wu.uDeep.value);
    waterBase.sun.copy(wu.uSunColor.value);
    waterBase.init = true;
  }
  (wu.uSunDir.value as THREE.Vector3).copy(s.sky.sunDirection);
  (wu.uSkyColor.value as THREE.Color).copy(s.fog.color);
  const bright = THREE.MathUtils.clamp(0.15 + 0.85 * THREE.MathUtils.smoothstep(elevation, -6, 10), 0.15, 1);
  (wu.uShallow.value as THREE.Color).copy(waterBase.shallow).multiplyScalar(bright);
  (wu.uMid.value as THREE.Color).copy(waterBase.mid).multiplyScalar(bright);
  (wu.uDeep.value as THREE.Color).copy(waterBase.deep).multiplyScalar(bright);
  const day = THREE.MathUtils.smoothstep(elevation, -6, 10);
  (wu.uSunColor.value as THREE.Color).copy(MOON_COLOR).multiplyScalar(0.7).lerp(waterBase.sun, day);
  wu.uFoamLight.value = Math.max(0.18, bright);
  void skyLight;
}

/** 水深の地図: カメラが中心から 1km 離れたら、裏の糸で作り直す（約 0.3 秒）。 */
let regionAt: THREE.Vector2 | null = null;
let regionBusy = false;
function updateRegion(): void {
  const c = camera.position;
  if (regionBusy || (regionAt && Math.hypot(c.x - regionAt.x, c.z - regionAt.y) < 1000)) return;
  regionBusy = true;
  const cx = Math.round(c.x / 256) * 256, cz = Math.round(c.z / 256) * 256;
  pool.submit({ seed, amp, mode: 'region', level: REGION_N, cx, cz }, -1, (r) => {
    regionBusy = false;
    regionAt = new THREE.Vector2(cx, cz);
    // 材質は全部の側で同じもの（water.ts の shared）なので 1 回でよい
    sides[0].water.setHeightMap(r.heights!, REGION_N, cx, cz);
  });
}
void REGION_SIZE;

/**
 * 光の地図（山の影・空の見え方、#40）: カメラの周り 6km 四方・24m おき。1.5km 動くか、太陽が 1° 動いたら裏の糸で作り直す。
 */
const LIGHT_N = 257, LIGHT_STEP = 24;
let lightAt: THREE.Vector2 | null = null;
const lightSun = new THREE.Vector3();
let lightBusy = false;
function updateLight(dt: number): void {
  updateLightField(dt);
  const c = camera.position;
  const sun = sides[0].sky.sunDirection;
  if (lightBusy) return;
  if (lightAt && Math.hypot(c.x - lightAt.x, c.z - lightAt.y) < 1500 && sun.angleTo(lightSun) < THREE.MathUtils.degToRad(1)) return;
  lightBusy = true;
  const cx = Math.round(c.x / 256) * 256, cz = Math.round(c.z / 256) * 256;
  const s = sun.clone();
  pool.submit({ seed, amp, mode: 'light', level: LIGHT_N, cx, cz, sun: [s.x, s.y, s.z] }, -0.8, (r) => {
    lightBusy = false;
    lightAt = new THREE.Vector2(cx, cz);
    lightSun.copy(s);
    setLightField(r.light!, LIGHT_N, cx, cz, (LIGHT_N - 1) * LIGHT_STEP);
  });
}

const sunView = new THREE.Vector3();
let aboveGround = 0;

// ── 音（island-maker の audio/。環境音・風・足音・BGM。録音は public/sounds/ の CC0）──
// ブラウザは操作の後でないと音を出せないので、最初に触れた・押したときに始める。M で消音、B で BGM。
let audio: AudioEngine | null = null;
let soundscape: Soundscape | null = null;
const soundT = soundTerrain(terrain);
const listener: Listener = { x: 0, y: 0, z: 0, forwardX: 0, forwardZ: -1, altitude: 0, speed: 0, swimming: false };
function startAudio(): void {
  if (audio) {
    audio.resume();
    return;
  }
  try {
    audio = new AudioEngine();
    soundscape = new Soundscape(audio, seed);
    soundscape.setMusic(true);
    audio.setActive(true);
    audio.resume();
  } catch (error) {
    // 音を作れなくても、見ることは止めない
    audio = null;
    soundscape = null;
    console.warn('Audio is unavailable; continuing without sound.', error);
  }
}
addEventListener('pointerdown', startAudio);
addEventListener('keydown', (e) => {
  startAudio();
  if (e.repeat) return;
  if (e.code === 'KeyM') audio?.toggleMute();
  if (e.code === 'KeyT' && document.activeElement !== seedInput) hourTarget = (Math.round(hourTarget) + (e.shiftKey ? 23 : 1)) % 24;
  if (e.code === 'KeyB') soundscape?.toggleMusic();
});
const lastPos = new THREE.Vector3();
let stepTimer = 0;

// ── 生き物（island-maker の render/creatures.ts。鹿・馬・驢馬・狐・蝶、Quaternius の CC0 モデル）──
// 2km の区画ごとに居場所を決める。地面から 300m より低くなったら読み込みを始め、200m より高い間は描かない。
const creatures = new Creatures(sides[0].scene);
(window as unknown as { __creatures: unknown }).__creatures = creatures;
creatures.setWorld(soundT, (x, z) => topSurface(terrain, x, z), seed);
// ── ホーム（左下に名前と入口。後ろは自動で飛ぶ景色）──
// ?cam= や ?hud=0（撮影・測定）ではホームを出さない
const bench = q.get('bench') === '1';
const home = !camQ && q.get('hud') !== '0' && !bench;
if (!home) document.body.classList.remove('home');
else controls.auto = true;
const seedInput = document.getElementById('seed') as HTMLInputElement | null;
if (seedInput) seedInput.value = seedText;
function goSeed(text: string): void {
  const t = text.trim().replace(/[^0-9A-Za-z_-]/g, '').slice(0, 24);
  if (!t || t === seedText) return;
  location.hash = t;
  location.reload();
}
seedInput?.addEventListener('keydown', (e) => {
  e.stopPropagation();
  if (e.key === 'Enter') goSeed(seedInput.value);
});
seedInput?.addEventListener('change', () => goSeed(seedInput.value));
document.getElementById('newseed')?.addEventListener('click', () => {
  const abc = 'abcdefghijkmnpqrstuvwxyz23456789';
  goSeed(Array.from({ length: 8 }, () => abc[Math.floor(Math.random() * abc.length)]).join(''));
});
function enter(): void {
  document.body.classList.remove('home');
  controls.auto = false;
  if (autoBtn) autoBtn.textContent = 'AUTO';
  startAudio();
}
document.getElementById('enter')?.addEventListener('click', enter);
addEventListener('keydown', (e) => {
  if (e.code === 'Escape' && !document.body.classList.contains('home')) {
    document.body.classList.add('home');
    if (controls.walking) controls.toggleWalk();
    controls.auto = true;
  } else if (e.code === 'Enter' && document.body.classList.contains('home') && document.activeElement !== seedInput) enter();
});
const stickEl = document.getElementById('stick');
if (stickEl) attachStick(stickEl, stickEl.querySelector('.knob') as HTMLElement, controls);

// 開発用の自動計測（?bench=1）: スマホで開いて待つだけ。結果は開発サーバーへ（ui/bench.ts）
if (bench) {
  const st = document.createElement('div');
  st.style.cssText = 'position:fixed;left:50%;top:40%;transform:translateX(-50%);padding:10px 16px;background:rgba(10,20,30,.7);border-radius:8px;font:14px ui-sans-serif,system-ui;color:#fff;z-index:5';
  document.body.append(st);
  const allReady = () => sides.every((s) => s.fields.every((f) => f.count > 0 && f.pending === 0));
  setTimeout(() => {
    void runBench(
      {
        setView: (x, y, z, yaw, pitch, walk) => {
          if (controls.walking) controls.toggleWalk();
          controls.auto = false;
          camera.position.set(x, y, z);
          controls.yaw = yaw;
          controls.pitch = pitch;
          if (walk) controls.toggleWalk();
        },
        setOff: (part, hide) => sides.forEach((s) => setPart(s, part, hide)),
        ready: allReady,
        info: () => ({ tris: renderer.info.render.triangles, calls: renderer.info.render.calls }),
      },
      renderer,
      (t) => (st.textContent = `BENCH · ${t}`),
    );
  }, 1500);
}

function updateCreatures(dt: number, speed: number): void {
  if (aboveGround < 300) creatures.activate();
  creatures.visible = aboveGround < 200;
  creatures.updateCells(camera.position.x, camera.position.z);
  creatures.update(dt, { x: camera.position.x, z: camera.position.z, speed, flying: !controls.walking, hour, calm: weather.kind !== 'fog' });
}
function updateSound(dt: number, now: number): void {
  const p = camera.position;
  const speed = dt > 0 ? Math.hypot(p.x - lastPos.x, p.z - lastPos.z) / dt : 0;
  lastPos.copy(p);
  updateCreatures(dt, speed);
  if (!soundscape) return;
  soundscape.update(dt, listenerFrom(camera, Math.max(0, aboveGround), speed, false, listener), soundT, now);
  // 足音: 歩いていて地面にいる間、歩く 2.6 歩/秒・走る 3 歩/秒（island-maker と同じ）
  if (controls.walking && controls.onGround && speed > 0.8) {
    stepTimer -= dt;
    if (stepTimer <= 0) {
      stepTimer = 1 / (speed > 7 ? 3.0 : 2.6);
      soundscape.footstep(Math.min(1, 0.55 + speed / 20), soundT, p.x, p.z);
    }
  } else stepTimer = 0;
}

const lastCam = new THREE.Vector3();
let camSpeed = 0;
let shadowWasOff = true;
function frame(now: number) {
  const dt = Math.min(0.1, (now - last) / 1000);
  worst = Math.max(worst, now - last);
  last = now;
  controls.update(dt);
  updateRegion();
  updateLight(dt);
  aboveGround = camera.position.y - topSurface(terrain, camera.position.x, camera.position.z);
  updateSound(dt, now / 1000);
  if (DAY_SECONDS > 0) hourTarget = hour = (hour + (dt * 24) / DAY_SECONDS) % 24;
  else if (hour !== hourTarget) {
    // 近い向きへ、1 時間を 0.25 秒で
    const d = ((hourTarget - hour + 36) % 24) - 12;
    hour = Math.abs(d) <= dt * 4 ? hourTarget : (hour + Math.sign(d) * dt * 4 + 24) % 24;
  }
  weather.update(dt, hour);
  if (walkBtn) walkBtn.textContent = controls.walking ? 'FLY' : 'WALK';
  const w = innerWidth, h = innerHeight;
  const half = split ? Math.floor(w / 2) : w;
  camera.aspect = half / h;
  camera.updateProjectionMatrix();
  sides.forEach((s, i) => {
    const tm = s.sky.setTime(hour, s.fog);
    // 高く飛ぶほど霧を薄く（高度 600m で半分）。split（遠景なし）は近くの半径で溶かす
    const clear = THREE.MathUtils.smoothstep(camera.position.y, 60, 600);
    s.fog.density = (split ? 2.2 / nearRadius : FOG * THREE.MathUtils.lerp(1, 0.5, clear)) * tm.fog;
    s.sky.update(camera, now / 1000);
    if (shadows) {
      // 近くの影は地面から 120〜200m で消し、その上では影の地図を描かない。影の地図は本物の木を毎コマ全部描き直すので、
      // 森の上を速く飛ぶと 1 コマが倍近くに重くなった（#63）。強さで消すのは、影の有無を切り替えるとシェーダーを全部作り直すため
      // 速く飛ぶ間（秒速 20〜60m）も消す。速さは 0.5 秒ほどでならす（止まった瞬間に影が点かないように）
      if (i === 0) {
        const v = dt > 0 ? camera.position.distanceTo(lastCam) / dt : 0;
        camSpeed += (v - camSpeed) * Math.min(1, dt * 2);
        lastCam.copy(camera.position);
      }
      const k = (1 - THREE.MathUtils.smoothstep(aboveGround, 120, 200)) * (1 - THREE.MathUtils.smoothstep(camSpeed, 20, 60));
      s.sky.setShadowStrength(k);
      // 描き直すのは、影の地図を動かした時と、消えていた影が戻る時だけ（render/sky.ts の update）
      renderer.shadowMap.autoUpdate = false;
      if (s.sky.takeShadowDirty() || (k > 0 && shadowWasOff)) renderer.shadowMap.needsUpdate = k > 0;
      shadowWasOff = k <= 0;
    }
    for (const f of s.fields) f.update(camera.position);
    const f1 = s.fields[1];
    s.forest.update(camera.position, s.fields[0].version, s.fields[0].meshes(), f1 && { version: f1.version, meshes: f1.meshes(), covered: (x, z) => s.fields[0].coverage.has(x, z) }, now);
    s.forest.setTime(now / 1000, s.sky.sunDirection, skyLight.trans, camera);
    sunView.copy(s.sky.sunDirection).transformDirection(camera.matrixWorldInverse);
    if (!off.has('grass')) s.grass.update(pool, { seed, amp }, renderer, camera, aboveGround, now / 1000, sunView, skyLight.trans);
    s.water.update(camera, now / 1000);
    updateWater(s, tm.elevation);
    renderer.setViewport(i * half, 0, half, h);
    renderer.setScissor(i * half, 0, half, h);
    renderer.render(s.scene, camera);
  });
  frames++;
  if (!readyMs && sides.every((s) => s.fields.every((f) => f.count > 0 && f.pending === 0))) {
    readyMs = now - t0;
    (window as unknown as { __ready: number }).__ready = readyMs;
  }
  if (now - fpsT > 500) {
    fps = (frames * 1000) / (now - fpsT);
    frames = 0;
    fpsT = now;
    const p = camera.position;
    sides.forEach((s, i) => {
      if (!hud[i]?.isConnected) return;
      let tris = 0;
      const lines: string[] = [];
      for (const f of s.fields) {
        tris += f.tris;
        const name = f.o.mode === 'far' ? `far${f.o.level}` : 'near';
        lines.push(`${name.padEnd(5)}${f.avgMs.toFixed(1).padStart(5)} ms ${String(f.count).padStart(4)}${f.pending ? ' +' + f.pending : ''}`);
      }
      const mode = s.mode === 'height' ? 'HEIGHT' : '3D';
      // 閉じた札は 1 行だけ
      hud[i]!.querySelector('.head')!.textContent = `${fps.toFixed(0)} fps · ${(tris / 1e6).toFixed(1)}M${split ? ' · ' + mode : ''}`;
      hud[i]!.querySelector('.more')!.textContent =
        `${lines.join('\n')}\ntrees ${s.forest.count.real} + ${s.forest.count.far} · ${s.forest.lastMs.toFixed(1)} ms × ${s.forest.rebuilds}\nworst ${worst.toFixed(0)} ms · ready ${readyMs ? (readyMs / 1000).toFixed(1) + 's' : '…'}\n${seedText} · amp ${amp} · ${Math.floor(hour)}:${String(Math.floor((hour % 1) * 60)).padStart(2, '0')} ${weather.kind}\n${p.x.toFixed(0)}, ${p.y.toFixed(0)}, ${p.z.toFixed(0)}`;
    });
    worst = 0;
  }
  requestAnimationFrame(frame);
}
addEventListener('resize', () => renderer.setSize(innerWidth, innerHeight));
requestAnimationFrame(frame);
