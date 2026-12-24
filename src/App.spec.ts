// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, nextTick, type App as VueApp } from 'vue';
import App from './App.vue';
import type { DrawioEmbed } from './embed';
import { LANGUAGE_KEY } from './i18n';
import { mountDrawio } from './vfs';

const bridge = vi.hoisted(() => ({
  locale: 'en', ready: vi.fn(), onThemeChange: vi.fn((_listener: () => void) => () => {}),
  saveFile: vi.fn(), closeTab: vi.fn(), copy: vi.fn(), readStorage: vi.fn(),
  writeStorage: vi.fn(), onBeforeTabClose: vi.fn(),
}));
vi.mock('./host', () => ({ host: {
  ...bridge, isSandbox: true, appearance: 'light', get locale() { return bridge.locale; },
} }));
vi.mock('./vfs', () => ({
  createAssetReader: vi.fn(), installVfsShim: () => ({ stats: () => ({}) }),
  readCoreAssets: async () => new Map([['index.html', {}]]), mountDrawio: vi.fn(),
}));

const original = '<mxGraphModel><root><mxCell id="1" vertex="1"/></root></mxGraphModel>';
const changed = '<mxGraphModel><root/></mxGraphModel>';
let app: VueApp;
async function deliver(event: string, xml?: string, extra = {}) {
  window.dispatchEvent(new MessageEvent('message', { source: window, data: JSON.stringify({ event, xml, ...extra }) }));
  await nextTick();
}
function dirty() { return !!document.querySelector('.dirty'); }

async function mountEditor() {
  document.body.innerHTML = '<div id="test-app"></div>';
  app = createApp(App);
  app.mount('#test-app');
  await deliver('init');
  await deliver('load', original);
}

beforeEach(async () => {
  vi.clearAllMocks();
  bridge.locale = 'en';
  bridge.readStorage.mockResolvedValue([]);
  bridge.writeStorage.mockResolvedValue(undefined);
  bridge.onBeforeTabClose.mockResolvedValue(() => {});
  bridge.saveFile.mockResolvedValue({ path: 'diagram.drawio' });
});
afterEach(() => {
  app.unmount();
  vi.unstubAllGlobals();
});

describe('editor language', () => {
  const select = () => document.querySelector<HTMLSelectElement>('.language select')!;
  const change = async (value: string) => {
    select().value = value;
    select().dispatchEvent(new Event('change'));
    await nextTick();
    await vi.waitFor(() => expect(select().disabled).toBe(false));
  };

  beforeEach(() => {
    vi.stubGlobal('mxClient', { language: 'en' });
    vi.stubGlobal('mxLanguage', 'en');
    vi.stubGlobal('mxResources', { parse: vi.fn() });
    vi.stubGlobal('mxEventObject', class { constructor(public name: string) {} });
    vi.stubGlobal('__dbxUi', {
      editor: { graph: { stopEditing: vi.fn() } },
      fireEvent: vi.fn(), setCompactMode: vi.fn(),
    });
    vi.stubGlobal('fetch', vi.fn(async (path: string) =>
      new Response(path === 'resources/dia_zh.txt' ? 'file=文件' : 'file=File')));
  });

  it('uses the locale received at handshake if the stored value is invalid', async () => {
    bridge.ready.mockImplementationOnce(async () => { bridge.locale = 'zh-Hans'; });
    bridge.readStorage.mockResolvedValue('invalid');
    await mountEditor();
    await vi.waitFor(() => expect(mountDrawio).toHaveBeenCalledWith(expect.any(Map), { lang: 'zh', dark: false }));
    expect(select().value).toBe('auto');
    expect(document.documentElement.lang).toBe('zh-CN');
    expect(document.querySelector('.mini-bar button')?.textContent).toBe('新建');
    expect(bridge.writeStorage).not.toHaveBeenCalled();
  });

  it('follows host updates only in automatic mode and reuses the environment listener', async () => {
    await mountEditor();
    await vi.waitFor(() => expect(bridge.onThemeChange).toHaveBeenCalledOnce());
    const update = bridge.onThemeChange.mock.calls[0][0];
    bridge.locale = 'zh-CN';
    update();
    await vi.waitFor(() => expect(window.mxClient.language).toBe('zh'));
    expect(bridge.writeStorage).not.toHaveBeenCalled();
    await change('en');
    update();
    expect(window.mxClient.language).toBe('en');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(bridge.onThemeChange).toHaveBeenCalledOnce();
  });

  it('restores a manual choice, then lets the user return to DBX', async () => {
    bridge.readStorage.mockImplementation(async key => key === LANGUAGE_KEY ? 'zh-CN' : []);
    await mountEditor();
    await vi.waitFor(() => expect(select().value).toBe('zh-CN'));
    expect(mountDrawio).toHaveBeenCalledWith(expect.any(Map), { lang: 'zh', dark: false });
    await change('auto');
    expect(bridge.writeStorage).toHaveBeenCalledWith(LANGUAGE_KEY, 'auto');
    expect(document.documentElement.lang).toBe('en');
  });

  it('switches in place without reloading, translating XML or resetting dirty state', async () => {
    await mountEditor();
    await vi.waitFor(() => expect(mountDrawio).toHaveBeenCalledOnce());
    const xml = '<mxfile><diagram name="File"/><diagram name="编辑"/></mxfile>';
    await deliver('autosave', xml);
    const draw = (window as unknown as { __dbxDraw: { xml: string; embed: DrawioEmbed } }).__dbxDraw;
    const reload = vi.spyOn(draw.embed, 'loadXml');
    await change('zh-CN');
    expect(fetch).toHaveBeenCalledWith('resources/dia_zh.txt');
    expect(window.mxResources.parse).toHaveBeenCalledWith('file=文件');
    expect(window.mxClient.language).toBe('zh');
    expect(window.__dbxUi?.editor?.graph.stopEditing).toHaveBeenCalledWith(false);
    expect(window.__dbxUi?.fireEvent).toHaveBeenCalledWith(expect.objectContaining({ name: 'languageChanged' }));
    expect(document.querySelector('.mini-bar button')?.textContent).toBe('新建');
    expect(dirty()).toBe(true);
    await change('en');
    expect(fetch).toHaveBeenLastCalledWith('resources/dia.txt');
    expect(window.mxClient.language).toBe('en');
    expect(window.__dbxUi?.fireEvent).toHaveBeenCalledTimes(2);
    expect(bridge.writeStorage.mock.calls).toEqual([[LANGUAGE_KEY, 'zh-CN'], [LANGUAGE_KEY, 'en']]);
    expect(draw.xml).toBe(xml);
    expect(dirty()).toBe(true);
    expect(mountDrawio).toHaveBeenCalledOnce();
    expect(reload).not.toHaveBeenCalled();
    expect(bridge.saveFile).not.toHaveBeenCalled();
  });

  it('keeps a clean document clean and explains session-only storage', async () => {
    bridge.readStorage.mockRejectedValue(new Error('unsupported'));
    bridge.writeStorage.mockRejectedValue(new Error('unsupported'));
    await mountEditor();
    await vi.waitFor(() => expect(mountDrawio).toHaveBeenCalledOnce());
    await change('zh-CN');
    expect(document.querySelector('.notice')?.textContent).toContain('当前标签页');
    expect(select().value).toBe('zh-CN');
    expect(dirty()).toBe(false);
  });

  it('keeps the old UI and preference on a failed resource read', async () => {
    await mountEditor();
    await vi.waitFor(() => expect(mountDrawio).toHaveBeenCalledOnce());
    vi.mocked(fetch).mockRejectedValueOnce(new Error('missing asset'));
    await change('zh-CN');
    expect(window.__dbxUi?.fireEvent).not.toHaveBeenCalled();
    expect(bridge.writeStorage).not.toHaveBeenCalled();
    expect(select().value).toBe('auto');
    expect(document.querySelector('.notice')?.textContent).toContain('Could not load');
  });
});

describe('document IDs', () => {
  it('keeps distinct UUIDs for initial, new and imported diagrams on HTTP without randomUUID', async () => {
    let seed = 255;
    vi.stubGlobal('crypto', { getRandomValues: (bytes: Uint8Array) => bytes.fill(seed++) });
    await mountEditor();
    await deliver('save', original);
    await vi.waitFor(() => expect(bridge.writeStorage).toHaveBeenCalledTimes(1));

    document.querySelector<HTMLButtonElement>('.mini-bar button')!.click();
    await nextTick();
    await deliver('save', changed);
    await vi.waitFor(() => expect(bridge.writeStorage).toHaveBeenCalledTimes(2));

    const input = document.querySelector<HTMLInputElement>('input[type=file]')!;
    Object.defineProperty(input, 'files', { value: [{ name: 'diagram.drawio', text: async () => original }] });
    input.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(bridge.writeStorage).toHaveBeenCalledTimes(3));
    const records = bridge.writeStorage.mock.calls.at(-1)![1];
    expect(records.map(({ id }: { id: string }) => id)).toEqual([
      '01010101-0101-4101-8101-010101010101',
      '00000000-0000-4000-8000-000000000000',
      'ffffffff-ffff-4fff-bfff-ffffffffffff',
    ]);
  });
  it('uses the native randomUUID when available', async () => {
    const id = '12563589-d9b9-4db3-90df-e844fbbd2954';
    vi.stubGlobal('crypto', { randomUUID: () => id });
    await mountEditor();
    await deliver('save', original);
    await vi.waitFor(() => expect(bridge.writeStorage).toHaveBeenCalled());
    expect(bridge.writeStorage.mock.calls[0][1][0].id).toBe(id);
  });
});

describe('document save state', () => {
  beforeEach(mountEditor);
  it('asks before a host tab close and leaves the tab open on cancel', async () => {
    await vi.waitFor(() => expect(bridge.onBeforeTabClose).toHaveBeenCalled());
    await deliver('autosave', changed);
    const close = bridge.onBeforeTabClose.mock.calls[0][0]();
    await nextTick();
    expect(document.querySelector('[role=alertdialog]')).not.toBeNull();
    document.querySelector<HTMLButtonElement>('[role=alertdialog] button')!.click();
    expect(await close).toBe(false);
  });
  it('keeps the close dialog open when saving is cancelled, then permits discard', async () => {
    await vi.waitFor(() => expect(bridge.onBeforeTabClose).toHaveBeenCalled());
    await deliver('autosave', changed);
    bridge.saveFile.mockResolvedValue(null);
    const close = bridge.onBeforeTabClose.mock.calls[0][0]();
    await nextTick();
    document.querySelector<HTMLButtonElement>('[role=alertdialog] button:nth-child(4)')!.click();
    await vi.waitFor(() => expect(bridge.saveFile).toHaveBeenCalled());
    expect(document.querySelector('[role=alertdialog]')).not.toBeNull();
    await vi.waitFor(() => expect(document.querySelector<HTMLButtonElement>('[role=alertdialog] button:nth-child(3)')!.disabled).toBe(false));
    document.querySelector<HTMLButtonElement>('[role=alertdialog] button:nth-child(3)')!.click();
    expect(await close).toBe(true);
  });
  it('persists successful saves and reopens the recorded content', async () => {
    await deliver('save', original);
    await vi.waitFor(() => expect(bridge.writeStorage).toHaveBeenCalled());
    const records = bridge.writeStorage.mock.calls.at(-1)![1];
    expect(records[0]).toMatchObject({ name: 'diagram.drawio', xml: original });
    document.querySelectorAll<HTMLButtonElement>('.mini-bar button')[2].click();
    await nextTick();
    expect(document.querySelector('.recent-file')?.textContent).toContain('diagram.drawio');
    document.querySelector<HTMLButtonElement>('.recent-file')!.click();
    await nextTick();
    expect(dirty()).toBe(false);
  });
  it('does not add cancelled saves to recent history', async () => {
    bridge.saveFile.mockResolvedValue(null);
    await deliver('save', original);
    expect(bridge.writeStorage).not.toHaveBeenCalled();
  });
  it('uses the filename chosen in the host save dialog for recent history', async () => {
    bridge.saveFile.mockResolvedValue({ path: '/diagrams/renamed.drawio' });
    await deliver('save', original);
    await vi.waitFor(() => expect(bridge.writeStorage).toHaveBeenCalled());
    expect(bridge.writeStorage.mock.calls.at(-1)![1][0].name).toBe('renamed.drawio');
  });
  it('marks deletion of the last shape as unsaved', async () => {
    expect(dirty()).toBe(false);
    await deliver('autosave', changed);
    expect(dirty()).toBe(true);
  });
  it('uses an in-page discard dialog, which works without sandbox allow-modals', async () => {
    await deliver('autosave', changed);
    document.querySelector<HTMLButtonElement>('.mini-bar button')!.click();
    await nextTick();
    expect(document.querySelector('[role=alertdialog]')).not.toBeNull();
    document.querySelector<HTMLButtonElement>('[role=alertdialog] button')!.click();
    await nextTick();
    expect(dirty()).toBe(true);
    expect(document.querySelector('[role=alertdialog]')).toBeNull();
  });
  it('keeps edits and the tab open when save-and-exit is cancelled', async () => {
    bridge.saveFile.mockResolvedValue(null);
    await deliver('save', changed, { exit: true });
    await vi.waitFor(() => expect(bridge.saveFile).toHaveBeenCalled());
    expect(dirty()).toBe(true);
    expect(document.querySelector('.notice')).toBeNull();
    expect(bridge.closeTab).not.toHaveBeenCalled();
  });
  it('does not mark edits made during a pending save as saved', async () => {
    let finish!: (value: unknown) => void;
    bridge.saveFile.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    await deliver('save', original);
    await deliver('autosave', changed);
    finish({ path: 'diagram.drawio' });
    await nextTick();
    expect(dirty()).toBe(true);
  });
  it('closes only after successful save-and-exit', async () => {
    await deliver('save', changed, { exit: true });
    await vi.waitFor(() => expect(bridge.closeTab).toHaveBeenCalledTimes(1));
    expect(dirty()).toBe(false);
  });
  it('does not use the user clipboard for boot diagnostics', async () => {
    expect(bridge.copy).not.toHaveBeenCalled();
  });
  it('shows an actionable official link inside the sandbox', async () => {
    await deliver('openLink', undefined, { href: 'shortcuts.svg' });
    expect(document.querySelector<HTMLInputElement>('.link-address')?.value).toBe('https://app.diagrams.net/shortcuts.svg');
    expect(document.querySelector('.shortcuts-image')).not.toBeNull();
  });
});
