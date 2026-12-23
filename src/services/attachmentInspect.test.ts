import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';

import sharp from 'sharp';
import { describe, expect, it } from 'vitest';

import { DERIVE_LIMITS, deriveImage, INSPECT_LIMITS, inspectAttachment, InspectionBusy, MAX_FILE, RENDER_LIMITS, renderPages } from './attachmentInspect';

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

// ADR-012 5C.2 (proposal §0): the copy a model may receive.
describe('derived image copy', () => {
  const flat = (width: number, height: number, format: 'png' | 'jpeg') => sharp({ create: { width, height, channels: 3, background: 'red' } })[format]().toBuffer();
  // Incompressible pixels, half transparent.
  const noise = (side: number, channels: 3 | 4 = 3) => {
    const raw = Buffer.alloc(side * side * channels);
    for (let at = 0, seed = 1; at < raw.length; at++) {
      seed = (seed * 48271) % 2147483647;
      raw[at] = seed & 255;
    }
    return sharp(raw, { raw: { width: side, height: side, channels } }).png().toBuffer();
  };
  const read = async (result: Awaited<ReturnType<typeof deriveImage>>) => {
    if ('rejected' in result) {
      throw new Error(result.rejected);
    }
    const { width, height, format } = await sharp(result.data).metadata();
    return { type: result.type, format, width, height, bytes: result.data.length };
  };

  it('returns a small image unchanged', async () => {
    const source = await flat(100, 50, 'png');
    const result = await deriveImage('png', source);

    expect('data' in result && result.data.equals(source)).toBe(true);
  });

  it.each(['png', 'jpeg'] as const)('limits the long edge of a %s to 2576 in its own format', async (format) => {
    expect(await read(await deriveImage(format, await flat(4000, 2000, format)))).toMatchObject({ type: format, format, width: 2576, height: 1288 });
  });

  it('re-encodes a PNG that stays over 5 MB as JPEG on white', async () => {
    const source = await noise(1700, 4);

    expect(source.length).toBeGreaterThan(DERIVE_LIMITS.sent);

    const result = await read(await deriveImage('png', source));

    expect(result).toMatchObject({ type: 'jpeg', format: 'jpeg', width: 1700 });
    expect(result.bytes).toBeLessThanOrEqual(DERIVE_LIMITS.sent);

    // Fully transparent but noisy: large as PNG, plain white once flattened.
    const hidden = Buffer.from(await sharp(await noise(600, 4)).raw().toBuffer());
    for (let at = 3; at < hidden.length; at += 4) {
      hidden[at] = 0;
    }
    const clear = await sharp(hidden, { raw: { width: 600, height: 600, channels: 4 } }).png().toBuffer();
    const white = await deriveImage('png', clear, { ...DERIVE_LIMITS, sent: 100_000 });

    expect('data' in white && (await sharp(white.data).raw().toBuffer())[0]).toBeGreaterThan(250);
  }, 30_000);

  it('steps down to 2048, then gives up', async () => {
    const source = await noise(2600);
    const sizes = async (edge: number) => (await sharp(source).resize({ width: edge, height: edge, fit: 'inside' }).jpeg({ quality: 90 }).toBuffer()).length;
    const between = Math.floor((await sizes(2576) + await sizes(2048)) / 2);

    expect(await read(await deriveImage('png', source, { ...DERIVE_LIMITS, sent: between }))).toMatchObject({ type: 'jpeg', width: 2048, height: 2048 });
    expect(await deriveImage('png', source, { ...DERIVE_LIMITS, sent: 1000 })).toEqual({ rejected: 'size' });
  }, 60_000);

  it('is bounded like inspection', async () => {
    const source = await flat(3000, 3000, 'jpeg');

    expect(await deriveImage('jpeg', source, { ...DERIVE_LIMITS, timeout: 1 })).toEqual({ rejected: 'malformed' });
  });
});

// ADR-012 5C.2 (simplification §5): page images of a scanned PDF. Every image stream is generated here.
type Picture = { width: number; height: number; filter: string; data: Buffer; space?: 'DeviceGray' | 'DeviceRGB'; bits?: number; parameters?: string; draw?: string };

// One page per picture, drawn large, or a page of text.
function scanned(pages: (Picture | string)[], rewrite = (body: string) => body) {
  const extra: string[] = [];
  const kids = pages.map((page, i) => {
    const at = 100 + i * 3;
    const content = typeof page === 'string' ? `BT /F1 12 Tf 1 0 0 1 10 700 Tm (${page}) Tj ET` : page.draw ?? 'q 512 0 0 692 50 50 cm /Im Do Q';
    const resources = typeof page === 'string' ? '/Font << /F1 3 0 R >>' : `/XObject << /Im ${at + 1} 0 R >>`;
    extra[i * 3] = `<< /Type /Page /Parent 500 0 R /MediaBox [0 0 612 792] /Resources << ${resources} >> /Contents ${at + 2} 0 R >>`;
    extra[i * 3 + 1] = typeof page === 'string'
      ? '<< >>'
      : `<< /Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height} /ColorSpace /${page.space ?? 'DeviceGray'} /BitsPerComponent ${page.bits ?? 8} /Filter /${page.filter} ${page.parameters ?? ''} /Length ${page.data.length} >>\nstream\n${page.data.toString('latin1')}\nendstream`;
    extra[i * 3 + 2] = `<< /Length ${content.length} >>\nstream\n${content}\nendstream`;
    return `${at} 0 R`;
  });
  const objects = ['<< /Type /Catalog /Pages 500 0 R >>', '<< >>', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  const numbered = new Map<number, string>(objects.map((value, i) => [i + 1, value]));
  extra.forEach((value, i) => numbered.set(100 + i, value));
  numbered.set(500, `<< /Type /Pages /Count ${pages.length} /Kids [${kids.join(' ')}] >>`);
  let body = '%PDF-1.7\n';
  const offsets = new Map<number, number>();
  for (const [number, value] of numbered) {
    offsets.set(number, body.length);
    body += `${number} 0 obj\n${value}\nendobj\n`;
  }
  const start = body.length;
  body += 'xref\n0 501\n';
  for (let number = 0; number < 501; number++) {
    body += offsets.has(number) ? `${String(offsets.get(number)).padStart(10, '0')} 00000 n \n` : '0000000000 65535 f \n';
  }
  body += `trailer\n<< /Size 501 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
  return Buffer.from(rewrite(body), 'latin1');
}

// Black columns 8 to 23 of 32, as CCITT group 4.
const G4 = (() => {
  const bits = `001${'10011'}${'0000010111'}1${'111'.repeat(31)}${'000000000001'.repeat(2)}`;
  return Buffer.from(bits.padEnd(Math.ceil(bits.length / 8) * 8, '0').match(/.{8}/g)!.map(byte => Number.parseInt(byte, 2)));
})();

// A page information segment and one generic region coded as MMR.
const JBIG2 = (() => {
  const u32 = (value: number) => {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(value);
    return bytes;
  };
  const segment = (number: number, type: number, data: Buffer) => Buffer.concat([u32(number), Buffer.from([type, 0, 1]), u32(data.length), data]);
  return Buffer.concat([
    segment(0, 48, Buffer.concat([u32(32), u32(32), u32(0), u32(0), Buffer.from([0, 0, 0])])),
    segment(1, 38, Buffer.concat([u32(32), u32(32), u32(0), u32(0), Buffer.from([0, 1]), G4])),
  ]);
})();

const bilevel = { width: 32, height: 32, bits: 1 };
const ccitt: Picture = { ...bilevel, filter: 'CCITTFaxDecode', data: G4, parameters: '/DecodeParms << /K -1 /Columns 32 /Rows 32 >>' };
const jbig2: Picture = { ...bilevel, filter: 'JBIG2Decode', data: JBIG2 };
const photo = async (side = 64): Promise<Picture> => ({
  width: side,
  height: side,
  space: 'DeviceRGB',
  filter: 'DCTDecode',
  data: await sharp({ create: { width: side, height: side, channels: 3, background: 'white' } })
    .composite([{ input: { create: { width: side / 2, height: side / 2, channels: 3, background: 'black' } } }]).jpeg().toBuffer(),
});
// The darkest and the average grey of a rendered page.
const ink = async (data: string) => {
  const [channel] = (await sharp(Buffer.from(data, 'base64')).greyscale().stats()).channels;
  return { min: channel!.min, mean: channel!.mean };
};
const pagesOf = (result: Awaited<ReturnType<typeof renderPages>>) => {
  if ('rejected' in result) {
    throw new Error(result.rejected);
  }
  return result.pages;
};

describe('scanned page images', () => {
  it.each([['JPEG', photo], ['CCITT', async () => ccitt], ['JBIG2', async () => jbig2]] as const)('renders a %s scan non-blank at the long edge', async (_, picture) => {
    const [page] = pagesOf(await renderPages(scanned([await picture()]), [1]));
    const meta = await sharp(Buffer.from(page!.data, 'base64')).metadata();

    expect([page!.page, meta.format, meta.height]).toEqual([1, 'png', 2576]);
    expect((await ink(page!.data)).min).toBeLessThan(30);
  }, 30_000);

  it('renders only the pages asked for, in order, and text pages as glyphs', async () => {
    const file = scanned([await photo(), 'Printed words', ccitt]);
    const found = pagesOf(await renderPages(file, [3, 2]));

    expect(found.map(page => page.page)).toEqual([3, 2]);
    // The standard fonts are readable under the permission model.
    expect((await ink(found[1]!.data)).min).toBeLessThan(100);
    expect(await renderPages(file, [4])).toEqual({ rejected: 'pages' });
  }, 30_000);

  it.each([
    ['a JPEG 2000 image', { width: 32, height: 32, filter: 'JPXDecode', data: Buffer.from('0000000c6a5020200d0a870a', 'hex') }],
    ['an undecodable JPEG', { width: 32, height: 32, filter: 'DCTDecode', data: Buffer.from('not a jpeg at all') }],
    ['an undecodable JBIG2 image', { ...bilevel, filter: 'JBIG2Decode', data: Buffer.from('garbage garbage') }],
    ['an image over the pixel limit', { width: 5000, height: 5000, filter: 'FlateDecode', data: deflateSync(Buffer.alloc(1024)) }],
    ['short uncompressed image data', { width: 32, height: 32, filter: 'FlateDecode', data: deflateSync(Buffer.alloc(32 * 8)) }],
  ] as [string, Picture][])('refuses the whole file for %s: no page image leaves', async (_, broken) => {
    expect(await renderPages(scanned([await photo(), broken]), [1, 2])).toEqual({ rejected: 'malformed' });
  }, 30_000);

  it.each([
    ['a missing image object', (body: string) => body.replace('/Im 101 0 R', '/Im 999 0 R')],
    ['an undeclared image name', (body: string) => body.replace('/Im Do', '/Xx Do')],
    ['a file that is not a PDF', () => '%PDF-1.7 nothing'],
  ])('refuses %s', async (_, rewrite) => {
    expect(await renderPages(scanned([await photo()], rewrite), [1])).toEqual({ rejected: 'malformed' });
  }, 30_000);

  // An inline image and a stencil mask fail on their own paths, with their own warnings.
  it.each([
    ['an undecodable inline image', { ...bilevel, filter: 'FlateDecode', data: Buffer.alloc(0), draw: 'q 512 0 0 692 50 50 cm BI /W 8 /H 8 /CS /G /BPC 8 /F /DCTDecode ID not-a-jpeg EI Q' }],
    ['an undecodable image mask', { ...bilevel, filter: 'DCTDecode', data: Buffer.from('not a jpeg at all'), parameters: '/ImageMask true' }],
  ] as [string, Picture][])('refuses the whole file for %s: no page image leaves', async (_, broken) => {
    expect(await renderPages(scanned([await photo(), broken]), [1, 2])).toEqual({ rejected: 'malformed' });
  }, 30_000);

  // Documents a limitation, not a safeguard: the locked decoders pad truncated data without a public sign, so
  // the page renders partly blank and counts as read (simplification §5, open).
  it('LIMITATION: a truncated JPEG scan is accepted and renders partly blank', async () => {
    const whole = await photo();
    const cut: Picture = { ...whole, data: whole.data.subarray(0, whole.data.length - 60) };
    const [sound] = pagesOf(await renderPages(scanned([whole]), [1]));
    const [damaged] = pagesOf(await renderPages(scanned([cut]), [1]));
    const [before, after] = [await ink(sound!.data), await ink(damaged!.data)];

    expect(before.min).toBeLessThan(30);
    // The black corner is gone: mid grey is the darkest left.
    expect(after.min).toBeGreaterThan(100);
  }, 30_000);

  it('uses JPEG for a page over 5 MiB and 2048 when the images pass 16 MiB together', async () => {
    const raw = Buffer.alloc(1536 * 1980 * 3);
    for (let at = 0, seed = 1; at < raw.length; at++) {
      seed = (seed * 48271) % 2147483647;
      raw[at] = seed & 255;
    }
    const data = await sharp(raw, { raw: { width: 1536, height: 1980, channels: 3 } }).jpeg({ quality: 100 }).toBuffer();
    const noisy: Picture = { width: 1536, height: 1980, space: 'DeviceRGB', filter: 'DCTDecode', data };
    const patient = { ...RENDER_LIMITS, timeout: 60_000 };
    const [one] = pagesOf(await renderPages(scanned([noisy]), [1], patient));
    const meta = await sharp(Buffer.from(one!.data, 'base64')).metadata();

    expect([meta.format, meta.height]).toEqual(['jpeg', 2576]);

    // Eight pages showing the one noisy image.
    const numbers = [1, 2, 3, 4, 5, 6, 7, 8];
    const file = scanned([noisy, ...numbers.slice(1).map(() => ccitt)], body => body.replace(/\/Im \d+ 0 R/g, '/Im 101 0 R'));
    const many = pagesOf(await renderPages(file, numbers, patient));
    const sizes = many.map(page => Buffer.from(page.data, 'base64').length);

    expect(sizes).toHaveLength(8);
    expect(sizes.reduce((sum, size) => sum + size)).toBeLessThanOrEqual(16 * 1024 * 1024);
    expect((await sharp(Buffer.from(many[0]!.data, 'base64')).metadata()).height).toBe(2048);
  }, 180_000);

  it('is bounded by time, memory and the shared two slots', async () => {
    const file = scanned([await photo()]);

    expect(RENDER_LIMITS.timeout).toBe(8_000);
    expect(await renderPages(file, [1], { ...RENDER_LIMITS, timeout: 1 })).toEqual({ rejected: 'malformed' });
    expect(await renderPages(file, [1], { ...RENDER_LIMITS, memory: 1 })).toEqual({ rejected: 'malformed' });

    const first = renderPages(file, [1]);
    const second = inspectAttachment('pdf', file);

    await expect(renderPages(file, [1])).rejects.toBeInstanceOf(InspectionBusy);

    await Promise.all([first, second]);
  }, 30_000);
});
