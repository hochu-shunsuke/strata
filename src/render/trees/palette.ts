/** 木の色（island-maker の world/palette.ts の trees から、sRGB）。 */
export const PALETTE = {
  trees: {
    // strata: island-maker より暗く落ち着かせた（空と光を同じにしたら、葉が黄緑の作り物に見えた）
    round: { leafDark: 0x2c4c22, leafLight: 0x67873f, bark: 0x4a3d32 },
    keyaki: { leafDark: 0x33532a, leafLight: 0x74904a, bark: 0x655648 },
    pine: { leafDark: 0x2c4a31, leafLight: 0x5c7e4c, bark: 0x3f3229 },
    sugi: { leafDark: 0x27432c, leafLight: 0x527444, bark: 0x58402f },
    poplar: { leafDark: 0x365a29, leafLight: 0x7b9a52, bark: 0x6f6456 },
    // 地方の木（#41）
    acacia: { leafDark: 0x3e5426, leafLight: 0x7f8f45, bark: 0x5a4636 },
    birch: { leafDark: 0x48662c, leafLight: 0x93ad58, bark: 0xd6d1c6 },
    dead: { leafDark: 0x5a5040, leafLight: 0x6a604c, bark: 0x7a6c5a },
    shrub: { leafDark: 0x34502a, leafLight: 0x6e8a46, bark: 0x4a3d32 },
    palm: { leafDark: 0x355c2c, leafLight: 0x58803e, bark: 0x7a6548 },
    cactus: { leafDark: 0x3c5a34, leafLight: 0x5d7a48, bark: 0x7a9a5c },
  },
} as const;
