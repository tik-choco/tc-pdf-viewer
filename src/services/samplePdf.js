// The sample PDF ships with the app, so unlike any other library entry its
// bytes can always be fetched again from the app's own site.
const SAMPLE_NAME = /^Sample(?: \(\d+\))?\.pdf$/;

export function samplePdfName(copy = 1) {
    return copy === 1 ? 'Sample.pdf' : `Sample (${copy}).pdf`;
}

export function isSamplePdfName(name) {
    return SAMPLE_NAME.test(name);
}

export async function fetchSamplePdf() {
    const response = await fetch(`${import.meta.env.BASE_URL}sample.pdf`);
    if (!response.ok) throw new Error(`Could not load sample PDF (HTTP ${response.status})`);
    return response.blob();
}
