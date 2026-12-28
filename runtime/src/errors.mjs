// API error type carrying the quest-service error contract.
// Port of src/quest_service/errors.py: body() always carries `field`
// (null when unset), which is part of the frozen wire shape.
export class ApiError extends Error {
  constructor(status, code, message, field = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.message = message;
    this.field = field;
  }
  body() {
    return { code: this.code, message: this.message, field: this.field ?? null };
  }
}

// Thrown by the registry when a handler table does not match the
// OpenAPI operation list exactly (duplicate, unknown, or missing).
export class RegistryError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RegistryError';
  }
}
