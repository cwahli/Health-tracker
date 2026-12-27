/**
 * #998 PR B — Zero-dependency binary-safe multipart/form-data parser.
 *
 * Parses `express.raw({ type: 'multipart/form-data', limit: '15mb' })` buffers
 * without converting binary JPEG payloads through UTF-8 strings (so 0x00, 0xFF,
 * CRLF, and embedded `--` bytes remain bit-for-bit intact).
 */

export interface MultipartFilePart {
  name: string;
  filename?: string;
  contentType: string;
  data: Buffer;
}

export interface ParsedMultipartFormData {
  fields: Record<string, string>;
  files: MultipartFilePart[];
}

const CRLF = Buffer.from('\r\n');
const HEADER_SEP = Buffer.from('\r\n\r\n');

export function extractMultipartBoundary(contentType: string): string | null {
  const ct = String(contentType || '');
  if (!/multipart\/form-data/i.test(ct)) return null;
  const m = ct.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  const boundary = (m?.[1] || m?.[2] || '').trim();
  return boundary.length > 0 ? boundary : null;
}

function parseDispositionParam(headerLine: string, key: string): string | undefined {
  const re = new RegExp(`${key}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, 'i');
  const m = headerLine.match(re);
  if (!m) return undefined;
  return m[1] !== undefined ? m[1] : m[2];
}

export function parseMultipartFormData(body: Buffer, contentType: string): ParsedMultipartFormData {
  if (!Buffer.isBuffer(body)) {
    throw new Error('multipart body must be a Buffer');
  }
  const boundary = extractMultipartBoundary(contentType);
  if (!boundary) {
    throw new Error('Missing multipart/form-data boundary');
  }

  const delimiter = Buffer.from(`--${boundary}`);
  const fields: Record<string, string> = {};
  const files: MultipartFilePart[] = [];

  let pos = body.indexOf(delimiter, 0);
  if (pos < 0) {
    throw new Error('Multipart boundary not found in body');
  }

  while (pos >= 0) {
    const afterDelim = pos + delimiter.length;
    // Closing delimiter `--boundary--`
    if (body.subarray(afterDelim, afterDelim + 2).toString('ascii') === '--') {
      break;
    }

    let partStart = afterDelim;
    if (body.subarray(partStart, partStart + 2).equals(CRLF)) {
      partStart += 2;
    } else if (body[partStart] === 0x0a) {
      partStart += 1;
    }

    const nextBoundary = body.indexOf(delimiter, partStart);
    if (nextBoundary < 0) break;

    let partEnd = nextBoundary;
    if (partEnd >= 2 && body.subarray(partEnd - 2, partEnd).equals(CRLF)) {
      partEnd -= 2;
    } else if (partEnd >= 1 && body[partEnd - 1] === 0x0a) {
      partEnd -= 1;
    }

    const headerEnd = body.indexOf(HEADER_SEP, partStart);
    if (headerEnd >= 0 && headerEnd < partEnd) {
      const headerText = body.subarray(partStart, headerEnd).toString('utf8');
      const content = body.subarray(headerEnd + HEADER_SEP.length, partEnd);
      const headerLines = headerText.split(/\r?\n/);
      let name = '';
      let filename: string | undefined;
      let partContentType = 'application/octet-stream';
      for (const line of headerLines) {
        const idx = line.indexOf(':');
        if (idx < 0) continue;
        const hName = line.slice(0, idx).trim().toLowerCase();
        const hVal = line.slice(idx + 1).trim();
        if (hName === 'content-disposition') {
          name = parseDispositionParam(hVal, 'name') || '';
          filename = parseDispositionParam(hVal, 'filename');
        } else if (hName === 'content-type' && hVal) {
          partContentType = hVal;
        }
      }
      if (name) {
        if (filename !== undefined) {
          files.push({
            name,
            filename,
            contentType: partContentType,
            data: Buffer.from(content),
          });
        } else {
          fields[name] = content.toString('utf8');
        }
      }
    }

    pos = nextBoundary;
  }

  return { fields, files };
}
