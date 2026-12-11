// @vitest-environment jsdom
import { act, createElement, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  WorkspaceFileContentResponse,
  WorkspaceFileEntry,
  WorkspaceFileSearchResponse,
  WorkspaceFilesResponse,
} from '@24hours/shared';
import { ApiClientError, apiClient } from '../src/api/client';
import { WorkspaceFilesPanel } from '../src/components/panes/WorkspaceFilesPanel';
import { useAppStore } from '../src/store/appStore';

const panel = { workspaceId: 'work', paneId: 'dev', paneName: 'Dev', contextPath: '/tmp/sample-repo' };
const scope = { workspaceId: panel.workspaceId, paneId: panel.paneId, rootPath: panel.contextPath };
const timestamp = '2026-01-01T00:00:00.000Z';
const entryId = 'workspace-files-entry';
const crumbId = 'workspace-file-breadcrumb';

function entry(path: string, kind: WorkspaceFileEntry['kind'] = 'file'): WorkspaceFileEntry {
  return { path, name: path.slice(path.lastIndexOf('/') + 1), kind };
}

function listing(path: string, entries: WorkspaceFileEntry[], overrides?: Partial<WorkspaceFilesResponse>): WorkspaceFilesResponse {
  return { ...scope, path, entries, truncated: false, generatedAt: timestamp, ...overrides };
}

function preview(path: string, content: string | null, overrides?: Partial<WorkspaceFileContentResponse>): WorkspaceFileContentResponse {
  return {
    ...scope,
    path,
    name: path.slice(path.lastIndexOf('/') + 1),
    content,
    isBinary: content === null,
    sizeBytes: Buffer.byteLength(content ?? ''),
    modifiedAt: timestamp,
    truncated: false,
    generatedAt: timestamp,
    ...overrides,
  };
}


describe('WorkspaceFilesPanel', () => {
  let host: HTMLDivElement;
  let root: Root;
  const originalLocale = useAppStore.getState().locale;
  const list = vi.fn<typeof apiClient.listWorkspaceFiles>();
  const read = vi.fn<typeof apiClient.readWorkspaceFileContent>();

  function query<T extends HTMLElement = HTMLElement>(id: string, path?: string) {
    const pathSelector = path === undefined ? '' : `[data-path="${path}"]`;
    return host.querySelector<T>(`[data-testid="${id}"]${pathSelector}`);
  }

  function get<T extends HTMLElement = HTMLElement>(id: string, path?: string) {
    const element = query<T>(id, path);
    if (!element) throw new Error(`Missing ${id}${path === undefined ? '' : ` for ${path}`}`);
    return element;
  }

  async function render(props: ComponentProps<typeof WorkspaceFilesPanel> = panel) {
    await act(async () => root.render(createElement(WorkspaceFilesPanel, props)));
  }

  async function click(id: string, path?: string) {
    await act(async () => get(id, path).click());
  }

  /** 预览 / 源码是一组 SegmentedControl，选项按 data-value 取 */
  function viewMode(value: 'preview' | 'source') {
    const option = get('workspace-file-view-mode').querySelector<HTMLButtonElement>(`[role="radio"][data-value="${value}"]`);
    if (!option) throw new Error(`Missing view mode ${value}`);
    return option;
  }

  async function clickViewMode(value: 'preview' | 'source') {
    await act(async () => viewMode(value).click());
  }

  async function filter(value: string) {
    const input = get<HTMLInputElement>('workspace-files-filter');
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.spyOn(apiClient, 'listWorkspaceFiles').mockImplementation(list.mockReset());
    vi.spyOn(apiClient, 'readWorkspaceFileContent').mockImplementation(read.mockReset());
    useAppStore.setState({ locale: 'en' });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    useAppStore.setState({ locale: originalLocale });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('loads one folder at a time and filters cached names while keeping folders navigable', async () => {
    list.mockResolvedValueOnce(listing('', [entry('src', 'directory'), { ...entry('README.md'), sizeBytes: 1536 }]))
      .mockResolvedValueOnce(listing('src', [entry('src/nested', 'directory'), entry('src/hello.ts')]))
      .mockResolvedValueOnce(listing('src/nested', [entry('src/nested/later.ts')]));
    await render();
    expect(get('workspace-files-context').textContent).toBe('sample-repoDev');
    expect(query('changes-close-btn')).toBeNull();
    const filterInput = get<HTMLInputElement>('workspace-files-filter');
    const hintId = filterInput.getAttribute('aria-describedby')!;
    expect(document.getElementById(hintId)?.classList.contains('sr-only')).toBe(true);
    // 箭头与缩进由 TreeItem 统一，按角色、层级和展开状态断言
    expect(get(entryId, 'src').getAttribute('role')).toBe('treeitem');
    expect(get(entryId, 'src').getAttribute('aria-level')).toBe('1');
    expect(get(entryId, 'src').closest('[role="tree"]')).not.toBeNull();
    expect(get(entryId, 'README.md').querySelector('[data-testid="workspace-file-entry-size"]')?.textContent).toBe('1.5 KB');
    expect(list).toHaveBeenCalledExactlyOnceWith('work', {
      path: '', paneId: 'dev', maxEntries: 250, signal: expect.any(AbortSignal),
    });

    await filter('HELLO');
    expect(query(entryId, 'README.md')).toBeNull();
    expect(get(entryId, 'src').getAttribute('aria-expanded')).toBe('false');
    expect(get('workspace-files-tree').textContent).toContain('No matching names in loaded folders');
    expect(list).toHaveBeenCalledTimes(1);

    await click(entryId, 'src');
    expect(get(entryId, 'src').getAttribute('aria-expanded')).toBe('true');
    expect(get(entryId, 'src/nested').getAttribute('aria-level')).toBe('2');
    expect(get(entryId, 'src/hello.ts').textContent).toBe('hello.ts');
    expect(get(entryId, 'src/nested').getAttribute('aria-expanded')).toBe('false');
    expect(list.mock.calls.map(([, query]) => query?.path)).toEqual(['', 'src']);

    await click(entryId, 'src');
    expect(query(entryId, 'src/hello.ts')).toBeNull();
    await filter('hello.ts');
    expect(get(entryId, 'src').getAttribute('aria-expanded')).toBe('true');
    expect(get(entryId, 'src/hello.ts').textContent).toBe('hello.ts');
    expect(list).toHaveBeenCalledTimes(2);

    await filter('');
    expect(get(entryId, 'src').getAttribute('aria-expanded')).toBe('false');
    await click(entryId, 'src');
    await click(entryId, 'src/nested');
    expect(get(entryId, 'src/nested/later.ts').textContent).toBe('later.ts');
    expect(list.mock.calls.map(([, query]) => query?.path)).toEqual(['', 'src', 'src/nested']);
  });

  it('moves through the tree with arrow keys and keeps a single Tab stop', async () => {
    list.mockResolvedValueOnce(listing('', [entry('src', 'directory'), entry('README.md')]))
      .mockResolvedValueOnce(listing('src', [entry('src/hello.ts')]));
    await render();
    const press = async (key: string) => {
      await act(async () => {
        document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      });
    };
    const tabStops = () =>
      [...host.querySelectorAll('[role="treeitem"][tabindex="0"]')].map((item) => item.getAttribute('data-path'));
    expect(tabStops()).toEqual(['src']);

    await act(async () => get(entryId, 'src').focus());
    await press('ArrowRight');
    expect(get(entryId, 'src').getAttribute('aria-expanded')).toBe('true');
    await press('ArrowRight');
    expect(document.activeElement).toBe(get(entryId, 'src/hello.ts'));
    expect(tabStops()).toEqual(['src/hello.ts']);
    await press('ArrowDown');
    expect(document.activeElement).toBe(get(entryId, 'README.md'));
    await press('Home');
    expect(document.activeElement).toBe(get(entryId, 'src'));
    await press('End');
    expect(document.activeElement).toBe(get(entryId, 'README.md'));
    await press('ArrowUp');
    expect(document.activeElement).toBe(get(entryId, 'src/hello.ts'));
    await press('ArrowLeft');
    expect(document.activeElement).toBe(get(entryId, 'src'));
    await press('ArrowLeft');
    expect(get(entryId, 'src').getAttribute('aria-expanded')).toBe('false');
    expect(query(entryId, 'src/hello.ts')).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it('lists colliding display names as unavailable while opening only the exact queryable name', async () => {
    const name = 'caf�.txt';
    const consoleError = vi.spyOn(console, 'error');
    list.mockResolvedValueOnce(listing('', [
      { name, nameBytes: '636166e92e747874', kind: 'file' },
      { name, nameBytes: '636166ff2e747874', kind: 'file' },
      entry(name),
    ]));
    read.mockResolvedValueOnce(preview(name, 'valid UTF-8 name'));
    await render();
    await filter('caf');

    const unavailable = [...host.querySelectorAll<HTMLElement>('[data-testid="workspace-files-unavailable-entry"]')];
    expect(unavailable.map((row) => row.textContent)).toEqual([`${name}Cannot open`, `${name}Cannot open`]);
    expect(unavailable[0]?.title).toContain('636166e92e747874');
    expect(unavailable[1]?.title).toContain('636166ff2e747874');
    for (const row of unavailable) {
      expect(row.matches('[data-path],button,[tabindex]')).toBe(false);
      expect(row.querySelector('button,a,[tabindex]')).toBeNull();
      await act(async () => row.click());
    }
    expect(read).not.toHaveBeenCalled();
    await click(entryId, name);
    expect(read).toHaveBeenCalledExactlyOnceWith('work', {
      path: name, paneId: 'dev', maxBytes: 131_072, signal: expect.any(AbortSignal),
    });
    expect(get('workspace-file-code-text').textContent).toBe('valid UTF-8 name');
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('shows the capped listing and communicates when entries were omitted', async () => {
    const entries = Array.from({ length: 250 }, (_, index) => entry(`file-${index}.txt`));
    list.mockResolvedValueOnce(listing('', entries, { truncated: true }));
    await render();
    expect(get('workspace-files-tree').querySelectorAll(`[data-testid="${entryId}"]`)).toHaveLength(250);
    expect(get('workspace-files-truncated', '').textContent).toContain('Showing 250 entries');
    expect(list.mock.calls[0]?.[1]?.maxEntries).toBe(250);
  });

  it('shows text and line numbers, copies the exact preview and path, and returns through the selected row or breadcrumb', async () => {
    const path = 'src/nested/hello-中文.ts';
    const content = '<em>literal markup</em>\r\nconst hello = "中文";\n';
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    list.mockResolvedValueOnce(listing('', [entry('src', 'directory'), entry('other', 'directory')]))
      .mockResolvedValueOnce(listing('src', [entry('src/nested', 'directory')]))
      .mockResolvedValueOnce(listing('src/nested', [entry(path)]));
    read.mockResolvedValue(preview(path, content));

    try {
      await render();
      await click(entryId, 'src');
      await click(entryId, 'src/nested');
      await click(entryId, path);
      expect(read).toHaveBeenCalledExactlyOnceWith('work', {
        path, paneId: 'dev', maxBytes: 131_072, signal: expect.any(AbortSignal),
      });
      expect(document.activeElement).toBe(get('workspace-file-back'));
      const currentName = get('workspace-file-current-name');
      expect(currentName.textContent).toBe('hello-中文.ts');
      expect(currentName.getAttribute('aria-current')).toBe('page');
      expect(currentName.title).toBe(path);
      expect(get('workspace-file-viewer').querySelector('em')).toBeNull();
      expect(get('workspace-file-code-text').textContent).toBe(content);
      expect(query('workspace-file-view-mode')).toBeNull();
      expect(get('workspace-file-line-numbers').textContent).toBe('1\n2');
      expect(get('workspace-file-metadata').textContent).toContain('2 lines shown');
      expect(get('workspace-file-metadata').textContent).toContain(`${Buffer.byteLength(content)} B`);
      expect(get('workspace-file-code').getAttribute('data-wrap')).toBe('false');
      await click('workspace-file-wrap');
      expect(get('workspace-file-wrap').getAttribute('aria-pressed')).toBe('true');
      expect(get('workspace-file-code').getAttribute('data-wrap')).toBe('true');
      expect(get('workspace-file-code').querySelector('[data-line-number="2"]')).not.toBeNull();

      await click('workspace-file-copy-path');
      await click('workspace-file-copy-content');
      expect(writeText.mock.calls).toEqual([[path], [content]]);
      expect(get('workspace-file-copy-path').getAttribute('data-copied')).toBe('true');
      expect(get('workspace-file-copy-content').getAttribute('data-copied')).toBe('true');

      await click('workspace-file-back');
      expect(query('workspace-file-viewer')).toBeNull();
      expect(get(entryId, path).getAttribute('aria-selected')).toBe('true');
      expect(document.activeElement).toBe(get(entryId, path));
      expect(get(entryId, 'src/nested').getAttribute('aria-expanded')).toBe('true');
      expect(get(entryId, 'other').getAttribute('aria-expanded')).toBe('false');
      await click(entryId, path);
      await click(crumbId, 'src/nested');
      expect(get(entryId, 'src/nested').getAttribute('aria-selected')).toBe('true');
      expect(document.activeElement).toBe(get(entryId, 'src/nested'));
      await click(entryId, path);
      expect(get(crumbId, '').textContent).toBe('sample-repo');
      await click(crumbId, '');
      expect(get(entryId, path).getAttribute('aria-selected')).toBe('false');
      expect(document.activeElement).toBe(get('workspace-files-filter'));
      expect(list).toHaveBeenCalledTimes(3);
    } finally {
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('defaults to the rendered view, keeps source mode on refresh and resets the mode for another file', async () => {
    const path = 'README.MD';
    const markup = '# Original\n\n**Text**';
    const fresh = '# Refreshed\n\n**New text**';
    const html = '<html><body><h1>Other page</h1></body></html>';
    const writeText = vi.fn().mockResolvedValue(undefined);
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    list.mockResolvedValue(listing('', [entry(path), entry('page.HtM')]));
    read.mockResolvedValueOnce(preview(path, markup))
      .mockResolvedValueOnce(preview(path, fresh))
      .mockResolvedValueOnce(preview('page.HtM', html));
    try {
      await render();
      await click(entryId, path);
      expect(viewMode('preview').getAttribute('aria-checked')).toBe('true');
      expect(get('workspace-file-markdown-preview').querySelector('h1')?.textContent).toBe('Original');
      expect(query('workspace-file-wrap')).toBeNull();
      expect(get('workspace-file-metadata').textContent).toContain('3 lines shown');
      await click('workspace-file-copy-path');
      await click('workspace-file-copy-content');
      expect(writeText.mock.calls).toEqual([[path], [markup]]);

      await clickViewMode('source');
      expect(get('workspace-file-code-text').textContent).toBe(markup);
      expect(viewMode('source').getAttribute('aria-checked')).toBe('true');
      await click('workspace-file-wrap');
      await click('workspace-file-refresh');
      expect(get('workspace-file-code').querySelector('[data-line-number="1"] + code')?.textContent).toBe('# Refreshed');
      expect(get('workspace-file-code').querySelector('[data-line-number="3"] + code')?.textContent).toBe('**New text**');
      expect(viewMode('source').getAttribute('aria-checked')).toBe('true');
      expect(get('workspace-file-code').getAttribute('data-wrap')).toBe('true');
      await clickViewMode('preview');
      expect(get('workspace-file-markdown-preview').querySelector('h1')?.textContent).toBe('Refreshed');
      expect(query('workspace-file-wrap')).toBeNull();

      await clickViewMode('source');
      await render({ ...panel, initialFileOpen: { path: 'page.HtM', seq: 1 } });
      expect(viewMode('preview').getAttribute('aria-checked')).toBe('true');
      const frame = get<HTMLIFrameElement>('workspace-file-html-preview');
      expect(frame.getAttribute('sandbox')).toBe('');
      expect(frame.getAttribute('srcdoc')).toContain('Other page');
      expect(frame.classList.contains('bg-white')).toBe(true);
      expect(query('workspace-file-code')).toBeNull();
      expect(query('workspace-file-wrap')).toBeNull();
      await act(async () => useAppStore.setState({ locale: 'zh-CN' }));
      expect(viewMode('preview').textContent).toBe('预览');
      expect(viewMode('source').textContent).toBe('源码');
      expect(frame.title).toBe('HTML 预览');
      await clickViewMode('source');
      expect(get('workspace-file-code-text').textContent).toBe(html);
    } finally {
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('handles fragment and relative file/folder links inside the same workspace and ignores out-of-root links', async () => {
    const path = 'docs/start.md';
    const sibling = 'README guide.md';
    list.mockImplementation(async (_workspace, { path: directory = '' }) => {
      if (directory === 'docs') return listing(directory, [entry(path), entry('docs/examples', 'directory')]);
      if (directory === 'docs/examples') return listing(directory, [entry('docs/examples/example.txt')]);
      return listing('', [entry('docs', 'directory'), entry(sibling)]);
    });
    read.mockImplementation(async (_workspace, { path: target }) => {
      if (target === path) return preview(path, '[Jump](#section)\n\n[Guide](../README%20guide.md)\n\n[Outside](../../outside.md)\n\n## Section');
      if (target === sibling) return preview(sibling, '# Guide\n\n[Examples](docs/examples/)');
      throw new ApiClientError(400, 'PATH_IS_DIRECTORY', 'The path is a directory.');
    });
    await render();
    await click(entryId, 'docs');
    await click(entryId, path);
    const scroller = get('workspace-file-markdown-preview');
    const scrollTo = vi.fn();
    scroller.scrollTo = scrollTo;
    const heading = scroller.querySelector('h2')!;
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 20, 300, 100));
    vi.spyOn(heading, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 280, 100, 20));
    const findLink = (text: string) => Array.from(get('workspace-file-markdown-preview').querySelectorAll('a')).find((link) => link.textContent === text)!;
    await act(async () => findLink('Jump').click());
    expect(scrollTo).toHaveBeenCalledWith({ top: 260, behavior: 'smooth' });
    await act(async () => findLink('Outside').click());
    expect(read).toHaveBeenCalledTimes(1);

    await act(async () => findLink('Guide').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    expect(read.mock.calls.map(([, request]) => request.path)).toEqual([path, sibling]);
    expect(get('workspace-file-markdown-preview').querySelector('h1')?.textContent).toBe('Guide');
    await act(async () => findLink('Examples').click());
    expect(read.mock.calls.map(([, request]) => request.path)).toEqual([path, sibling, 'docs/examples']);
    expect(query('workspace-file-viewer')).toBeNull();
    expect(get(entryId, 'docs/examples').getAttribute('aria-expanded')).toBe('true');
    expect(get(entryId, 'docs/examples/example.txt').textContent).toBe('example.txt');
  });

  it.each([true, false])('consumes a cross-file Markdown anchor after loading (anchor present: %s)', async (hasAnchor) => {
    const source = 'README.md';
    const target = 'docs/architecture-notes.md';
    const anchor = 'remote-hosted-web-ui-opt-in';
    const content = '# Architecture\n\n## Remote hosted Web UI (opt-in)';
    const pending = Promise.withResolvers<WorkspaceFileContentResponse>();
    list.mockImplementation(async (_workspace, { path: directory = '' }) => directory === 'docs'
      ? listing(directory, [entry(target)])
      : listing('', [entry(source), entry('docs', 'directory')]));
    read.mockResolvedValueOnce(preview(source, `[Chapter](${target}#${anchor})\n\n${content}`))
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue(preview(target, content));
    const scrollTo = vi.fn();
    const scrollToDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo');
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: scrollTo });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return new DOMRect(0, this.getAttribute('data-preview-anchor') === anchor ? 280 : 20, 300, 100);
    });
    try {
      await render();
      await click(entryId, source);
      const link = get('workspace-file-markdown-preview').querySelector('a')!;
      await act(async () => link.click());
      expect(read.mock.calls.map(([, request]) => request.path)).toEqual([source, target]);
      expect(query('workspace-file-markdown-preview')).toBeNull();
      expect(scrollTo).not.toHaveBeenCalled();

      await act(async () => pending.resolve(preview(target, hasAnchor ? content : '# Architecture')));
      const scroller = get('workspace-file-markdown-preview');
      expect(scroller.querySelector('h1')?.textContent).toBe('Architecture');
      const expectedScrolls = hasAnchor ? 1 : 0;
      expect(scrollTo).toHaveBeenCalledTimes(expectedScrolls);
      if (hasAnchor) {
        expect(scrollTo).toHaveBeenCalledWith({ top: 260, behavior: 'smooth' });
        expect(scrollTo.mock.contexts[0]).toBe(scroller);
      }

      await click('workspace-file-refresh');
      expect(get('workspace-file-markdown-preview').querySelector('h2')?.textContent).toBe('Remote hosted Web UI (opt-in)');
      expect(scrollTo).toHaveBeenCalledTimes(expectedScrolls);
      await clickViewMode('source');
      await clickViewMode('preview');
      expect(scrollTo).toHaveBeenCalledTimes(expectedScrolls);
      await click('workspace-file-back');
      await click(entryId, target);
      expect(scrollTo).toHaveBeenCalledTimes(expectedScrolls);
    } finally {
      if (scrollToDescriptor) Object.defineProperty(HTMLElement.prototype, 'scrollTo', scrollToDescriptor);
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo');
    }
  });

  it.each([
    { path: 'large.md', first: '# First\n\n', rest: '## Last\n', testId: 'workspace-file-markdown-preview' },
    { path: 'large.html', first: '<h1>First</h1>', rest: '<h2>Last</h2>', testId: 'workspace-file-html-preview' },
  ])('keeps metadata, continuation and current mode for $path', async ({ path, first, rest, testId }) => {
    const sizeBytes = Buffer.byteLength(first + rest);
    const firstBytes = Buffer.byteLength(first);
    list.mockResolvedValue(listing('', [entry(path)]));
    read.mockResolvedValueOnce(preview(path, first, { truncated: true, sizeBytes, nextOffsetBytes: firstBytes }))
      .mockResolvedValueOnce(preview(path, rest, { sizeBytes, offsetBytes: firstBytes, nextOffsetBytes: sizeBytes }))
      .mockResolvedValueOnce(preview(path, first + rest));
    await render();
    await click(entryId, path);
    expect(get('workspace-file-truncated')).not.toBeNull();
    expect(get('workspace-file-copy-content')).not.toBeNull();
    const renderedContent = () => path.endsWith('.html') ? get<HTMLIFrameElement>(testId).srcdoc : get(testId).textContent;
    expect(renderedContent()).toContain('First');
    await click('workspace-file-load-more');
    expect(read.mock.calls[1]?.[1]?.offsetBytes).toBe(firstBytes);
    expect(query('workspace-file-truncated')).toBeNull();
    expect(renderedContent()).toContain('Last');
    expect(viewMode('preview').getAttribute('aria-checked')).toBe('true');
    await click('workspace-file-refresh');
    expect(renderedContent()).toContain('Last');
    expect(viewMode('preview').getAttribute('aria-checked')).toBe('true');
    await clickViewMode('source');
    expect(get('workspace-file-code-text').textContent).toBe(first + rest);
  });

  it('keeps every delivered line scrollable with bounded DOM in either wrapping mode', async () => {
    let intersections: IntersectionObserverCallback | undefined;
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: IntersectionObserverCallback) { intersections = callback; }
      observe() {}
      disconnect() {}
    });
    const path = 'lines.txt';
    const content = `${'\n'.repeat(20_000)}last line\n`;
    list.mockResolvedValueOnce(listing('', [entry(path)]));
    read.mockResolvedValueOnce(preview(path, content));
    await render();
    await click(entryId, path);
    expect(get('workspace-file-code').querySelectorAll('*').length).toBeLessThan(10);
    expect(get('workspace-file-line-numbers').textContent?.endsWith('\n20001')).toBe(true);
    await click('workspace-file-wrap');
    const code = get('workspace-file-code');
    const chunks = Array.from(code.querySelectorAll('[data-workspace-file-chunk]'));
    const last = chunks.at(-1)!;
    expect(last.textContent).toContain('last line');
    expect(code.querySelectorAll('*').length).toBeLessThan(1_000);

    await act(async () => intersections!([
      { target: chunks[0]!, isIntersecting: false } as IntersectionObserverEntry,
      { target: last, isIntersecting: true } as IntersectionObserverEntry,
    ], {} as IntersectionObserver));
    expect(last.querySelector('[data-line-number="20001"]')?.textContent).toBe('20001');
    expect(chunks[0]!.querySelector('[data-line-number]')).toBeNull();
  });

  it('distinguishes binary, truncated, and empty files', async () => {
    list.mockResolvedValueOnce(listing('', [entry('icon.bin'), entry('large.txt'), entry('empty.txt')]));
    read.mockResolvedValueOnce(preview('icon.bin', null, { sizeBytes: 93 }))
      .mockResolvedValueOnce(preview('large.txt', 'prefix', { sizeBytes: 160_000, truncated: true }))
      .mockResolvedValueOnce(preview('empty.txt', ''));
    await render();
    await click(entryId, 'icon.bin');
    expect(get('workspace-file-binary').textContent).toContain('binary file');
    expect(get('workspace-file-metadata').textContent).toBe('93 B');
    expect(query('workspace-file-copy-content')).toBeNull();
    expect(query('workspace-file-code')).toBeNull();

    await click('workspace-file-back');
    await click(entryId, 'large.txt');
    expect(get('workspace-file-truncated').textContent).toContain('131,072 B');
    expect(get('workspace-file-metadata').textContent).toContain('160,000 B');
    expect(get('workspace-file-metadata').textContent).toContain('1 line shown');
    expect(get('workspace-file-code-text').textContent).toBe('prefix');

    await click('workspace-file-back');
    await click(entryId, 'empty.txt');
    expect(get('workspace-file-empty').textContent).toContain('file is empty');
    expect(get('workspace-file-metadata').textContent).toContain('0 lines shown');
    expect(get<HTMLButtonElement>('workspace-file-copy-content').disabled).toBe(true);
    expect(query('workspace-file-code')).toBeNull();
  });

  it('localizes 403 and 404 errors, allows retry, and rejects mismatched response metadata', async () => {
    useAppStore.setState({ locale: 'zh-CN' });
    list.mockRejectedValueOnce(new ApiClientError(404, 'WORKSPACE_ROOT_NOT_FOUND', 'daemon details'))
      .mockResolvedValueOnce(listing('', [entry('link', 'symlink')]));
    read.mockRejectedValueOnce(new ApiClientError(403, 'PATH_OUTSIDE_ROOT', 'daemon details'))
      .mockResolvedValueOnce(preview('another-path', 'unexpected data'))
      .mockResolvedValueOnce(preview('link', 'available after retry'));
    await render();
    expect(get('workspace-files-directory-error', '').textContent).toContain('找不到此路径');
    await click('workspace-files-retry', '');
    expect(get(entryId, 'link').textContent).toContain('符号链接');
    await click(entryId, 'link');
    expect(get('workspace-file-error').textContent).toContain('当前工作区根目录下无法访问此路径');
    expect(get('workspace-file-back').getAttribute('aria-label')).toBe('返回文件列表');
    await click('workspace-file-retry');
    expect(get('workspace-file-error').textContent).toContain('无法加载此文件');
    expect(query('workspace-file-code')).toBeNull();
    await click('workspace-file-retry');
    expect(get('workspace-file-code-text').textContent).toBe('available after retry');
    await click('workspace-file-back');
    expect(get(entryId, 'link').getAttribute('aria-selected')).toBe('true');
  });

  it('expands an internal directory symlink after the file API identifies it', async () => {
    list.mockResolvedValueOnce(listing('', [entry('alias', 'symlink')]))
      .mockResolvedValueOnce(listing('alias', [entry('alias/file.txt')]));
    read.mockRejectedValueOnce(new ApiClientError(400, 'PATH_IS_DIRECTORY', 'The path is a directory.'));
    await render();
    await click(entryId, 'alias');
    expect(read).toHaveBeenCalledTimes(1);
    expect(list.mock.calls.map(([, query]) => query?.path)).toEqual(['', 'alias']);
    expect(query('workspace-file-viewer')).toBeNull();
    expect(get(entryId, 'alias').getAttribute('aria-expanded')).toBe('true');
    expect(get(entryId, 'alias').getAttribute('aria-selected')).toBe('true');
    expect(get(entryId, 'alias').textContent).toContain('Symbolic link');
    expect(get(entryId, 'alias/file.txt').textContent).toBe('file.txt');
  });

  it('aborts the previous file on navigation and ignores stale results around preview refresh', async () => {
    const first = Promise.withResolvers<WorkspaceFileContentResponse>();
    const beforeRefresh = Promise.withResolvers<WorkspaceFileContentResponse>();
    const afterRefresh = Promise.withResolvers<WorkspaceFileContentResponse>();
    list.mockResolvedValueOnce(listing('', [entry('a.txt'), entry('b.txt')]));
    read.mockReturnValueOnce(first.promise).mockReturnValueOnce(beforeRefresh.promise).mockReturnValueOnce(afterRefresh.promise);
    await render();
    await click(entryId, 'a.txt');
    await click('workspace-file-back');
    await click(entryId, 'b.txt');
    expect(read.mock.calls[0]?.[1].signal?.aborted).toBe(true);
    await click('workspace-file-refresh');
    expect(read.mock.calls[1]?.[1].signal?.aborted).toBe(true);

    await act(async () => first.reject(new ApiClientError(400, 'PATH_IS_DIRECTORY', 'A moved')));
    expect(get('workspace-file-viewer').textContent).toContain('Loading file');
    expect(list).toHaveBeenCalledTimes(1);
    await act(async () => afterRefresh.resolve(preview('b.txt', 'fresh B')));
    await act(async () => beforeRefresh.resolve(preview('b.txt', 'old B')));
    expect(get('workspace-file-code-text').textContent).toBe('fresh B');
  });

  it('refreshes pending root and expanded folder requests without applying stale listings', async () => {
    const firstRoot = Promise.withResolvers<WorkspaceFilesResponse>();
    const secondRoot = Promise.withResolvers<WorkspaceFilesResponse>();
    const oldFolder = Promise.withResolvers<WorkspaceFilesResponse>();
    const newFolder = Promise.withResolvers<WorkspaceFilesResponse>();
    const rootWithFolder = listing('', [entry('src', 'directory')]);
    list.mockReturnValueOnce(firstRoot.promise)
      .mockReturnValueOnce(secondRoot.promise)
      .mockReturnValueOnce(oldFolder.promise)
      .mockResolvedValueOnce(rootWithFolder)
      .mockReturnValueOnce(newFolder.promise);
    await render();
    await click('workspace-files-refresh');
    expect(list.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await act(async () => firstRoot.resolve(listing('', [entry('stale-root.txt')])));
    expect(query(entryId, 'stale-root.txt')).toBeNull();
    await act(async () => secondRoot.resolve(rootWithFolder));
    await click(entryId, 'src');
    await click('workspace-files-refresh');
    expect(list.mock.calls[2]?.[1]?.signal?.aborted).toBe(true);
    expect(get(entryId, 'src').getAttribute('aria-expanded')).toBe('true');
    expect(list.mock.calls.map(([, query]) => query?.path)).toEqual(['', '', 'src', '', 'src']);
    await act(async () => newFolder.resolve(listing('src', [entry('src/current.txt')])));
    await act(async () => oldFolder.resolve(listing('src', [entry('src/old.txt')])));
    expect(get(entryId, 'src/current.txt').textContent).toBe('current.txt');
    expect(query(entryId, 'src/old.txt')).toBeNull();
  });

  it.each([
    { ...panel, workspaceId: 'other' },
    { ...panel, paneId: 'review' },
    { ...panel, contextPath: '/tmp/new-root' },
  ])('clears state and aborts both types of request for $workspaceId / $paneId / $contextPath', async (next) => {
    const pendingFolder = Promise.withResolvers<WorkspaceFilesResponse>();
    const pendingFile = Promise.withResolvers<WorkspaceFileContentResponse>();
    list.mockResolvedValueOnce(listing('', [entry('src', 'directory'), entry('old.txt')]))
      .mockReturnValueOnce(pendingFolder.promise)
      .mockResolvedValueOnce(listing('', [entry('src', 'directory'), entry('new.txt')], {
        workspaceId: next.workspaceId, paneId: next.paneId, rootPath: next.contextPath,
      }));
    read.mockReturnValueOnce(pendingFile.promise);
    await render();
    await click(entryId, 'src');
    await filter('old');
    await click(entryId, 'old.txt');
    await render(next);
    expect(list.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    expect(read.mock.calls[0]?.[1].signal?.aborted).toBe(true);
    expect(get<HTMLInputElement>('workspace-files-filter').value).toBe('');
    expect(get(entryId, 'src').getAttribute('aria-expanded')).toBe('false');
    expect(query('workspace-file-viewer')).toBeNull();
    expect(list.mock.calls[2]?.[0]).toBe(next.workspaceId);
    expect(list.mock.calls[2]?.[1]?.paneId).toBe(next.paneId);
    await act(async () => {
      pendingFolder.resolve(listing('src', [entry('src/stale.txt')]));
      pendingFile.resolve(preview('old.txt', 'stale preview'));
    });
    expect(get(entryId, 'new.txt').textContent).toBe('new.txt');
    expect(query(entryId, 'src/stale.txt')).toBeNull();
    expect(query('workspace-file-viewer')).toBeNull();
  });

  it('aborts outstanding directory and file requests on unmount', async () => {
    const folder = Promise.withResolvers<WorkspaceFilesResponse>();
    const file = Promise.withResolvers<WorkspaceFileContentResponse>();
    list.mockResolvedValueOnce(listing('', [entry('src', 'directory'), entry('file.txt')]))
      .mockReturnValueOnce(folder.promise);
    read.mockReturnValueOnce(file.promise);
    await render();
    await click(entryId, 'src');
    await click(entryId, 'file.txt');
    await act(async () => root.render(null));
    expect(list.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    expect(read.mock.calls[0]?.[1].signal?.aborted).toBe(true);
    await act(async () => {
      folder.resolve(listing('src', []));
      file.resolve(preview('file.txt', 'late'));
    });
    expect(host.childElementCount).toBe(0);
  });

  it('searches across the repository via searchWorkspaceFiles, opens deep matches directly, and aborts superseded queries', async () => {
    vi.useFakeTimers();
    const firstSearch = Promise.withResolvers<WorkspaceFileSearchResponse>();
    const search = vi.spyOn(apiClient, 'searchWorkspaceFiles')
      .mockReturnValueOnce(firstSearch.promise)
      .mockResolvedValueOnce({
        ...scope,
        query: 'ptyManager',
        matches: [{ path: 'packages/daemon/src/ptyManager.ts', name: 'ptyManager.ts', dir: 'packages/daemon/src' }],
        truncated: false,
        source: 'git',
        generatedAt: timestamp,
      });

    list.mockResolvedValueOnce(listing('', [entry('packages', 'directory'), entry('README.md')]));
    read.mockResolvedValueOnce(preview('packages/daemon/src/ptyManager.ts', 'export class PtyManager {}'));

    try {
      await render();
      // Folder `packages` is NEVER expanded manually
      expect(get(entryId, 'packages').getAttribute('aria-expanded')).toBe('false');

      await filter('pty');
      await act(async () => { await vi.advanceTimersByTimeAsync(160); });
      expect(search).toHaveBeenCalledTimes(1);
      const firstSignal = search.mock.calls[0]?.[1]?.signal;
      expect(firstSignal?.aborted).toBe(false);

      // Typing a newer query aborts the in-flight older search
      await filter('ptyManager');
      expect(firstSignal?.aborted).toBe(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(160); });
      expect(search).toHaveBeenCalledTimes(2);
      expect(search).toHaveBeenLastCalledWith('work', {
        q: 'ptyManager',
        paneId: 'dev',
        limit: 100,
        signal: expect.any(AbortSignal),
      });

      // Stale response resolving late must be ignored
      await act(async () => {
        firstSearch.resolve({
          ...scope,
          query: 'pty',
          matches: [{ path: 'stale/pty.ts', name: 'pty.ts', dir: 'stale' }],
          truncated: false,
          source: 'git',
          generatedAt: timestamp,
        });
        await Promise.resolve();
      });

      expect(query('workspace-files-search-result', 'stale/pty.ts')).toBeNull();
      const hit = get('workspace-files-search-result', 'packages/daemon/src/ptyManager.ts');
      expect(hit.textContent).toContain('ptyManager.ts');
      expect(hit.textContent).toContain('packages/daemon/src');

      // Clicking search result previews the unexpanded file directly
      await click('workspace-files-search-result', 'packages/daemon/src/ptyManager.ts');
      expect(read).toHaveBeenCalledExactlyOnceWith('work', {
        path: 'packages/daemon/src/ptyManager.ts',
        paneId: 'dev',
        maxBytes: 131_072,
        signal: expect.any(AbortSignal),
      });
      expect(get('workspace-file-code-text').textContent).toBe('export class PtyManager {}');
    } finally {
      vi.useRealTimers();
    }
  });
});
