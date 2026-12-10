// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { createHtmlPreviewDocument, createMarkdownPreview, getWorkspaceFilePreviewKind } from '../src/utils/workspaceFilePreview';

const embeddedImage = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

function linkByText(root: ParentNode, text: string): HTMLAnchorElement {
  const link = Array.from(root.querySelectorAll('a')).find((element) => element.textContent === text);
  if (!link) throw new Error(`Missing link ${text}`);
  return link;
}

describe('workspace document previews', () => {
  it.each([
    ['README.md', 'markdown'], ['notes.MARKDOWN', 'markdown'], ['a.MdOwN', 'markdown'],
    ['a.mkd', 'markdown'], ['a.MKDN', 'markdown'], ['index.HTML', 'html'], ['a.htm', 'html'],
    ['notes.md.txt', undefined], ['source.ts', undefined],
  ])('selects the preview for %s', (path, kind) => {
    expect(getWorkspaceFilePreviewKind(path!)).toBe(kind);
  });

  it('renders GFM and safe inline HTML with scoped anchors and independently scrollable tables', () => {
    const fragment = createMarkdownPreview([
      '# Project guide', '', '[Go](#next-steps)', '',
      '- [x] Done', '- [ ] Pending', '', '~~old~~ and **new**', '',
      '| Name | Count |', '| :--- | ---: |', '| File | 12 |', '',
      '```ts', 'const value = 1;', '```', '',
      '<details open><summary>More</summary><p align="center"><kbd>Ctrl</kbd><br><sub>1</sub><sup>2</sup><mark>Note</mark></p></details>', '',
      '## Next steps', '', '## Next steps', '', '<a id="my-section">Custom anchor</a>',
      `<img alt="Embedded image" src="${embeddedImage}">`,
    ].join('\n'), 'docs/guide.md');

    expect(fragment.querySelector('h1')?.textContent).toBe('Project guide');
    expect(fragment.querySelector('del')?.textContent).toBe('old');
    expect(fragment.querySelector('strong')?.textContent).toBe('new');
    const tasks = Array.from(fragment.querySelectorAll('input'));
    expect(tasks.map((input) => [input.checked, input.disabled])).toEqual([[true, true], [false, true]]);
    expect(fragment.querySelector('.workspace-markdown-table table th:last-child')?.getAttribute('align')).toBe('right');
    expect(fragment.querySelector('pre code')?.textContent).toBe('const value = 1;\n');
    expect(fragment.querySelector('details')?.open).toBe(true);
    expect(fragment.querySelector('summary')?.textContent).toBe('More');
    expect(fragment.querySelector('p[align="center"] kbd')?.textContent).toBe('Ctrl');
    expect(fragment.querySelector('br')).not.toBeNull();
    expect(fragment.querySelector('sub')?.textContent).toBe('1');
    expect(fragment.querySelector('sup')?.textContent).toBe('2');
    expect(fragment.querySelector('mark')?.textContent).toBe('Note');
    expect(Array.from(fragment.querySelectorAll('h2'), (heading) => heading.getAttribute('data-preview-anchor'))).toEqual(['next-steps', 'next-steps-1']);
    expect(fragment.querySelector('[data-preview-anchor="my-section"]')?.textContent).toBe('Custom anchor');
    expect(fragment.querySelector('[id], [name]')).toBeNull();
    expect(fragment.querySelector('img')?.getAttribute('src')).toBe(embeddedImage);
  });

  it('filters active HTML, unsafe attributes and resource URLs before rendering Markdown', () => {
    const fragment = createMarkdownPreview([
      '<script type="text/plain">script</script>', '<iframe></iframe>', '<object></object>', '<embed>',
      '<form><input type="text"></form>', '<style>p { color: red; }</style>',
      '<p style="color:red" class="fixed" onclick="" data-testid="foreign">Safe text</p>',
      '<a href="javascript:">JS</a> <a href="vbscript:">VB</a> <a href="file:///example.txt">Local</a>',
      '<a href="data:text/plain,example">Data</a> <a href="tel:12345">Telephone</a>',
      '<img alt="Network image" src="https://example.invalid/image.png" srcset="https://example.invalid/other.png">',
      '<img alt="Non-image data" src="data:text/plain,example">',
    ].join('\n\n'), 'README.md');

    expect(fragment.querySelector('script, iframe, object, embed, form, style, input')).toBeNull();
    expect(fragment.querySelector('[style], [onclick], [class], [data-testid], [srcset]')).toBeNull();
    expect(fragment.textContent).toContain('Safe text');
    expect(fragment.querySelector('a[href], a[role="link"], img[src]')).toBeNull();
  });

  it('constrains Markdown navigation to workspace paths, local fragments and explicit external protocols', () => {
    const fragment = createMarkdownPreview([
      '[Sibling](./next.md)', '[Parent](../README%20guide.md)', '[Directory](./examples/)',
      '[Root](../)', '[Fragment](#%E7%AB%A0%E8%8A%82)', '[Same](guide.md#section)',
      '[Chapter](./next.md#%E7%AB%A0%E8%8A%82)', '[Start](./next.md#)',
      '[Outside](../../other.md)', '[Absolute](/other.md)', '[Protocol relative](//example.invalid/)',
      '[Encoded separator](a%2Fb.md)', '[Metadata](../.git/config)',
      '[Web](https://example.invalid/docs)', '[Mail](mailto:docs@example.invalid)',
    ].join('\n\n'), 'docs/guide.md');

    for (const [text, path] of [['Sibling', 'docs/next.md'], ['Parent', 'README guide.md'], ['Directory', 'docs/examples'], ['Root', '']]) {
      const link = linkByText(fragment, text!);
      expect(link.hasAttribute('href')).toBe(false);
      expect(link.getAttribute('data-preview-path')).toBe(path);
      expect(link.tabIndex).toBe(0);
    }
    expect(linkByText(fragment, 'Fragment').getAttribute('data-preview-fragment')).toBe('章节');
    expect(linkByText(fragment, 'Same').getAttribute('data-preview-fragment')).toBe('section');
    expect(linkByText(fragment, 'Same').hasAttribute('data-preview-path')).toBe(false);
    expect(linkByText(fragment, 'Sibling').hasAttribute('data-preview-fragment')).toBe(false);
    for (const [text, anchor] of [['Chapter', '章节'], ['Start', '']]) {
      const link = linkByText(fragment, text!);
      expect(link.getAttribute('data-preview-path')).toBe('docs/next.md');
      expect(link.getAttribute('data-preview-fragment')).toBe(anchor);
      expect(link.hasAttribute('href')).toBe(false);
    }
    for (const text of ['Outside', 'Absolute', 'Protocol relative', 'Encoded separator', 'Metadata']) {
      const link = linkByText(fragment, text);
      expect(link.matches('[href], [role="link"], [data-preview-path]')).toBe(false);
    }
    for (const text of ['Web', 'Mail']) {
      const link = linkByText(fragment, text);
      expect(link.target).toBe('_blank');
      expect(link.rel).toBe('noopener noreferrer');
      expect(link.hasAttribute('data-preview-path')).toBe(false);
    }
  });

  it('retains standalone HTML layout, embedded image and SVG while limiting navigation and resources', () => {
    const html = createHtmlPreviewDocument(`<!doctype html><html lang="en"><head>
      <meta http-equiv="refresh" content="60"><base href="https://example.invalid/">
      <link rel="stylesheet" href="https://example.invalid/style.css">
      <style>body { margin: 2rem; } .card { color: navy; }</style>
      </head><body><div class="card" style="padding:1rem" id="section">Preview</div>
      <a href="#section" target="_top">Jump inside</a><a href="https://example.invalid/">External</a>
      <a href="relative.html">Relative</a><a href="data:text/plain,example">Data link</a>
      <img alt="Embedded" src="${embeddedImage}"><img alt="Remote" src="https://example.invalid/image.png">
      <svg viewBox="0 0 10 10"><rect width="10" height="10" fill="red"/><a href="https://example.invalid/"><text>SVG link</text></a></svg>
      <script type="text/plain">script</script><iframe></iframe><object></object><embed>
      <form><input value="Example"></form><p onmouseover="">Text</p></body></html>`);
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const policy = doc.head.firstElementChild;
    expect(policy?.getAttribute('http-equiv')).toBe('Content-Security-Policy');
    expect(policy?.getAttribute('content')).toBe("default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src 'none'; form-action 'none'; base-uri 'none'");
    expect(doc.head.querySelector('style')?.textContent).toContain('.card { color: navy; }');
    expect(doc.getElementById('section')?.getAttribute('style')).toBe('padding:1rem');
    expect(doc.querySelector('svg rect')?.getAttribute('fill')).toBe('red');
    expect(doc.querySelector('img[alt="Embedded"]')?.getAttribute('src')).toBe(embeddedImage);
    expect(doc.querySelector('img[alt="Remote"]')?.hasAttribute('src')).toBe(false);
    expect(linkByText(doc, 'Jump inside').getAttribute('href')).toBe('about:srcdoc#section');
    expect(Array.from(doc.querySelectorAll('a[href]'), (link) => link.getAttribute('href'))).toEqual(['about:srcdoc#section']);
    expect(doc.querySelector('script, iframe, object, embed, form, base, link, meta[http-equiv="refresh"], [target], [onmouseover]')).toBeNull();
  });

  it('applies the HTML navigation and image rules to SVG XLink attributes', () => {
    const doc = new DOMParser().parseFromString(createHtmlPreviewDocument(`
      <h2 id="section">Section</h2>
      <svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 10 10">
        <a xlink:href="https://example.invalid/docs"><text>SVG external</text></a>
        <a href="other.html" xlink:href="other.html"><text>SVG relative</text></a>
        <a href="#section" xlink:href="#section"><text>SVG section</text></a>
        <image id="remote-image" xlink:href="https://example.invalid/image.png"/>
        <image id="embedded-image" xlink:href="${embeddedImage}"/>
      </svg>`), 'text/html');
    const xlink = 'http://www.w3.org/1999/xlink';
    expect(linkByText(doc, 'SVG external').getAttributeNS(xlink, 'href')).toBeNull();
    expect(linkByText(doc, 'SVG relative').getAttributeNS(xlink, 'href')).toBeNull();
    expect(linkByText(doc, 'SVG relative').hasAttribute('href')).toBe(false);
    expect(linkByText(doc, 'SVG section').getAttributeNS(xlink, 'href')).toBe('about:srcdoc#section');
    expect(linkByText(doc, 'SVG section').getAttribute('href')).toBe('about:srcdoc#section');
    expect(doc.getElementById('remote-image')?.getAttributeNS(xlink, 'href')).toBeNull();
    expect(doc.getElementById('embedded-image')?.getAttributeNS(xlink, 'href')).toBe(embeddedImage);
  });
});
