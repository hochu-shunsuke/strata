import * as THREE from 'three';
import { K_KEYAKI, K_PINE, K_POPLAR, K_ROUND, K_SUGI, TREE_KINDS, TREE_STRIDE } from '../../gen/trees.ts';
import { type TreeParts, VARIANTS, generateTree } from './generate.ts';
import { type Impostor, bakeImpostor, impostorGeometry, impostorMaterial } from './impostor.ts';
import { barkMaterial, leafMaterial, leafTexture, treeSun } from './materials.ts';
import { SPECIES, type SpeciesSpec } from './species.ts';

/**
 * 木を描く（issue #7）。terra の写実寄りの木（island-maker の render/terraTrees から）。
 * 近く（REAL_R まで）は本物の形（幹と葉の房）、その先は 8 方向 × 3 段から撮った写真の板。
 * 種類ごとに 1 つの InstancedMesh にまとめる（チャンクごとに分けると描く回数が数千になる）。
 * 木の位置は近くのチャンク（gen/trees.ts）が持っていて、カメラが動くかチャンクが増減したら並べ直す。
 */
const REAL_R = 220;
/** 種類ごとの高さ（m、大きさ 1 のとき）。terra の樹種の大きさ。 */
const HEIGHT = [12.5, 15, 18, 13, 18];
const SPECIES_OF = ['round', 'keyaki', 'sugi', 'pine', 'poplar'].map((id) => SPECIES.find((s) => s.id === id)!) as SpeciesSpec[];
void K_ROUND; void K_KEYAKI; void K_SUGI; void K_PINE; void K_POPLAR;

interface Kind {
  bark: THREE.InstancedMesh;
  leaves: THREE.InstancedMesh;
  far: THREE.InstancedMesh;
}

const B = VARIANTS.find((v) => v.id === 'B')!;

export class Forest {
  readonly group = new THREE.Group();
  private readonly kinds: Kind[] = [];
  private lastPos = new THREE.Vector3(1e9, 0, 0);
  private lastVersion = -1;
  count = { real: 0, far: 0 };

  constructor(renderer: THREE.WebGLRenderer) {
    const noCoverage = { uCoverage: { value: null }, uCoverageOn: { value: 0 } };
    for (let k = 0; k < TREE_KINDS.length; k++) {
      const sp = SPECIES_OF[k];
      const parts: TreeParts = generateTree(sp, B);
      parts.leaves.computeBoundingBox();
      parts.bark.computeBoundingBox();
      const top = Math.max(parts.leaves.boundingBox!.max.y, parts.bark.boundingBox!.max.y);
      const s = HEIGHT[k] / top;
      const bark = parts.bark.clone().scale(s, s, s);
      const leaves = parts.leaves.clone().scale(s, s, s);
      const mk = (geo: THREE.BufferGeometry, mat: THREE.Material, cap: number) => {
        const m = new THREE.InstancedMesh(geo, mat, cap);
        m.count = 0;
        m.frustumCulled = false;
        m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        this.group.add(m);
        return m;
      };
      const imp: Impostor = bakeImpostor(renderer, sp, parts);
      const farGeo = impostorGeometry();
      const kind: Kind = {
        bark: mk(bark, barkMaterial(HEIGHT[k]), 4096),
        leaves: mk(leaves, leafMaterial(leafTexture(sp.leaf, B.leafTex), HEIGHT[k]), 4096),
        far: mk(farGeo, impostorMaterial(imp, s, noCoverage), 40000),
      };
      this.kinds.push(kind);
    }
  }

  /** 揺れの時刻と、日に透ける葉の光の向き。 */
  setTime(elapsed: number, sunDir: THREE.Vector3, sunColor: THREE.Color, camera: THREE.Camera): void {
    treeSun.uTime.value = elapsed;
    treeSun.uSunView.value.copy(sunDir).transformDirection(camera.matrixWorldInverse);
    treeSun.uSunCol.value.copy(sunColor);
  }

  /**
   * チャンクが増減したか、カメラが 24m 動いたら並べ直す。far は遠景の段 1 のタイル（写真の板だけ。近くのチャンクがある所は飛ばす）。
   */
  update(cam: THREE.Vector3, version: number, meshes: Iterable<THREE.Mesh>, far?: { meshes: Iterable<THREE.Mesh>; covered: (x: number, z: number) => boolean }): void {
    if (version === this.lastVersion && cam.distanceToSquared(this.lastPos) < 24 * 24) return;
    this.lastVersion = version;
    this.lastPos.copy(cam);
    const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), p = new THREE.Vector3(), sc = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0);
    for (const k of this.kinds) k.bark.count = k.leaves.count = k.far.count = 0;
    let real = 0, farN = 0;
    for (const mesh of meshes) {
      const tr = mesh.userData.trees as Float32Array | undefined;
      if (!tr || !tr.length) continue;
      const ox = mesh.position.x, oz = mesh.position.z;
      for (let i = 0; i < tr.length; i += TREE_STRIDE) {
        const x = ox + tr[i], y = tr[i + 1], z = oz + tr[i + 2];
        const kind = this.kinds[tr[i + 5]];
        p.set(x, y, z);
        q.setFromAxisAngle(up, tr[i + 3]);
        sc.setScalar(tr[i + 4]);
        m4.compose(p, q, sc);
        const dx = x - cam.x, dz = z - cam.z;
        if (dx * dx + dz * dz < REAL_R * REAL_R) {
          if (kind.bark.count >= kind.bark.instanceMatrix.count) continue;
          kind.bark.setMatrixAt(kind.bark.count++, m4);
          kind.leaves.setMatrixAt(kind.leaves.count++, m4);
          real++;
        } else {
          if (kind.far.count >= kind.far.instanceMatrix.count) continue;
          kind.far.setMatrixAt(kind.far.count++, m4);
          farN++;
        }
      }
    }
    if (far)
      for (const mesh of far.meshes) {
        const tr = mesh.userData.trees as Float32Array | undefined;
        if (!tr || !tr.length) continue;
        const ox = mesh.position.x, oz = mesh.position.z;
        for (let i = 0; i < tr.length; i += TREE_STRIDE) {
          const x = ox + tr[i], z = oz + tr[i + 2];
          if (far.covered(x, z)) continue;
          const kind = this.kinds[tr[i + 5]];
          if (kind.far.count >= kind.far.instanceMatrix.count) continue;
          p.set(x, tr[i + 1], z);
          q.setFromAxisAngle(up, tr[i + 3]);
          sc.setScalar(tr[i + 4]);
          m4.compose(p, q, sc);
          kind.far.setMatrixAt(kind.far.count++, m4);
          farN++;
        }
      }
    for (const k of this.kinds) for (const m of [k.bark, k.leaves, k.far]) m.instanceMatrix.needsUpdate = true;
    this.count = { real, far: farN };
  }
}
