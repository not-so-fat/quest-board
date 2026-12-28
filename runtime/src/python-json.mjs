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
export function pythonFloatRepr(value) {
  if (Number.isNaN(value)) return 'NaN';
  if (value === Infinity) return 'Infinity';
  if (value === -Infinity) return '-Infinity';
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
  } else if (decpt <= 0) {
    body = `0.${'0'.repeat(-decpt)}${digits}`;
  } else if (decpt >= digits.length) {
    body = `${digits}${'0'.repeat(decpt - digits.length)}.0`;
  } else {
    body = `${digits.slice(0, decpt)}.${digits.slice(decpt)}`;
  }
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
}
