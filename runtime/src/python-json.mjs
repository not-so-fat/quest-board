// Python-typed JSON values, merged from the NOT-1654 and NOT-1659
// ports: one module serving both the service side (typed request
// bodies, staged-import `original_bytes`, store records) and the
// client/CLI side (byte-identical Python `json.dumps` wire bodies
// and stdout).
//
// Python's json.loads distinguishes int from float by spelling:
// `1` is an int, `1.0`/`1e2`/`-0.0` are floats, and dumps prints
// floats with a decimal point (`1.0`, `100.0`, `-0.0`). JSON.parse
// erases that distinction (1.0 -> JS 1) and rounds ints beyond the
// JS safe range (9007199254740993 -> 9007199254740992), so
// parsePythonJson parses with a small dedicated parser:
// float-spelled numbers become PythonFloat wrappers, ints beyond
// the safe range become BigInt (Python ints are arbitrary
// precision), everything else stays plain JS values.
//
// PythonFloat is a Number subclass carrying the double value
// (including the sign of -0.0): `valueOf()` yields the double (the
// service-side callers read it that way, and a structuredClone —
// which drops the subclass to a plain Number object — keeps
// working through the same valueOf), while the `.value` getter
// gives the client-side callers their attribute spelling.
//
// Parsed JSON objects are PythonObject values carrying their
// entries in wire order, because JS enumerates integer-like keys
// numerically first ({"2":..,"1":..} loses Python's insertion
// order). A PythonObject also mirrors each entry as an own
// enumerable property, so the service-side callers that traverse
// a parsed payload as a plain object (property access, `in`,
// Object.keys, spread, structuredClone to a plain object) keep
// working unchanged; the entry list itself lives in a WeakMap, so
// it never pollutes enumeration, cloning, or deep-equality of the
// property view, and a data key named "entries" cannot collide
// with it. Dumps and merges read entries directly so wire order
// survives from input through encoding. Plain JS objects still
// dump in Object.entries order, and merges of plain objects stay
// plain.

export class PythonFloat extends Number {
  get value() {
    return this.valueOf();
  }
}

// Ordered [key, value] entries per PythonObject instance.
const objectEntryStore = new WeakMap();

// A JSON object as ordered entries ([key, value] pairs), mirroring
// a Python dict's insertion order even for integer-like keys.
// Duplicate keys keep their first position with the last value,
// exactly as dict assignment in CPython does. Each entry is also
// mirrored as an own enumerable property (see module header).
export class PythonObject {
  constructor(entries = []) {
    const stored = [];
    objectEntryStore.set(this, stored);
    for (const [key, value] of entries) {
      setObjectValue(this, key, value);
    }
  }

  // The live entry list, for callers that read `.entries`
  // directly. A data property named "entries" shadows this
  // getter; objectEntries() always reads the stored list.
  get entries() {
    return objectEntryStore.get(this) ?? [];
  }
}

function assignDataProperty(target, key, value) {
  // JSON keys are own data properties even when a prototype supplies
  // a setter (__proto__) or a read-only getter (PythonObject.entries).
  Object.defineProperty(target, key, {
    value, writable: true, enumerable: true, configurable: true,
  });
}

// Entries of a PythonObject or plain object, in wire/insertion
// order. Non-objects yield no entries.
export function objectEntries(value) {
  if (value instanceof PythonObject) return objectEntryStore.get(value) ?? [];
  if (value !== null && typeof value === 'object' && !Array.isArray(value)
    && !(value instanceof Number)) {
    return Object.entries(value);
  }
  return [];
}

export function objectGet(value, key) {
  if (value instanceof PythonObject) {
    for (const [k, v] of objectEntryStore.get(value) ?? []) if (k === key) return v;
    return undefined;
  }
  if (value !== null && typeof value === 'object') return value[key];
  return undefined;
}

// dict-style assignment preserving first-insertion position; on a
// PythonObject the mirrored data property stays in sync.
export function setObjectValue(target, key, value) {
  if (target instanceof PythonObject) {
    const stored = objectEntryStore.get(target);
    for (const entry of stored) {
      if (entry[0] === key) { entry[1] = value; assignDataProperty(target, key, value); return target; }
    }
    stored.push([key, value]);
    assignDataProperty(target, key, value);
    return target;
  }
  assignDataProperty(target, key, value);
  return target;
}

export function deleteObjectValue(target, key) {
  if (target instanceof PythonObject) {
    return new PythonObject((objectEntryStore.get(target) ?? []).filter(([k]) => k !== key));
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

// Python repr(float) for a JS number or a PythonFloat/Number
// object such as 1e-07 or 100.0; also used for PythonFloat values
// (which may be integral or non-finite). Integral floats render
// with a trailing ".0" (100.0, -0.0); non-finite values render as
// Python's json emits them.
export function pythonFloatRepr(value) {
  const v = value instanceof Number ? value.valueOf() : value;
  if (Number.isNaN(v)) return 'NaN';
  if (v === Infinity) return 'Infinity';
  if (v === -Infinity) return '-Infinity';
  return formatPythonFloat(v);
}

// Minimal JSON parser mirroring Python json.loads (number typing
// and its NaN/Infinity/-Infinity literals). Throws SyntaxError on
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
    // Unescaped runs are appended as one slice each (not char by
    // char): same result and error positions, linear on big boards.
    let out = '';
    let run = pos;
    while (pos < src.length) {
      const code = src.charCodeAt(pos);
      if (code === 0x22) { out += src.slice(run, pos); pos += 1; return out; }
      if (code === 0x5c) {
        out += src.slice(run, pos);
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
          // Appending code units one at a time reproduces
          // JSON.parse's surrogate handling exactly: a \uXXXX
          // high surrogate followed by \uXXXX low surrogate forms
          // the pair in the resulting JS string.
          out += String.fromCharCode(Number.parseInt(hex, 16));
        } else fail(`Invalid escape '\\${esc ?? ''}'`);
        run = pos;
        continue;
      }
      if (code < 0x20) fail('Invalid control character in string');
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
  } else if (decpt <= 0) {
    body = `0.${'0'.repeat(-decpt)}${digits}`;
  } else if (decpt >= digits.length) {
    body = `${digits}${'0'.repeat(decpt - digits.length)}.0`;
  } else {
    body = `${digits.slice(0, decpt)}.${digits.slice(decpt)}`;
  }
  return negative ? `-${body}` : body;
}

// Python json.dumps() spelling: default separators (', ', ': '),
// ensure_ascii escaping, Python float repr. Used for client wire
// bodies and CLI stdout, which must match cli.py byte for byte.
export function pythonJsonDumps(value) {
  if (value instanceof PythonFloat) return pythonFloatRepr(value.valueOf());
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
  // A plain Number object is a PythonFloat whose subclass a
  // structuredClone dropped; it keeps the float spelling.
  if (value instanceof Number) return pythonFloatRepr(value.valueOf());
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
}

// JSON.stringify semantics except PythonFloat values serialize as
// Python float literals (1.0, -0.0, 100.0) instead of collapsing
// to ints. Plain numbers keep JSON.stringify's rendering. A plain
// Number object (a PythonFloat after structuredClone, which drops
// the subclass) also serializes as a float: JSON.parse never
// produces Number objects, so one only ever means a cloned float.
// Objects serialize in wire/entry order (objectEntries), so a
// PythonObject keeps its integer-like key order here too. This is
// the service-side serializer: HTTP response bodies and store
// records, with compact separators and JSON.stringify strings.
// Only records explicitly frozen throughout by the projection layer
// can reuse an encoding. Weak keys die with the corresponding snapshot.
const immutableRecords = new WeakSet();
const encodings = new WeakMap();

export function freezeRecord(record) {
  function freeze(value) {
    if (!value || typeof value !== 'object' || immutableRecords.has(value)) return;
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  freeze(record);
  immutableRecords.add(record);
  return record;
}

export function isImmutableRecord(value) { return immutableRecords.has(value); }

export function stringifyPreservingPythonFloats(value) {
  if (!immutableRecords.has(value)) return encode(value);
  if (!encodings.has(value)) encodings.set(value, encode(value));
  return encodings.get(value);
}

function encode(value) {
  if (value instanceof Number) {
    const v = value.valueOf();
    return Number.isFinite(v) ? pythonFloatRepr(v) : stringifyPreservingPythonFloats(v);
  }
  if (value === null) return 'null';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string') return JSON.stringify(value);
  // Use valid JSON overflow exponents for both wire and SQLite.
  if (value === Infinity) return '1e400';
  if (value === -Infinity) return '-1e400';
  if (typeof value === 'number') return JSON.stringify(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (Array.isArray(value)) {
    const parts = value.map((item) => stringifyPreservingPythonFloats(item) ?? 'null');
    return `[${parts.join(',')}]`;
  }
  if (typeof value === 'object') {
    const parts = [];
    for (const [k, v] of objectEntries(value)) {
      const s = stringifyPreservingPythonFloats(v);
      if (s !== undefined) parts.push(`${JSON.stringify(k)}:${s}`);
    }
    return `{${parts.join(',')}}`;
  }
  return undefined;
}
