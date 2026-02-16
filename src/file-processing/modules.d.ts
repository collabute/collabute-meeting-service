/**
 * Type declarations for dynamically imported modules that lack or mismatch @types.
 */

declare module 'pdf-parse' {
  interface PdfParseResult {
    text: string;
    numpages: number;
  }
  function pdfParse(buffer: Buffer): Promise<PdfParseResult>;
  export default pdfParse;
}

declare module 'mammoth' {
  export function extractRawText(options: {
    buffer: Buffer;
  }): Promise<{ value: string }>;
}
