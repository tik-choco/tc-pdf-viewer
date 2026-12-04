export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 5;

const zoomSteps = [MIN_ZOOM, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3, 4, MAX_ZOOM];

export function nextZoom(scale) {
    if (scale < MIN_ZOOM) return MIN_ZOOM;
    return zoomSteps.find((step) => step > scale) ?? MAX_ZOOM;
}

export function prevZoom(scale) {
    if (scale > MAX_ZOOM) return MAX_ZOOM;
    for (let index = zoomSteps.length - 1; index >= 0; index--) {
        if (zoomSteps[index] < scale) return zoomSteps[index];
    }
    return MIN_ZOOM;
}

export function handlePdfViewerKeyDown(event, { zoomIn, zoomOut, resetZoom, fitWidth, movePage }) {
    const { target, key, ctrlKey, metaKey, altKey, shiftKey } = event;
    if (event.defaultPrevented || event.isComposing || altKey ||
        target?.closest?.('input, textarea, select') || target?.isContentEditable) return;

    if (ctrlKey || metaKey) {
        if (key === '+' || key === '=') zoomIn();
        else if (key === '-') zoomOut();
        else if (key === '0') resetZoom();
        else return;
    } else if (!shiftKey && key === 'f') {
        fitWidth();
    } else if (!shiftKey && (key === 'PageUp' || key === 'PageDown')) {
        if (!movePage(key === 'PageUp' ? -1 : 1)) return;
    } else {
        return;
    }

    event.preventDefault();
}
