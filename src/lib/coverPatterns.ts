export const COVER_PRODUCT_CODE = '110000084'
export const COVER_PATTERNS = ['WC1', 'WC2', 'WC3', 'WC4', 'WC5', 'WC6', 'WC7', 'WC8', 'WC9'] as const
export type CoverPattern = (typeof COVER_PATTERNS)[number]

// Thai text can touch a code (ปกWC4), while WC40 and ABCWC4 are different codes.
const coverToken = /https?:\/\/\S+|(?<![A-Z0-9_])(?:ปก[ \t]*)?(WC[1-9])(?![A-Z0-9_])/gi

export function readCoverPattern(notes: string) {
  const codes = new Set(Array.from(notes.matchAll(coverToken))
    .filter((match) => match[1])
    .map((match) => match[1].toUpperCase() as CoverPattern))
  return { code: codes.size === 1 ? [...codes][0] : null, ambiguous: codes.size > 1 }
}

export function writeCoverPattern(notes: string, code: CoverPattern): string {
  const token = `ปก${code}`
  const updated = notes.replace(coverToken, (match, previousCode) => previousCode ? token : match)
  if (updated !== notes || readCoverPattern(notes).code === code) return updated
  return notes.trim() ? `${notes.trimEnd()} / ${token}` : token
}
