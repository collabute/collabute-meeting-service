import { Injectable } from '@nestjs/common';
import {
  sealCaptureBotAuthority,
  unsealCaptureBotAuthority,
  type CaptureBotAuthorityBinding,
  type CaptureBotAuthorityKeyring,
} from '../../database/schema/meeting-capture-bot-authority.contracts';

export const CAPTURE_BOT_AUTHORITY_KEYRING = Symbol('CAPTURE_BOT_AUTHORITY_KEYRING');

/** Parse every configured key so old authorities remain decryptable after rotation. */
export function captureBotAuthorityKeyringFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): CaptureBotAuthorityKeyring | null {
  const activeKeyId = env.CAPTURE_BOT_AUTHORITY_ACTIVE_KEY_ID;
  const encoded = env.CAPTURE_BOT_AUTHORITY_KEYS_JSON;
  if (!activeKeyId && !encoded) return null;
  if (!activeKeyId || !encoded)
    throw new Error('BOT authority keyring configuration is incomplete');
  let parsed: unknown;
  try {
    parsed = JSON.parse(encoded);
  } catch {
    throw new Error('BOT authority keyring configuration is invalid');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('BOT authority keyring configuration is invalid');
  }
  const keys = new Map<string, Buffer>();
  for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== 'string')
      throw new Error('BOT authority keyring configuration is invalid');
    const key = Buffer.from(value, 'base64url');
    if (key.length !== 32) throw new Error('BOT authority keyring configuration is invalid');
    keys.set(id, key);
  }
  if (!keys.has(activeKeyId)) throw new Error('BOT authority active key is unavailable');
  return { activeKeyId, keys };
}

@Injectable()
export class CaptureBotAuthoritySealer {
  constructor(private readonly keyring: CaptureBotAuthorityKeyring | null) {}

  isConfigured(): boolean {
    return this.keyring !== null;
  }

  seal(binding: CaptureBotAuthorityBinding) {
    if (!this.keyring) throw new Error('BOT authority encryption is not configured');
    return sealCaptureBotAuthority(binding, this.keyring);
  }

  unseal(input: Parameters<typeof unsealCaptureBotAuthority>[0]): string {
    if (!this.keyring) throw new Error('BOT authority encryption is not configured');
    return unsealCaptureBotAuthority(input, this.keyring);
  }
}
