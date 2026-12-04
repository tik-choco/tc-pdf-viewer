import { render, toChildArray } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, expect, test, vi } from 'vitest';
import MarkdownViewer from './MarkdownViewer';

const modeKey = 'tc-pdf-markdown-mode';
const scaleKey = 'tc-pdf-markdown-font-scale';

function findControl(node, title) {
    if (node?.props?.title === title) return node;
    for (const child of toChildArray(node?.props?.children)) {
        const control = findControl(child, title);
        if (control) return control;
    }
}

function mountViewer(preferences) {
    vi.stubGlobal('document', {});
    vi.stubGlobal('localStorage', {
        getItem: key => preferences.get(key) ?? null,
        setItem: (key, value) => preferences.set(key, value),
    });
    const container = {};
    let view;
    // Mount with real hooks and inspect the controls without a browser DOM.
    function ViewerControls({ modeRequest }) {
        view = MarkdownViewer({ markdown: 'Fixture OCR', modeRequest });
        return null;
    }
    return {
        render: modeRequest => act(() => render(<ViewerControls modeRequest={modeRequest} />, container)),
        unmount: () => act(() => render(null, container)),
        control: title => findControl(view, title).props,
        scale: () => toChildArray(findControl(view, 'Reset text size').props.children).join(''),
    };
}

afterEach(() => vi.unstubAllGlobals());

test('restores the Markdown text size and view mode after remounting', async () => {
    const viewer = mountViewer(new Map());
    await viewer.render();
    await act(() => viewer.control('Larger text').onClick());
    await act(() => viewer.control('Source').onClick());
    await viewer.unmount();

    await viewer.render();
    expect(viewer.scale()).toBe('110%');
    expect(viewer.control('Source').className).toBe('active');

    await viewer.render({ mode: 'translation', id: 1 });
    expect(viewer.control('Translation').className).toBe('active');
    await viewer.unmount();
});

test.each([
    ['invalid', '100%'],
    ['20', '70%'],
    ['200', '180%'],
])('validates stored preferences with text size %s', async (scale, expected) => {
    const viewer = mountViewer(new Map([[modeKey, 'invalid'], [scaleKey, scale]]));
    await viewer.render();
    expect(viewer.scale()).toBe(expected);
    expect(viewer.control('Preview').className).toBe('active');
    await viewer.unmount();
});

test.each([
    ['en', 'English'],
    ['ja', '日本語'],
    ['zh', '简体中文'],
    ['zh-CN', '简体中文'],
    ['zh-TW', '繁體中文'],
])('defaults the translation target to the %s UI language', async (locale, expected) => {
    vi.stubGlobal('document', {});
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} });
    const container = {};
    let view;
    function Harness() {
        view = MarkdownViewer({ markdown: 'Fixture OCR', locale });
        return null;
    }
    await act(() => render(<Harness />, container));
    const select = findControl(view, 'Translation language').props;
    expect(select.value).toBe(expected);
    expect(toChildArray(select.children).map(option => option.props.value))
        .toEqual(['日本語', 'English', '简体中文', '繁體中文']);
    await act(() => render(null, container));
});
