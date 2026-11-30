import * as THREE from 'three';

/** 飛ぶカメラ（試作用）。ドラッグで見回し、WASD で進む。Shift か W 2 回でダッシュ。AUTO は前へ飛び続ける（スマホで重さを測る用）。 */
export class FlyControls {
  yaw = 0;
  pitch = -0.25;
  auto = false;
  private readonly keys = new Set<string>();
  private readonly camera: THREE.PerspectiveCamera;
  private drag: { x: number; y: number; id: number } | null = null;
  private dash = false;
  private lastW = -1e9;

  constructor(camera: THREE.PerspectiveCamera, el: HTMLElement) {
    this.camera = camera;
    addEventListener('keydown', (e) => {
      // W を 2 回続けて押すと、離すまでダッシュ
      if (e.code === 'KeyW' && !e.repeat) {
        const now = performance.now();
        if (now - this.lastW < 300) this.dash = true;
        this.lastW = now;
      }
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

  update(dt: number): void {
    const k = this.keys;
    // 通常 67.5 m/s、Shift か W 2 回でダッシュ 240 m/s
    const speed = k.has('ShiftLeft') || k.has('ShiftRight') || this.dash ? 240 : 67.5;
    const fwd = new THREE.Vector3(-Math.sin(this.yaw) * Math.cos(this.pitch), Math.sin(this.pitch), -Math.cos(this.yaw) * Math.cos(this.pitch));
    const right = new THREE.Vector3(Math.cos(this.yaw), 0, -Math.sin(this.yaw));
    const move = new THREE.Vector3();
    if (k.has('KeyW') || this.auto) move.add(fwd);
    if (k.has('KeyS')) move.sub(fwd);
    if (k.has('KeyD')) move.add(right);
    if (k.has('KeyA')) move.sub(right);
    if (k.has('Space')) move.y += 1;
    if (k.has('KeyC')) move.y -= 1;
    if (move.lengthSq() > 0) this.camera.position.addScaledVector(move.normalize(), speed * dt);
    this.camera.rotation.set(this.pitch, this.yaw, 0, 'YXZ');
  }
}
