// Python json.dumps() spelling, for byte-identical wire bodies and
// CLI stdout: default separators (', ', ': '), ensure_ascii escaping
// (non-ASCII as \uXXXX, astral characters as surrogate pairs), and
// Python float repr (scientific outside the fixed-point range,
// exponent always signed and at least two digits). Integral numbers
// print as integers, matching the int-typed CLI flags and the
// integer-valued JSON fields the service returns. JS object key
// order is insertion order for the non-numeric keys used here.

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

export function pythonJsonDumps(value) {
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
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined || typeof item === 'function') continue;
      parts.push(`${escapeString(String(key))}: ${pythonJsonDumps(item)}`);
    }
    return `{${parts.join(', ')}}`;
  }
  // Functions/symbols have no Python JSON spelling; fall back to a
  // JSON string of their text rather than throwing mid-request.
  return escapeString(String(value));
}
