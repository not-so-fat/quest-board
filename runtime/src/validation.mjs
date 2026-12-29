// Minimal JSON Schema validator (stdlib only), port of
// src/quest_service/validation.py. Supports the subset used by
// quest-service.openapi.json and agent-result-1.schema.json:
// $ref (local), type, enum, const, required, properties,
// additionalProperties, pattern, minLength/maxLength, minimum,
// minItems/maxItems, items, allOf/anyOf/oneOf, format date/date-time.
// Errors carry a schema path such as ``/title`` and the same
// messages as the Python validator, so the HTTP boundary can render
// the frozen `invalid request at <path>: <message>` refusal.

import { isImmutableRecord, objectEntries, pythonFloatRepr } from './python-json.mjs';

function pyTypeName(value) {
  if (value === null) return 'NoneType';
  // PythonFloat (and a plain Number object, which is what a
  // PythonFloat becomes after structuredClone drops the subclass;
  // JSON.parse never produces Number objects).
  if (value instanceof Number) return 'float';
  if (Array.isArray(value)) return 'list';
  if (typeof value === 'boolean') return 'bool';
  if (typeof value === 'string') return 'str';
  if (typeof value === 'bigint') return 'int';
  if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'float';
  return 'dict';
}

function typeOk(instance, t) {
  if (t === 'null') return instance === null;
  if (t === 'boolean') return typeof instance === 'boolean';
  // PythonFloat is a float: never an integer, always a number (NaN
  // excluded, as for plain JS numbers). BigInt is a Python int.
  if (t === 'integer') return (typeof instance === 'number' && Number.isInteger(instance)) || typeof instance === 'bigint';
  if (t === 'number') return (typeof instance === 'number' && !Number.isNaN(instance))
    || typeof instance === 'bigint'
    || (instance instanceof Number && !Number.isNaN(instance.valueOf()));
  if (t === 'string') return typeof instance === 'string';
  if (t === 'array') return Array.isArray(instance);
  if (t === 'object') return instance !== null && typeof instance === 'object' && !Array.isArray(instance) && !(instance instanceof Number);
  return true;
}

// Python equality across int/float spellings (1 == 1.0 == 10**0)
// for const/enum, with exact BigInt comparison for huge ints.
function jsonEquals(a, b) {
  const num = (v) => {
    if (v instanceof Number) return { kind: 'num', value: v.valueOf() };
    if (typeof v === 'bigint') return { kind: 'bigint', value: v };
    if (typeof v === 'number') return { kind: 'num', value: v };
    return null;
  };
  const na = num(a);
  const nb = num(b);
  if (na && nb) {
    if (na.kind === 'bigint' || nb.kind === 'bigint') {
      const toBig = (n) => (n.kind === 'bigint' ? n.value
        : (Number.isInteger(n.value) ? BigInt(n.value) : null));
      const x = toBig(na);
      const y = toBig(nb);
      return x !== null && y !== null && x === y;
    }
    return na.value === nb.value;
  }
  return a === b;
}

function validDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const [, y, mo, d] = m.map(Number);
  if (mo < 1 || mo > 12 || d < 1) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return d <= days[mo - 1];
}

export function validDateTime(s) {
  // Python: datetime.fromisoformat(value.replace('Z', '+00:00')).
  if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}(:\d{2})?)?$/.test(s)) return false;
  if (!validDate(s.slice(0, 10))) return false;
  return !Number.isNaN(Date.parse(s.replace('Z', '+00:00')));
}

export class SchemaValidator {
  constructor(root) {
    this.root = root || {};
    this.validRecords = new WeakMap();
  }

  _ref(ref) {
    if (!ref.startsWith('#/')) throw new Error(`unsupported ref ${ref}`);
    let node = this.root;
    for (const part of ref.slice(2).split('/')) {
      node = node[part.replaceAll('~1', '/').replaceAll('~0', '~')];
    }
    return node;
  }

  // Returns [{path, message}] with paths like '/title' ('/' for root),
  // matching Python SchemaError rendering.
  validate(instance, schema, path = '') {
    // Only successful checks are path-independent. Keep the schema
    // identity in the key (board and work use different projections).
    if (isImmutableRecord(instance) && schema && typeof schema === 'object') {
      const known = this.validRecords.get(instance) ?? new WeakSet();
      if (known.has(schema)) return [];
      const errors = this._validate(instance, schema, path);
      if (!errors.length) {
        known.add(schema);
        this.validRecords.set(instance, known);
      }
      return errors;
    }
    return this._validate(instance, schema, path);
  }

  _validate(instance, schema, path) {
    const errors = [];
    const err = (p, message) => errors.push({ path: p || '/', message });
    if (schema === true || schema == null) return errors;
    if (schema === false) { err(path, 'value not allowed'); return errors; }
    if ('$ref' in schema) {
      const merged = { ...schema };
      const ref = merged.$ref;
      delete merged.$ref;
      const target = this._ref(ref);
      return this.validate(instance, { ...target, ...merged }, path);
    }
    if ('allOf' in schema) {
      for (const sub of schema.allOf) errors.push(...this.validate(instance, sub, path));
    }
    if ('anyOf' in schema) {
      if (!schema.anyOf.some((s) => this.validate(instance, s, path).length === 0)) {
        err(path, 'matches none of anyOf');
      }
    }
    if ('oneOf' in schema) {
      const ok = schema.oneOf.filter((s) => this.validate(instance, s, path).length === 0).length;
      if (ok !== 1) err(path, `matches ${ok} of oneOf, want 1`);
    }
    if ('const' in schema && !jsonEquals(instance, schema.const)) {
      err(path, `must equal ${pyRepr(schema.const)}`);
    }
    if ('enum' in schema && !schema.enum.some((allowed) => jsonEquals(instance, allowed))) {
      err(path, `${pyRepr(instance)} not in ${pyListRepr(schema.enum)}`);
    }
    const expected = schema.type;
    if (expected !== undefined) {
      const types = Array.isArray(expected) ? expected : [expected];
      if (!types.some((t) => typeOk(instance, t))) {
        err(path, `expected type ${types.join('|')}, got ${pyTypeName(instance)}`);
        return errors;
      }
    }
    if (typeof instance === 'string') {
      if (schema.pattern && !(new RegExp(schema.pattern)).test(instance)) {
        err(path, `${instance} does not match ${schema.pattern}`);
      }
      if (schema.minLength !== undefined && instance.length < schema.minLength) err(path, 'shorter than minLength');
      if (schema.maxLength !== undefined && instance.length > schema.maxLength) err(path, 'longer than maxLength');
      if (schema.format === 'date' && !validDate(instance)) err(path, 'not a YYYY-MM-DD date');
      else if (schema.format === 'date-time' && !validDateTime(instance)) err(path, 'not an ISO date-time');
    }
    const numericInstance = instance instanceof Number ? instance.valueOf() : instance;
    if ((typeof numericInstance === 'number' && !Number.isNaN(numericInstance)) || typeof numericInstance === 'bigint') {
      if (schema.minimum !== undefined && numericInstance < schema.minimum) err(path, 'below minimum');
    }
    if (Array.isArray(instance)) {
      if (schema.minItems !== undefined && instance.length < schema.minItems) err(path, 'fewer than minItems');
      if (schema.maxItems !== undefined && instance.length > schema.maxItems) err(path, 'more than maxItems');
      if (schema.items) {
        instance.forEach((item, i) => errors.push(...this.validate(item, schema.items, `${path}/${i}`)));
      }
    }
    if (instance !== null && typeof instance === 'object' && !Array.isArray(instance) && !(instance instanceof Number)) {
      const entries = objectEntries(instance);
      const keys = new Set(entries.map(([key]) => key));
      for (const key of schema.required ?? []) {
        if (!keys.has(key)) err(`${path}/${key}`, 'required field missing');
      }
      const props = schema.properties ?? {};
      for (const [key, value] of entries) {
        if (key in props) errors.push(...this.validate(value, props[key], `${path}/${key}`));
        else {
          const addl = schema.additionalProperties ?? true;
          if (addl === false) err(`${path}/${key}`, 'additional property not allowed');
          else if (typeof addl === 'object') errors.push(...this.validate(value, addl, `${path}/${key}`));
        }
      }
    }
    return errors;
  }
}

export function pyRepr(value) {
  if (value === null) return 'None';
  if (value instanceof Number) return pythonFloatRepr(value.valueOf());
  if (typeof value === 'bigint') return String(value);
  if (value === true) return 'True';
  if (value === false) return 'False';
  if (typeof value === 'string') return `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(', ')}]`;
  if (typeof value === 'object') {
    return `{${objectEntries(value).map(([k, v]) => `${pyRepr(k)}: ${pyRepr(v)}`).join(', ')}}`;
  }
  return String(value);
}

function pyListRepr(items) {
  return `[${items.map(pyRepr).join(', ')}]`;
}
