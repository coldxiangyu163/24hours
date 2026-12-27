import { describe, expect, it } from 'vitest';
import { parseBatchTaskLines } from '../src/components/board/BatchTaskChecklist';

describe('pasting a list of tasks', () => {
  it('recognizes Chinese list markers, full-width digits and mixed line endings', () => {
    expect(parseBatchTaskLines('1、修复超时\r\n２．检查滚动\u2028（三） 调整按钮\n四、补回归\n5）上线前检查'))
      .toEqual(['修复超时', '检查滚动', '调整按钮', '补回归', '上线前检查']);
  });

  it('preserves version numbers, decimals, issue references and title punctuation', () => {
    const titles = ['1.2.3 发布', '２．５ 秒', '2026.12.27', '#37 支持 CLI', '（可选）入口', '1、', 'TITLE [x]', '+1 票', '1.ts'];
    expect(parseBatchTaskLines(titles.join('\n'))).toEqual(titles);
  });

  it('removes at most one list marker and one nested Markdown checkbox', () => {
    expect(parseBatchTaskLines('   + [x] Fix login\n2. [ ] Test login\r• Item\n3) Item\n[ ] Review\n- 1. Keep this\n\n* [X] Done'))
      .toEqual(['Fix login', 'Test login', 'Item', 'Item', 'Review', '1. Keep this', 'Done']);
  });
});
