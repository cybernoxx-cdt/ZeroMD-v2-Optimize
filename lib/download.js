// Shared native HTTP/HTTPS streaming downloader with resumable Range support.
// Streams to disk; never buffers the full media file in RAM.
import fs from 'node:fs';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB

export async function downloadToFile(url, file, {
    maxBytes = DEFAULT_MAX_BYTES,
    timeoutMs = 30 * 60 * 1000,
    headers = {},
    resume = true,
} = {}) {
    const tempFile = file + '.part';
    let offset = 0;
    try {
        if (resume && fs.existsSync(tempFile)) offset = fs.statSync(tempFile).size;
    } catch {}

    const requestHeaders = { 'User-Agent': UA, Accept: '*/*', ...headers };
    if (offset > 0) requestHeaders.Range = `bytes=${offset}-`;

    const response = await fetch(url, {
        redirect: 'follow',
        headers: requestHeaders,
        signal: AbortSignal.timeout(timeoutMs),
    });

    if (response.status === 416 && offset > 0) {
        const range = response.headers.get('content-range') || '';
        const total = Number(range.match(/\/(\d+)$/)?.[1] || 0);
        if (total && total === offset && fs.existsSync(tempFile)) {
            fs.renameSync(tempFile, file);
            return { file, bytes: total, resumed: true };
        }
    }
    if ([404, 410].includes(response.status)) {
        throw Object.assign(new Error(`HTTP ${response.status} - media link was not found or has expired`), { permanent: true });
    }
    if ([401, 403].includes(response.status)) {
        throw new Error(`HTTP ${response.status} - media host denied this request`);
    }
    if (response.status !== 200 && response.status !== 206) {
        throw new Error('HTTP ' + response.status);
    }

    // A server that ignores Range returns 200; safely restart instead of appending
    // the full file to an incomplete prefix.
    let append = offset > 0 && response.status === 206;
    if (append) {
        const contentRange = response.headers.get('content-range') || '';
        const start = Number(contentRange.match(/^bytes\s+(\d+)-/i)?.[1]);
        if (!Number.isFinite(start) || start !== offset) {
            append = false;
        }
    }
    if (!append) offset = 0;

    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('text/html')) {
        throw Object.assign(new Error('host returned an HTML page instead of a media file'), { permanent: true });
    }
    const declared = Number(response.headers.get('content-length') || 0);
    if (declared && offset + declared > maxBytes) {
        throw Object.assign(new Error('file larger than the size limit'), { permanent: true });
    }
    if (offset > maxBytes) {
        throw Object.assign(new Error('partial file already exceeds the size limit'), { permanent: true });
    }
    if (!response.body) throw new Error('empty response body');

    const out = fs.createWriteStream(tempFile, { flags: append ? 'a' : 'w' });
    let received = 0;
    try {
        const reader = response.body.getReader();
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            received += value.length;
            if (offset + received > maxBytes) {
                await reader.cancel().catch(() => {});
                throw Object.assign(new Error('file larger than the size limit'), { permanent: true });
            }
            if (!out.write(Buffer.from(value))) {
                await new Promise((resolve, reject) => {
                    out.once('drain', resolve);
                    out.once('error', reject);
                });
            }
        }
        await new Promise((resolve, reject) => {
            out.once('error', reject);
            out.end(resolve);
        });
        if (!received && !offset) throw new Error('empty response');
        fs.renameSync(tempFile, file);
        return { file, bytes: offset + received, resumed: append };
    } catch (error) {
        try { out.destroy(); } catch {}
        // Keep a valid partial file for the next retry. Permanent/invalid content
        // is removed so a later run cannot resume from an HTML/error response.
        if (error?.permanent) {
            try { fs.rmSync(tempFile, { force: true }); } catch {}
        }
        throw error;
    }
}
