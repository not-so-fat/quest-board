// Wire-faithful JSON parsing and serialization.
//
// Python's json keeps integers exact at any magnitude and is
// last-wins for duplicate object keys. JSON.parse is neither: it
// collapses integers beyond Number.MAX_SAFE_INTEGER to one Number
// (9007199254740992 and ...93 become the same value), so a payload
// created with one neighbour would answer and persist the other.
// parseJsonText is a strict JSON parser with Python's value
// semantics: safe-range integers stay Numbers, integers outside
// that range become BigInts holding the exact wire digits, floats
// (a '.' or exponent in the lexeme) become Numbers, duplicate keys
// are last-wins at every depth, and "__proto__" is an ordinary own
// property. stringifyJson is JSON.stringify-compatible except that
// BigInts are emitted as their exact integer digits, so values
// round-trip through responses and the SQLite record columns.

const MAX_SAFE = 9007199254740991n;

export function parseJsonText(text) {
  if (typeof text !== 'string') throw new TypeError('parseJsonText: text must be a string');
  let i = 0;
  const fail = (msg) => { throw new SyntaxError(`${msg} at position ${i}`); };
  const skipWs = () => {
    while (i < text.length) {
      const c = text[i];
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r') i += 1;
      else break;
    }
  };

  function parseString() {
    i += 1; // opening quote
    let out = '';
    while (i < text.length) {
      const ch = text[i];
      if (ch === '"') { i += 1; return out; }
      if (ch === '\\') {
        const esc = text[i + 1];
        if (esc === 'u') {
          const hex = text.slice(i + 2, i + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail('invalid unicode escape');
          out += String.fromCharCode(parseInt(hex, 16));
          i += 6;
        } else if (esc === '"' || esc === '\\' || esc === '/') {
          out += esc;
          i += 2;
        } else if (esc === 'b') { out += '\b'; i += 2; }
        else if (esc === 'f') { out += '\f'; i += 2; }
        else if (esc === 'n') { out += '\n'; i += 2; }
        else if (esc === 'r') { out += '\r'; i += 2; }
        else if (esc === 't') { out += '\t'; i += 2; }
        else fail('invalid escape');
      } else if (ch < ' ') {
        fail('control character in string');
      } else {
        out += ch;
        i += 1;
      }
    }
    return fail('unterminated string');
  }

  function parseNumber() {
    const start = i;
    if (text[i] === '-') i += 1;
    if (text[i] === '0') i += 1;
    else if (text[i] >= '1' && text[i] <= '9') {
      while (text[i] >= '0' && text[i] <= '9') i += 1;
    } else fail('invalid number');
    let isFloat = false;
    if (text[i] === '.') {
      isFloat = true;
      i += 1;
      if (!(text[i] >= '0' && text[i] <= '9')) fail('invalid number');
      while (text[i] >= '0' && text[i] <= '9') i += 1;
    }
    if (text[i] === 'e' || text[i] === 'E') {
      isFloat = true;
      i += 1;
      if (text[i] === '+' || text[i] === '-') i += 1;
      if (!(text[i] >= '0' && text[i] <= '9')) fail('invalid number');
      while (text[i] >= '0' && text[i] <= '9') i += 1;
    }
    const lexeme = text.slice(start, i);
    if (isFloat) return Number(lexeme);
    if (lexeme === '-0') return 0;
    const bi = BigInt(lexeme);
    return bi <= MAX_SAFE && bi >= -MAX_SAFE ? Number(bi) : bi;
  }

  function parseArray() {
    i += 1; // '['
    const arr = [];
    skipWs();
    if (text[i] === ']') { i += 1; return arr; }
    for (;;) {
      arr.push(parseValue());
      skipWs();
      if (text[i] === ',') { i += 1; continue; }
      if (text[i] === ']') { i += 1; return arr; }
      fail('expected "," or "]" in array');
    }
  }

  function parseObject() {
    i += 1; // '{'
    const obj = {};
    skipWs();
    if (text[i] === '}') { i += 1; return obj; }
    for (;;) {
      skipWs();
      if (text[i] !== '"') fail('expected object key');
      const key = parseString();
      skipWs();
      if (text[i] !== ':') fail('expected ":" in object');
      i += 1;
      const value = parseValue();
      // defineProperty (not assignment) so a "__proto__" key is an
      // ordinary own property, exactly as JSON.parse creates it, and
      // a duplicate key simply replaces the earlier value (last-wins,
      // as in Python json.loads).
      Object.defineProperty(obj, key, {
        value, enumerable: true, configurable: true, writable: true,
      });
      skipWs();
      if (text[i] === ',') { i += 1; continue; }
      if (text[i] === '}') { i += 1; return obj; }
      fail('expected "," or "}" in object');
    }
  }

  function parseValue() {
    skipWs();
    const ch = text[i];
    if (ch === '{') return parseObject();
    if (ch === '[') return parseArray();
    if (ch === '"') return parseString();
    if (ch === '-' || (ch >= '0' && ch <= '9')) return parseNumber();
    if (text.startsWith('true', i)) { i += 4; return true; }
    if (text.startsWith('false', i)) { i += 5; return false; }
    if (text.startsWith('null', i)) { i += 4; return null; }
    return fail('unexpected token');
  }

  const value = parseValue();
  skipWs();
  if (i !== text.length) fail('trailing characters');
  return value;
}

export function stringifyJson(value) {
  const stack = new Set();
  function ser(v) {
    if (v !== null && typeof v === 'object') {
      // Honor toJSON for Dates/class values and own properties
      // only; a plain JSON object's inherited members (none today,
      // but never trust the prototype chain) are not data.
      const proto = Object.getPrototypeOf(v);
      const plain = proto === Object.prototype || proto === null;
      const tj = plain ? Object.getOwnPropertyDescriptor(v, 'toJSON')?.value : v.toJSON;
      if (typeof tj === 'function') v = tj.call(v);
    }
    if (v === null) return 'null';
    if (typeof v === 'bigint') return v.toString();
    // Overflow exponents round-trip as infinities in both Node and
    // Python while keeping the response and stored document valid JSON.
    if (v === Infinity) return '1e400';
    if (v === -Infinity) return '-1e400';
    if (typeof v === 'number') return JSON.stringify(v);
    if (typeof v === 'boolean') return v ? 'true' : 'false';
    if (typeof v === 'string') return JSON.stringify(v);
    if (typeof v !== 'object') return undefined; // undefined/function/symbol
    if (stack.has(v)) throw new TypeError('Converting circular structure to JSON');
    stack.add(v);
    try {
      if (Array.isArray(v)) {
        const parts = v.map((item) => {
          const s = ser(item);
          return s === undefined ? 'null' : s;
        });
        return `[${parts.join(',')}]`;
      }
      const parts = [];
      for (const key of Object.keys(v)) {
        const s = ser(v[key]);
        if (s !== undefined) parts.push(`${JSON.stringify(key)}:${s}`);
      }
      return `{${parts.join(',')}}`;
    } finally {
      stack.delete(v);
    }
  }
  return ser(value);
}
