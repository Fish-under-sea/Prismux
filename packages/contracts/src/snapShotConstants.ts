export const SNAP_SHOT_MODIFIERS = ["shift", "meta", "control", "alt"] as const;
export type SnapShotModifierLiteral = (typeof SNAP_SHOT_MODIFIERS)[number];

export const SNAP_SHOT_ACCESSIBLE_TEXT_MAX_CHARS = 32_000;
export const SNAP_SHOT_ACCESSIBILITY_MAX_NODES = 10_000;
export const SNAP_SHOT_ACCESSIBILITY_MAX_SERIALIZED_CHARS = 32_000;
