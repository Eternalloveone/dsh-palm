/** Exact phrases count once. Otherwise require every term in the same message.
 * For multi-term queries match Latin identifiers and numbers as whole tokens,
 * consistent with the host index (e.g. group 1 must not match group 140).
 */
export function compileSearch(query: string | undefined): (text?: string) => RegExp | undefined {
  const value = normalizeQueryText(query ?? '').trim()
  if (!value) return () => undefined
  const escape = (s: string) => s.replace(/[.*+?^$()|[\]\\]/g, '\\$&')
  const terms = [...new Set(value.split(/\s+/))].sort((a, b) => b.length - a.length)
  const token = (s: string) => (terms.length > 1 && /^\w/.test(s) ? '\\b' : '') + escape(s)
    + (terms.length > 1 && /\w$/.test(s) ? '\\b' : '')
  const alternatives = new RegExp(terms.map(token).join('|'), 'gi')
  if (terms.length === 1) return () => alternatives
  const phrase = new RegExp(token(value), 'gi')
  const required = terms.map(term => new RegExp(token(term), 'i'))
  return text => {
    if (text === undefined) return alternatives
    if (text.search(phrase) >= 0) return phrase
    return required.every(pattern => pattern.test(text)) ? alternatives : undefined
  }
}

export function normalizeQueryText(query: string): string {
  return query.replace(/[\uff01-\uff5e]/g, char => String.fromCharCode(char.charCodeAt(0) - 0xfee0)).replace(/\u3000/g, ' ')
}
