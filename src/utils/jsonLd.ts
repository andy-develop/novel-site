/** Serialize JSON-LD without allowing text to close its script element. */
export function safeJsonLd(value: unknown): string {
  const serialized = JSON.stringify(value);
  return (serialized ?? 'null').replace(/[<>&\u2028\u2029]/g, character => {
    const escapes: Record<string, string> = {
      '<': '\\u003c',
      '>': '\\u003e',
      '&': '\\u0026',
      '\u2028': '\\u2028',
      '\u2029': '\\u2029',
    };
    return escapes[character];
  });
}
