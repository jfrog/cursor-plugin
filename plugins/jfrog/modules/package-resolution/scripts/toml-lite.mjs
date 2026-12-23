// A small stateful TOML scanner for the Poetry checks (ASP-143).
//
// It reads the structure that the Poetry checks need: table headers (`[a.b]`,
// `[[a.b]]`) and `key = value` lines, with dotted and quoted keys, every string
// form (basic, literal, multi-line basic, multi-line literal, with escapes),
// arrays, inline tables and comments. Text inside a string is never read as a
// header or a key, however many lines the string spans. It does not build
// values beyond strings and arrays of strings, and it does not validate: an
// unparseable line sets `ok: false` and is skipped, so a caller that needs
// evidence can fail closed. It never throws.

const SIMPLE_ESCAPES = {
  b: "\b",
  t: "\t",
  n: "\n",
  f: "\f",
  r: "\r",
  e: "\x1b",
  '"': '"',
  "\\": "\\",
};
const BARE_KEY = /[A-Za-z0-9_-]/;

/**
 * Decodes the basic-string escape whose character after the backslash is at
 * `body[at]`: `\b \t \n \f \r \e \" \\`, `\uXXXX`, `\UXXXXXXXX`, and a
 * line-ending backslash (which drops the newline and the whitespace after it,
 * however long the run). An invalid escape keeps its character.
 * @param {string} body
 * @param {number} at
 * @returns {{ value: string, end: number }}
 */
function decodeEscape(body, at) {
  const c = body[at] ?? "";
  if (c in SIMPLE_ESCAPES) return { value: SIMPLE_ESCAPES[c], end: at + 1 };
  const digits = c === "u" ? 4 : c === "U" ? 8 : 0;
  if (digits) {
    const hex = body.slice(at + 1, at + 1 + digits);
    const code =
      /^[0-9A-Fa-f]+$/.test(hex) && hex.length === digits
        ? Number.parseInt(hex, 16)
        : -1;
    if (code >= 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) {
      return { value: String.fromCodePoint(code), end: at + 1 + digits };
    }
  }
  const continuation = /[ \t]*\r?\n[ \t\r\n]*/y;
  continuation.lastIndex = at;
  const skipped = continuation.exec(body);
  if (skipped) return { value: "", end: at + skipped[0].length };
  return { value: c, end: at + 1 };
}

/**
 * Reads one TOML string that starts at `body[at]` (a `"` or `'`): basic,
 * literal, multi-line basic (`"""`) or multi-line literal (`'''`). Basic
 * strings honor `\` escapes. A single-line string ends at its quote or at the
 * end of the line; a multi-line one runs to its closing triple quote (or the
 * end of the text), and a newline right after the opening quotes is dropped.
 * @param {string} body
 * @param {number} at
 * @returns {{ value: string, end: number, multi: boolean }} `end` is the index after the string
 */
export function readTomlString(body, at) {
  const quote = body[at];
  const multi = body.startsWith(quote.repeat(3), at);
  let i = at + (multi ? 3 : 1);
  if (multi && body.startsWith("\r\n", i)) i += 2;
  else if (multi && body[i] === "\n") i += 1;
  let value = "";
  while (i < body.length) {
    const c = body[i];
    if (multi ? body.startsWith(quote.repeat(3), i) : c === quote) {
      if (!multi) return { value, end: i + 1, multi };
      // Up to two more quotes right before the closing three belong to the value.
      let run = 3;
      while (run < 5 && body[i + run] === quote) run += 1;
      return { value: value + quote.repeat(run - 3), end: i + run, multi };
    }
    if (!multi && c === "\n") return { value, end: i, multi };
    if (quote === '"' && c === "\\") {
      const escape = decodeEscape(body, i + 1);
      value += escape.value;
      i = escape.end;
    } else {
      value += c;
      i += 1;
    }
  }
  return { value, end: i, multi };
}

const skipBlanks = (t, i) => {
  while (i < t.length && (t[i] === " " || t[i] === "\t")) i += 1;
  return i;
};
const skipToEol = (t, i) => {
  while (i < t.length && t[i] !== "\n") i += 1;
  return i;
};

/** A dotted key (`a."b c".d`) at `i`: its decoded segments, or null. */
function readKey(t, i) {
  const segments = [];
  for (;;) {
    i = skipBlanks(t, i);
    const c = t[i];
    if (c === '"' || c === "'") {
      if (t.startsWith(c.repeat(3), i)) return null;
      const read = readTomlString(t, i);
      segments.push(read.value);
      i = read.end;
    } else {
      let j = i;
      while (j < t.length && BARE_KEY.test(t[j])) j += 1;
      if (j === i) return null;
      segments.push(t.slice(i, j));
      i = j;
    }
    i = skipBlanks(t, i);
    if (t[i] === ".") {
      i += 1;
      continue;
    }
    return { segments, end: i };
  }
}

/** An array or inline table at `i`: the strings at its top level. */
function readBracketed(t, i) {
  const values = [];
  let depth = 0;
  while (i < t.length) {
    const c = t[i];
    if (c === '"' || c === "'") {
      const read = readTomlString(t, i);
      if (depth === 1) values.push(read.value);
      i = read.end;
    } else if (c === "#") {
      i = skipToEol(t, i);
    } else {
      if (c === "[" || c === "{") depth += 1;
      else if (c === "]" || c === "}") depth -= 1;
      i += 1;
      if (depth === 0) break;
    }
  }
  return { values, end: i };
}

/** The value at `i`: a string, an array of its strings, or anything else. */
function readValue(t, i) {
  const c = t[i];
  if (c === '"' || c === "'") {
    const read = readTomlString(t, i);
    return { kind: "string", value: read.value, values: [], end: read.end };
  }
  if (c === "[") {
    const read = readBracketed(t, i);
    return { kind: "array", value: null, values: read.values, end: read.end };
  }
  if (c === "{") {
    const read = readBracketed(t, i);
    return { kind: "other", value: null, values: [], end: read.end };
  }
  let end = i;
  while (end < t.length && t[end] !== "\n" && t[end] !== "#") end += 1;
  return {
    kind: "other",
    value: t.slice(i, end).trim(),
    values: [],
    end,
  };
}

/**
 * @typedef {{ key: string[], kind: "string"|"array"|"other", value: string|null, values: string[] }} TomlEntry
 * @typedef {{ path: string[], array: boolean, entries: TomlEntry[] }} TomlTable
 */

/**
 * The tables of a TOML document: the root table first (`path: []`), then one
 * per header, an `[[array]]` header once per element. Each entry's full path is
 * `table.path.concat(entry.key)`.
 * @param {string} text
 * @returns {{ tables: TomlTable[], ok: boolean }} `ok` is false when a line could not be read
 */
export function scanToml(text) {
  const t = typeof text === "string" ? text : "";
  /** @type {TomlTable[]} */
  const tables = [{ path: [], array: false, entries: [] }];
  let current = tables[0];
  let ok = true;
  let i = 0;
  while (i < t.length) {
    i = skipBlanks(t, i);
    const c = t[i];
    if (c === undefined) break;
    if (c === "\n" || c === "\r") {
      i += 1;
    } else if (c === "#") {
      i = skipToEol(t, i);
    } else if (c === "[") {
      const array = t[i + 1] === "[";
      const key = readKey(t, i + (array ? 2 : 1));
      const close = array ? "]]" : "]";
      const at = key ? skipBlanks(t, key.end) : -1;
      if (key && t.startsWith(close, at)) {
        current = { path: key.segments, array, entries: [] };
        tables.push(current);
        i = skipToEol(t, at + close.length);
      } else {
        ok = false;
        i = skipToEol(t, i + 1);
      }
    } else {
      const key = readKey(t, i);
      const at = key ? skipBlanks(t, key.end) : -1;
      if (!key || t[at] !== "=") {
        ok = false;
        i = skipToEol(t, i);
        continue;
      }
      const value = readValue(t, skipBlanks(t, at + 1));
      current.entries.push({
        key: key.segments,
        kind: value.kind,
        value: value.value,
        values: value.values,
      });
      i = skipToEol(t, value.end);
    }
  }
  return { tables, ok };
}
