import { describe, expect, it, vi } from 'vitest';
import { handlePdfViewerKeyDown, nextZoom, prevZoom } from './pdfViewerControls.js';

describe('PDF zoom steps', () => {
    it.each([
        [0.1, 0.25], [0.25, 0.5], [0.5, 0.75], [0.75, 1], [1, 1.25],
        [1.25, 1.5], [1.5, 2], [2, 2.5], [2.5, 3], [3, 4], [4, 5],
    ])('steps between %s and %s in both directions', (lower, upper) => {
        expect(nextZoom(lower)).toBe(upper);
        expect(prevZoom(upper)).toBe(lower);
    });

    it('steps from a fit-width scale and clamps at both ends', () => {
        expect(nextZoom(1.18)).toBe(1.25);
        expect(prevZoom(1.18)).toBe(1);
        for (const step of [nextZoom, prevZoom]) {
            expect(step(0)).toBe(0.1);
            expect(step(6)).toBe(5);
        }
        expect(prevZoom(0.1)).toBe(0.1);
        expect(nextZoom(5)).toBe(5);
    });
});

describe('PDF keyboard shortcuts', () => {
    function press(key, options) {
        const actions = { zoomIn: vi.fn(), zoomOut: vi.fn(), resetZoom: vi.fn(), fitWidth: vi.fn(), movePage: vi.fn(() => true) };
        const event = { key, preventDefault: vi.fn(), ...options };
        handlePdfViewerKeyDown(event, actions);
        return { actions, event };
    }

    it.each([
        ['+', { ctrlKey: true, shiftKey: true }, 'zoomIn', []],
        ['=', { metaKey: true }, 'zoomIn', []],
        ['-', { metaKey: true }, 'zoomOut', []],
        ['0', { ctrlKey: true }, 'resetZoom', []],
        ['f', {}, 'fitWidth', []],
        ['PageUp', {}, 'movePage', [-1]],
        ['PageDown', {}, 'movePage', [1]],
    ])('handles %s', (key, options, action, args) => {
        const { actions, event } = press(key, options);
        expect(actions[action]).toHaveBeenCalledExactlyOnceWith(...args);
        expect(event.preventDefault).toHaveBeenCalledOnce();
    });

    it.each([
        ['input', '+', { ctrlKey: true }],
        ['textarea', 'PageDown', {}],
    ])('ignores shortcuts in a focused %s', (tagName, key, options) => {
        const target = { closest: (selector) => selector.split(', ').includes(tagName) ? {} : null };
        const { actions, event } = press(key, { ...options, target });
        for (const action of Object.values(actions)) expect(action).not.toHaveBeenCalled();
        expect(event.preventDefault).not.toHaveBeenCalled();
    });

    it('ignores unmodified zoom keys and modified page keys', () => {
        expect(press('+', {}).event.preventDefault).not.toHaveBeenCalled();
        expect(press('PageDown', { ctrlKey: true }).event.preventDefault).not.toHaveBeenCalled();
    });
});
