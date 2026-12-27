import { describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { extractMultipartBoundary, parseMultipartFormData } from './parseMultipart.js';
import { runLiveCompareReg6Scan } from './liveCompareReg6.js';

function buildMultipart(boundary: string, parts: Array<{ headers: string[]; body: Buffer }>): Buffer {
  const chunks: Buffer[] = [];
  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`));
    chunks.push(Buffer.from(`${part.headers.join('\r\n')}\r\n\r\n`));
    chunks.push(part.body);
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return Buffer.concat(chunks);
}

describe('parseMultipartFormData (#998 PR B)', () => {
  it('extracts quoted and unquoted boundaries', () => {
    expect(extractMultipartBoundary('multipart/form-data; boundary=----abc123')).toBe('----abc123');
    expect(extractMultipartBoundary('multipart/form-data; boundary="quoted-boundary"')).toBe('quoted-boundary');
    expect(extractMultipartBoundary('application/json')).toBeNull();
  });

  it('preserves arbitrary binary JPEG bytes including NUL, CRLF, and dashes', () => {
    const boundary = '----HtBoundary998';
    const rawJpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10,
      0x0d, 0x0a, 0x2d, 0x2d, 0x41, 0x42,
      0x00, 0xfe, 0xff, 0xd9,
    ]);
    const meta = { stream: true, pipeline: 'reg_6', frameId: 'kf_1', triggerReason: 'manual' };
    const body = buildMultipart(boundary, [
      {
        headers: ['Content-Disposition: form-data; name="meta"'],
        body: Buffer.from(JSON.stringify(meta), 'utf8'),
      },
      {
        headers: [
          'Content-Disposition: form-data; name="image"; filename="frame.jpg"',
          'Content-Type: image/jpeg',
        ],
        body: rawJpeg,
      },
    ]);

    const parsed = parseMultipartFormData(body, `multipart/form-data; boundary=${boundary}`);
    expect(JSON.parse(parsed.fields.meta)).toEqual(meta);
    expect(parsed.files).toHaveLength(1);
    expect(parsed.files[0].name).toBe('image');
    expect(parsed.files[0].filename).toBe('frame.jpg');
    expect(parsed.files[0].contentType).toBe('image/jpeg');
    expect(parsed.files[0].data.equals(rawJpeg)).toBe(true);
  });

  it('rejects missing boundary or invalid body', () => {
    expect(() => parseMultipartFormData(Buffer.from('abc'), 'application/json')).toThrow(/boundary/i);
    expect(() => parseMultipartFormData(Buffer.from('not-multipart'), 'multipart/form-data; boundary=xyz')).toThrow(/boundary/i);
  });

  it('runs runLiveCompareReg6Scan directly from raw binary imageBuffer without base64', async () => {
    const imgBuf = await sharp({
      create: { width: 64, height: 64, channels: 3, background: { r: 200, g: 120, b: 80 } },
    }).jpeg({ quality: 80 }).toBuffer();
    const res = await runLiveCompareReg6Scan({
      imageBuffer: imgBuf,
      frameId: 'bin_test_1',
      providers: {
        primary: { name: 'vercel', baseUrl: 'https://example.invalid/v1', apiKey: 'k', model: 'm' },
        fallback: null,
      },
      fetchFn: (async () => {
        const chunk = JSON.stringify({
          choices: [{ delta: { content: '{"items":[{"n":"soup","c":0.9,"edible":true,"cat":"pantry_ingredient","b":[100,100,800,800]}],"unreadable":[]}' } }],
        });
        return new Response(`data: ${chunk}\n\ndata: [DONE]\n\n`, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }) as typeof fetch,
    });
    expect(res.frame_id).toBe('bin_test_1');
    if (res.items.length < 1) console.log('RES:', JSON.stringify(res));
    expect(res.items.length).toBeGreaterThanOrEqual(1);
    expect(res.items[0].name).toBe('soup');
  });
});
