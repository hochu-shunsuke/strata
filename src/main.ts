import * as THREE from 'three';
import type { Mode } from './gen/chunk.ts';
import { seedFromString } from './gen/rng.ts';
import { NOISE_AMP, Terrain, newColumn } from './gen/terrain.ts';
import { ChunkField, WorkerPool } from './view/chunks.ts';
import { FlyControls } from './view/controls.ts';

/**
 * 試作（issue #2・#11）: 同じ地形の式を、左は高さマップ・右は 3D の密度で描いて並べる。
 * URL: #seed  ?a=height&b=3d（片方だけなら ?a=3d&b=）  ?r=半径（チャンク数）  ?amp=3D ノイズの強さ
 */
const q = new URLSearchParams(location.search);
const seedText = location.hash.slice(1) || 'strata';
const seed = seedFromString(seedText);
const modeA = (q.get('a') ?? 'height') as Mode;
const modeB = (q.has('b') ? q.get('b') : '3d') as Mode | '';
const radius = Number(q.get('r')) || 10;
/** 3D ノイズの強さ（?amp=1 / 1.5 / 2）。張り出しの量を比べる用。 */
const amp = Number(q.get('amp')) || NOISE_AMP;
const split = modeB !== '';

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.setScissorTest(true);
document.body.prepend(renderer.domElement);
if (!split) document.getElementById('divider')!.remove();

const camera = new THREE.PerspectiveCamera(60, 1, 0.5, radius * 64 * 1.2);
const terrain = new Terrain(seed, amp);
const col = newColumn();
const h0 = terrain.surfaceHeight(0, 0, terrain.column(0, 0, col));
camera.position.set(0, Math.max(h0, 0) + 140, 0);
// 張り出しは山（縦の伸びが大きい所）にしか出ないので、開いたら一番近い山の前に出る（?at=origin で原点）
let startYaw = 0;
if (q.get('at') !== 'origin') {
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

const SKY = new THREE.Color(0x9fc3df);
const material = new THREE.MeshLambertMaterial({ vertexColors: true });
const pool = new WorkerPool(Math.max(2, Math.min(8, (navigator.hardwareConcurrency || 4) - 1)));

function makeScene(mode: Mode) {
  const scene = new THREE.Scene();
  scene.background = SKY;
  scene.fog = new THREE.Fog(SKY, radius * 64 * 0.45, radius * 64 * 0.98);
  scene.add(new THREE.HemisphereLight(0xcfe2f3, 0x4a4436, 1.1));
  const sun = new THREE.DirectionalLight(0xfff1dc, 2.2);
  sun.position.set(-0.5, 0.8, 0.35);
  scene.add(sun);
  const sea = new THREE.Mesh(
    new THREE.PlaneGeometry(radius * 64 * 2.4, radius * 64 * 2.4).rotateX(-Math.PI / 2),
    new THREE.MeshLambertMaterial({ color: 0x2f6f95, transparent: true, opacity: 0.82 }),
  );
  sea.renderOrder = 1;
  scene.add(sea);
  const field = new ChunkField(pool, seed, amp, mode, radius, material);
  scene.add(field.group);
  return { scene, field, sea, mode };
}

const sides = [makeScene(modeA)];
if (split) sides.push(makeScene(modeB as Mode));

const controls = new FlyControls(camera, renderer.domElement);
controls.yaw = startYaw;
controls.pitch = -0.12;
const autoBtn = document.getElementById('auto')!;
autoBtn.addEventListener('click', () => {
  controls.auto = !controls.auto;
  autoBtn.textContent = controls.auto ? 'STOP' : 'AUTO';
});

const hud = [document.getElementById('hudA')!, document.getElementById('hudB')!];
const fpsEl = document.getElementById('fps')!;
if (!split) hud[1].remove();
let frames = 0, fpsT = performance.now(), fps = 0, worst = 0, last = performance.now();

function frame(now: number) {
  const dt = Math.min(0.1, (now - last) / 1000);
  worst = Math.max(worst, now - last);
  last = now;
  controls.update(dt);
  const w = innerWidth, h = innerHeight;
  const half = split ? Math.floor(w / 2) : w;
  camera.aspect = half / h;
  camera.updateProjectionMatrix();
  sides.forEach((s, i) => {
    s.field.update(camera.position);
    // 海の板は 400m 刻みで追う（docs/traps.md）
    s.sea.position.set(Math.round(camera.position.x / 400) * 400, 0, Math.round(camera.position.z / 400) * 400);
    renderer.setViewport(i * half, 0, half, h);
    renderer.setScissor(i * half, 0, half, h);
    renderer.render(s.scene, camera);
  });
  frames++;
  if (now - fpsT > 500) {
    fps = (frames * 1000) / (now - fpsT);
    frames = 0;
    fpsT = now;
    sides.forEach((s, i) => {
      const f = s.field;
      hud[i].textContent =
        `${s.mode === 'height' ? 'HEIGHTMAP (top surface)' : '3D DENSITY'}\n` +
        `chunk  ${f.avgMs.toFixed(1)} ms\n` +
        `full   ${f.firstFullMs ? (f.firstFullMs / 1000).toFixed(1) + ' s' : '…'}\n` +
        `chunks ${f.count}\n` +
        `tris   ${(f.tris / 1e6).toFixed(2)} M`;
    });
    const p = camera.position;
    fpsEl.textContent = `${fps.toFixed(0)} fps · worst ${worst.toFixed(0)} ms · queue ${pool.busy} · seed ${seedText} · amp ${amp} · ${p.x.toFixed(0)}, ${p.y.toFixed(0)}, ${p.z.toFixed(0)}`;
    worst = 0;
  }
  requestAnimationFrame(frame);
}
addEventListener('resize', () => renderer.setSize(innerWidth, innerHeight));
requestAnimationFrame(frame);
