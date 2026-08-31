import { captureIdentityMatches } from './capture-identity'

describe('browser capture identity', () => {
  it('requires the signed-in Google account to match the paired Collabute account', () => {
    expect(captureIdentityMatches('muperdev@gmail.com', 'MuperDev@gmail.com')).toBe(true)
    expect(captureIdentityMatches('muperdev@gmail.com', 'work@collabute.ai')).toBe(false)
    expect(captureIdentityMatches('muperdev@gmail.com', '')).toBe(false)
    expect(captureIdentityMatches('muperdev@gmail.com', undefined)).toBe(false)
  })
})
