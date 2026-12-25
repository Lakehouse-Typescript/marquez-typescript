const ALPHANUM = 'A-Za-z0-9';
const MARK = "\\-_.!~*'()";
// Characters outside ASCII are allowed, except controls and spaces.
const OTHER = '\\u00a1-\\u1fff\\u200b-\\u2027\\u202a-\\u202e\\u2030-\\u205e\\u2060-\\u2fff\\u3001-\\uffff';
const ESCAPE = '%[0-9A-Fa-f]{2}';
const URIC = `(?:[${ALPHANUM}${MARK};/?:@&=+$,\\[\\]${OTHER}]|${ESCAPE})*`;
const PATH = `(?:[${ALPHANUM}${MARK};/:@&=+$,${OTHER}]|${ESCAPE})*`;

const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*$/;
const WHOLE_URIC = new RegExp(`^${URIC}$`);
const WHOLE_PATH = new RegExp(`^${PATH}$`);

function isHierarchical(text: string): boolean {
  let rest = text;
  const question = rest.indexOf('?');
  if (question !== -1) {
    if (!WHOLE_URIC.test(rest.slice(question + 1))) return false;
    rest = rest.slice(0, question);
  }
  if (!rest.startsWith('//')) return WHOLE_PATH.test(rest);
  const slash = rest.indexOf('/', 2);
  const authority = slash === -1 ? rest.slice(2) : rest.slice(2, slash);
  if (authority === '' && slash === -1) return false;
  return WHOLE_URIC.test(authority) && (slash === -1 || WHOLE_PATH.test(rest.slice(slash)));
}

/** Tells whether the text is a URI or a relative reference in the syntax of RFC 2396. */
export function isUri(text: string): boolean {
  let rest = text;
  const hash = rest.indexOf('#');
  if (hash !== -1) {
    if (!WHOLE_URIC.test(rest.slice(hash + 1))) return false;
    rest = rest.slice(0, hash);
  }
  const colon = rest.search(/[:/?]/);
  if (colon === -1 || rest[colon] !== ':') return isHierarchical(rest);
  if (!SCHEME.test(rest.slice(0, colon))) return false;
  const specific = rest.slice(colon + 1);
  if (specific === '') return false;
  return specific.startsWith('/') ? isHierarchical(specific) : WHOLE_URIC.test(specific);
}

/** The URI with every character outside ASCII percent-encoded. */
export function toAsciiUri(text: string): string {
  return text.normalize('NFC').replace(/[^\u0000-\u007f]+/g, (part) => encodeURIComponent(part));
}

const URL_START = /^(https?|ftp|file|jar|mailto):/i;

/** Reads a URL of one of the common schemes. Returns `null` for anything else. */
export function toUrl(text: string): string | null {
  const trimmed = text.trim();
  const scheme = URL_START.exec(trimmed);
  if (!scheme) return null;
  const authority = /^[a-z]+:\/\/([^/?#]*)/i.exec(trimmed)?.[1] ?? '';
  const port = /:([^:\]]*)$/.exec(authority.slice(authority.lastIndexOf('@') + 1))?.[1];
  if (port !== undefined && !/^\d*$/.test(port)) return null;
  return scheme[1]!.toLowerCase() + trimmed.slice(scheme[1]!.length);
}
