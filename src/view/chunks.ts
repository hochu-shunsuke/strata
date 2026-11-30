import * as THREE from 'three';
import { CHUNK, type Mode } from '../gen/chunk.ts';
import type { Job } from '../gen/worker.ts';

/**
 * チャンクを近い所から作って並べ、遠くなったら捨てる。生成時間を測る。
 * 裏の糸（Worker）の束は左右の比較で共有する。
 */
interface Reply {
  id: number;
  ms: number;
  positions: Float32Array;
  normals: Float32Array;
  colors: Float32Array;
  indices: Uint32Array;
}

export class WorkerPool {
  private readonly workers: Worker[] = [];
  private readonly idle: Worker[] = [];
  private readonly queue: { job: Job; done: (r: Reply) => void }[] = [];
  private readonly pending = new Map<number, (r: Reply) => void>();
  private nextId = 1;

  constructor(n: number) {
    for (let i = 0; i < n; i++) {
      const w = new Worker(new URL('../gen/worker.ts', import.meta.url), { type: 'module' });
      w.onmessage = (e: MessageEvent<Reply>) => {
        const cb = this.pending.get(e.data.id);
        this.pending.delete(e.data.id);
        this.idle.push(w);
        cb?.(e.data);
        this.pump();
      };
      this.workers.push(w);
      this.idle.push(w);
    }
  }

  get busy(): number {
    return this.workers.length - this.idle.length + this.queue.length;
  }

  submit(job: Omit<Job, 'id'>, done: (r: Reply) => void): void {
    this.queue.push({ job: { ...job, id: this.nextId++ }, done });
    this.pump();
  }

  /** 待ちの列を空にする（遠くへ飛んだとき、古い依頼を捨てる）。 */
  clearQueue(filter: (j: Job) => boolean): void {
    for (let i = this.queue.length - 1; i >= 0; i--) if (filter(this.queue[i].job)) this.queue.splice(i, 1);
  }

  private pump(): void {
    while (this.idle.length && this.queue.length) {
      const { job, done } = this.queue.shift()!;
      const w = this.idle.pop()!;
      this.pending.set(job.id, done);
      w.postMessage(job);
    }
  }
}

export class ChunkField {
  readonly group = new THREE.Group();
  private readonly chunks = new Map<string, THREE.Mesh | 'pending'>();
  private readonly material: THREE.Material;
  readonly times: number[] = [];
  tris = 0;
  /** 視界の全部ができるまでの時間（最初の 1 回） */
  firstFullMs = 0;
  private readonly start = performance.now();
  private readonly pool: WorkerPool;
  private readonly seed: number;
  private readonly amp: number;
  readonly mode: Mode;
  private readonly radius: number;

  constructor(pool: WorkerPool, seed: number, amp: number, mode: Mode, radius: number, material: THREE.Material) {
    this.pool = pool;
    this.seed = seed;
    this.amp = amp;
    this.mode = mode;
    this.radius = radius;
    this.material = material;
  }

  get count(): number {
    return this.chunks.size;
  }

  get avgMs(): number {
    if (!this.times.length) return 0;
    return this.times.reduce((a, b) => a + b, 0) / this.times.length;
  }

  update(cam: THREE.Vector3): void {
    const ccx = Math.floor(cam.x / CHUNK), ccz = Math.floor(cam.z / CHUNK);
    const R = this.radius;
    const want = new Set<string>();
    const order: [number, number, number][] = [];
    for (let dz = -R; dz <= R; dz++)
      for (let dx = -R; dx <= R; dx++) {
        const d2 = dx * dx + dz * dz;
        if (d2 > R * R) continue;
        const cx = ccx + dx, cz = ccz + dz;
        want.add(`${cx},${cz}`);
        if (!this.chunks.has(`${cx},${cz}`)) order.push([d2, cx, cz]);
      }
    // 遠くなったものを捨てる
    for (const [k, m] of this.chunks) {
      if (want.has(k)) continue;
      if (m !== 'pending') {
        this.group.remove(m);
        m.geometry.dispose();
        this.tris -= m.userData.tris;
      }
      this.chunks.delete(k);
    }
    this.pool.clearQueue((j) => j.mode === this.mode && j.seed === this.seed && j.amp === this.amp && !want.has(`${j.cx},${j.cz}`));
    if (!this.firstFullMs && order.length === 0 && ![...this.chunks.values()].includes('pending')) this.firstFullMs = performance.now() - this.start;
    order.sort((a, b) => a[0] - b[0]);
    // 一度に積みすぎない（近い所から順に）
    for (const [, cx, cz] of order.slice(0, 64)) {
      const key = `${cx},${cz}`;
      this.chunks.set(key, 'pending');
      this.pool.submit({ seed: this.seed, amp: this.amp, mode: this.mode, cx, cz }, (r) => {
        if (this.chunks.get(key) !== 'pending') return;
        this.times.push(r.ms);
        if (this.times.length > 200) this.times.shift();
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(r.positions, 3));
        g.setAttribute('normal', new THREE.BufferAttribute(r.normals, 3));
        g.setAttribute('color', new THREE.BufferAttribute(r.colors, 3));
        g.setIndex(new THREE.BufferAttribute(r.indices, 1));
        g.computeBoundingSphere();
        const m = new THREE.Mesh(g, this.material);
        m.position.set(cx * CHUNK, 0, cz * CHUNK);
        m.userData.tris = r.indices.length / 3;
        m.matrixAutoUpdate = false;
        m.updateMatrix();
        this.tris += m.userData.tris;
        this.group.add(m);
        this.chunks.set(key, m);
      });
    }
  }
}
