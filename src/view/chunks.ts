import * as THREE from 'three';
import { CHUNK, type Mode, farTileSize } from '../gen/chunk.ts';
import type { Job } from '../gen/worker.ts';
import { groundMaterial } from '../render/groundMaterial.ts';

/**
 * チャンク・遠景のタイルを近い所から作って並べ、遠くなったら捨てる。生成時間を測る。
 * 裏の糸（Worker）の束は全部の段で共有する。
 */
export interface Reply {
  id: number;
  ms: number;
  /** 高さの地図（mode: 'region'） */
  heights?: Float32Array;
  /** 光の地図（mode: 'light'） */
  light?: Uint8Array;
  /** 草の地図（mode: 'grass'） */
  grass?: { cover: Float32Array; albedo: Float32Array; heights: Float32Array };
  positions: Float32Array;
  normals: Float32Array;
  /** 地面の層を詰めたもの（gen/worker.ts の packSurface）: 8bit 12 個（最後は凹みの明暗）と小数 2 個ずつ */
  surf8: Uint8Array;
  surfF: Float32Array;
  indices: Uint32Array;
  waterPositions: Float32Array;
  waterIndices: Uint32Array;
  trees: Float32Array;
}

export class WorkerPool {
  private readonly workers: Worker[] = [];
  private readonly idle: Worker[] = [];
  private readonly queue: { job: Job; done: (r: Reply) => void; pri: number }[] = [];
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

  /** pri が小さいほど先に作る（近くのチャンク > 近い遠景 > 遠い遠景）。 */
  submit(job: Omit<Job, 'id'>, pri: number, done: (r: Reply) => void): void {
    this.queue.push({ job: { ...job, id: this.nextId++ }, done, pri });
    this.queue.sort((a, b) => a.pri - b.pri);
    this.pump();
  }

  /** 待ちの列から要らなくなった依頼を捨てる（遠くへ飛んだとき）。 */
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

/** 段ごとの「できているタイル」の地図（タイル番号を 64 で折り返す）。粗い段は、細かい段のできている所を描かない。 */
export class Coverage {
  readonly data = new Uint8Array(64 * 64);
  readonly texture = new THREE.DataTexture(this.data, 64, 64, THREE.RedFormat, THREE.UnsignedByteType);
  readonly tileSize: number;

  constructor(tileSize: number) {
    this.tileSize = tileSize;
    this.texture.magFilter = THREE.NearestFilter;
    this.texture.minFilter = THREE.NearestFilter;
    this.texture.wrapS = THREE.RepeatWrapping;
    this.texture.wrapT = THREE.RepeatWrapping;
  }

  /** 世界の点 (x, z) のタイルができているか。 */
  has(x: number, z: number): boolean {
    const tx = Math.floor(x / this.tileSize), tz = Math.floor(z / this.tileSize);
    return this.data[(((tz % 64) + 64) % 64) * 64 + (((tx % 64) + 64) % 64)] > 0;
  }

  set(tx: number, tz: number, on: boolean): void {
    this.data[(((tz % 64) + 64) % 64) * 64 + (((tx % 64) + 64) % 64)] = on ? 255 : 0;
    this.texture.needsUpdate = true;
  }
}

export interface FieldOptions {
  seed: number;
  amp: number;
  mode: Mode | 'far';
  level: number;
  /** 半径（m） */
  radius: number;
  /** 内側の半径（m）。これより内のタイルは作らない（細かい段に任せる） */
  inner: number;
  material: THREE.Material;
  /** 湖の水面の材質（海と同じもの） */
  water: THREE.Material;
  /** 先に作る順（小さいほど先） */
  priority: number;
}

export class ChunkField {
  readonly group = new THREE.Group();
  private readonly tiles = new Map<string, THREE.Mesh | 'pending'>();
  readonly times: number[] = [];
  tris = 0;
  /** タイルが増えたり減ったりするたびに上がる（木の描き直しの合図） */
  version = 0;
  readonly coverage: Coverage;
  private readonly pool: WorkerPool;
  readonly o: FieldOptions;
  readonly size: number;

  constructor(pool: WorkerPool, o: FieldOptions) {
    this.pool = pool;
    this.o = o;
    this.size = o.mode === 'far' ? farTileSize(o.level) : CHUNK;
    this.coverage = new Coverage(this.size);
  }

  get count(): number {
    return this.tiles.size;
  }

  /** できているタイル（木を集めるのに使う）。 */
  *meshes(): Iterable<THREE.Mesh> {
    for (const m of this.tiles.values()) if (m !== 'pending') yield m;
  }

  get pending(): number {
    let n = 0;
    for (const v of this.tiles.values()) if (v === 'pending') n++;
    return n;
  }

  get avgMs(): number {
    if (!this.times.length) return 0;
    return this.times.reduce((a, b) => a + b, 0) / this.times.length;
  }

  update(cam: THREE.Vector3): void {
    const S = this.size;
    const R = Math.ceil(this.o.radius / S);
    const ccx = Math.floor(cam.x / S), ccz = Math.floor(cam.z / S);
    const want = new Set<string>();
    const order: [number, number, number][] = [];
    for (let dz = -R; dz <= R; dz++)
      for (let dx = -R; dx <= R; dx++) {
        const cx = ccx + dx, cz = ccz + dz;
        // タイルのカメラに一番近い点・遠い点の距離
        const nx = Math.max(cx * S, Math.min(cam.x, (cx + 1) * S)) - cam.x, nz = Math.max(cz * S, Math.min(cam.z, (cz + 1) * S)) - cam.z;
        const near = Math.sqrt(nx * nx + nz * nz);
        const fx = Math.max(Math.abs(cx * S - cam.x), Math.abs((cx + 1) * S - cam.x)), fz = Math.max(Math.abs(cz * S - cam.z), Math.abs((cz + 1) * S - cam.z));
        const far = Math.sqrt(fx * fx + fz * fz);
        if (near > this.o.radius || far < this.o.inner) continue;
        want.add(`${cx},${cz}`);
        if (!this.tiles.has(`${cx},${cz}`)) order.push([near, cx, cz]);
      }
    for (const [k, m] of this.tiles) {
      if (want.has(k)) continue;
      if (m !== 'pending') {
        this.group.remove(m);
        m.geometry.dispose();
        for (const w of m.children as THREE.Mesh[]) w.geometry.dispose();
        this.tris -= m.userData.tris;
        const [cx, cz] = k.split(',').map(Number);
        this.coverage.set(cx, cz, false);
        this.version++;
      }
      this.tiles.delete(k);
    }
    const o = this.o;
    this.pool.clearQueue((j) => j.mode === o.mode && j.level === o.level && j.seed === o.seed && j.amp === o.amp && !want.has(`${j.cx},${j.cz}`));
    order.sort((a, b) => a[0] - b[0]);
    for (const [near, cx, cz] of order.slice(0, 64)) {
      const key = `${cx},${cz}`;
      this.tiles.set(key, 'pending');
      this.pool.submit({ seed: o.seed, amp: o.amp, mode: o.mode, level: o.level, cx, cz }, o.priority * 100000 + near, (r) => {
        if (this.tiles.get(key) !== 'pending') return;
        this.times.push(r.ms);
        if (this.times.length > 200) this.times.shift();
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(r.positions, 3));
        g.setAttribute('normal', new THREE.BufferAttribute(r.normals, 3));
        // 地面の層（gen/color.ts の surfaceAt を gen/worker.ts の packSurface で詰めたもの）: 色・量・地層を分けて渡す
        const sb = new THREE.InterleavedBuffer(r.surf8, 12);
        g.setAttribute('color', new THREE.InterleavedBufferAttribute(sb, 3, 0, true));
        g.setAttribute('rock', new THREE.InterleavedBufferAttribute(sb, 3, 3, true));
        g.setAttribute('layers', new THREE.InterleavedBufferAttribute(sb, 4, 6, true));
        g.setAttribute('sed', new THREE.InterleavedBufferAttribute(sb, 1, 10, true));
        g.setAttribute('concavity', new THREE.InterleavedBufferAttribute(sb, 1, 11, true));
        const fb = new THREE.InterleavedBuffer(r.surfF, 2);
        g.setAttribute('strataS', new THREE.InterleavedBufferAttribute(fb, 1, 0));
        g.setAttribute('morph', new THREE.InterleavedBufferAttribute(fb, 1, 1));
        g.setIndex(new THREE.BufferAttribute(r.indices, 1));
        g.computeBoundingSphere();
        const m = new THREE.Mesh(g, o.material);
        // 近くのチャンクは木の影を受けるだけで、自分では落とさない（影の地図はカメラの周り 150m: Sky.enableShadow）。
        // 地形の影は焼き込みの光の地図（24m）が受け持つ。地形も落とすと影の地図を描くのが重かった（#63）
        m.receiveShadow = o.level === 0 && o.mode !== 'far';
        m.position.set(cx * S, 0, cz * S);
        if (r.waterIndices.length) {
          // 湖の水面は地面の子にする（一緒に置き、一緒に捨てる）
          const wg = new THREE.BufferGeometry();
          wg.setAttribute('position', new THREE.BufferAttribute(r.waterPositions, 3));
          wg.setIndex(new THREE.BufferAttribute(r.waterIndices, 1));
          wg.computeVertexNormals();
          wg.computeBoundingSphere();
          const wm = new THREE.Mesh(wg, o.water);
          wm.renderOrder = 1;
          m.add(wm);
        }
        m.userData.tris = r.indices.length / 3;
        m.userData.trees = r.trees;
        if (r.trees.length) this.version++;
        m.matrixAutoUpdate = false;
        m.updateMatrix();
        m.updateMatrixWorld(true);
        this.tris += m.userData.tris;
        this.group.add(m);
        this.tiles.set(key, m);
        this.coverage.set(cx, cz, true);
      });
    }
  }
}

/** 近くの地面の材質（render/groundMaterial.ts）。 */
export function nearMaterial(seed: number): THREE.MeshLambertMaterial {
  return groundMaterial({ seed, cacheKey: 'near' });
}

/**
 * 遠景の材質: 一段細かい段のできているタイルの上では描かない（重なってチラつかないように）。
 * 細かい段がまだ無い所は粗い段が見えるので、地面に穴は空かない。
 */
export function farMaterial(finer: Coverage, seed: number, margin: number, morph?: [number, number]): THREE.MeshLambertMaterial {
  const m = groundMaterial({
    seed,
    far: true,
    // 細かい段が遠景の段 1（256m のタイル）なら、自分は段 2（2.6km より先）
    topOnly: finer.tileSize > CHUNK,
    morph,
    cacheKey: `far-${finer.tileSize}${morph ? '-m' : ''}`,
    uniforms: { uCover: { value: finer.texture }, uCoverSize: { value: finer.tileSize }, uCoverMargin: { value: margin } },
    // タイル番号を 64 で折り返して地図を引く（番号は小さい値に保つ: スマホの mediump でも崩れないように）
    fragmentPars: `uniform sampler2D uCover;
uniform float uCoverSize;
uniform float uCoverMargin;
bool coveredAt(vec2 xz) {
  vec2 tile = floor(xz / uCoverSize);
  return texture2D(uCover, (mod(tile, 64.0) + 0.5) / 64.0).r > 0.5;
}`,
    // 細かい段の縁から margin m 内側までは描いておく（深さをわずかに奥へずらして、細かい段が重なれば負ける）。
    // 縁でちょうど切ると、アンチエイリアスで細かい段が画素の一部しか覆わない縁の画素を、こちらは画素の中心で丸ごと捨てるので、
    // 残りから奥の海が透けて点線の継ぎ目に見えた
    fragmentStart: `  if (coveredAt(vGPos.xz)) {
    vec2 m = vec2(uCoverMargin, -uCoverMargin);
    if (coveredAt(vGPos.xz + m.xx) && coveredAt(vGPos.xz + m.xy) && coveredAt(vGPos.xz + m.yx) && coveredAt(vGPos.xz + m.yy)) discard;
  }`,
  });
  m.polygonOffset = true;
  m.polygonOffsetFactor = 1;
  m.polygonOffsetUnits = 4;
  return m;
}
