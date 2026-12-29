// HF-1 chat labels (NOT-1695): one leader credential serves many
// chats. Authentication is by leader scope alone; the caller's chat is
// an opaque `runtime:id` label carried in leader mutation JSON
// (`session`) and in the /work query. An explicit label wins over any
// legacy session bound to the token (including old main metadata);
// when no label is supplied the token session remains the legacy
// fallback on create and the stored chat is preserved on update.
// Scoped service callbacks (signals/result tokens) never supply or
// change the label. `raised_in` is stamped once on create from the
// resolved label and is immutable thereafter.

import { ApiError } from './errors.mjs';

export const SESSION_LABEL_RE = /^[^\s:]+:\S+$/;

export function isValidSessionLabel(value) {
  return typeof value === 'string' && SESSION_LABEL_RE.test(value);
}

// True when the body carries a `session` key with a defined value
// (null counts: an explicit unlabeled label).
export function hasExplicitSession(body) {
  return Boolean(body && typeof body === 'object'
    && Object.prototype.hasOwnProperty.call(body, 'session')
    && body.session !== undefined);
}

// Resolve the effective chat label for a leader mutation: the explicit
// body label when present (null = explicitly unlabeled), otherwise the
// token's legacy session, otherwise null (unlabeled). Malformed labels
// are refused; the HTTP boundary normally refuses them first with the
// schema path, direct handler callers get the field name.
export function sessionLabelOf(body, token) {
  if (hasExplicitSession(body)) {
    if (body.session === null) return null;
    if (!isValidSessionLabel(body.session)) {
      throw new ApiError(422, 'validation_failed',
        'session must be an opaque runtime:id label', 'session');
    }
    return body.session;
  }
  return token?.session ?? null;
}

// Settlement ledger comparison (NOT-1695): a stored result ledger may
// name the authorized Objective either qualified (`personal/<id>`) or
// bare (`<id>`, everything after the leader prefix). Anything else —
// another leader's qualified id, another Objective, or a malformed
// prefix such as `personal//<id>` or `/<id>` — does not match. This
// normalizes only the comparison; stored evidence is never rewritten.
export function ledgerMatchesObjective(ledger, qualifiedId) {
  if (typeof ledger !== 'string' || typeof qualifiedId !== 'string' || !qualifiedId) {
    return false;
  }
  if (ledger === qualifiedId) return true;
  const slash = qualifiedId.indexOf('/');
  if (slash <= 0) return false;
  return ledger === qualifiedId.slice(slash + 1);
}
