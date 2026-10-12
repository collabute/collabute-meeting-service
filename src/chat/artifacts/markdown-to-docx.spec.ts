import { inflateRawSync } from 'node:zlib';
import { markdownToDocx } from './markdown-to-docx';

/** Reads one entry from the .docx zip (docx writes sizes in the local headers). */
function readZipEntry(zip: Buffer, name: string): string {
  let offset = 0;
  while (offset + 30 <= zip.length && zip.readUInt32LE(offset) === 0x04034b50) {
    const method = zip.readUInt16LE(offset + 8);
    const compressedSize = zip.readUInt32LE(offset + 18);
    const nameLength = zip.readUInt16LE(offset + 26);
    const extraLength = zip.readUInt16LE(offset + 28);
    const entryName = zip.toString('utf8', offset + 30, offset + 30 + nameLength);
    const dataStart = offset + 30 + nameLength + extraLength;
    if (entryName === name) {
      const data = zip.subarray(dataStart, dataStart + compressedSize);
      return (method === 8 ? inflateRawSync(data) : data).toString('utf8');
    }
    offset = dataStart + compressedSize;
  }
  throw new Error(`${name} not found in docx`);
}

async function documentXml(markdown: string, options = {}): Promise<string> {
  const docx = await markdownToDocx(markdown, options);
  expect(docx.subarray(0, 2).toString('latin1')).toBe('PK');
  return readZipEntry(docx, 'word/document.xml');
}

describe('markdownToDocx', () => {
  it('maps headings and inline formatting', async () => {
    const xml = await documentXml(
      '# Plan\n\n## Goals\n\nShip **fast**, *carefully*, ~~never~~ with `pnpm build`.',
    );

    expect(xml).toContain('w:val="Heading1"');
    expect(xml).toContain('w:val="Heading2"');
    expect(xml).toContain('<w:b/>');
    expect(xml).toContain('<w:i/>');
    expect(xml).toContain('<w:strike/>');
    expect(xml).toContain('Consolas');
    expect(xml).toContain('pnpm build');
  });

  it('builds external hyperlinks only for safe URLs', async () => {
    const xml = await documentXml('[Docs](https://example.com) and [bad](javascript:alert(1))');

    expect(xml).toContain('<w:hyperlink');
    expect(xml).toContain('Docs');
    expect(xml).toContain('bad');
    expect(xml.match(/<w:hyperlink/g)).toHaveLength(1);
  });

  it('numbers ordered lists, bullets unordered ones, and nests levels', async () => {
    const xml = await documentXml('1. First\n2. Second\n   - Nested\n\n- [x] Done\n- [ ] Todo');

    expect(xml).toContain('<w:numPr>');
    expect(xml).toContain('<w:ilvl w:val="1"/>');
    expect(xml).toContain('☑ ');
    expect(xml).toContain('☐ ');
  });

  it('renders tables with a header row', async () => {
    const xml = await documentXml('| Metric | Q3 |\n|---|--:|\n| Revenue | 1.2M |');

    expect(xml).toContain('<w:tbl>');
    expect(xml).toContain('<w:tblHeader/>');
    expect(xml).toContain('Revenue');
    expect(xml).toContain('1.2M');
  });

  it('renders code blocks line by line, blockquotes, and thematic breaks', async () => {
    const xml = await documentXml('> Quoted\n\n```ts\nconst a = 1;\nconst b = 2;\n```\n\n---');

    expect(xml).toContain('Quoted');
    expect(xml).toContain('const a = 1;');
    expect(xml).toContain('<w:br/>');
    expect(xml).toContain('<w:pBdr>');
  });

  it('writes right-to-left paragraphs and runs for Persian', async () => {
    const xml = await documentXml('# گزارش\n\nاین یک سند است با کلمه English.', {
      rtl: true,
      rtlLanguage: 'fa-IR',
    });

    expect(xml).toContain('<w:bidi/>');
    expect(xml).toContain('<w:rtl/>');
    expect(xml).toContain('fa-IR');
  });

  it('produces a valid document from empty Markdown', async () => {
    const xml = await documentXml('');
    expect(xml).toContain('<w:body>');
  });
});
