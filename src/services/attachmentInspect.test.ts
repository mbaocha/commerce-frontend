import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';

import sharp from 'sharp';
import { describe, expect, it } from 'vitest';

import { INSPECT_LIMITS, inspectAttachment, MAX_FILE } from './attachmentInspect';

// ADR-012 5C.1 (MM-A05). Every file is generated here; no real document is used.

type Options = { root?: string; page?: string; extra?: string[]; text?: string[]; trailer?: string };

// A minimal PDF with a correct cross-reference table. `extra` objects start at number 100.
function pdf({ root = '', page = '', extra = [], text = ['Hello form'], trailer = '' }: Options = {}) {
  const objects = new Map<number, string>();
  const kids = text.map((_, i) => 10 + i);
  objects.set(1, `<< /Type /Catalog /Pages 2 0 R ${root} >>`);
  objects.set(2, `<< /Type /Pages /Count ${text.length} /Kids [${kids.map(n => `${n} 0 R`).join(' ')}] >>`);
  objects.set(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  text.forEach((value, i) => {
    // Newlines separate lines; text off the page is not extracted, so each line stays narrow.
    const content = value ? `BT /F1 1 Tf ${value.split('\n').map((line, n) => `1 0 0 1 10 ${700 - n * 10} Tm (${line}) Tj`).join(' ')} ET` : '';
    objects.set(10 + i, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${30 + i} 0 R ${i ? '' : page} >>`);
    objects.set(30 + i, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  });
  extra.forEach((value, i) => objects.set(100 + i, value));
  let body = '%PDF-1.7\n';
  const offsets = new Map<number, number>();
  for (const [number, value] of objects) {
    offsets.set(number, body.length);
    body += `${number} 0 obj\n${value}\nendobj\n`;
  }
  const size = Math.max(...objects.keys()) + 1;
  const start = body.length;
  body += `xref\n0 ${size}\n`;
  for (let number = 0; number < size; number++) {
    body += offsets.has(number) ? `${String(offsets.get(number)).padStart(10, '0')} 00000 n \n` : '0000000000 65535 f \n';
  }
  body += `trailer\n<< /Size ${size} /Root 1 0 R ${trailer} >>\nstartxref\n${start}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

// An object stream holding one dictionary; `type` is optional, as readers locate it by /N and /First.
function objectStream(inner: string, { type = '/Type /ObjStm', filter = '/Filter /FlateDecode' } = {}) {
  const head = '200 0 ';
  const data = filter.includes('Flate') ? deflateSync(Buffer.from(head + inner, 'latin1')) : Buffer.from(head + inner, 'latin1');
  return `<< ${type} /N 1 /First ${head.length} ${filter} /Length ${data.length} >>\nstream\n${data.toString('latin1')}\nendstream`;
}

// Standard security handler, revision 2, with the empty user password.
function encrypted() {
  const pad = Buffer.from('28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a', 'hex');
  const md5 = (value: Buffer) => createHash('md5').update(value).digest();
  const rc4 = (key: Buffer, data: Buffer) => {
    const s = Array.from({ length: 256 }, (_, i) => i);
    for (let i = 0, j = 0; i < 256; i++) {
      j = (j + s[i]! + key[i % key.length]!) % 256;
      [s[i], s[j]] = [s[j]!, s[i]!];
    }
    let i = 0;
    let j = 0;
    return Buffer.from(data.map((byte) => {
      i = (i + 1) % 256;
      j = (j + s[i]!) % 256;
      [s[i], s[j]] = [s[j]!, s[i]!];
      return byte ^ s[(s[i]! + s[j]!) % 256]!;
    }));
  };
  const id = md5(Buffer.from('id'));
  const owner = rc4(md5(pad).subarray(0, 5), pad);
  const permissions = Buffer.alloc(4);
  permissions.writeInt32LE(-4);
  const key = md5(Buffer.concat([pad, owner, permissions, id])).subarray(0, 5);
  return pdf({
    text: [''],
    extra: [`<< /Filter /Standard /V 1 /R 2 /O <${owner.toString('hex')}> /U <${rc4(key, pad).toString('hex')}> /P -4 >>`],
    trailer: `/Encrypt 100 0 R /ID [<${id.toString('hex')}> <${id.toString('hex')}>]`,
  });
}

const inspect = (bytes: Buffer) => inspectAttachment('pdf', bytes);
const action = (kind: string) => `<< /S /${kind} /F (x) /JS (x) >>`;

describe('PDF checks', () => {
  it('returns one text string per page, empty for an empty page, under the permission model', async () => {
    const result = await inspect(pdf({ text: ['First page', '', 'Third page'] }));

    expect(result).toMatchObject({ type: 'pdf', pages: 3, chars: 20, text: ['First page', '', 'Third page'] });
  });

  it('accepts links, form fields without actions and a page-destination open action', async () => {
    const result = await inspect(pdf({
      root: '/OpenAction [10 0 R /Fit] /AcroForm << /Fields [101 0 R] >>',
      page: '/Annots [100 0 R 101 0 R]',
      extra: [
        '<< /Type /Annot /Subtype /Link /Rect [0 0 1 1] /A << /S /URI /URI (https://example.com/JS/AA) >> >>',
        '<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /Rect [0 0 1 1] >>',
      ],
    }));

    expect(result).toMatchObject({ type: 'pdf', pages: 1 });
  });

  it.each([
    ['document JavaScript', { root: '/Names << /JavaScript << /Names [(a) 100 0 R] >> >>', extra: ['<< /S /JavaScript /JS (app.alert\\(1\\)) >>'] }],
    ['an escaped name', { extra: ['<< /S /J#61vaScript >>'] }],
    ['JavaScript hidden in an object stream', { extra: [objectStream('<< /S /JavaScript >>')] }],
    ['an object stream without /Type', { extra: [objectStream('<< /S /Launch >>', { type: '' })] }],
    ['an uncompressed object stream', { extra: [objectStream('<< /S /SubmitForm >>', { filter: '' })] }],
    ['an associated file without /Type', { root: '/AF [100 0 R]', extra: ['<< /Type /Filespec /F (a) /EF << /F 101 0 R >> >>', '<< /Length 1 >>\nstream\nx\nendstream'] }],
    ['an associated file in an object stream', { extra: [objectStream('<< /Type /Filespec /F (a) /EF << /F 101 0 R >> >>')] }],
    ['a Rendition action', { extra: [action('Rendition')] }],
    ['a Movie action', { extra: [action('Movie')] }],
    ['a Sound action', { extra: [action('Sound')] }],
    ['a 3D annotation', { extra: ['<< /Subtype /3D >>'] }],
    ['an instantiation trigger', { extra: ['<< /OnInstantiate 1 0 R >>'] }],
    ['an additional action', { root: '/AA << >>' }],
    ['a remote go-to', { extra: ['<< /S /GoToR >>'] }],
    ['a FileAttachment annotation', { page: '/Annots [100 0 R]', extra: ['<< /Type /Annot /Subtype /FileAttachment /Rect [0 0 1 1] >>'] }],
    ['a RichMedia annotation', { extra: ['<< /Subtype /RichMedia >>'] }],
    ['an XFA form', { extra: ['<< /XFA 1 0 R >>'] }],
    ['a named open action', { root: '/OpenAction << /S /Named /N /Print >>' }],
  ] as [string, Options][])('refuses %s', async (_, options) => {
    expect(await inspect(pdf(options))).toEqual({ rejected: 'active' });
  });

  it('refuses a predictor or a second filter on an object stream', async () => {
    for (const filter of ['/Filter /FlateDecode /DecodeParms << /Predictor 12 >>', '/Filter [/ASCIIHexDecode /FlateDecode]', '/Filter /ASCII85Decode']) {
      expect(await inspect(pdf({ extra: [objectStream('<< >>', { filter })] }))).toEqual({ rejected: 'unsupported' });
    }
  });

  it('refuses encryption with an empty password', async () => {
    expect(await inspect(encrypted())).toEqual({ rejected: 'encrypted' });
  });

  it('refuses more than 10 pages and more than 60,000 characters of text, never truncating', async () => {
    expect(await inspect(pdf({ text: Array.from({ length: 10 }, () => 'a') }))).toMatchObject({ pages: 10 });
    expect(await inspect(pdf({ text: Array.from({ length: 11 }, () => 'a') }))).toEqual({ rejected: 'pages' });

    // The limit counts the text; its JSON is longer.
    const full = Array.from({ length: 10 }, () => [...Array.from({ length: 7 }, () => 'a'.repeat(750)), 'a'.repeat(743)].join('\n'));
    const accepted = await inspect(pdf({ text: full }));

    expect(accepted).toMatchObject({ chars: 60000, text: full });
    expect(JSON.stringify((accepted as { text: string[] }).text).length).toBeGreaterThan(60000);
    expect(await inspect(pdf({ text: [...full.slice(1), `${full[0]}a`] }))).toEqual({ rejected: 'text' });
  }, 30000);

  it('refuses a spoofed type, a signature not at offset 0, damage and oversize before storage', async () => {
    const good = pdf();

    expect(await inspectAttachment('png', good)).toEqual({ rejected: 'type' });
    expect(await inspect(Buffer.concat([Buffer.from('GIF89a'), good]))).toEqual({ rejected: 'type' });
    expect(await inspect(Buffer.from('%PDF-1.7\nnothing'))).toEqual({ rejected: 'malformed' });
    expect(await inspect(Buffer.alloc(MAX_FILE + 1, '%PDF-'))).toEqual({ rejected: 'size' });
    expect(await inspect(Buffer.alloc(0))).toEqual({ rejected: 'size' });
  });

  it('kills the child on its time or memory bound', async () => {
    expect(await inspectAttachment('pdf', pdf(), { ...INSPECT_LIMITS, timeout: 20 })).toEqual({ rejected: 'malformed' });

    const bomb = pdf({ extra: [objectStream(`<< /S /${'a'.repeat(8_000_000)} >>`)] });

    expect(await inspectAttachment('pdf', bomb, { ...INSPECT_LIMITS, memory: 40 * 1024 * 1024 })).toEqual({ rejected: 'malformed' });
  });

  it('refuses an object stream that inflates past its bound', async () => {
    expect(await inspect(pdf({ extra: [objectStream(' '.repeat(17 * 1024 * 1024))] }))).toEqual({ rejected: 'malformed' });
  });
});

describe('image checks', () => {
  const image = (width: number, height: number) => sharp({ create: { width, height, channels: 3, background: 'red' } });

  it.each(['png', 'jpeg'] as const)('re-encodes a %s as %s, applying orientation and dropping metadata', async (type) => {
    const source = await image(4, 2).withMetadata({ orientation: 6 }).withExif({ IFD0: { Copyright: 'private-note' } }).toFormat(type).toBuffer();
    const tagged = await sharp(source).withMetadata({ orientation: 6 }).toFormat(type).toBuffer();
    const result = await inspectAttachment(type, tagged) as { data: Buffer; pages: number };
    const metadata = await sharp(result.data).metadata();

    expect(result.pages).toBe(1);
    expect(metadata).toMatchObject({ format: type, width: 2, height: 4 });
    expect(metadata.exif).toBeUndefined();
    expect(metadata.orientation).toBeUndefined();
  });

  it('refuses more than 16 megapixels, animation and a damaged image', async () => {
    expect(await inspectAttachment('png', await image(4001, 4000).png().toBuffer())).toEqual({ rejected: 'pixels' });

    const png = await image(2, 2).png().toBuffer();
    const animated = Buffer.concat([png.subarray(0, 33), Buffer.from([0, 0, 0, 8]), Buffer.from('acTL'), Buffer.alloc(12), png.subarray(33)]);

    expect(await inspectAttachment('png', animated)).toEqual({ rejected: 'unsupported' });
    expect(await inspectAttachment('png', png.subarray(0, 20))).toEqual({ rejected: 'malformed' });
    expect(await inspectAttachment('jpeg', png)).toEqual({ rejected: 'type' });
  });
});
