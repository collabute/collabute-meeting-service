export const XAI_TRANSCRIPTION_LANGUAGES = [
  'ar',
  'cs',
  'da',
  'nl',
  'en',
  'fil',
  'fr',
  'de',
  'hi',
  'id',
  'it',
  'ja',
  'ko',
  'mk',
  'ms',
  'fa',
  'pl',
  'pt',
  'ro',
  'ru',
  'es',
  'sv',
  'th',
  'tr',
  'vi',
] as const;

export type XaiTranscriptionLanguage = (typeof XAI_TRANSCRIPTION_LANGUAGES)[number];

const XAI_TRANSCRIPTION_LANGUAGE_SET = new Set<string>(XAI_TRANSCRIPTION_LANGUAGES);

export function isXaiTranscriptionLanguage(value: unknown): value is XaiTranscriptionLanguage {
  return typeof value === 'string' && XAI_TRANSCRIPTION_LANGUAGE_SET.has(value);
}

export function parseXaiOrganizationLanguages(
  raw: string | undefined,
): Readonly<Record<string, XaiTranscriptionLanguage>> {
  if (!raw?.trim()) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('XAI_TRANSCRIPTION_ORGANIZATION_LANGUAGES must be valid JSON');
  }

  if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') {
    throw new Error('XAI_TRANSCRIPTION_ORGANIZATION_LANGUAGES must be a JSON object');
  }

  const result: Record<string, XaiTranscriptionLanguage> = {};
  for (const [organizationId, language] of Object.entries(parsed)) {
    if (!organizationId.trim()) {
      throw new Error('XAI_TRANSCRIPTION_ORGANIZATION_LANGUAGES contains an empty organization ID');
    }
    if (!isXaiTranscriptionLanguage(language)) {
      throw new Error(
        `Unsupported xAI transcription language for organization ${organizationId}: ${String(language)}`,
      );
    }
    result[organizationId] = language;
  }

  return result;
}
