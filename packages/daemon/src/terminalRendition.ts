const enum Flag {
  Bold = 1 << 0,
  Dim = 1 << 1,
  Italic = 1 << 2,
  Underline = 1 << 3,
  Blink = 1 << 4,
  Inverse = 1 << 5,
  Invisible = 1 << 6,
  Strikethrough = 1 << 7,
  Overline = 1 << 8,
  Extended = 1 << 9,
}

const SET_FLAGS: Readonly<Record<number, number>> = {
  1: Flag.Bold,
  2: Flag.Dim,
  3: Flag.Italic,
  4: Flag.Underline,
  5: Flag.Blink,
  7: Flag.Inverse,
  8: Flag.Invisible,
  9: Flag.Strikethrough,
  53: Flag.Overline,
};
const CLEAR_FLAGS: Readonly<Record<number, number>> = {
  22: Flag.Bold | Flag.Dim,
  23: Flag.Italic,
  25: Flag.Blink,
  27: Flag.Inverse,
  28: Flag.Invisible,
  29: Flag.Strikethrough,
  55: Flag.Overline,
};
const SET_CODES = Object.entries(SET_FLAGS);

// Store the color mode above the 24-bit color value so RGB black and indexed 0 differ from default.
const enum ColorMode {
  Ansi = 1 << 24,
  Indexed = 2 << 24,
  Rgb = 3 << 24,
}
const COLOR_VALUE_MASK = 0xffffff;
const COLOR_MODE_MASK = 3 << 24;

type ColorTarget = 38 | 48 | 58;

export type SavedRendition = Readonly<{
  flags: number;
  foreground: number;
  background: number;
}>;
const DEFAULT_RENDITION: SavedRendition = { flags: 0, foreground: 0, background: 0 };

function appendColor(params: (number | string)[], target: ColorTarget, color: number): void {
  const value = color & COLOR_VALUE_MASK;
  switch (color & COLOR_MODE_MASK) {
    case ColorMode.Ansi: {
      const first = target === 38 ? 30 : 40;
      params.push(value < 8 ? first + value : first + 60 + (value - 8));
      break;
    }
    case ColorMode.Indexed:
      params.push(target, 5, value);
      break;
    case ColorMode.Rgb:
      params.push(target, 2, value >>> 16, (value >>> 8) & 0xff, value & 0xff);
      break;
  }
}

function serializeRendition(
  flags: number,
  foreground: number,
  background: number,
  underlineStyle: number,
  underlineColor: number,
): string | null {
  const underlined = Boolean(flags & Flag.Underline);
  // SGR keeps these in sync from default. Restoring a cursor can separate the flags from the style.
  if (underlined !== Boolean(flags & Flag.Extended) || underlined !== Boolean(underlineStyle)) return null;
  if (!(flags | foreground | background | underlineColor)) return '';

  const params: (number | string)[] = [];
  for (const [code, flag] of SET_CODES) {
    if (flags & flag) params.push(flag === Flag.Underline && underlineStyle > 1 ? `4:${underlineStyle}` : code);
  }
  appendColor(params, 38, foreground);
  appendColor(params, 48, background);
  appendColor(params, 58, underlineColor);
  return `\x1b[${params.join(';')}m`;
}

export function serializeSavedRendition({ flags, foreground, background }: SavedRendition): string | null {
  // A single underline suffices to set both regular flags for a subsequent cursor save.
  return serializeRendition(flags, foreground, background, flags & Flag.Underline ? 1 : 0, 0);
}

function colorChannel(value: number, slot: number): number {
  // Missing colon subparameters are -1 on the public parser API and become zero.
  return value === -1 ? 0 : (value & 0xff) << ((5 - slot) * 8);
}

/** Tracks SGR state and the subset of it that xterm copies on cursor save and restore. */
export class TerminalRendition {
  private flags = 0;
  private foreground = 0;
  private background = 0;
  private underlineStyle = 0;
  private underlineColor = 0;

  apply(params: (number | number[])[]): void {
    if (!params.length) this.reset();
    for (let index = 0; index < params.length;) {
      const code = params[index++];
      if (typeof code !== 'number') continue;

      if (code >= 30 && code <= 37) {
        this.foreground = ColorMode.Ansi | (code - 30);
      } else if (code >= 40 && code <= 47) {
        this.background = ColorMode.Ansi | (code - 40);
      } else if (code >= 90 && code <= 97) {
        this.foreground = ColorMode.Ansi | (code - 90 + 8);
      } else if (code >= 100 && code <= 107) {
        this.background = ColorMode.Ansi | (code - 100 + 8);
      } else {
        switch (code) {
          case 0:
            this.reset();
            break;
          case 4: {
            const subparams = params[index];
            this.setUnderline(Array.isArray(subparams) ? subparams[0] ?? 1 : 1);
            break;
          }
          case 21:
            this.setUnderline(2);
            break;
          case 24:
            this.setUnderline(0);
            break;
          case 39:
            this.foreground = 0;
            break;
          case 49:
            this.background = 0;
            break;
          case 38:
          case 48:
          case 58:
            index = this.applyColor(params, index, code);
            break;
          case 59:
            // xterm 6 masks the underline color reset value (-1) to RGB white.
            this.underlineColor = ColorMode.Rgb | COLOR_VALUE_MASK;
            if (this.underlineStyle) this.flags |= Flag.Extended;
            else this.flags &= ~Flag.Extended;
            break;
          default:
            this.flags |= SET_FLAGS[code] ?? 0;
            this.flags &= ~(CLEAR_FLAGS[code] ?? 0);
        }
      }
    }
  }

  reset(): void {
    this.restore();
    this.underlineStyle = 0;
    this.underlineColor = 0;
  }

  save(): SavedRendition {
    return { flags: this.flags, foreground: this.foreground, background: this.background };
  }

  restore(saved: SavedRendition = DEFAULT_RENDITION): void {
    this.flags = saved.flags;
    this.foreground = saved.foreground;
    this.background = saved.background;
  }

  serialize(): string | null {
    return serializeRendition(this.flags, this.foreground, this.background, this.underlineStyle, this.underlineColor);
  }

  private setUnderline(style: number): void {
    this.underlineStyle = style < 0 || style > 5 ? 1 : style;
    if (this.underlineStyle) this.flags |= Flag.Underline | Flag.Extended;
    else this.flags &= ~(Flag.Underline | Flag.Extended);
  }

  private applyColor(params: (number | number[])[], index: number, target: ColorTarget): number {
    // xterm reads [target, mode, color space, red/index, green, blue]. It skips
    // the color space for semicolon forms and for colon-form indexed colors.
    let slot = 1;
    let mode = 0;
    let value = 0;
    while (index < params.length) {
      const param = params[index++];
      if (Array.isArray(param)) {
        for (const subparam of param) {
          if (slot === 2 && mode === 5) slot++;
          if (slot > 5) break;
          if (slot === 1) mode = subparam;
          if (slot >= 3) value |= colorChannel(subparam, slot);
          slot++;
        }
        break;
      }

      if (slot === 1) mode = param;
      if (slot >= 3) value |= colorChannel(param, slot);
      if (Array.isArray(params[index])) {
        slot++;
        continue;
      }
      if ((mode === 5 && slot >= 2) || (mode === 2 && slot === 5)) break;
      if (slot === 5) {
        // An unknown mode exhausts the slots and xterm advances past one more parameter.
        if (index < params.length) index++;
        break;
      }
      slot += slot === 1 && mode !== 0 ? 2 : 1;
    }

    if (mode === 2) value |= ColorMode.Rgb;
    else if (mode === 5) value = ColorMode.Indexed | (value >>> 16);
    else return index;

    if (target === 38) this.foreground = value;
    else if (target === 48) this.background = value;
    else this.underlineColor = value;
    return index;
  }
}
