import {
  isXaiTranscriptionLanguage,
  parseXaiOrganizationLanguages,
  XAI_TRANSCRIPTION_LANGUAGES,
} from './xai-transcription.config';

describe('xAI transcription configuration', () => {
  it('accepts exactly the language codes documented by xAI', () => {
    expect(XAI_TRANSCRIPTION_LANGUAGES).toHaveLength(25);
    for (const language of XAI_TRANSCRIPTION_LANGUAGES) {
      expect(isXaiTranscriptionLanguage(language)).toBe(true);
    }
    expect(isXaiTranscriptionLanguage('en-US')).toBe(false);
    expect(isXaiTranscriptionLanguage('auto')).toBe(false);
  });

  it('parses per-organization language overrides', () => {
    expect(parseXaiOrganizationLanguages('{"org_ar":"ar","org_fr":"fr"}')).toEqual({
      org_ar: 'ar',
      org_fr: 'fr',
    });
  });

  it('rejects malformed or unsupported organization language configuration', () => {
    expect(() => parseXaiOrganizationLanguages('not-json')).toThrow('must be valid JSON');
    expect(() => parseXaiOrganizationLanguages('{"org_1":"en-US"}')).toThrow(
      'Unsupported xAI transcription language',
    );
  });
});
