import { Buffer } from 'node:buffer';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';

import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';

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

  // Documents a limitation, not a safeguard (D4): pdf.js pads short Flate data without any sign. This file was
  // refused before the image check was corrected, only because that check refused every Flate image.
  it('LIMITATION: short Flate image data is padded, accepted and renders', async () => {
    const short: Picture = { width: 32, height: 32, filter: 'FlateDecode', data: deflateSync(Buffer.alloc(32 * 8, 255)) };
    const [page] = pagesOf(await renderPages(scanned([short]), [1]));

    // The 8 rows given are white; the 24 missing ones come out black.
    expect((await ink(page!.data)).mean).toBeLessThan(200);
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

    // Eight pages showing the one noisy image, then a Flate page that is painted again at the smaller edge.
    const numbers = [1, 2, 3, 4, 5, 6, 7, 8, 9];
    const flat: Picture = { width: 32, height: 32, filter: 'FlateDecode', data: deflateSync(Buffer.alloc(32 * 32)) };
    const file = scanned([noisy, ...numbers.slice(1, 8).map(() => ccitt), flat], body => body.replace(/\/Im (?!125 )\d+ 0 R/g, '/Im 101 0 R'));
    const many = pagesOf(await renderPages(file, numbers, patient));
    const sizes = many.map(page => Buffer.from(page.data, 'base64').length);

    expect(sizes).toHaveLength(9);
    expect((await ink(many[8]!.data)).min).toBeLessThan(30);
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

// ADR-012 5C.2 correction.

// Black in the upper left quarter, white elsewhere.
const quarter = (width: number, height: number, channels: 1 | 3) => {
  const raw = Buffer.alloc(width * height * channels, 255);
  for (let y = 0; y < height / 2; y++) {
    raw.fill(0, y * width * channels, (y * width + width / 2) * channels);
  }
  return raw;
};
const flate = (width: number, channels: 1 | 3 = 1): Picture => ({ width, height: width, space: channels === 3 ? 'DeviceRGB' : 'DeviceGray', filter: 'FlateDecode', data: deflateSync(quarter(width, width, channels)) });
const oneBit: Picture = { width: 1600, height: 1600, bits: 1, filter: 'FlateDecode', data: deflateSync(Buffer.alloc(200 * 1600, 0x0F)) };
// Every page shows the first page's image.
const shared = (body: string) => body.replace(/\/Im \d+ 0 R/g, '/Im 101 0 R');
const patient = { ...RENDER_LIMITS, timeout: 60_000 };

const darkest = async (result: Awaited<ReturnType<typeof renderPages>>) => Promise.all(pagesOf(result).map(async page => (await ink(page.data)).min));

describe('Flate page images', () => {
  it.each([
    ['grey', () => [flate(32)]],
    ['a large grey', () => [flate(1000)]],
    ['RGB', () => [flate(1000, 3)]],
    ['a 2480 px RGB', () => [flate(2480, 3)]],
    ['1-bit', () => [oneBit]],
    ['several', () => [flate(600), flate(700, 3), oneBit, ccitt, jbig2]],
    ['an image repeated on one page', () => [{ ...flate(600), draw: 'q 200 0 0 200 50 500 cm /Im Do Q q 200 0 0 200 300 500 cm /Im Do Q q 200 0 0 200 50 200 cm /Im Do Q' }]],
  ] as [string, () => Picture[]][])('renders %s scan non-blank', async (_, make) => {
    const pages = make();
    const found = await darkest(await renderPages(scanned(pages), pages.map((_, i) => i + 1), patient));

    expect(found).toHaveLength(pages.length);
    expect(Math.max(...found)).toBeLessThan(30);
  }, 90_000);

  it('renders one image shared across pages', async () => {
    const found = await darkest(await renderPages(scanned([flate(1000), flate(32), flate(32), flate(32)], shared), [1, 2, 3, 4]));

    expect(found).toHaveLength(4);
    expect(Math.max(...found)).toBeLessThan(30);
  }, 30_000);
});

// A copy of the script with faults or diagnostics written into it, run by the real service function.
const SOURCE = readFileSync(path.join(process.cwd(), 'scripts', 'attachment-inspect.mjs'), 'utf8');
const AFTER_RENDER = '    const list = renderedList(page);\n';
const REFUSAL = '    if (!list || missing(page, list) || failures.length) {\n';
const made: string[] = [];

function altered(...changes: [string, string][]) {
  let source = SOURCE;
  for (const [from, to] of changes) {
    expect(source.split(from)).toHaveLength(2);

    source = source.replace(from, () => to);
  }
  const root = mkdtempSync(path.join(tmpdir(), 'attachment-render-'));
  mkdirSync(path.join(root, 'scripts'));
  writeFileSync(path.join(root, 'scripts', 'attachment-inspect.mjs'), source);
  symlinkSync(realpathSync(path.join(process.cwd(), 'node_modules')), path.join(root, 'node_modules'));
  made.push(root);
  return root;
}

// The service reads the script's place from the working directory before its first await.
function renderIn(root: string, bytes: Buffer, pages = [1], limits = RENDER_LIMITS) {
  const spy = vi.spyOn(process, 'cwd').mockReturnValue(root);
  try {
    return renderPages(bytes, pages, limits);
  } finally {
    spy.mockRestore();
  }
}

afterEach(() => {
  for (const root of made.splice(0)) {
    unlinkSync(path.join(root, 'scripts', 'attachment-inspect.mjs'));
    unlinkSync(path.join(root, 'node_modules'));
    rmdirSync(path.join(root, 'scripts'));
    rmdirSync(root);
  }
});

describe('the rendered image check', () => {
  const NO_CHECK: [string, string] = [REFUSAL, '    if (!list || failures.length) {\n'];

  // No file was found that leaves an image absent without a warning, so the object store is faulted here.
  it.each([
    ['absent', '    page.objs.clear();\n'],
    ['null', '    const read = page.objs.get.bind(page.objs);\n    page.objs.get = id => (read(id), null);\n'],
  ])('alone refuses a painted image that is %s', async (_, fault) => {
    const file = scanned([flate(600)]);

    expect(await renderIn(altered([AFTER_RENDER, fault + AFTER_RENDER]), file)).toEqual({ rejected: 'malformed' });
    // Without the check the same fault goes unnoticed.
    expect(pagesOf(await renderIn(altered([AFTER_RENDER, fault + AFTER_RENDER], NO_CHECK), file))).toHaveLength(1);
  }, 30_000);

  it.each([
    ['is gone', '    page._intentStates = undefined;\n'],
    ['is another kind of object', '    page._intentStates = new Set(page._intentStates.values());\n'],
    ['holds a second render', '    page._intentStates.set(\'other\', {});\n'],
    ['holds an unfinished list', '    [...page._intentStates.values()][0].operatorList.lastChunk = false;\n'],
  ])('fails closed when the private render state %s', async (_, change) => {
    expect(await renderIn(altered([AFTER_RENDER, change + AFTER_RENDER]), scanned([flate(32)]))).toEqual({ rejected: 'malformed' });
  }, 30_000);

  // `_intentStates` and the warning texts are private to these exact versions: check both before changing them.
  it('is written for the locked pdf.js', async () => {
    const { getResolvedPDFJS } = await import('unpdf');
    const manifest = (name: string) => JSON.parse(readFileSync(path.join(process.cwd(), name), 'utf8'));

    expect((await getResolvedPDFJS()).version).toBe('5.6.205');
    expect(manifest('node_modules/unpdf/package.json').version).toBe('1.6.2');
    expect(manifest('node_modules/pdfjs-dist/package.json').version).toBe('5.4.296');
    expect(manifest('package.json').dependencies['pdfjs-dist']).toBe('5.4.296');
  });

  it('refuses each bad image for its own reason', async () => {
    const root = altered([REFUSAL, `    if (list) {\n      process.stderr.write(JSON.stringify({ missing: missing(page, list), failures }));\n    }\n${REFUSAL}`]);
    const why = async (picture: Picture, rewrite?: (body: string) => string) => new Promise<{ missing: boolean; failures: string[] }>((resolve) => {
      const child = execFile(process.execPath, [path.join(root, 'scripts', 'attachment-inspect.mjs'), 'pdf', 'render:1'], { maxBuffer: 24 * 1024 * 1024 }, (_, __, stderr) => resolve(JSON.parse(stderr.slice(stderr.indexOf('{"missing"'), stderr.lastIndexOf(']}') + 2))));
      child.stdin!.end(scanned([picture], rewrite));
    });
    const bad = { width: 32, height: 32, data: Buffer.from('not an image at all') };

    for (const [picture, reason, rewrite] of [
      [{ ...bad, filter: 'JPXDecode' }, 'Unable to decode image'],
      [{ ...bad, filter: 'DCTDecode' }, 'Unable to decode image'],
      [{ ...bad, ...bilevel, filter: 'JBIG2Decode' }, 'Unable to decode image'],
      [{ width: 5000, height: 5000, filter: 'FlateDecode', data: deflateSync(Buffer.alloc(1024)) }, 'Image exceeded maximum allowed size'],
      [flate(32), ' - ignoring ', (body: string) => body.replace('/Im 101 0 R', '/Im 999 0 R')],
      [flate(32), ' - ignoring ', (body: string) => body.replace('/Im Do', '/Xx Do')],
      [{ ...bad, ...bilevel, filter: 'FlateDecode', draw: 'q 512 0 0 692 50 50 cm BI /W 8 /H 8 /CS /G /BPC 8 /F /DCTDecode ID not-a-jpeg EI Q' }, 'Unable to decode inline image'],
      [{ ...bad, ...bilevel, filter: 'DCTDecode', parameters: '/ImageMask true' }, ' - ignoring '],
    ] as [Picture, string, ((body: string) => string)?][]) {
      expect((await why(picture, rewrite)).failures.join('\n'), reason).toContain(reason);
    }

    expect(await why(flate(32))).toEqual({ missing: false, failures: [] });
  }, 60_000);

  it('ends an image that never arrives at the 8 s kill, leaving no child, a free slot and uploads unaffected', async () => {
    // The image data is never delivered, and the child is kept alive as a slow decoder would keep it.
    const root = altered(['    await page.render({', '    page.objs.resolve = () => {};\n    setInterval(() => {}, 1000);\n    await page.render({']);
    const file = scanned([flate(600)]);
    const children = () => readdirSync('/proc').filter((entry) => {
      try {
        return readFileSync(`/proc/${entry}/cmdline`, 'utf8').includes(root);
      } catch {
        return false;
      }
    });
    // Monotonic: this host's wall clock steps backwards.
    const start = performance.now();
    const first = renderIn(root, file);
    // Accepted while the render hangs: intake does not decode page images.
    const upload = await inspect(file);

    expect(upload).toMatchObject({ type: 'pdf', pages: 1 });
    expect(children()).toHaveLength(1);

    const second = renderIn(root, file);

    await expect(renderPages(file, [1])).rejects.toBeInstanceOf(InspectionBusy);
    expect(await Promise.all([first, second])).toEqual([{ rejected: 'malformed' }, { rejected: 'malformed' }]);
    expect(performance.now() - start).toBeGreaterThanOrEqual(RENDER_LIMITS.timeout);
    expect(performance.now() - start).toBeLessThan(RENDER_LIMITS.timeout + 3000);
    expect(children()).toEqual([]);

    const after = [renderPages(file, [1]), renderPages(file, [1])];

    expect((await Promise.all(after)).map(result => pagesOf(result).length)).toEqual([1, 1]);
  }, 30_000);
});

// The font allow rule (ADR-012 5C.4 §2.5). Objects 1 and 2 are the catalogue and page tree; `extra` starts at 100.
type Page = { content: string; resources?: string; annots?: string };

function typeset(pages: Page[], extra: string[] = []) {
  const objects = new Map<number, string>([
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${10 + i} 0 R`).join(' ')}] >>`],
  ]);
  pages.forEach(({ content, resources = '/Font << /F1 100 0 R >>', annots = '' }, i) => {
    objects.set(10 + i, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << ${resources} >> /Contents ${40 + i} 0 R ${annots} >>`);
    objects.set(40 + i, stream(content));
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
  body += `trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

function stream(content: string | Buffer, dictionary = '') {
  const data = typeof content === 'string' ? content : content.toString('latin1');
  return `<< ${dictionary} /Length ${data.length} >>\nstream\n${data}\nendstream`;
}

const words = (text = 'Printed words', font = 'F1', before = '') => `BT /${font} 36 Tf ${before} 1 0 0 1 60 700 Tm (${text}) Tj ET`;
const widths = `/FirstChar 32 /LastChar 126 /Widths [${Array.from({ length: 95 }, () => 600).join(' ')}]`;
const descriptor = (name: string, file = '') => `<< /Type /FontDescriptor /FontName /${name} /Flags 32 /FontBBox [-500 -300 1300 1000] /ItalicAngle 0 /Ascent 900 /Descent -200 /CapHeight 700 /StemV 80 ${file} >>`;
// A simple font with no font file.
const named = (name: string, described = false) => `<< /Type /Font /Subtype /TrueType /BaseFont /${name} /Encoding /WinAnsiEncoding ${widths} ${described ? `/FontDescriptor ${descriptor(name)}` : ''} >>`;
const liberation = () => readFileSync(path.join(process.cwd(), 'node_modules/pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf'));
// Font objects 100..102: an embedded TrueType font under any name.
const embedded = (name: string, data = liberation()) => [
  `<< /Type /Font /Subtype /TrueType /BaseFont /${name} /Encoding /WinAnsiEncoding ${widths} /FontDescriptor 101 0 R >>`,
  descriptor(name, '/FontFile2 102 0 R'),
  stream(data, `/Length1 ${data.length}`),
];
const cid = (name: string, described: boolean, file = '') => [
  `<< /Type /Font /Subtype /Type0 /BaseFont /${name} /Encoding /Identity-H /DescendantFonts [101 0 R] >>`,
  `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${name} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /DW 700 /CIDToGIDMap /Identity ${described || file ? '/FontDescriptor 102 0 R' : ''} >>`,
  descriptor(name, file),
];
// Glyph ids of "AB" in Liberation Sans.
const AB = 'BT /F1 36 Tf 1 0 0 1 60 700 Tm <00240025> Tj ET';

const one = async (content: string, extra: string[], page: Partial<Page> = {}) => renderPages(typeset([{ content, ...page }], extra), [1]);
const refused = { rejected: 'font' };
const printed = async (result: Awaited<ReturnType<typeof renderPages>>) => expect(Math.max(...await darkest(result))).toBeLessThan(100);

describe('font allow rule', () => {
  const standard = ['Helvetica', 'Helvetica-Bold', 'Helvetica-Oblique', 'Helvetica-BoldOblique', 'Times-Roman', 'Times-Bold', 'Times-Italic', 'Times-BoldItalic', 'Courier', 'Courier-Bold', 'Courier-Oblique', 'Courier-BoldOblique', 'Symbol', 'ZapfDingbats'];
  const substituted = ['Arial', 'Arial-Bold', 'Arial-Italic', 'Arial-BoldItalic', 'ArialMT', 'Arial-BoldMT', 'Arial-ItalicMT', 'Arial-BoldItalicMT', 'TimesNewRoman', 'TimesNewRoman-Bold', 'TimesNewRoman-Italic', 'TimesNewRoman-BoldItalic', 'TimesNewRomanPSMT', 'TimesNewRomanPS-BoldMT', 'TimesNewRomanPS-ItalicMT', 'TimesNewRomanPS-BoldItalicMT', 'Arial,Bold', 'Arial,Italic', 'Arial,BoldItalic', 'TimesNewRoman,Bold', 'TimesNewRoman,Italic', 'TimesNewRoman,BoldItalic'];

  it.each([false, true])('renders every listed simple font non-blank (descriptor: %s)', async (described) => {
    const names = [...standard, ...substituted];
    for (let at = 0; at < names.length; at += 10) {
      const batch = names.slice(at, at + 10);
      const file = typeset(batch.map((_, i) => ({ content: words('words', `F${i}`), resources: `/Font << /F${i} ${100 + i} 0 R >>` })), batch.map(name => named(name, described)));
      const found = await darkest(await renderPages(file, batch.map((_, i) => i + 1), patient));

      expect(Math.max(...found), batch.join(' ')).toBeLessThan(100);
    }
  }, 120_000);

  it.each([
    ['non-embedded Calibri', words(), [named('Calibri')]],
    ['non-embedded Calibri with a descriptor', words(), [named('Calibri', true)]],
    ['non-embedded Verdana', words(), [named('Verdana')]],
    ['non-embedded CID Arial', AB, cid('Arial', false)],
    ['non-embedded CID Arial with a descriptor', AB, cid('Arial', true)],
    ['an embedded font file that is not a font', words(), embedded('Calibri', Buffer.alloc(4000, 0x5A))],
    ['a Type3 font', words('aaa'), ['<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << /a 101 0 R >> /Encoding << /Differences [97 /a] >> /FirstChar 97 /LastChar 97 /Widths [1000] >>', stream('1000 0 d0 100 100 800 800 re f')]],
    ['a font the page does not declare', words('words', 'F9'), [named('Arial')]],
  ])('refuses %s', async (_, content, extra) => {
    expect(await one(content, extra)).toEqual(refused);
  }, 30_000);

  it('renders sound embedded fonts, simple and CID, whatever their name', async () => {
    await printed(await one(words(), embedded('Calibri')));
    const [type0, descendant, described] = cid('Calibri', false, '/FontFile2 103 0 R');

    await printed(await one(AB, [type0!, descendant!, described!, stream(liberation(), `/Length1 ${liberation().length}`)]));
  }, 30_000);

  // Without `fontExtraProperties` pdf.js drops each outline as it paints it, so none is left to see.
  it('refuses a painted glyph that has no outline', async () => {
    const file = typeset([{ content: words() }], embedded('Calibri'));
    const root = altered(['fontExtraProperties: true };', 'fontExtraProperties: false };']);

    expect(await renderIn(root, file)).toEqual(refused);
  }, 30_000);

  // Arial at 100, Calibri at 101: the bad font is used only in the named place.
  const both = [named('Arial'), named('Calibri')];
  const form = (content: string) => stream(content, '/Type /XObject /Subtype /Form /BBox [0 0 612 792] /Resources << /Font << /F1 100 0 R /F2 101 0 R >> >>');
  const resources = '/Font << /F1 100 0 R /F2 101 0 R >> /XObject << /Fm 102 0 R >>';
  const stamp = words('stamp', 'F2');

  it.each([
    ['a form', `${words()} /Fm Do`, form(stamp), { resources }],
    ['an annotation', words(), form(stamp), { resources, annots: '/Annots [<< /Type /Annot /Subtype /Stamp /Rect [0 0 612 792] /AP << /N 102 0 R >> >>]' }],
    ['a tiling pattern', `${words()} /Pattern cs /P scn 0 0 300 300 re f`, stream(stamp, '/Type /Pattern /PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 612 792] /XStep 612 /YStep 792 /Resources << /Font << /F2 101 0 R >> >>'), { resources: '/Font << /F1 100 0 R >> /Pattern << /P 102 0 R >>' }],
    ['a graphics state', `/G gs BT 1 0 0 1 60 600 Tm (stamp) Tj ET`, 'null', { resources: '/ExtGState << /G << /Font [101 0 R 36] >> >>' }],
  ])('refuses a bad font used only in %s', async (_, content, object, page) => {
    expect(await one(content, [...both, object], page)).toEqual(refused);
  }, 30_000);

  // Text rendering mode 3 paints nothing, as in an OCR layer over a scan.
  describe('invisible text', () => {
    const image = stream(deflateSync(quarter(600, 600, 1)), '/Type /XObject /Subtype /Image /Width 600 /Height 600 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode');
    const scan = 'q 512 0 0 692 50 50 cm /Im Do Q';
    const layered = (font: string) => ({ resources: `/Font << /F1 100 0 R /F2 ${font} >> /XObject << /Im 103 0 R /Fm 104 0 R >>` });
    const layer = (font: string, content: string, extra: string[], formContent = '') => one(`${scan} ${content}`, [
      extra[0]!,
      extra[1] ?? 'null',
      extra[2] ?? 'null',
      image,
      stream(formContent, `/Type /XObject /Subtype /Form /BBox [0 0 612 792] /Resources << /Font << /F1 100 0 R >> >>`),
    ], layered(font));
    const hidden = (text = words()) => text.replace('36 Tf', '36 Tf 3 Tr');

    it.each([
      ['non-embedded Calibri', hidden(), [named('Calibri')]],
      ['a non-embedded CID font', hidden(AB), cid('Arial', false)],
      ['an embedded font', hidden(), embedded('GlyphLessFont')],
    ])('does not judge an OCR layer in %s', async (_, content, extra) => {
      await printed(await layer('100 0 R', content, extra));
    }, 30_000);

    it('is inherited by a form', async () => {
      await printed(await layer('100 0 R', '3 Tr /Fm Do', [named('Calibri')], words()));
    }, 30_000);

    it.each([
      ['visible text beside it', `${hidden()} ${words().replace('36 Tf', '36 Tf 0 Tr')}`, ''],
      ['visible text after the state is restored', `q 3 Tr Q ${words()}`, ''],
      ['visible text after a form that hid its own', `/Fm Do ${words()}`, hidden()],
      ['clipping text', words().replace('36 Tf', '36 Tf 7 Tr'), ''],
    ])('still judges %s', async (_, content, formContent) => {
      expect(await layer('100 0 R', content, [named('Calibri')], formContent)).toEqual(refused);
    }, 30_000);
  });

  // A scanned page whose own text goes down the image path: a JPEG with a header the PDF sets in a font.
  describe('over a scan', () => {
    const blank = async () => sharp({ create: { width: 1240, height: 1754, channels: 3, background: 'white' } }).jpeg().toBuffer();
    const scanWith = async (font: string) => typeset(
      [{ content: `q 612 0 0 792 0 0 cm /Im Do Q ${words('Clinic header')}`, resources: '/Font << /F1 100 0 R >> /XObject << /Im 101 0 R >>' }],
      [font, stream(await blank(), '/Type /XObject /Subtype /Image /Width 1240 /Height 1754 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode')],
    );

    it('renders non-embedded Helvetica and refuses non-embedded Calibri', async () => {
      await printed(await renderPages(await scanWith('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'), [1]));

      expect(await renderPages(await scanWith(named('Calibri')), [1])).toEqual(refused);
    }, 30_000);
  });

  it.each([
    ['ten scanned pages', async () => {
      const data = await sharp(quarter(1654, 2339, 1), { raw: { width: 1654, height: 2339, channels: 1 } }).jpeg().toBuffer();
      return scanned(Array.from({ length: 10 }, () => ({ width: 1654, height: 2339, filter: 'DCTDecode', data })));
    }],
    ['ten scanned Flate pages', async () => scanned(Array.from({ length: 10 }, () => ({ width: 1654, height: 2339, filter: 'FlateDecode', data: deflateSync(quarter(1654, 2339, 1)) })))],
    ['ten pages of embedded text', async () => typeset(Array.from({ length: 10 }, () => ({ content: words() })), embedded('Calibri'))],
  ])('renders %s within the render bounds, the second opening included', async (_, make) => {
    const found = await darkest(await renderPages(await make(), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));

    expect(found).toHaveLength(10);
  }, 60_000);
});

// ADR-012 5C.4: whether staff could be shown the file is decided once, at intake, over every page.
describe('showable verdict', () => {
  const verdict = async (bytes: Buffer, type: 'pdf' | 'png' = 'pdf', render = RENDER_LIMITS) => {
    const result = await inspectAttachment(type, bytes, INSPECT_LIMITS, render);
    if ('rejected' in result) {
      throw new Error(result.rejected);
    }
    return result.showable;
  };
  const unreadableImage: Picture = { width: 32, height: 32, filter: 'JPXDecode', data: Buffer.from('not an image at all') };

  it('is yes for a PDF every page of which renders, and for a stored image', async () => {
    expect(await verdict(pdf({ text: ['First', 'Second'] }))).toBe('yes');
    expect(await verdict(await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } }).png().toBuffer(), 'png')).toBe('yes');
  }, 30_000);

  it('is font when the typeface cannot be shown', async () => {
    const file = Buffer.from(pdf({ text: ['Words'] }).toString('latin1').replace('/BaseFont /Helvetica', '/BaseFont /Wingdings1'), 'latin1');

    expect(await verdict(file)).toBe('font');
  }, 30_000);

  it('is no when a later page cannot be rendered, while the upload is still accepted', async () => {
    expect(await verdict(scanned(['Printed words', unreadableImage]))).toBe('no');
  }, 30_000);

  it('is no, not a refused upload, when the second run fails or times out', async () => {
    expect(await verdict(pdf(), 'pdf', { ...RENDER_LIMITS, timeout: 1 })).toBe('no');
    // Sending it again checks again.
    expect(await verdict(pdf())).toBe('yes');
  }, 30_000);
});
