import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

const accentBackground = /\bbg-\[var\(--accent(?:-fg)?\)\]/;
const surfaceForeground = /\btext-\[var\(--bg-[\w-]+\)\]/;

it('keeps background tokens out of accent-filled renderer action labels', () => {
  const src = join(import.meta.dirname, '../src');
  const violations: string[] = [];
  for (const entry of readdirSync(src, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.[jt]sx?$/.test(entry.name)) continue;
    const path = join(entry.parentPath, entry.name);
    const text = readFileSync(path, 'utf8');
    if (!accentBackground.test(text) || !surfaceForeground.test(text)) continue;

    const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    function check(node: ts.Node): void {
      const classes = ts.isStringLiteralLike(node) ? node.text : ts.isTemplateExpression(node)
        ? [node.head.text, ...node.templateSpans.map(({ literal }) => literal.text)].join(' ')
        : '';
      if (accentBackground.test(classes) && surfaceForeground.test(classes)) {
        const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
        violations.push(`${relative(src, path)}:${line + 1}`);
      }
      ts.forEachChild(node, check);
    }
    check(file);
  }
  expect(violations).toEqual([]);
});
