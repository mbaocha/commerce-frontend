// ADR-012 5C.1: validates one customer file in a disposable child of Commerce. Bytes on stdin, one JSON
// result on stdout. Not an OS sandbox and not malware scanning: the parent bounds time, memory and count.
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';

const MAX_PAGES = 10;
const MAX_CHARS = 60000;
const MAX_PIXELS = 16000000;
const MAX_STORED = 10 * 1024 * 1024;
const MAX_INFLATED = 16 * 1024 * 1024;
// ADR-012 5C.2: page images of a scanned or low-text PDF page.
const EDGES = [2576, 2048];
const MAX_PAGE_IMAGE = 5 * 1024 * 1024;
const MAX_IMAGES = 16 * 1024 * 1024;
// pdf.js 5.6.205 does not reject a render when a page part fails: with `stopAtErrors` a render still resolves,
// silently blank, and without it each failure is skipped with one of these warnings. They are the only signs it
// gives; the text is bound to the locked version and the tests guard it.
const RENDER_FAILURES = ['Unable to decode image', 'Unable to decode inline image', 'Dependent image isn\'t ready yet', 'Image exceeded maximum allowed size', 'Image dimensions are missing', ' - ignoring '];

const forbidden = new Set(['Encrypt', 'JavaScript', 'JS', 'Launch', 'SubmitForm', 'ImportData', 'GoToR', 'GoToE', 'EmbeddedFile', 'EmbeddedFiles', 'EF', 'RichMedia', 'XFA', 'AA', 'Rendition', 'Movie', 'Sound', '3D', 'OnInstantiate']);
const media = new Set(['FileAttachment', 'RichMedia', 'Screen', 'Movie', 'Sound']);

class Rejected extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const space = '\0\t\n\f\r ';
const delimiter = `${space}()<>[]{}/%`;

// pdf.js does not surface every action, so every name outside stream bodies is read too, including those
// in object streams. Strings and comments are skipped, `#xx` escapes decoded.
function scan(text, streams) {
  let at = 0;
  const open = [];
  let closed;
  let previous;

  function add(token) {
    open.at(-1)?.push(token);
    previous = token;
  }

  function word() {
    let end = at;
    while (end < text.length && !delimiter.includes(text[end])) {
      end++;
    }
    const found = text.slice(at, end);
    at = end;
    return found;
  }

  while (at < text.length) {
    const char = text[at];
    if (space.includes(char)) {
      at++;
    } else if (char === '%') {
      while (at < text.length && text[at] !== '\r' && text[at] !== '\n') {
        at++;
      }
    } else if (char === '(') {
      let depth = 0;
      do {
        if (text[at] === '\\') {
          at++;
        } else if (text[at] === '(') {
          depth++;
        } else if (text[at] === ')') {
          depth--;
        }
        at++;
      } while (depth && at < text.length);
      if (depth) {
        throw new Rejected('malformed');
      }
      add('()');
    } else if (char === '<' && text[at + 1] === '<') {
      at += 2;
      open.push([]);
    } else if (char === '>' && text[at + 1] === '>') {
      at += 2;
      closed = open.pop();
      add(closed ?? []);
      previous = '>>';
    } else if (char === '<') {
      const end = text.indexOf('>', at);
      if (end < 0) {
        throw new Rejected('malformed');
      }
      at = end + 1;
      add('<>');
    } else if (char === '/') {
      at++;
      const name = word().replace(/#([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
      if (forbidden.has(name)) {
        throw new Rejected(name === 'Encrypt' ? 'encrypted' : 'active');
      }
      add(`/${name}`);
    } else if (delimiter.includes(char)) {
      at++;
      add(char);
    } else {
      const token = word();
      if (token !== 'stream' || previous !== '>>' || !streams) {
        add(token);
        continue;
      }
      at += text[at] === '\r' ? 1 : 0;
      at += text[at] === '\n' ? 1 : 0;
      const length = Number(value(closed, '/Length'));
      const declared = Number.isInteger(length) && !/^\s*\d+\s+R/.test(String(closed.slice(closed.indexOf('/Length') + 1).join(' ')))
        && /^\s{0,4}endstream/.test(text.slice(at + length, at + length + 16));
      const end = declared ? at + length : text.indexOf('endstream', at);
      if (end < 0) {
        throw new Rejected('malformed');
      }
      // Object streams hold dictionaries; readers find them by /N and /First, whatever their /Type says.
      if (closed.includes('/ObjStm') || (closed.includes('/N') && closed.includes('/First'))) {
        scan(objectStream(closed, text.slice(at, end)), false);
      }
      at = text.indexOf('endstream', end) + 'endstream'.length;
      previous = 'endstream';
    }
  }
}

function value(dictionary, key) {
  const index = dictionary.indexOf(key);
  return index < 0 ? undefined : dictionary[index + 1];
}

function objectStream(dictionary, body) {
  const parameters = value(dictionary, '/DecodeParms') ?? value(dictionary, '/DP');
  if (parameters !== undefined && parameters !== 'null'
    && !(Array.isArray(parameters) && Number(value(parameters, '/Predictor') ?? 1) === 1)) {
    throw new Rejected('unsupported');
  }
  const index = dictionary.indexOf('/Filter');
  if (index < 0) {
    return body;
  }
  let filter = dictionary[index + 1];
  if (filter === '[') {
    filter = dictionary[index + 3] === ']' ? dictionary[index + 2] : undefined;
  }
  if (filter !== '/FlateDecode' && filter !== '/Fl') {
    throw new Rejected('unsupported');
  }
  try {
    return inflateSync(Buffer.from(body, 'latin1'), { maxOutputLength: MAX_INFLATED }).toString('latin1');
  } catch {
    throw new Rejected('malformed');
  }
}

async function pdf(bytes) {
  const { getDocumentProxy } = await import('unpdf');
  let document;
  try {
    document = await getDocumentProxy(new Uint8Array(bytes), { stopAtErrors: true, isEvalSupported: false, disableFontFace: true, useSystemFonts: false, verbosity: 0 });
    const { info } = await document.getMetadata();
    if (info.EncryptFilterName) {
      throw new Rejected('encrypted');
    }
    if (info.IsXFAPresent || info.IsCollectionPresent) {
      throw new Rejected('active');
    }
    if (document.numPages > MAX_PAGES) {
      throw new Rejected('pages');
    }
    if (await document.getJSActions() || await document.getAttachments() || (await document.getOpenAction())?.action) {
      throw new Rejected('active');
    }
    const text = [];
    let chars = 0;
    for (let number = 1; number <= document.numPages; number++) {
      const page = await document.getPage(number);
      if (await page.getJSActions() || (await page.getAnnotations()).some(item => media.has(item.subtype))) {
        throw new Rejected('active');
      }
      const content = await page.getTextContent();
      const found = content.items.map(item => (item.str ?? '') + (item.hasEOL ? '\n' : '')).join('');
      chars += found.length;
      // Refused, never truncated.
      if (chars > MAX_CHARS) {
        throw new Rejected('text');
      }
      text.push(found);
    }
    scan(Buffer.from(bytes).toString('latin1'), true);
    return { type: 'pdf', pages: document.numPages, chars, text };
  } catch (error) {
    if (error instanceof Rejected) {
      throw error;
    }
    throw new Rejected(error?.name === 'PasswordException' ? 'encrypted' : 'malformed');
  } finally {
    await document?.destroy?.();
  }
}

async function image(bytes, type) {
  // sharp reads only the first frame of an animated PNG.
  if (type === 'png' && bytes.includes('acTL', 8, 'latin1')) {
    throw new Rejected('unsupported');
  }
  const { default: sharp } = await import('sharp');
  const source = sharp(bytes, { limitInputPixels: false, failOn: 'warning' });
  const metadata = await source.metadata();
  if (metadata.format !== type) {
    throw new Rejected('type');
  }
  if ((metadata.pages ?? 1) !== 1) {
    throw new Rejected('unsupported');
  }
  if (!(metadata.width * metadata.height <= MAX_PIXELS)) {
    throw new Rejected('pixels');
  }
  const upright = sharp(bytes, { limitInputPixels: MAX_PIXELS, failOn: 'warning' }).rotate();
  // Re-encoded in the input format without metadata; only these bytes are kept.
  const data = await (type === 'png' ? upright.png() : upright.jpeg({ quality: 90 })).toBuffer();
  if (data.length > MAX_STORED) {
    throw new Rejected('size');
  }
  return { type, pages: 1, chars: 0, data: data.toString('base64') };
}

// ADR-012 5C.2 (proposal §0): the copy of a stored image sent to a model. Long edge 2,576 in the input
// format; still over `limit` bytes: JPEG on white, then at 2,048; still over: refused.
async function derive(bytes, type, limit) {
  const { default: sharp } = await import('sharp');
  const source = () => sharp(bytes, { limitInputPixels: MAX_PIXELS, failOn: 'warning' });
  const { width, height } = await source().metadata();
  if (Math.max(width, height) <= 2576 && bytes.length <= limit) {
    return { type };
  }
  const at = edge => source().resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true });
  const jpeg = edge => at(edge).flatten({ background: '#ffffff' }).jpeg({ quality: 90 }).toBuffer();
  let format = type;
  let data = type === 'png' ? await at(2576).png().toBuffer() : await jpeg(2576);
  if (data.length > limit && format === 'png') {
    format = 'jpeg';
    data = await jpeg(2576);
  }
  if (data.length > limit) {
    format = 'jpeg';
    data = await jpeg(2048);
  }
  if (data.length > limit) {
    throw new Rejected('size');
  }
  return { type: format, data: data.toString('base64') };
}

// ADR-012 5C.4 §2.5: the font allow rule, shared by every render. pdf.js draws a font it cannot substitute as
// blank space and reports success, so only these pass: an embedded font that loads, or a simple non-embedded
// font with one of these names (a comma read as a hyphen). It does not establish that a page is legible: a
// damaged embedded font can pass and paint nothing.
const SUBSTITUTED = new Set([
  'Helvetica',
  'Helvetica-Bold',
  'Helvetica-Oblique',
  'Helvetica-BoldOblique',
  'Times-Roman',
  'Times-Bold',
  'Times-Italic',
  'Times-BoldItalic',
  'Courier',
  'Courier-Bold',
  'Courier-Oblique',
  'Courier-BoldOblique',
  'Symbol',
  'ZapfDingbats',
  'Arial',
  'Arial-Bold',
  'Arial-Italic',
  'Arial-BoldItalic',
  'ArialMT',
  'Arial-BoldMT',
  'Arial-ItalicMT',
  'Arial-BoldItalicMT',
  'TimesNewRoman',
  'TimesNewRoman-Bold',
  'TimesNewRoman-Italic',
  'TimesNewRoman-BoldItalic',
  'TimesNewRomanPSMT',
  'TimesNewRomanPS-BoldMT',
  'TimesNewRomanPS-ItalicMT',
  'TimesNewRomanPS-BoldItalicMT',
]);
const SIMPLE = new Set(['Type1', 'TrueType', 'MMType1']);
// Plain paths: pdf.js reads these with `fs`, which does not take the file URL it is given by default.
const PDFJS_DATA = fileURLToPath(new URL('../node_modules/pdfjs-dist/', import.meta.url));

// Every string of glyphs an operator list paints, with its font, except in text rendering mode 3 (invisible,
// as in an OCR layer).
function paintedText(list, OPS) {
  const shown = [];
  const opens = new Set([OPS.save, OPS.paintFormXObjectBegin, OPS.beginGroup, OPS.beginAnnotation]);
  const closes = new Set([OPS.restore, OPS.paintFormXObjectEnd, OPS.endGroup, OPS.endAnnotation]);
  function walk({ fnArray, argsArray }) {
    let font = null;
    let mode = 0;
    const stack = [];
    // Tiling patterns carry their own operator list inside an argument.
    const nested = (value) => {
      if (Array.isArray(value)) {
        value.forEach(nested);
      } else if (value?.fnArray) {
        walk(value);
      }
    };
    fnArray.forEach((operator, index) => {
      const args = argsArray[index];
      if (opens.has(operator)) {
        stack.push([font, mode]);
        if (operator === OPS.beginAnnotation) {
          font = null;
          mode = 0;
        }
      } else if (closes.has(operator)) {
        [font, mode] = stack.pop() ?? [null, 0];
      } else if (operator === OPS.setFont) {
        font = args[0];
      } else if (operator === OPS.setGState) {
        args[0].filter(([key]) => key === 'Font').forEach(([, value]) => {
          font = value[0];
        });
      } else if (operator === OPS.setTextRenderingMode) {
        mode = args[0];
      } else if (operator === OPS.showText) {
        const glyphs = args[0].filter(glyph => glyph && typeof glyph === 'object');
        if (mode !== 3 && glyphs.length) {
          shown.push({ font, glyphs });
        }
      } else {
        nested(args);
      }
    });
  }
  walk(list);
  return shown;
}

const loadedFont = (page, id) => {
  const font = id && page.commonObjs.has(id) ? page.commonObjs.get(id) : null;
  return font && typeof font === 'object' ? font : null;
};

// Why a painted page is refused, or null. `page` and `list` are the render's; `bare` is the same page of the
// file opened with no font data, where `missingFile` means "not embedded".
async function fontRefusal(page, list, bare, OPS) {
  const shown = paintedText(list, OPS);
  const other = paintedText(await bare.getOperatorList(), OPS);
  if (shown.length !== other.length) {
    return 'unknown-state';
  }
  for (const [index, { font: id, glyphs }] of shown.entries()) {
    const font = loadedFont(page, id);
    const without = loadedFont(bare, other[index].font);
    if (!font || !without) {
      return 'unknown-font';
    }
    if (font.isType3Font) {
      return 'type3';
    }
    if (font.missingFile) {
      return 'no-font-file';
    }
    // `type` is read without font data: with it, a substitute rewrites it.
    if (without.missingFile && !(SIMPLE.has(without.type) && SUBSTITUTED.has(font.name.replace(',', '-')))) {
      return 'unproven-substitute';
    }
    for (const glyph of glyphs) {
      if (/^\s+$/.test(glyph.unicode)) {
        continue;
      }
      const key = `${font.loadedName}_path_${glyph.fontChar}`;
      if (!page.commonObjs.has(key) || !page.commonObjs.get(key)?.path?.length) {
        return 'empty-glyph';
      }
    }
  }
  return null;
}

// The operator list the last render of this page used, or null. A second getOperatorList() would be a new
// evaluation with new image ids whose data has not arrived. `_intentStates` is private to pdf.js (locked,
// 5.6.205 in unpdf 1.6.2): any other shape reads as null and the file is refused.
function renderedList(page) {
  const states = page._intentStates instanceof Map ? [...page._intentStates.values()] : [];
  const list = states.length === 1 ? states[0]?.operatorList : null;
  return list?.lastChunk === true && Array.isArray(list.fnArray) && Array.isArray(list.argsArray) ? list : null;
}

// Renders the named pages and nothing else: every one is returned, or the whole file is refused. A truncated,
// short or partly corrupt image stream that a decoder accepts is padded silently and is NOT detected here.
async function render(bytes, numbers) {
  const failures = [];
  // pdf.js reports through the console, and stdout carries only the result.
  const note = (...values) => {
    const text = values.join(' ');
    if (RENDER_FAILURES.some(warning => text.includes(warning))) {
      failures.push(text);
    }
  };
  console.log = note;
  console.info = note;
  console.warn = note;
  const { createIsomorphicCanvasFactory, getDocumentProxy, getResolvedPDFJS } = await import('unpdf');
  const CanvasFactory = await createIsomorphicCanvasFactory(() => import('@napi-rs/canvas'));
  const { OPS } = await getResolvedPDFJS();
  // `fontExtraProperties` also keeps glyph outlines after a render, for the font rule to read.
  const options = { stopAtErrors: false, isEvalSupported: false, disableFontFace: true, useSystemFonts: false, verbosity: 1, cMapUrl: `${PDFJS_DATA}cmaps/`, cMapPacked: true, fontExtraProperties: true };
  const document = await getDocumentProxy(new Uint8Array(bytes), { ...options, CanvasFactory, maxImageSize: MAX_PIXELS, standardFontDataUrl: `${PDFJS_DATA}standard_fonts/` });
  let bare;
  const judged = new Set();

  // True when an image the render painted is missing.
  function missing(page, { fnArray, argsArray }) {
    return fnArray.some((operator, index) => {
      if (operator !== OPS.paintImageXObject && operator !== OPS.paintImageXObjectRepeat) {
        return false;
      }
      const id = argsArray[index][0];
      const store = id.startsWith('g_') ? page.commonObjs : page.objs;
      return !store.has(id) || !store.get(id);
    });
  }

  // The font rule on the page just painted. The second opening reads fonts only: its images are dropped.
  async function refused(page, list, number) {
    console.log = console.info = console.warn = () => {};
    try {
      // Nothing exists at this path, so no font data can be read.
      bare ??= await getDocumentProxy(new Uint8Array(bytes), { ...options, maxImageSize: 1, standardFontDataUrl: `${PDFJS_DATA}none/` });
      const other = await bare.getPage(number);
      const reason = await fontRefusal(page, list, other, OPS);
      other.cleanup();
      return reason;
    } finally {
      console.log = console.info = console.warn = note;
    }
  }

  async function draw(number, edge) {
    const page = await document.getPage(number);
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: edge / Math.max(base.width, base.height) });
    const { canvas, context } = new CanvasFactory().create(Math.floor(viewport.width), Math.floor(viewport.height));
    await page.render({ canvas, canvasContext: context, viewport }).promise;
    const list = renderedList(page);
    if (!list || missing(page, list) || failures.length) {
      throw new Rejected('malformed');
    }
    // Once per page: a second pass at the smaller edge paints the same text.
    if (!judged.has(number)) {
      if (await refused(page, list, number)) {
        throw new Rejected('font');
      }
      judged.add(number);
    }
    const png = canvas.toBuffer('image/png');
    const data = png.length <= MAX_PAGE_IMAGE ? png : canvas.toBuffer('image/jpeg', 90);
    // One page at a time: its decoded image and canvas are released before the next.
    canvas.width = 0;
    canvas.height = 0;
    page.cleanup();
    return data;
  }

  try {
    if (numbers.some(number => number > document.numPages)) {
      throw new Rejected('pages');
    }
    for (const edge of EDGES) {
      const pages = [];
      let total = 0;
      for (const number of numbers) {
        const data = await draw(number, edge);
        total += data.length;
        if (data.length > MAX_PAGE_IMAGE || total > MAX_IMAGES) {
          break;
        }
        pages.push({ page: number, data: data.toString('base64') });
      }
      if (pages.length === numbers.length) {
        return { pages };
      }
    }
    throw new Rejected('size');
  } finally {
    await bare?.destroy?.();
    await document.destroy?.();
  }
}

async function main() {
  const type = process.argv[2];
  // As the second argument, a byte limit asks for a derived copy and `render:1,2` for those page images,
  // instead of an inspection.
  const numbers = process.argv[3]?.startsWith('render:') ? process.argv[3].slice(7).split(',').map(Number) : null;
  const limit = numbers ? 0 : Number(process.argv[3] ?? 0);
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  let result;
  try {
    const work = numbers
      ? render(bytes, numbers)
      : limit ? derive(bytes, type, limit) : type === 'pdf' ? pdf(bytes) : image(bytes, type);
    result = { ok: true, ...await work };
  } catch (error) {
    result = { ok: false, code: error instanceof Rejected ? error.code : 'malformed' };
  }
  process.stdout.write(JSON.stringify(result));
}

main();
