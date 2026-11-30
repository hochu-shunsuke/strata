import * as THREE from 'three';
import type { WorkerPool } from '../../view/chunks.ts';
import { type GrassLayer, buildGrassLayers, grassUniforms, updateGrassLayers } from './grassLayers.ts';

/**
 * 足元の草と花（island-maker の render/grass/、terra の草 B）。草の地図（gen/grassMap.ts）はカメラの周り 416m 四方・2m おき。
 * 島では画面側で少しずつ作っていたが、strata は地面の高さに 3D の密度を引くので、裏の糸で作る。
 * 中心から 104m 離れたら作り直す。地面から 120m より高く飛んでいる間は描かない（作りもしない）。
 */
const SIZE = 416;
const STEP = 2;
const N = SIZE / STEP + 1;

export class Grass {
  private readonly cover = new Float32Array(N * N * 4);
  private readonly albedo = new Float32Array(N * N * 4);
  private readonly height = new Float32Array(N * N);
  private readonly tex: THREE.DataTexture[];
  private readonly rect = new THREE.Vector3(1e9, 1e9, SIZE);
  private center: THREE.Vector2 | null = null;
  private busy = false;
  readonly layers: GrassLayer[];

  constructor(scene: THREE.Scene, coarse: boolean) {
    const tex = (data: Float32Array, fmt: THREE.PixelFormat) => {
      const t = new THREE.DataTexture(data, N, N, fmt, THREE.FloatType);
      t.minFilter = THREE.LinearFilter;
      t.magFilter = THREE.LinearFilter;
      t.needsUpdate = true;
      return t;
    };
    this.tex = [tex(this.cover, THREE.RGBAFormat), tex(this.albedo, THREE.RGBAFormat), tex(this.height, THREE.RedFormat)];
    this.layers = buildGrassLayers(scene, { cover: this.tex[0], albedo: this.tex[1], height: this.tex[2], rect: this.rect }, 'B', coarse).layers;
    for (const l of this.layers) l.mesh.visible = false;
  }

  update(pool: WorkerPool, job: { seed: number; amp: number }, renderer: THREE.WebGLRenderer, camera: THREE.Camera, aboveGround: number, elapsed: number, sunView: THREE.Vector3, sunCol: THREE.Color): void {
    const low = aboveGround < 120;
    const c = camera.position;
    if (low && !this.busy && (!this.center || Math.max(Math.abs(c.x - this.center.x), Math.abs(c.z - this.center.y)) > SIZE / 4)) {
      this.busy = true;
      const x0 = Math.floor((c.x - SIZE / 2) / STEP) * STEP, z0 = Math.floor((c.z - SIZE / 2) / STEP) * STEP;
      pool.submit({ ...job, mode: 'grass', level: N, cx: x0, cz: z0 }, -0.5, (r) => {
        this.busy = false;
        const g = r.grass!;
        this.cover.set(g.cover);
        this.albedo.set(g.albedo);
        this.height.set(g.heights);
        for (const t of this.tex) t.needsUpdate = true;
        // 格子の点が画素の中心に来るよう、半格子ずつ外へ広げた範囲を渡す
        this.rect.set(x0 - STEP / 2, z0 - STEP / 2, SIZE + STEP);
        this.center = new THREE.Vector2(x0 + SIZE / 2, z0 + SIZE / 2);
      });
    }
    const show = low && this.center !== null && Math.max(Math.abs(c.x - this.center.x), Math.abs(c.z - this.center.y)) < SIZE / 2 - 100;
    for (const l of this.layers) l.mesh.visible = show;
    grassUniforms.uTime.value = elapsed;
    grassUniforms.uSunView.value.copy(sunView);
    grassUniforms.uSunCol.value.copy(sunCol);
    if (show) updateGrassLayers(this.layers, camera, renderer);
  }
}
