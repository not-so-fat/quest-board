<<<<<<< HEAD
// Python-typed JSON values: preserving the int/float distinction
// that Python's json module keeps and JS numbers erase.
//
// `json.loads` yields an int for `1` and a float for `1.0`, `-0.0`
// and `1e2`; `json.dumps` then records `1`, `1.0`, `-0.0` and
// `100.0`. A plain `JSON.parse` collapses all of them to JS
// numbers, so any store value derived from the parsed payload
// (the staged import's `original_bytes`) silently changes type.
// `parsePythonJson` is a JSON parser with identical grammar and
// string semantics that wraps float literals — exactly the
// literals carrying a fraction or exponent — in `PythonFloat`,
// a Number subclass carrying the double value (including the
// sign of -0.0). `pythonFloatRepr` renders a PythonFloat the way
// CPython's float repr does; `stringifyPreservingPythonFloats`
// serializes a tree back to wire JSON with float literals intact,
// which the CLI needs so a manifest it forwards keeps its types.
//
// The HTTP boundary parses twice: the plain `JSON.parse` result
// drives every handler, and this typed result is carried
// alongside (`ctx.typedBody`) for import staging, the
// idempotency hash, and `original_bytes` — the places the Python
// number type is observable.
// Integer literals outside the JS safe-integer range likewise
// stay exact as BigInt (Python ints are arbitrary precision;
// 9007199254740993 must not round to 9007199254740992).

export class PythonFloat extends Number {}

// CPython float repr (shortest round-trip digits, fixed notation
// unless the decimal point lies at decpt <= -4 or decpt > 16,
// where exponent form with a signed, at-least-two-digit exponent).
// Integral floats render with a trailing ".0" (100.0, -0.0), and
// non-finite values render as Python's json emits them.
=======
// Python json.dumps() spelling, for byte-identical wire bodies and
// CLI stdout: default separators (', ', ': '), ensure_ascii escaping
// (non-ASCII as \uXXXX, astral characters as surrogate pairs), and
// Python float repr (scientific outside the fixed-point range,
// exponent always signed and at least two digits). Integral numbers
// print as integers, matching the int-typed CLI flags and the
// integer-valued JSON fields the service returns. JS object key
// order is insertion order for the non-numeric keys used here —
// except integer-like keys, which JS enumerates numerically first
// ({"2":..,"1":..} becomes 1,2), losing Python's insertion order.
// Parsed JSON objects are therefore PythonObject values carrying
// their entries in wire order; dumps and merges below read entries
// directly so that order survives from input through encoding.
// Plain JS objects still dump in Object.entries order, and merges
// of plain objects stay plain.
//
// Python's json.loads distinguishes int from float by spelling:
// `1` is an int, `1.0`/`1e2` are floats, and dumps prints floats
// with a decimal point (`1.0`, `100.0`). JSON.parse erases that
// distinction (1.0 -> JS 1), so parsePythonJson parses with a small
// dedicated parser: float-spelled numbers become PythonFloat
// wrappers, ints beyond the safe range become BigInt (Python ints
// are arbitrary precision), everything else stays plain JS values.
// PythonFloat values dump through the float formatter below.

// A JSON number Python would type as float, kept distinct from int.
export class PythonFloat {
  constructor(value) {
    this.value = value;
  }
}

// A JSON object as ordered entries ([key, value] pairs), mirroring
// a Python dict's insertion order even for integer-like keys.
// Duplicate keys keep their first position with the last value,
// exactly as dict assignment in CPython does.
export class PythonObject {
  constructor(entries = []) {
    this.entries = entries;
  }
}

// Entries of a PythonObject or plain object, in wire/insertion
// order. Non-objects yield no entries.
export function objectEntries(value) {
  if (value instanceof PythonObject) return value.entries;
  if (value !== null && typeof value === 'object' && !Array.isArray(value)
    && !(value instanceof PythonFloat)) {
    return Object.entries(value);
  }
  return [];
}

export function objectGet(value, key) {
  if (value instanceof PythonObject) {
    for (const [k, v] of value.entries) if (k === key) return v;
    return undefined;
  }
  if (value !== null && typeof value === 'object') return value[key];
  return undefined;
}

// dict-style assignment preserving first-insertion position.
export function setObjectValue(target, key, value) {
  if (target instanceof PythonObject) {
    for (const entry of target.entries) {
      if (entry[0] === key) { entry[1] = value; return target; }
    }
    target.entries.push([key, value]);
    return target;
  }
  target[key] = value;
  return target;
}

export function deleteObjectValue(target, key) {
  if (target instanceof PythonObject) {
    return new PythonObject(target.entries.filter(([k]) => k !== key));
  }
  const out = { ...target };
  delete out[key];
  return out;
}

// Python {**a, **b} merge: existing keys keep their position, new
// keys append. Stays a PythonObject when any source is one (so
// integer-like key order is not lost to JS enumeration); merges
// of only plain objects stay plain, as before.
export function mergeObjects(...sources) {
  const ordered = sources.some((s) => s instanceof PythonObject);
  const entries = [];
  const indexByKey = new Map();
  for (const source of sources) {
    if (source == null) continue;
    for (const [key, value] of objectEntries(source)) {
      if (indexByKey.has(key)) entries[indexByKey.get(key)][1] = value;
      else {
        indexByKey.set(key, entries.length);
        entries.push([key, value]);
      }
    }
  }
  if (!ordered) {
    const out = {};
    for (const [key, value] of entries) {
      Object.defineProperty(out, key, {
        value, enumerable: true, writable: true, configurable: true,
      });
    }
    return out;
  }
  return new PythonObject(entries);
}

// Python repr(float) for a JS number such as 1e-07 or 100.0; also
// used for PythonFloat values (which may be integral or non-finite).
>>>>>>> origin/main
export function pythonFloatRepr(value) {
  if (Number.isNaN(value)) return 'NaN';
  if (value === Infinity) return 'Infinity';
  if (value === -Infinity) return '-Infinity';
<<<<<<< HEAD
  if (value === 0) return Object.is(value, -0) ? '-0.0' : '0.0';
  const neg = value < 0;
  const m = /^(\d)(?:\.(\d+))?e([+-]?\d+)$/.exec(Math.abs(value).toExponential());
  const digits = m[1] + (m[2] ?? '');
  const decpt = Number(m[3]) + 1;
  let body;
  if (decpt <= -4 || decpt > 16) {
    const exp = decpt - 1;
    const mant = digits.length === 1 ? digits : `${digits[0]}.${digits.slice(1)}`;
    body = `${mant}e${exp >= 0 ? '+' : '-'}${String(Math.abs(exp)).padStart(2, '0')}`;
=======
  return formatPythonFloat(value);
}

// Minimal JSON parser mirroring Python json.loads number typing
// (and its NaN/Infinity/-Infinity literals). Throws SyntaxError on
// invalid input, like JSON.parse.
export function parsePythonJson(text) {
  const src = String(text);
  let pos = 0;
  const fail = (msg) => { throw new SyntaxError(`${msg} at position ${pos}`); };
  const skipWs = () => {
    while (pos < src.length && (src[pos] === ' ' || src[pos] === '\t' || src[pos] === '\n' || src[pos] === '\r')) pos += 1;
  };
  function parseString() {
    pos += 1; // opening quote
    let out = '';
    while (pos < src.length) {
      const ch = src[pos];
      if (ch === '"') { pos += 1; return out; }
      if (ch === '\\') {
        pos += 1;
        const esc = src[pos];
        pos += 1;
        if (esc === '"') out += '"';
        else if (esc === '\\') out += '\\';
        else if (esc === '/') out += '/';
        else if (esc === 'b') out += '\b';
        else if (esc === 'f') out += '\f';
        else if (esc === 'n') out += '\n';
        else if (esc === 'r') out += '\r';
        else if (esc === 't') out += '\t';
        else if (esc === 'u') {
          const hex = src.slice(pos, pos + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail('Invalid \\uXXXX escape');
          pos += 4;
          out += String.fromCharCode(Number.parseInt(hex, 16));
        } else fail(`Invalid escape '\\${esc ?? ''}'`);
        continue;
      }
      if (ch.charCodeAt(0) < 0x20) fail('Invalid control character in string');
      out += ch;
      pos += 1;
    }
    fail('Unterminated string');
    return out; // unreachable
  }
  function parseNumber() {
    const start = pos;
    if (src[pos] === '-') pos += 1;
    if (src[pos] === '0') pos += 1;
    else if (src[pos] >= '1' && src[pos] <= '9') {
      while (src[pos] >= '0' && src[pos] <= '9') pos += 1;
    } else fail('Invalid number');
    let isFloat = false;
    if (src[pos] === '.') {
      isFloat = true;
      pos += 1;
      if (!(src[pos] >= '0' && src[pos] <= '9')) fail('Invalid number');
      while (src[pos] >= '0' && src[pos] <= '9') pos += 1;
    }
    if (src[pos] === 'e' || src[pos] === 'E') {
      isFloat = true;
      pos += 1;
      if (src[pos] === '+' || src[pos] === '-') pos += 1;
      if (!(src[pos] >= '0' && src[pos] <= '9')) fail('Invalid number');
      while (src[pos] >= '0' && src[pos] <= '9') pos += 1;
    }
    const raw = src.slice(start, pos);
    if (isFloat) return new PythonFloat(Number(raw));
    const num = Number(raw);
    // Python ints are arbitrary precision: keep the exact digits
    // when JS would round them away.
    return Number.isSafeInteger(num) ? num : BigInt(raw);
  }
  function parseValue() {
    skipWs();
    const ch = src[pos];
    if (ch === '{') {
      pos += 1;
      const obj = new PythonObject();
      skipWs();
      if (src[pos] === '}') { pos += 1; return obj; }
      for (;;) {
        skipWs();
        if (src[pos] !== '"') fail('Expected object key');
        const key = parseString();
        skipWs();
        if (src[pos] !== ':') fail(`Expected ':'`);
        pos += 1;
        const value = parseValue();
        setObjectValue(obj, key, value);
        skipWs();
        if (src[pos] === ',') { pos += 1; continue; }
        if (src[pos] === '}') { pos += 1; return obj; }
        fail(`Expected ',' or '}'`);
      }
    }
    if (ch === '[') {
      pos += 1;
      const arr = [];
      skipWs();
      if (src[pos] === ']') { pos += 1; return arr; }
      for (;;) {
        arr.push(parseValue());
        skipWs();
        if (src[pos] === ',') { pos += 1; continue; }
        if (src[pos] === ']') { pos += 1; return arr; }
        fail(`Expected ',' or ']'`);
      }
    }
    if (ch === '"') return parseString();
    if (src.startsWith('true', pos)) { pos += 4; return true; }
    if (src.startsWith('false', pos)) { pos += 5; return false; }
    if (src.startsWith('null', pos)) { pos += 4; return null; }
    if (src.startsWith('NaN', pos)) { pos += 3; return new PythonFloat(NaN); }
    if (src.startsWith('Infinity', pos)) { pos += 8; return new PythonFloat(Infinity); }
    if (src.startsWith('-Infinity', pos)) { pos += 9; return new PythonFloat(-Infinity); }
    if (ch === '-' || (ch >= '0' && ch <= '9')) return parseNumber();
    fail(`Unexpected token '${ch ?? ''}'`);
    return null; // unreachable
  }
  const value = parseValue();
  skipWs();
  if (pos !== src.length) fail('Extra data');
  return value;
}

function escapeString(value) {
  let out = '"';
  // Iterate UTF-16 code units: an astral character becomes its two
  // surrogate escapes, exactly as Python's ensure_ascii encoder does,
  // and a lone surrogate stays a lone \uXXXX escape.
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const ch = value[i];
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (code === 0x08) out += '\\b';
    else if (code === 0x0c) out += '\\f';
    else if (code >= 0x20 && code <= 0x7e) out += ch;
    else out += `\\u${code.toString(16).padStart(4, '0')}`;
  }
  return `${out}"`;
}

// Python repr(float) for a non-integral finite JS number. JS
// Number#toString already yields the shortest round-trip digits
// (the same digits CPython's float repr computes); only the
// fixed-vs-scientific choice and exponent spelling differ.
function formatPythonFloat(value) {
  const negative = value < 0 || Object.is(value, -0);
  const text = Math.abs(value).toString();
  const eIndex = text.indexOf('e');
  const mantissa = eIndex >= 0 ? text.slice(0, eIndex) : text;
  const exp10 = eIndex >= 0 ? Number(text.slice(eIndex + 1)) : 0;
  const dotIndex = mantissa.indexOf('.');
  let digits = dotIndex >= 0
    ? mantissa.slice(0, dotIndex) + mantissa.slice(dotIndex + 1)
    : mantissa;
  // decpt: position of the decimal point relative to the digit
  // string (value = digits * 10^(decpt - digits.length) once leading
  // zeros are stripped below).
  let decpt = (dotIndex >= 0 ? dotIndex : mantissa.length) + exp10;
  const leadingZeros = digits.match(/^0*/)[0].length;
  digits = digits.slice(leadingZeros).replace(/0+$/, '');
  decpt -= leadingZeros;
  if (!digits) return negative ? '-0.0' : '0.0';
  let body;
  if (decpt <= -4 || decpt > 16) {
    const exponent = decpt - 1;
    const head = digits.slice(0, 1);
    const tail = digits.length > 1 ? `.${digits.slice(1)}` : '';
    const expSign = exponent >= 0 ? '+' : '-';
    const expText = String(Math.abs(exponent)).padStart(2, '0');
    body = `${head}${tail}e${expSign}${expText}`;
>>>>>>> origin/main
  } else if (decpt <= 0) {
    body = `0.${'0'.repeat(-decpt)}${digits}`;
  } else if (decpt >= digits.length) {
    body = `${digits}${'0'.repeat(decpt - digits.length)}.0`;
  } else {
    body = `${digits.slice(0, decpt)}.${digits.slice(decpt)}`;
  }
<<<<<<< HEAD
  return neg ? `-${body}` : body;
}

const NUMBER_RE = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

function assignOwn(obj, key, value) {
  // A "__proto__" key must stay an own property, as in JSON.parse
  // output and Python dicts alike.
  if (key === '__proto__') {
    Object.defineProperty(obj, key, {
      value, writable: true, enumerable: true, configurable: true,
    });
  } else {
    obj[key] = value;
  }
}

// Parse JSON text like `JSON.parse`, except float literals become
// PythonFloat instances. Throws SyntaxError on invalid JSON with
// the same acceptance as JSON.parse (duplicate keys: last wins).
export function parsePythonJson(text) {
  const len = text.length;
  let i = 0;
  const fail = () => { throw new SyntaxError(`invalid JSON at offset ${i}`); };

  function skipWs() {
    while (i < len) {
      const c = text[i];
      if (c === ' ' || c === '\n' || c === '\r' || c === '\t') i += 1;
      else break;
    }
  }

  function parseString() {
    i += 1; // opening quote
    let out = '';
    while (i < len) {
      const ch = text[i];
      i += 1;
      if (ch === '"') return out;
      if (ch === '\\') {
        if (i >= len) fail();
        const esc = text[i];
        i += 1;
        if (esc === '"' || esc === '\\' || esc === '/') out += esc;
        else if (esc === 'b') out += '\b';
        else if (esc === 'f') out += '\f';
        else if (esc === 'n') out += '\n';
        else if (esc === 'r') out += '\r';
        else if (esc === 't') out += '\t';
        else if (esc === 'u') {
          const hex = text.slice(i, i + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail();
          i += 4;
          // Appending code units one at a time reproduces
          // JSON.parse's surrogate handling exactly: a \uXXXX
          // high surrogate followed by \uXXXX low surrogate forms
          // the pair in the resulting JS string.
          out += String.fromCharCode(Number.parseInt(hex, 16));
        } else fail();
      } else if (ch.charCodeAt(0) < 0x20) fail();
      else out += ch;
    }
    fail();
    return out; // unreachable
  }

  function parseNumber() {
    NUMBER_RE.lastIndex = i;
    const m = NUMBER_RE.exec(text);
    if (!m) fail();
    i = NUMBER_RE.lastIndex;
    const token = m[0];
    const value = Number(token);
    // Python: a fraction or exponent makes the literal a float,
    // however integral its value (1.0, -0.0, 1e2).
    if (/[.eE]/.test(token)) return new PythonFloat(value);
    // Python ints are arbitrary precision: keep literals beyond
    // the JS safe-integer range exact as BigInt instead of
    // rounding them through Number.
    const bi = BigInt(token);
    return bi <= BigInt(Number.MAX_SAFE_INTEGER) && bi >= BigInt(Number.MIN_SAFE_INTEGER)
      ? value : bi;
  }

  function parseLiteral(word, value) {
    if (text.slice(i, i + word.length) !== word) fail();
    i += word.length;
    return value;
  }

  function parseValue() {
    skipWs();
    if (i >= len) fail();
    const ch = text[i];
    if (ch === '{') {
      i += 1;
      const obj = {};
      skipWs();
      if (text[i] === '}') { i += 1; return obj; }
      for (;;) {
        skipWs();
        if (text[i] !== '"') fail();
        const key = parseString();
        skipWs();
        if (text[i] !== ':') fail();
        i += 1;
        assignOwn(obj, key, parseValue());
        skipWs();
        if (text[i] === ',') { i += 1; continue; }
        if (text[i] === '}') { i += 1; return obj; }
        fail();
      }
    }
    if (ch === '[') {
      i += 1;
      const arr = [];
      skipWs();
      if (text[i] === ']') { i += 1; return arr; }
      for (;;) {
        arr.push(parseValue());
        skipWs();
        if (text[i] === ',') { i += 1; continue; }
        if (text[i] === ']') { i += 1; return arr; }
        fail();
      }
    }
    if (ch === '"') return parseString();
    if (ch === 't') return parseLiteral('true', true);
    if (ch === 'f') return parseLiteral('false', false);
    if (ch === 'n') return parseLiteral('null', null);
    return parseNumber();
  }

  const value = parseValue();
  skipWs();
  if (i !== len) fail();
  return value;
}

// JSON.stringify semantics except PythonFloat values serialize as
// Python float literals (1.0, -0.0, 100.0) instead of collapsing
// to ints. Plain numbers keep JSON.stringify's rendering. A plain
// Number object (a PythonFloat after structuredClone, which drops
// the subclass) also serializes as a float: JSON.parse never
// produces Number objects, so one only ever means a cloned float.
export function stringifyPreservingPythonFloats(value) {
  if (value instanceof Number) {
    const v = value.valueOf();
    // Wire JSON cannot carry Infinity/NaN; JSON.stringify emits
    // null for them, and so does this serializer.
    return Number.isFinite(v) ? pythonFloatRepr(v) : 'null';
  }
  if (value === null) return 'null';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (Array.isArray(value)) {
    const parts = value.map((item) => stringifyPreservingPythonFloats(item) ?? 'null');
    return `[${parts.join(',')}]`;
  }
  if (typeof value === 'object') {
    const parts = [];
    for (const [k, v] of Object.entries(value)) {
      const s = stringifyPreservingPythonFloats(v);
      if (s !== undefined) parts.push(`${JSON.stringify(k)}:${s}`);
    }
    return `{${parts.join(',')}}`;
  }
  return undefined;
=======
  return negative ? `-${body}` : body;
}

export function pythonJsonDumps(value) {
  if (value instanceof PythonFloat) return pythonFloatRepr(value.value);
  if (value === null || value === undefined) return 'null';
  if (value === true) return 'true';
  if (value === false) return 'false';
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'NaN';
    if (value === Infinity) return 'Infinity';
    if (value === -Infinity) return '-Infinity';
    if (Number.isInteger(value)) {
      // String(-0) is '0', matching Python int zero.
      return String(value);
    }
    return formatPythonFloat(value);
  }
  if (typeof value === 'string') return escapeString(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => (
      item === undefined || typeof item === 'function' ? 'null' : pythonJsonDumps(item)
    )).join(', ')}]`;
  }
  if (typeof value === 'object') {
    const parts = [];
    for (const [key, item] of objectEntries(value)) {
      if (item === undefined || typeof item === 'function') continue;
      parts.push(`${escapeString(String(key))}: ${pythonJsonDumps(item)}`);
    }
    return `{${parts.join(', ')}}`;
  }
  // Functions/symbols have no Python JSON spelling; fall back to a
  // JSON string of their text rather than throwing mid-request.
  return escapeString(String(value));
>>>>>>> origin/main
}
