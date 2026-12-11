// 界面字号是离散的几档。界面按 13px 设计（照 Tern：sheets drawn for a 13px font），
// 选别的档位时整体按 档位 ÷ 13 缩放，所以 13 号正文在每一档都落在整数像素上。
export const UI_DESIGN_FONT_SIZE = 13;
export const UI_FONT_SIZES = [12, 13, 14, 16, 18] as const;
export type UiFontSize = (typeof UI_FONT_SIZES)[number];
export const DEFAULT_UI_FONT_SIZE: UiFontSize = UI_DESIGN_FONT_SIZE;

/** 取离给定值最近的一档；相等距离时取小的一档，非数值回到默认档。 */
export function nearestUiFontSize(size: number): UiFontSize {
  if (!Number.isFinite(size)) return DEFAULT_UI_FONT_SIZE;
  let best: UiFontSize = UI_FONT_SIZES[0];
  for (const candidate of UI_FONT_SIZES) {
    if (Math.abs(candidate - size) < Math.abs(best - size)) best = candidate;
  }
  return best;
}

/** 从当前档位向大（delta > 0）或向小（delta < 0）走一档，到两端停住。 */
export function stepUiFontSize(size: number, delta: number): UiFontSize {
  const index = UI_FONT_SIZES.indexOf(nearestUiFontSize(size));
  const next = Math.max(0, Math.min(UI_FONT_SIZES.length - 1, index + Math.sign(delta)));
  return UI_FONT_SIZES[next];
}

/** 旧版界面字号（11–18，按 字号 ÷ 12 缩放）换算到缩放比例最接近的一档。 */
export function migrateLegacyUiFontSize(legacy: number): UiFontSize {
  return nearestUiFontSize((legacy / 12) * UI_DESIGN_FONT_SIZE);
}
