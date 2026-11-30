import type { Terminal } from '@xterm/headless';

export const DEFAULT_CHARSET = 'B';
const DESIGNATORS = '0AB4C5RQKYE6ZH7=';
const DESIGNATOR_ALIASES: Readonly<Record<string, string>> = { '5': 'C', '6': 'E', '7': 'H' };
const DESIGNATION_BANKS = { '(': 0, ')': 1, '*': 2, '+': 3, '-': 1, '.': 2 } as const;
const LOCKING_SHIFTS = { n: 2, o: 3, '|': 3, '}': 2, '~': 1 } as const;
const DESIGNATE = '()*+';
const INVOKE = ['\x0f', '\x0e', '\x1bn', '\x1bo'];

export class TerminalCharsets {
  private readonly designations = [DEFAULT_CHARSET, DEFAULT_CHARSET, DEFAULT_CHARSET, DEFAULT_CHARSET];
  private level = 0;
  active = DEFAULT_CHARSET;

  constructor(parser: Terminal['parser']) {
    for (const [intermediates, level] of Object.entries(DESIGNATION_BANKS)) {
      for (const final of DESIGNATORS) {
        const charset = DESIGNATOR_ALIASES[final] ?? final;
        parser.registerEscHandler({ intermediates, final }, () => {
          this.designations[level] = charset;
          if (this.level === level) this.active = charset;
          return false;
        });
      }
    }
    for (const [final, level] of Object.entries(LOCKING_SHIFTS)) {
      parser.registerEscHandler({ final }, () => {
        this.select(level);
        return false;
      });
    }
    const selectDefault = () => {
      this.designations[0] = DEFAULT_CHARSET;
      this.select(0);
      return false;
    };
    parser.registerEscHandler({ intermediates: '%', final: '@' }, selectDefault);
    parser.registerEscHandler({ intermediates: '%', final: 'G' }, selectDefault);
  }

  get invoked(): string {
    return this.designations[this.level]!;
  }

  select(level: number): void {
    this.level = level;
    this.active = this.invoked;
  }

  resetDesignations(): void {
    this.designations.fill(DEFAULT_CHARSET);
    this.active = DEFAULT_CHARSET;
  }

  reset(): void {
    this.level = 0;
    this.resetDesignations();
  }

  serialize(): string {
    let output = '';
    for (let level = 0; level < this.designations.length; level++) {
      const charset = this.designations[level];
      if (charset !== DEFAULT_CHARSET) output += `\x1b${DESIGNATE[level]}${charset}`;
    }
    return this.level ? output + INVOKE[this.level] : output;
  }
}
