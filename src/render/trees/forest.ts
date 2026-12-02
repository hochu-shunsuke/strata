import * as THREE from 'three';
import { K_KEYAKI, K_PINE, K_POPLAR, K_ROUND, K_SUGI, TREE_KINDS, TREE_STRIDE } from '../../gen/trees.ts';
import { type TreeParts, VARIANTS, emptyLeaves, generateCactus, generatePalm, generateTree } from './generate.ts';
import { type Impostor, bakeImpostor, impostorGeometry, impostorMaterial } from './impostor.ts';
import { barkMaterial, leafMaterial, leafTexture, treeLod, treeSun } from './materials.ts';
import { SPECIES, type SpeciesSpec } from './species.ts';

/**
 * 木を描く（issue #7）。terra の写実寄りの木（island-maker の render/terraTrees から）。
 * 近く（REAL_R まで）は本物の形（幹と葉の房）、その先は 8 方向 × 3 段から撮った写真の板。
 * 種類ごとに 1 つの InstancedMesh にまとめる（チャンクごとに分けると描く回数が数千になる）。
 * 木の位置は近くのチャンク（gen/trees.ts）が持っていて、カメラが動くかチャンクが増減したら並べ直す。
 */
/**
 * 本物の木を描く距離（m、高さも入れた 3D の距離）。縮めると歩くたびに入れ替わりが近くでチラついたので（利用者、#39）、
 * 距離はそのまま、木 1 本を軽くする（generate.ts の作り L）。
 */
const REAL_R = 220;
/**
 * 写真の板の 1 種類あたりの上限。近くのチャンク（640m）と遠景の段 1（2.6km）の 1 種類の木は、3 シード 243 か所で測って
 * 最大 約 2.7 万本（密林の round）、タイガの sugi で 約 2 万本（#65）。越えたら遠い木から切れる（update でタイルを近い順に並べる）。
 * 行列 64 バイト × 上限 × 11 種類（4 万で 28MB）を CPU と GPU の両方に持つので、むやみに上げない
 */
const FAR_CAP = 40000;
/** タイルを、中心（原点 ＋ half）がカメラに近い順に。 */
function byDistance(list: THREE.Mesh[], cam: THREE.Vector3, half: number): THREE.Mesh[] {
  const d = (m: THREE.Mesh) => (m.position.x + half - cam.x) ** 2 + (m.position.z + half - cam.z) ** 2;
  return list.map((m) => [d(m), m] as const).sort((a, b) => a[0] - b[0]).map((a) => a[1]);
}
/** 種類ごとの高さ（m、大きさ 1 のとき）。terra の樹種の大きさ。 */
const HEIGHT = [12.5, 15, 18, 13, 18, 9, 15, 10, 2.8, 11, 7];
const SPECIES_OF = TREE_KINDS.map((id) => SPECIES.find((s) => s.id === id)!) as SpeciesSpec[];
void K_ROUND; void K_KEYAKI; void K_SUGI; void K_PINE; void K_POPLAR;

/** 種類ごとの形: [近くの本物の木, 写真を撮る元]。椰子とサボテンは専用の作り、枯れ木は葉を外す（#41）。 */
function shapesOf(sp: SpeciesSpec): [TreeParts, TreeParts] {
  if (sp.id === 'palm') {
    const p = generatePalm(sp);
    return [p, p];
  }
  if (sp.id === 'cactus') {
    const c = generateCactus(sp);
    return [c, c];
  }
  if (sp.id === 'dead') {
    // 枯れ木は小枝が見えるので、近くも細かい作り（B）。葉は外す
    const d = generateTree(sp, B);
    d.leaves = emptyLeaves();
    return [d, d];
  }
  return [generateTree(sp, L), generateTree(sp, B)];
}

interface Kind {
  bark: THREE.InstancedMesh;
  leaves: THREE.InstancedMesh;
  far: THREE.InstancedMesh;
}

/** 近くの本物の木の作り（L: B を軽くしたもの、#39）。写真の板は B から撮る（遠くでは同じに見える）。 */
const B = VARIANTS.find((v) => v.id === 'B')!;
const L = VARIANTS.find((v) => v.id === 'L')!;

export class Forest {
  readonly group = new THREE.Group();
  private readonly kinds: Kind[] = [];
  private lastPos = new THREE.Vector3(1e9, 0, 0);
  private lastVersion = -1;
  count = { real: 0, far: 0 };
  /** 直近の並べ直しにかかった時間（ms、計測用） */
  lastMs = 0;
  rebuilds = 0;

  constructor(renderer: THREE.WebGLRenderer) {
    treeLod.uRealR.value = REAL_R;
    const noCoverage = { uCoverage: { value: null }, uCoverageOn: { value: 0 } };
    for (let k = 0; k < TREE_KINDS.length; k++) {
      const sp = SPECIES_OF[k];
      const [light, parts] = shapesOf(sp);
      parts.leaves.computeBoundingBox();
      parts.bark.computeBoundingBox();
      const top = Math.max(parts.leaves.boundingBox!.max.y, parts.bark.boundingBox!.max.y);
      const s = HEIGHT[k] / top;
      const bark = light.bark.clone().scale(s, s, s);
      const leaves = light.leaves.clone().scale(s, s, s);
      const mk = (geo: THREE.BufferGeometry, mat: THREE.Material, cap: number) => {
        const m = new THREE.InstancedMesh(geo, mat, cap);
        m.count = 0;
        m.frustumCulled = false;
        m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        this.group.add(m);
        return m;
      };
      // 本物の木は影を落とす（#63）。受けるのは幹だけ: 葉は何枚も重なるので、画素ごとに影の地図を引くと森の上で重かった。
      // 写真の板は影の地図の外なので落とさない
      const shade = (m: THREE.InstancedMesh, receive: boolean) => {
        m.castShadow = true;
        m.receiveShadow = receive;
        return m;
      };
      const imp: Impostor = bakeImpostor(renderer, sp, parts);
      const farGeo = impostorGeometry();
      const kind: Kind = {
        bark: shade(mk(bark, barkMaterial(HEIGHT[k]), 4096), true),
        leaves: shade(mk(leaves, leafMaterial(leafTexture(sp.leaf, B.leafTex), HEIGHT[k]), 4096), false),
        far: mk(farGeo, impostorMaterial(imp, s, noCoverage), FAR_CAP),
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

  private farVersion = -1;
  private farAt = -1e9;
  private readonly m4 = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly p = new THREE.Vector3();
  private readonly sc = new THREE.Vector3();
  private readonly up = new THREE.Vector3(0, 1, 0);

  /**
   * 並べ直し（2026-12-01 にスマホで 20〜30fps に落ちたので 2 段に分けた）。
   * - 写真の板: 全部の木を持ち、近く（REAL_R より内）はシェーダーが描かない。カメラが動いても並べ直さず、
   *   タイルが増減したときだけ、最短 1 秒おきに並べ直す（前は毎秒 30 回、遠くの木 3 万本を並べて GPU へ送り直していた）
   * - 本物の木: 近くのチャンクの木のうち REAL_R ＋ 40m 以内（境はシェーダーが距離で切る）。24m 動くかチャンクが増減したら
   * GPU へ送るのは使っている分だけ。
   */
  update(cam: THREE.Vector3, version: number, meshes: Iterable<THREE.Mesh>, far?: { version: number; meshes: Iterable<THREE.Mesh>; covered: (x: number, z: number) => boolean }, now = performance.now()): void {
    const t0 = performance.now();
    let did = false;
    const nearList = [...meshes];
    if (far && (far.version + version * 7919 !== this.farVersion) && now - this.farAt > 1000) {
      this.farVersion = far.version + version * 7919;
      this.farAt = now;
      for (const k of this.kinds) k.far.count = 0;
      let n = 0;
      // 近くのチャンクの木も板として持つ（遠くへ離れたとき、並べ直しを待たずに板で出る）。
      // 上限（FAR_CAP）を越えたら遠い木から切れるよう、タイルはカメラに近い順に並べる（#65）
      for (const mesh of byDistance(nearList, cam, 32)) n += this.fill(mesh, (k) => k.far, () => true);
      for (const mesh of byDistance([...far.meshes], cam, 128)) n += this.fill(mesh, (k) => k.far, (x, z) => !far.covered(x, z));
      for (const k of this.kinds) this.upload(k.far);
      this.count.far = n;
      did = true;
    }
    if (version !== this.lastVersion || cam.distanceToSquared(this.lastPos) > 16 * 16) {
      this.lastVersion = version;
      this.lastPos.copy(cam);
      for (const k of this.kinds) k.bark.count = k.leaves.count = 0;
      const r2 = (REAL_R + 40) * (REAL_R + 40);
      let n = 0;
      for (const mesh of nearList) {
        const ox = mesh.position.x, oz = mesh.position.z;
        // チャンクがまるごと遠ければ飛ばす
        const dx = Math.max(ox - cam.x, 0, cam.x - ox - 64), dz = Math.max(oz - cam.z, 0, cam.z - oz - 64);
        if (dx * dx + dz * dz > r2) continue;
        n += this.fill(mesh, (k) => k.bark, (x, z, y) => (x - cam.x) * (x - cam.x) + (y - cam.y) * (y - cam.y) + (z - cam.z) * (z - cam.z) < r2, (k) => k.leaves);
      }
      for (const k of this.kinds) {
        this.upload(k.bark);
        this.upload(k.leaves);
      }
      this.count.real = n;
      did = true;
    }
    if (did) {
      this.lastMs = performance.now() - t0;
      this.rebuilds++;
    }
  }

  /** タイルの木を、keep を通ったものだけ target（と also）へ足す。 */
  private fill(mesh: THREE.Mesh, target: (k: Kind) => THREE.InstancedMesh, keep: (x: number, z: number, y: number) => boolean, also?: (k: Kind) => THREE.InstancedMesh): number {
    const tr = mesh.userData.trees as Float32Array | undefined;
    if (!tr || !tr.length) return 0;
    const ox = mesh.position.x, oz = mesh.position.z;
    let n = 0;
    for (let i = 0; i < tr.length; i += TREE_STRIDE) {
      const x = ox + tr[i], z = oz + tr[i + 2];
      if (!keep(x, z, tr[i + 1])) continue;
      const kind = this.kinds[tr[i + 5]];
      const m = target(kind);
      if (m.count >= m.instanceMatrix.count) continue;
      this.p.set(x, tr[i + 1], z);
      this.q.setFromAxisAngle(this.up, tr[i + 3]);
      this.sc.setScalar(tr[i + 4]);
      this.m4.compose(this.p, this.q, this.sc);
      m.setMatrixAt(m.count++, this.m4);
      if (also) {
        const m2 = also(kind);
        m2.setMatrixAt(m2.count++, this.m4);
      }
      n++;
    }
    return n;
  }

  /** 使っている分だけ GPU へ送る。 */
  private upload(m: THREE.InstancedMesh): void {
    const a = m.instanceMatrix;
    a.clearUpdateRanges();
    a.addUpdateRange(0, m.count * 16);
    a.needsUpdate = true;
  }
}
