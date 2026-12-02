/**
 * 凹みの明暗（#74）を表示で掛ける所。値は生成で、世界共通の 16m の格子の曲がりから決まる（gen/concavity.ts）。
 * 頂点の値（明暗の素 −1..+1。強さ 4 で飽和させたもの）を曲がりに戻し、uAo 倍してから同じ形で飽和させ直す。
 * 凹みは 3 割まで暗く、出っ張りは 15% まで明るく（island-maker の islandSurface.ts と同じ）。
 * 地面（render/groundMaterial.ts）と草（render/grass/grassLayers.ts）が同じものを使う。
 */
export const concavityUniforms = {
  /** 強さの倍率（URL の ?ao=。0 で消す、1 が既定、2 で曲がりを 2 倍に見る） */
  uAo: { value: 1 },
};

export const CONCAVITY_GLSL = /* glsl */ `
  uniform float uAo;
  // 明暗の素 k0（−1..1）→ 地面の色に掛ける明るさ
  float concavityShade(float k0) {
    k0 = clamp(k0, -0.99, 0.99);
    float g = k0 / (1.0 - abs(k0)) * uAo;
    float k = g / (1.0 + abs(g));
    return 1.0 + k * (k < 0.0 ? 0.3 : 0.15);
  }
`;
