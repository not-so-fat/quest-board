// Stored-row schema checks shared by the write boundary and the
// list projections (NOT-1709, P-05).
//
// The document is the runtime's vendored OpenAPI copy, resolved the
// same way harness.mjs resolves it, so a clean runtime tree validates
// against its own schemas. Validation runs on the cleaned record —
// `_`-prefixed internals stripped, exactly as responses render — so
// a row is judged by what a reader would receive.
//
// `partitionStoredRows` splits a list into the rows that pass their
// entity schema and diagnostics for the rest. List projections omit
// the invalid rows and report them under a `diagnostics` field
// naming the row id, so one bad stored row cannot break a list.
import { isImmutableRecord } from './python-json.mjs';
import { OPENAPI_PATH } from './paths.mjs';
import { loadOpenApi } from './registry.mjs';
import { SchemaValidator } from './validation.mjs';

export const STORED_KIND_SCHEMAS = Object.freeze({
  objective: 'Objective',
  goal: 'Goal',
  quest: 'Quest',
  claim: 'Claim',
  attempt: 'Attempt',
  signal: 'Signal',
  routine: 'Routine',
  routineFiring: 'RoutineFiring',
  import: 'Import',
  token: 'Token',
  objectiveEvent: 'ObjectiveEvent',
});

let cached = null;
const validStoredRows = new WeakMap();

function defaultValidator() {
  if (cached == null) {
    cached = new SchemaValidator(loadOpenApi(OPENAPI_PATH));
  }
  return cached;
}

export function cleanForValidation(record) {
  if (record == null || typeof record !== 'object') return record;
  const out = {};
  for (const [k, v] of Object.entries(structuredClone(record))) {
    if (!k.startsWith('_') && v !== undefined) {
      Object.defineProperty(out, k, {
        value: v, enumerable: true, configurable: true, writable: true,
      });
    }
  }
  return out;
}

// Schema errors ({path, message}) for `record` against the named
// component schema, [] when it passes. A validator supplied by the
// caller (the HTTP boundary's own) wins over the lazily loaded
// default.
export function schemaErrorsByName(schemaName, record, validator = null) {
  const v = validator ?? defaultValidator();
  const schema = v.root?.components?.schemas?.[schemaName];
  if (!schema) return [];
  try {
    if (isImmutableRecord(record) && validStoredRows.get(record) === schema) return [];
    const errors = v.validate(cleanForValidation(record), schema);
    if (!errors.length && isImmutableRecord(record)) validStoredRows.set(record, schema);
    return errors;
  } catch {
    // A record the validator itself cannot walk (exotic values) is
    // judged invalid rather than allowed to break the list: report
    // it through the same diagnostics shape.
    return [{ path: '/', message: 'record could not be validated' }];
  }
}

// Schema errors ({path, message}) for one stored record, [] when the
// row passes its entity schema.
export function storedRowErrors(kind, record, validator = null) {
  const schemaName = STORED_KIND_SCHEMAS[kind];
  if (!schemaName) return [];
  return schemaErrorsByName(schemaName, record, validator);
}

// Schema errors for a rendered board entry against the schema the
// board response nests it under (BoardGoal for a goal header,
// BoardQuest for a quest entry) — in full, including the Quest /id
// pattern:
// the final Board response validates nested quests against that
// same schema, so an entry failing only the pattern would turn
// the whole board into a 503 if kept. Board builders omit such
// entries and name them in diagnostics instead (NOT-1709).
export function renderedEntryErrors(schemaName, entry) {
  return schemaErrorsByName(schemaName, entry);
}

export function storedRowId(kind, record) {
  if (!record || typeof record !== 'object') return null;
  if (kind === 'claim') return record.key ?? null;
  return record.id ?? record.key ?? null;
}

export function invalidRowDiagnostic(kind, record, errors) {
  const id = storedRowId(kind, record);
  const entry = {
    id,
    kind,
    code: 'invalid_stored_row',
    path: errors[0]?.path ?? '/',
    message: errors[0]?.message ?? 'stored row fails its schema',
    errors: errors.map((e) => ({ path: e.path, message: e.message })),
  };
  if (kind === 'objective') entry.objective_id = id;
  return entry;
}

// Split records into schema-valid rows and diagnostics naming the
// invalid ones (in input order). Valid rows keep their original
// record objects; callers render them as before.
export function partitionStoredRows(kind, records, validator = null) {
  const valid = [];
  const diagnostics = [];
  for (const record of records ?? []) {
    const errors = storedRowErrors(kind, record, validator);
    if (errors.length === 0) valid.push(record);
    else diagnostics.push(invalidRowDiagnostic(kind, record, errors));
  }
  return { valid, diagnostics };
}
