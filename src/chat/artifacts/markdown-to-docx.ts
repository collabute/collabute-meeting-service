import {
  AlignmentType,
  BorderStyle,
  Document,
  ExternalHyperlink,
  HeadingLevel,
  LevelFormat,
  Packer,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableRow,
  TextRun,
  UnderlineType,
  WidthType,
  type IParagraphOptions,
  type IRunOptions,
} from 'docx';
import type {
  BlockContent,
  DefinitionContent,
  List,
  ListItem,
  PhrasingContent,
  Root,
  RootContent,
  Table as MdTable,
} from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import { hasArabicScript } from './artifact-source';

/**
 * GitHub-flavored Markdown → .docx. The agent writes Word documents as
 * Markdown (it streams well and previews in chat); this walks the mdast tree
 * and builds real Word structure: headings, lists, tables, links, code.
 */

export interface MarkdownToDocxOptions {
  title?: string;
  /** Right-to-left paragraphs and tables (Persian, Arabic). */
  rtl?: boolean;
  /** BCP 47 tag for right-to-left runs, e.g. `fa-IR` or `ar-SA`. */
  rtlLanguage?: string;
}

const BODY_FONT = 'Calibri';
const COMPLEX_SCRIPT_FONT = 'Arial';
const MONO_FONT = 'Consolas';
const BODY_SIZE = 22; // half-points: 11pt
const CODE_SIZE = 19;
const TEXT_COLOR = '1F2937';
const MUTED_COLOR = '6B7280';
const RULE_COLOR = 'D1D5DB';
const CODE_FILL = 'F3F4F6';
const LINK_COLOR = '2563EB';
const ORDERED_LIST_REFERENCE = 'collabute-ordered-list';
const LIST_INDENT_TWIPS = 720;
const MAX_LIST_LEVEL = 8;

const HEADING_LEVELS = [
  HeadingLevel.HEADING_1,
  HeadingLevel.HEADING_2,
  HeadingLevel.HEADING_3,
  HeadingLevel.HEADING_4,
  HeadingLevel.HEADING_5,
  HeadingLevel.HEADING_6,
] as const;

const ORDERED_LEVEL_FORMATS = [
  LevelFormat.DECIMAL,
  LevelFormat.LOWER_LETTER,
  LevelFormat.LOWER_ROMAN,
] as const;

const SAFE_LINK = /^(?:https?:|mailto:)/i;

type Block = Paragraph | Table;
type InlineChild = TextRun | ExternalHyperlink;

interface InlineStyle {
  bold?: boolean;
  italics?: boolean;
  strike?: boolean;
  hyperlink?: boolean;
}

interface BlockContext {
  listLevel: number;
  quoteDepth: number;
}

const thinBorder = { style: BorderStyle.SINGLE, size: 4, color: RULE_COLOR } as const;

export function parseMarkdown(markdown: string): Root {
  return fromMarkdown(markdown, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
}

export async function markdownToDocx(
  markdown: string,
  options: MarkdownToDocxOptions = {},
): Promise<Buffer> {
  const children = new DocxBlockBuilder(options).build(parseMarkdown(markdown));
  const document = new Document({
    title: options.title,
    creator: 'Collabute',
    styles: buildStyles(),
    numbering: {
      config: [
        {
          reference: ORDERED_LIST_REFERENCE,
          levels: Array.from({ length: MAX_LIST_LEVEL + 1 }, (_, level) => ({
            level,
            format: ORDERED_LEVEL_FORMATS[level % ORDERED_LEVEL_FORMATS.length],
            text: `%${level + 1}.`,
            alignment: AlignmentType.START,
            style: {
              paragraph: {
                indent: { left: LIST_INDENT_TWIPS * (level + 1), hanging: 360 },
              },
            },
          })),
        },
      ],
    },
    sections: [
      {
        properties: {
          page: { margin: { top: 1080, bottom: 1080, left: 1080, right: 1080 } },
        },
        children: children.length > 0 ? children : [new Paragraph({})],
      },
    ],
  });
  return Packer.toBuffer(document);
}

function buildStyles() {
  const heading = (size: number, before: number) => ({
    run: { font: BODY_FONT, size, sizeComplexScript: size, bold: true, color: '111827' },
    paragraph: { spacing: { before, after: 120 }, keepNext: true },
  });
  return {
    default: {
      document: {
        run: {
          font: { ascii: BODY_FONT, hAnsi: BODY_FONT, cs: COMPLEX_SCRIPT_FONT },
          size: BODY_SIZE,
          sizeComplexScript: BODY_SIZE,
          color: TEXT_COLOR,
        },
        paragraph: { spacing: { after: 120, line: 288 } },
      },
      title: heading(48, 0),
      heading1: heading(36, 360),
      heading2: heading(30, 320),
      heading3: heading(26, 280),
      heading4: heading(24, 240),
      heading5: heading(22, 200),
      heading6: heading(22, 200),
      hyperlink: { run: { color: LINK_COLOR, underline: { type: UnderlineType.SINGLE } } },
    },
  };
}

class DocxBlockBuilder {
  private orderedListInstance = 0;

  constructor(private readonly options: MarkdownToDocxOptions) {}

  build(root: Root): Block[] {
    return this.blocks(root.children, { listLevel: 0, quoteDepth: 0 });
  }

  private blocks(nodes: readonly RootContent[], context: BlockContext): Block[] {
    return nodes.flatMap((node) => this.block(node, context));
  }

  private block(node: RootContent, context: BlockContext): Block[] {
    switch (node.type) {
      case 'heading':
        return [
          this.paragraph({
            heading: HEADING_LEVELS[Math.min(Math.max(node.depth, 1), 6) - 1],
            children: this.inlines(node.children),
          }),
        ];
      case 'paragraph':
        return [
          this.paragraph({
            children:
              context.quoteDepth > 0
                ? this.inlines(node.children, { italics: true }, { color: MUTED_COLOR })
                : this.inlines(node.children),
            ...this.quote(context),
          }),
        ];
      case 'blockquote':
        return this.blocks(node.children, { ...context, quoteDepth: context.quoteDepth + 1 });
      case 'list':
        return this.list(node, context);
      case 'code':
        return [this.codeBlock(node.value)];
      case 'table':
        return this.table(node);
      case 'thematicBreak':
        return [
          new Paragraph({
            border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: RULE_COLOR, space: 1 } },
            spacing: { before: 120, after: 240 },
          }),
        ];
      case 'html': {
        const text = stripHtml(node.value);
        return text ? [this.paragraph({ children: [this.run(text, {})] })] : [];
      }
      case 'footnoteDefinition':
        return node.children.flatMap((child, index) =>
          child.type === 'paragraph'
            ? [
                this.paragraph({
                  children: [
                    ...(index === 0
                      ? [this.run(`[${node.label ?? node.identifier}] `, {}, { size: 18 })]
                      : []),
                    ...this.inlines(child.children, {}, { size: 18 }),
                  ],
                }),
              ]
            : this.block(child, context),
        );
      default:
        return [];
    }
  }

  private list(node: List, context: BlockContext): Block[] {
    const level = Math.min(context.listLevel, MAX_LIST_LEVEL);
    const instance = node.ordered ? ++this.orderedListInstance : 0;
    return node.children.flatMap((item) => this.listItem(item, node, level, instance, context));
  }

  private listItem(
    item: ListItem,
    list: List,
    level: number,
    instance: number,
    context: BlockContext,
  ): Block[] {
    const marker: Pick<IParagraphOptions, 'bullet' | 'numbering'> = list.ordered
      ? { numbering: { reference: ORDERED_LIST_REFERENCE, level, instance } }
      : { bullet: { level } };
    const checkbox =
      typeof item.checked === 'boolean' ? [this.run(item.checked ? '☑ ' : '☐ ', {})] : [];
    const [first, ...rest] = item.children;
    const blocks: Block[] = [];

    if (first?.type === 'paragraph') {
      blocks.push(
        this.paragraph({
          ...marker,
          children: [...checkbox, ...this.inlines(first.children)],
          spacing: { after: 60 },
        }),
      );
    } else {
      blocks.push(this.paragraph({ ...marker, children: checkbox, spacing: { after: 60 } }));
      if (first) rest.unshift(first);
    }

    const nested: BlockContext = { ...context, listLevel: level + 1 };
    for (const child of rest) {
      if (child.type === 'paragraph') {
        blocks.push(
          this.paragraph({
            children: this.inlines(child.children),
            indent: { left: LIST_INDENT_TWIPS * (level + 1) },
            spacing: { after: 60 },
          }),
        );
      } else {
        blocks.push(...this.block(child as BlockContent | DefinitionContent, nested));
      }
    }
    return blocks;
  }

  private codeBlock(value: string): Paragraph {
    const lines = value.replace(/\r\n?/g, '\n').split('\n');
    return new Paragraph({
      // Code reads left to right even inside a right-to-left document.
      bidirectional: false,
      shading: { type: ShadingType.CLEAR, fill: CODE_FILL, color: 'auto' },
      border: { top: thinBorder, bottom: thinBorder, left: thinBorder, right: thinBorder },
      spacing: { before: 120, after: 120, line: 260 },
      children: lines.map(
        (line, index) =>
          new TextRun({
            text: line,
            font: MONO_FONT,
            size: CODE_SIZE,
            ...(index > 0 ? { break: 1 } : {}),
          }),
      ),
    });
  }

  private table(node: MdTable): Block[] {
    const columnCount = Math.max(1, ...node.children.map((row) => row.children.length));
    const rows = node.children.map((row, rowIndex) => {
      const isHeader = rowIndex === 0;
      const cells = Array.from({ length: columnCount }, (_, columnIndex) => {
        const cell = row.children[columnIndex];
        return new TableCell({
          children: [
            this.paragraph({
              alignment: tableAlignment(node.align?.[columnIndex]),
              spacing: { after: 0 },
              children: cell ? this.inlines(cell.children, isHeader ? { bold: true } : {}) : [],
            }),
          ],
          margins: { top: 80, bottom: 80, left: 120, right: 120 },
          ...(isHeader
            ? { shading: { type: ShadingType.CLEAR, fill: CODE_FILL, color: 'auto' } }
            : {}),
        });
      });
      return new TableRow({ tableHeader: isHeader, children: cells });
    });

    return [
      new Table({
        rows,
        width: { size: 100, type: WidthType.PERCENTAGE },
        visuallyRightToLeft: this.options.rtl ?? false,
        borders: {
          top: thinBorder,
          bottom: thinBorder,
          left: thinBorder,
          right: thinBorder,
          insideHorizontal: thinBorder,
          insideVertical: thinBorder,
        },
      }),
      // Keeps adjacent tables apart and gives Word a paragraph after the table.
      new Paragraph({ spacing: { after: 120 } }),
    ];
  }

  private inlines(
    nodes: readonly PhrasingContent[],
    style: InlineStyle = {},
    extra: Partial<IRunOptions> = {},
  ): InlineChild[] {
    return nodes.flatMap((node): InlineChild[] => {
      switch (node.type) {
        case 'text':
          return [this.run(node.value, style, extra)];
        case 'strong':
          return this.inlines(node.children, { ...style, bold: true }, extra);
        case 'emphasis':
          return this.inlines(node.children, { ...style, italics: true }, extra);
        case 'delete':
          return this.inlines(node.children, { ...style, strike: true }, extra);
        case 'inlineCode':
          return [
            new TextRun({
              text: node.value,
              font: MONO_FONT,
              size: CODE_SIZE,
              shading: { type: ShadingType.CLEAR, fill: CODE_FILL, color: 'auto' },
            }),
          ];
        case 'break':
          return [new TextRun({ break: 1 })];
        case 'link': {
          const runs = this.inlines(node.children, { ...style, hyperlink: true }, extra).filter(
            (child): child is TextRun => child instanceof TextRun,
          );
          if (!SAFE_LINK.test(node.url)) return runs;
          return [new ExternalHyperlink({ link: node.url, children: runs })];
        }
        case 'linkReference':
          return this.inlines(node.children, style, extra);
        case 'image':
        case 'imageReference':
          return node.alt ? [this.run(node.alt, { ...style, italics: true }, extra)] : [];
        case 'footnoteReference':
          return [this.run(`[${node.label ?? node.identifier}]`, style, { superScript: true })];
        case 'html': {
          const text = stripHtml(node.value);
          return text ? [this.run(text, style, extra)] : [];
        }
        default:
          return [];
      }
    });
  }

  private run(text: string, style: InlineStyle, extra: Partial<IRunOptions> = {}): TextRun {
    // Only runs that hold Arabic-script text are marked right-to-left; Latin
    // words and numbers inside a Persian paragraph keep their own order.
    const rightToLeft = Boolean(this.options.rtl) && hasArabicScript(text);
    return new TextRun({
      ...extra,
      text,
      bold: style.bold,
      italics: style.italics,
      strike: style.strike,
      ...(style.hyperlink ? { style: 'Hyperlink' } : {}),
      ...(rightToLeft
        ? {
            rightToLeft: true,
            boldComplexScript: style.bold,
            italicsComplexScript: style.italics,
            ...(this.options.rtlLanguage
              ? { language: { bidirectional: this.options.rtlLanguage } }
              : {}),
          }
        : {}),
    });
  }

  private paragraph(options: IParagraphOptions): Paragraph {
    return new Paragraph({
      ...options,
      ...(this.options.rtl && options.bidirectional === undefined ? { bidirectional: true } : {}),
    });
  }

  private quote(context: BlockContext): Partial<IParagraphOptions> {
    if (context.quoteDepth === 0) return {};
    return {
      indent: { left: 480 * context.quoteDepth },
      border: { left: { style: BorderStyle.SINGLE, size: 18, color: RULE_COLOR, space: 12 } },
    };
  }
}

function tableAlignment(
  align: 'left' | 'right' | 'center' | null | undefined,
): (typeof AlignmentType)[keyof typeof AlignmentType] | undefined {
  if (align === 'center') return AlignmentType.CENTER;
  // Start/end follow the paragraph direction, so RTL tables align correctly.
  if (align === 'right') return AlignmentType.END;
  if (align === 'left') return AlignmentType.START;
  return undefined;
}

function stripHtml(value: string): string {
  return value
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();
}
