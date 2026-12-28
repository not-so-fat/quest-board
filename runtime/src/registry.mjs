// Internal handler registry, keyed by OpenAPI operationId.
// Freezes the service boundary (NOT-1650): every operation in
// openapi/quest-service.openapi.json must resolve to exactly one
// handler; duplicates, unknown operations, and missing handlers
// are registry errors, never silent fallthroughs.

import { readFileSync } from 'node:fs';
import { RegistryError } from './errors.mjs';

export function loadOpenApi(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

// [{operationId, method, path(template), scopes, responses:[codes]}]
export function enumerateOperations(doc) {
  const ops = [];
  for (const [path, methods] of Object.entries(doc.paths ?? {})) {
    for (const [method, operation] of Object.entries(methods)) {
      ops.push({
        operationId: operation.operationId,
        method: method.toUpperCase(),
        path,
        scopes: operation['x-scopes'] ?? [],
        responses: Object.keys(operation.responses ?? {}),
        operation,
      });
    }
  }
  ops.sort((a, b) => a.operationId.localeCompare(b.operationId));
  return ops;
}

export class HandlerRegistry {
  constructor(doc) {
    this._doc = doc;
    this._operations = enumerateOperations(doc);
    this._byId = new Map();
    for (const op of this._operations) {
      if (this._byId.has(op.operationId)) {
        throw new RegistryError(`duplicate operationId in OpenAPI document: ${op.operationId}`);
      }
      this._byId.set(op.operationId, op);
    }
    this._handlers = new Map();
  }

  operations() { return [...this._operations]; }
  operationIds() { return this._operations.map((o) => o.operationId); }
  hasOperation(opid) { return this._byId.has(opid); }
  getOperation(opid) { return this._byId.get(opid) ?? null; }

  register(opid, handler) {
    if (!this._byId.has(opid)) {
      throw new RegistryError(`cannot register handler for unknown operationId: ${opid}`);
    }
    if (typeof handler !== 'function') {
      throw new RegistryError(`handler for ${opid} must be a function`);
    }
    if (this._handlers.has(opid)) {
      throw new RegistryError(`duplicate handler for operationId: ${opid}`);
    }
    this._handlers.set(opid, handler);
    return this;
  }

  registerAll(table) {
    for (const [opid, handler] of Object.entries(table)) this.register(opid, handler);
    return this;
  }

  handler(opid) { return this._handlers.get(opid) ?? null; }
  handlerIds() { return [...this._handlers.keys()].sort(); }

  // Fail unless the registry covers the document exactly.
  assertComplete() {
    const missing = this.operationIds().filter((id) => !this._handlers.has(id));
    const unknown = this.handlerIds().filter((id) => !this._byId.has(id));
    if (missing.length || unknown.length) {
      throw new RegistryError(
        `handler registry does not match OpenAPI operations; ` +
        `missing: [${missing.join(', ')}] unknown: [${unknown.join(', ')}]`,
      );
    }
    return true;
  }
}

// Handler throwing the frozen 501 shape for operations whose
// lifecycle port has not landed yet (see README handler table).
export function notImplementedHandler(operationId) {
  return function notImplemented() {
    const err = new Error(`${operationId} is not implemented yet`);
    err.apiStatus = 501;
    err.apiCode = 'not_implemented';
    err.apiField = null;
    throw err;
  };
}
