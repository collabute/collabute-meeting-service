export function normalizeCaptureEmail(value: string): string {
  return value.trim().toLowerCase()
}

export function captureIdentityMatches(
  signedInEmail: string,
  accountEmail: string | null | undefined,
): boolean {
  const signedIn = normalizeCaptureEmail(signedInEmail)
  const account = normalizeCaptureEmail(accountEmail ?? '')
  return signedIn.length > 0 && account.length > 0 && signedIn === account
}
