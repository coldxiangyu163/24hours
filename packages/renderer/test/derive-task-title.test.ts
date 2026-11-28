import { describe, expect, it } from 'vitest';
import { deriveTaskTitle } from '../src/components/board/NewTaskModal';

describe('deriveTaskTitle', () => {
  it('trims an explicit title without shortening it or changing its internal spaces', () => {
    const title = '修复  login '.repeat(10).trim();
    expect(deriveTaskTitle(`  ${title}  `, 'A different first line')).toBe(title);
  });

  it.each([
    ['single line', '  修复登录  ', '修复登录'],
    ['multiple lines', '  First line  \nSecond line', 'First line'],
    ['leading blank lines', '\r\n \t\r\n  First nonblank  \r\nNext', 'First nonblank'],
    ['only whitespace', ' \n\t\r\n ', ''],
  ])('uses the first nonblank line for a body with %s', (_case, body, expected) => {
    expect(deriveTaskTitle('  ', body)).toBe(expected);
  });

  it('counts Unicode code points and appends an ellipsis only beyond the limit', () => {
    const sixty = '中a'.repeat(29) + '文🚲';
    expect(deriveTaskTitle('', sixty)).toBe(sixty);
    expect(deriveTaskTitle('', `${sixty}extra\nNext line`)).toBe(`${sixty}…`);
  });

  it('honors a custom limit without splitting a supplementary character', () => {
    expect(deriveTaskTitle('', '\n  调🚲试  ', 2)).toBe('调🚲…');
  });
});
