// Fake state loading: loadState mirrors load_state() in
// http_api.py write-for-write so revision stamps after seeding
// are identical to the Python fake (two-leaders.json seeds to
// revision 29). Lives apart from harness.mjs so the HTTP
// boundary can serve PUT /__fake/state without an import cycle.

import { ApiError } from './errors.mjs';

export function loadState(repo, state) {
  repo.clear();
  for (const tok of state.tokens ?? []) {
    if (!tok.id || !tok.secret) {
      throw new ApiError(400, 'validation_failed', 'invalid state at /tokens: token needs id and secret', '/tokens');
    }
    const rec = structuredClone(tok);
    rec._secret = rec.secret;
    delete rec.secret;
    repo.putToken(rec);
  }
  for (const g of state.goals ?? []) repo.upsertGoal(structuredClone(g));
  for (const q of state.quests ?? []) repo.upsertQuest(structuredClone(q));
  for (const [leader, focus] of Object.entries(state.focus ?? {})) repo.setFocus(leader, focus);
  for (const o of state.objectives ?? []) repo.upsertObjective(structuredClone(o));
  for (const a of state.attempts ?? []) repo.upsertAttempt(structuredClone(a));
  for (const c of state.claims ?? []) repo.upsertClaim(structuredClone(c));
  for (const ev of state.evidence ?? []) repo.putObjectiveEvent(structuredClone(ev));
  for (const s of state.signals ?? []) repo.putSignal(structuredClone(s));
  for (const r of state.results ?? []) repo.putResult(structuredClone(r));
  for (const imp of state.imports ?? []) repo.upsertImport(structuredClone(imp));
  for (const r of state.routines ?? []) repo.upsertRoutine(structuredClone(r));
  for (const f of state.routine_firings ?? []) repo.putRoutineFiring(structuredClone(f));
  for (const e of state.events ?? []) repo.appendEvent(structuredClone(e));
  for (const [leader, rec0] of Object.entries(state.auto_start ?? {})) {
    const rec = structuredClone(rec0);
    rec.leader ??= leader;
    repo.putSetting('auto_start', leader, rec);
  }
  if (state.board) {
    repo.putSetting('board', state.board.leader ?? '', structuredClone(state.board));
  }
  for (const [leader, b0] of Object.entries(state.boards ?? {})) {
    const b = structuredClone(b0);
    b.leader ??= leader;
    repo.putSetting('board', leader, b);
  }
  if (state.work) {
    repo.putSetting('work', state.work.leader ?? '', structuredClone(state.work));
  }
  return repo;
}
