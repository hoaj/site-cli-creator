// An answer's body: its bytes as text (an HTML page by its own charset) and as JSON when it parses.

/** An answer's text as JSON when it parses, else the text; undefined when empty. */
export function parsedBody(text: string): unknown {
  if (!text.trim()) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const BOMS: [number[], string][] = [
  [[0xef, 0xbb, 0xbf], "utf-8"],
  [[0xfe, 0xff], "utf-16be"],
  [[0xff, 0xfe], "utf-16le"],
];

/** A decoder for `label`, or null when TextDecoder does not know it. */
function decoderFor(label: string | undefined): TextDecoder | null {
  if (!label) return null;
  try {
    return new TextDecoder(label);
  } catch {
    return null;
  }
}

/**
 * The charset an HTML page's own `<meta charset>` or `<meta http-equiv="Content-Type">` names in its first 2 KB,
 * leaving out comments and scripts (a `charset=` there is not the page's). A meta naming UTF-16 means UTF-8 (a page
 * in UTF-16 could not have been read this far as ASCII), and x-user-defined means windows-1252, as the HTML standard says.
 */
function metaCharset(bytes: Uint8Array): string | undefined {
  const head = new TextDecoder("windows-1252")
    .decode(bytes.subarray(0, 2048))
    .replace(/<script\b[\s\S]*?(?:<\/script\s*>|$)/gi, "")
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "");
  // Only a meta's charset attribute, or the content of an http-equiv="Content-Type" meta, names it (a description
  // that mentions "charset=" does not); the first meta that names one wins, as in a browser's prescan.
  for (const tag of head.match(/<meta\b[^>]*>/gi) ?? []) {
    const attrs = new Map<string, string>();
    for (const m of tag.matchAll(/([\w-]+)\s*=\s*("[^"]*"|'[^']*'|[^\s"'>]+)/g)) attrs.set(m[1]!.toLowerCase(), m[2]!.replace(/^["']|["']$/g, ""));
    const named = attrs.get("charset") ?? (attrs.get("http-equiv")?.toLowerCase() === "content-type" ? /charset\s*=\s*["']?\s*([\w.:-]+)/i.exec(attrs.get("content") ?? "")?.[1] : undefined);
    const known = named && htmlLabel(named.trim().toLowerCase());
    if (known && decoderFor(known)) return known;
  }
  return undefined;
}

/** A label as an HTML page means it: UTF-16 means UTF-8 (the page was read this far as ASCII), x-user-defined windows-1252. */
function htmlLabel(label: string): string {
  if (/^utf-16(?:be|le)?$/.test(label)) return "utf-8";
  if (label === "x-user-defined") return "windows-1252";
  return label;
}

/** The encoding an XML declaration names (`<?xml version="1.0" encoding="ISO-8859-1"?>`), at the very start. */
function xmlEncoding(bytes: Uint8Array): string | undefined {
  const start = new TextDecoder("windows-1252").decode(bytes.subarray(0, 256));
  return /^<\?xml\b[^>]*?\bencoding\s*=\s*["']([\w.:-]+)["']/i.exec(start)?.[1];
}

/**
 * An HTML Operation's page, decoded in the order a browser uses (#108):
 * 1. a byte-order mark (UTF-8, UTF-16), which also is not part of the text;
 * 2. the content-type's `charset`, when TextDecoder knows it;
 * 3. for XML (or no content-type), an XML declaration's `encoding`;
 * 4. for HTML (or no content-type), the page's own meta (`metaCharset`);
 * 5. for HTML with no declaration at all, UTF-8 unless its non-ASCII bytes are mostly no UTF-8 (`mostlyUtf8`), then
 *    windows-1252, as Chrome settles on for a Western page; anything else is UTF-8.
 * A JSON answer never comes here: readBody reads it as UTF-8 (as fetch().json() does), whatever its label.
 */
export function decodeBody(bytes: Uint8Array, contentType: string | null | undefined): string {
  for (const [bom, encoding] of BOMS) if (bom.every((b, i) => bytes[i] === b)) return new TextDecoder(encoding).decode(bytes);
  const type = (contentType ?? "").toLowerCase();
  const declared = /charset\s*=\s*["']?\s*([\w.:-]+)/.exec(type)?.[1];
  const fromHeader = decoderFor(declared);
  if (fromHeader) return fromHeader.decode(bytes);
  // An XML (or XHTML) answer names its encoding in its declaration.
  const fromXml = /xml/.test(type) || type === "" ? decoderFor(xmlEncoding(bytes)) : null;
  if (fromXml) return fromXml.decode(bytes);
  if (!/html/.test(type) && type !== "") return new TextDecoder("utf-8").decode(bytes);
  const fromMeta = decoderFor(metaCharset(bytes));
  if (fromMeta) return fromMeta.decode(bytes);
  return new TextDecoder(mostlyUtf8(bytes) ? "utf-8" : "windows-1252").decode(bytes);
}

/**
 * Whether bytes with no declared charset are UTF-8: no byte beyond ASCII, or at least as many valid multi-byte
 * sequences than invalid bytes (a tie is windows-1252, which keeps every byte). One stray byte in a UTF-8 page keeps it UTF-8; a Latin-1 page, whose `æ` and `ø` are
 * single bytes no valid sequence starts with, is windows-1252.
 */
function mostlyUtf8(bytes: Uint8Array): boolean {
  let valid = 0;
  let invalid = 0;
  for (let i = 0; i < bytes.length; ) {
    const b = bytes[i]!;
    if (b < 0x80) {
      i++;
      continue;
    }
    const length = b >= 0xc2 && b <= 0xdf ? 2 : b >= 0xe0 && b <= 0xef ? 3 : b >= 0xf0 && b <= 0xf4 ? 4 : 0;
    let ok = length > 0 && i + length <= bytes.length;
    for (let k = 1; ok && k < length; k++) ok = (bytes[i + k]! & 0xc0) === 0x80;
    if (ok) {
      valid++;
      i += length;
    } else {
      invalid++;
      i++;
    }
  }
  return invalid === 0 || valid > invalid;
}

/** The answer as fetch reads it (UTF-8, so a JSON API reads as its frontend's fetch().json() does), and its bytes. */
export async function readBody(r: Response): Promise<{ body: unknown; bytes: Uint8Array }> {
  const bytes = new Uint8Array(await r.arrayBuffer());
  return { body: parsedBody(new TextDecoder("utf-8").decode(bytes)), bytes };
}
