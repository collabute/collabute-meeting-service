import { Injectable, Logger } from '@nestjs/common';
import { WhisperService } from '../transcription/whisper.service';

/**
 * Supported file types for text extraction
 */
export type SupportedFileType =
  | 'audio/mpeg'
  | 'audio/wav'
  | 'audio/mp4'
  | 'audio/x-m4a'
  | 'audio/ogg'
  | 'audio/webm'
  | 'application/pdf'
  | 'text/plain'
  | 'text/markdown'
  | 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

interface ExtractTextResult {
  text: string;
  confidence: number;
  metadata?: {
    pages?: number;
    duration?: number;
    language?: string;
  };
}

@Injectable()
export class FileProcessingService {
  private readonly logger = new Logger(FileProcessingService.name);

  constructor(private readonly whisperService: WhisperService) {}

  /**
   * Extract text from a file based on its MIME type
   */
  async extractText(
    fileBuffer: Buffer,
    mimeType: string,
    fileName?: string,
  ): Promise<ExtractTextResult> {
    this.logger.debug(
      `Extracting text from ${mimeType} file: ${fileName || 'unknown'}`,
    );

    // Audio files - use Whisper transcription
    if (mimeType.startsWith('audio/')) {
      return this.extractFromAudio(fileBuffer, mimeType);
    }

    // PDF files
    if (mimeType === 'application/pdf') {
      return this.extractFromPdf(fileBuffer);
    }

    // Plain text / Markdown
    if (mimeType === 'text/plain' || mimeType === 'text/markdown') {
      return this.extractFromText(fileBuffer);
    }

    // Word documents
    if (
      mimeType ===
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    ) {
      return this.extractFromDocx(fileBuffer);
    }

    this.logger.warn(`Unsupported file type: ${mimeType}`);
    return {
      text: '',
      confidence: 0,
      metadata: {},
    };
  }

  /**
   * Check if a file type is supported
   */
  isSupportedFileType(mimeType: string): boolean {
    const supportedTypes = [
      'audio/mpeg',
      'audio/wav',
      'audio/mp4',
      'audio/x-m4a',
      'audio/ogg',
      'audio/webm',
      'application/pdf',
      'text/plain',
      'text/markdown',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ];
    return supportedTypes.includes(mimeType) || mimeType.startsWith('audio/');
  }

  /**
   * Extract text from audio using Whisper transcription
   */
  private async extractFromAudio(
    fileBuffer: Buffer,
    mimeType: string,
  ): Promise<ExtractTextResult> {
    try {
      // Use existing Whisper service for transcription
      const result = await this.whisperService.transcribe(fileBuffer);

      return {
        text: result.text,
        confidence: result.confidence || 0.9,
        metadata: {
          duration: result.duration,
          language: result.language || 'en',
        },
      };
    } catch (error) {
      this.logger.error('Failed to transcribe audio file', error);
      return {
        text: '',
        confidence: 0,
        metadata: {},
      };
    }
  }

  /**
   * Extract text from PDF files
   * Note: Uses pdf-parse library for extraction
   */
  private async extractFromPdf(fileBuffer: Buffer): Promise<ExtractTextResult> {
    try {
      // Dynamic import to avoid loading heavy library unless needed
      const pdfParse = await import('pdf-parse');
      const data = await pdfParse.default(fileBuffer);

      return {
        text: data.text,
        confidence: 0.95,
        metadata: {
          pages: data.numpages,
        },
      };
    } catch (error) {
      this.logger.error('Failed to extract text from PDF', error);

      // Fallback: Try to extract any readable text
      try {
        const text = fileBuffer
          .toString('utf-8')
          .replace(/[^\x20-\x7E\n\r\t]/g, ' ');
        return {
          text: text.trim(),
          confidence: 0.3,
        };
      } catch {
        return {
          text: '',
          confidence: 0,
        };
      }
    }
  }

  /**
   * Extract text from plain text / markdown files
   */
  private async extractFromText(
    fileBuffer: Buffer,
  ): Promise<ExtractTextResult> {
    try {
      const text = fileBuffer.toString('utf-8');
      return {
        text,
        confidence: 1.0,
      };
    } catch (error) {
      this.logger.error('Failed to extract text from file', error);
      return {
        text: '',
        confidence: 0,
      };
    }
  }

  /**
   * Extract text from Word documents (.docx)
   * Note: Uses mammoth library for extraction
   */
  private async extractFromDocx(
    fileBuffer: Buffer,
  ): Promise<ExtractTextResult> {
    try {
      // Dynamic import to avoid loading heavy library unless needed
      const mammoth = await import('mammoth');
      const result = await mammoth.extractRawText({ buffer: fileBuffer });

      return {
        text: result.value,
        confidence: 0.95,
      };
    } catch (error) {
      this.logger.error('Failed to extract text from Word document', error);
      return {
        text: '',
        confidence: 0,
      };
    }
  }

  /**
   * Extract text from multiple files and combine
   */
  async extractFromMultipleFiles(
    files: Array<{
      buffer: Buffer;
      mimeType: string;
      fileName?: string;
    }>,
  ): Promise<ExtractTextResult> {
    const results = await Promise.all(
      files.map((file) =>
        this.extractText(file.buffer, file.mimeType, file.fileName),
      ),
    );

    // Combine all extracted text
    const combinedText = results
      .filter((r) => r.text.length > 0)
      .map((r, i) => {
        const fileName = files[i]?.fileName || `File ${i + 1}`;
        return `--- ${fileName} ---\n${r.text}`;
      })
      .join('\n\n');

    // Average confidence weighted by text length
    const totalLength = results.reduce((sum, r) => sum + r.text.length, 0);
    const weightedConfidence =
      totalLength > 0
        ? results.reduce(
            (sum, r) => sum + r.confidence * (r.text.length / totalLength),
            0,
          )
        : 0;

    return {
      text: combinedText,
      confidence: weightedConfidence,
      metadata: {
        pages: results.reduce((sum, r) => sum + (r.metadata?.pages || 0), 0),
        duration: results.reduce(
          (sum, r) => sum + (r.metadata?.duration || 0),
          0,
        ),
      },
    };
  }
}
