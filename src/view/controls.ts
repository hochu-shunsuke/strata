import * as THREE from 'three';
import type { Terrain } from '../gen/terrain.ts';
import { groundBelow, inRock, topSurface } from './ground.ts';

/** 目の高さ（m） */
export const EYE = 1.7;

/**
 * カメラの操作（試作用）。ドラッグで見回し、WASD で進む。Shift か W 2 回でダッシュ。
 * F で飛ぶ／歩くを切り替える。AUTO は前方の地面から一定の高さを保って飛び続ける。
 */
export class FlyControls {
  yaw = 0;
  pitch = -0.25;
  auto = false;
  walking = false;
  /** タッチのスティック（-1..1。x = 右、y = 前）と、外周まで倒したか */
  readonly stick = { x: 0, y: 0, boost: false };
  private vy = 0;
  private readonly terrain: Terrain;
  private readonly keys = new Set<string>();
  private readonly camera: THREE.PerspectiveCamera;
  private drag: { x: number; y: number; id: number } | null = null;
  private dash = false;
  private lastW = -1e9;

  constructor(camera: THREE.PerspectiveCamera, el: HTMLElement, terrain: Terrain) {
    this.camera = camera;
    this.terrain = terrain;
    addEventListener('keydown', (e) => {
      // W を 2 回続けて押すと、離すまでダッシュ
      if (e.code === 'KeyW' && !e.repeat) {
        const now = performance.now();
        if (now - this.lastW < 300) this.dash = true;
        this.lastW = now;
      }
      if (e.code === 'KeyF' && !e.repeat) this.toggleWalk();
      if (e.code === 'Space' && !e.repeat && this.walking && this.onGround) this.vy = 4.8;
      this.keys.add(e.code);
    });
    addEventListener('keyup', (e) => {
      if (e.code === 'KeyW') this.dash = false;
      this.keys.delete(e.code);
    });
    addEventListener('blur', () => {
      this.keys.clear();
      this.dash = false;
    });
    el.addEventListener('pointerdown', (e) => {
      this.drag = { x: e.clientX, y: e.clientY, id: e.pointerId };
      el.setPointerCapture(e.pointerId);
    });
    el.addEventListener('pointermove', (e) => {
      if (!this.drag || e.pointerId !== this.drag.id) return;
      this.yaw -= (e.clientX - this.drag.x) * 0.004;
      this.pitch = Math.max(-1.5, Math.min(1.5, this.pitch - (e.clientY - this.drag.y) * 0.004));
      this.drag.x = e.clientX;
      this.drag.y = e.clientY;
    });
    el.addEventListener('pointerup', () => (this.drag = null));
    el.addEventListener('pointercancel', () => (this.drag = null));
  }

  onGround = false;

  /** 歩く ↔ 飛ぶ。歩き始めたら、真下の地面へ降りる。 */
  toggleWalk(): boolean {
    this.walking = !this.walking;
    this.auto = false;
    this.vy = 0;
    if (this.walking) {
      const p = this.camera.position;
      const g = groundBelow(this.terrain, p.x, p.y, p.z, 3000);
      if (g !== null) p.y = Math.max(g, 0) + EYE;
    }
    return this.walking;
  }

  update(dt: number): void {
    const k = this.keys;
    const p = this.camera.position;
    const fwd = new THREE.Vector3(-Math.sin(this.yaw) * Math.cos(this.pitch), Math.sin(this.pitch), -Math.cos(this.yaw) * Math.cos(this.pitch));
    const right = new THREE.Vector3(Math.cos(this.yaw), 0, -Math.sin(this.yaw));
    if (this.walking) {
      // 歩く: 水平に 5 m/s、走ると 10 m/s。足元を下へ探して立つ（張り出しの下でも正しく）
      const flat = new THREE.Vector3(-Math.sin(this.yaw), 0, -Math.cos(this.yaw));
      const move = new THREE.Vector3();
      if (k.has('KeyW')) move.add(flat);
      if (k.has('KeyS')) move.sub(flat);
      if (k.has('KeyD')) move.add(right);
      if (k.has('KeyA')) move.sub(right);
      move.addScaledVector(flat, this.stick.y).addScaledVector(right, this.stick.x);
      const speed = k.has('ShiftLeft') || k.has('ShiftRight') || this.dash || this.stick.boost ? 10 : 5;
      if (move.lengthSq() > 0) {
        move.multiplyScalar((speed * dt) / Math.max(1, move.length()));
        // 胸の高さが岩に当たる所へは進まない（壁・張り出しの奥）
        if (!inRock(this.terrain, p.x + move.x, p.y - 0.5, p.z + move.z)) {
          p.x += move.x;
          p.z += move.z;
        }
      }
      this.vy -= 19 * dt;
      p.y += this.vy * dt;
      const g = groundBelow(this.terrain, p.x, p.y + 1.2 - EYE + 1, p.z, 60);
      const floor = Math.max(g ?? -1e9, 0) + EYE; // 水の上は海面に立つ（泳ぎは #6 で）
      this.onGround = p.y <= floor + 0.05;
      if (p.y < floor) {
        p.y = floor;
        this.vy = 0;
      }
    } else {
      const speed = k.has('ShiftLeft') || k.has('ShiftRight') || this.dash || this.stick.boost ? 240 : 67.5;
      const move = new THREE.Vector3();
      move.addScaledVector(fwd, this.stick.y).addScaledVector(right, this.stick.x);
      if (k.has('KeyW') || this.auto) move.add(fwd);
      if (k.has('KeyS')) move.sub(fwd);
      if (k.has('KeyD')) move.add(right);
      if (k.has('KeyA')) move.sub(right);
      if (k.has('Space')) move.y += 1;
      if (k.has('KeyC')) move.y -= 1;
      if (this.auto) {
        // 自動飛行: 進む向きは水平、高さは前方 0〜400m の地表の一番高い所 ＋ 90m へゆっくり寄せる
        move.y = 0;
        let top = 0;
        for (let d = 0; d <= 400; d += 50) top = Math.max(top, topSurface(this.terrain, p.x + fwd.x * d, p.z + fwd.z * d));
        p.y += (top + 90 - p.y) * Math.min(1, dt * 0.8);
      }
      if (move.lengthSq() > 0) p.addScaledVector(move, (speed * dt) / Math.max(1, move.length()));
      // 岩の中に入ったら上へ押し出す
      for (let i = 0; i < 40 && inRock(this.terrain, p.x, p.y, p.z); i++) p.y += 2;
    }
    this.camera.rotation.set(this.pitch, this.yaw, 0, 'YXZ');
  }
}
