/**
 * chrome-extension://<32 a-p chars>. Limited to the IDs in
 * BROWSER_COMPANION_EXTENSION_IDS (comma-separated) when that is set.
 */
export function isAllowedExtensionOrigin(origin: string): boolean {
  const match = /^chrome-extension:\/\/([a-p]{32})$/.exec(origin);
  if (!match) return false;
  const allowed = (process.env.BROWSER_COMPANION_EXTENSION_IDS ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  return allowed.length === 0 || allowed.includes(match[1]!);
}
