import { code, shape, unique, words } from '../storage/shape.mjs';
import { withdrawConsent } from '../intake/materials.mjs';
import { blockAssignments } from '../panels/seats.mjs';
import { closeCredential } from '../reviewers/credentials.mjs';
import { cascadeCaseWithdrawal, cascadeCredentialClosure } from '../panels/disputes.mjs';

function restrict(s, eligible, why, now) {
  const reductions = [];
  for (const row of eligible) {
    const result = s.run(`UPDATE release SET restricted_at=?,restriction=?
      WHERE id=? AND restricted_at IS NULL AND superseded_at IS NULL`, now, why, row.id);
    if (result.changes) reductions.push(row.id);
  }
  return reductions;
}

export function withdrawCase(s, raw, ctx) {
  shape(raw, ['kind', 'case', 'reason']);
  const file = withdrawConsent(s, raw, ctx);
  const stopped = blockAssignments(s, 'case', file.id, '材料办理同意已撤回', ctx.now);
  const supplement = cascadeCaseWithdrawal(s, file.id, '材料办理同意已撤回', ctx.now);
  const releases = s.all('SELECT id FROM release WHERE case_id=? ORDER BY id', file.id);
  const limited = restrict(s, releases, '材料办理同意已撤回', ctx.now);
  return {
    case: file.id, state: 'withdrawn', stopped, limited,
    supplementConsents: supplement.consents, inspectionStopped: supplement.stopped,
  };
}

export function discontinue(s, raw, ctx) {
  shape(raw, ['kind', 'credential', 'mode', 'reason']);
  const key = closeCredential(s, raw.credential, raw.mode, raw.reason, ctx);
  const assignmentStopped = blockAssignments(s, 'credential', key.id, '凭据停止新办理', ctx.now);
  const reason = words(raw.reason, 400);
  const inspectionCascade = cascadeCredentialClosure(s, key, raw.mode, reason, ctx.now);
  const stopped = unique([...assignmentStopped, ...inspectionCascade.stopped]);
  if (raw.mode === 'retired') {
    return { credential: key.id, stopped, disputed: [], limited: [], inspectionDisputed: [] };
  }
  const exact = code(key.id);
  const affected = s.all('SELECT id FROM opinion WHERE credential=? AND disputed_at IS NULL ORDER BY id', exact);
  s.run('UPDATE opinion SET disputed_at=?,dispute_reason=? WHERE credential=? AND disputed_at IS NULL',
    ctx.now, reason, exact);
  const releases = s.all(`SELECT DISTINCT e.release_id AS id FROM endorsement e JOIN opinion o ON o.id=e.opinion_id
    WHERE o.credential=? ORDER BY e.release_id`, exact);
  const opinionLimited = restrict(s, releases, '所用评阅人凭据的来源存疑', ctx.now);
  const limited = unique([...opinionLimited, ...inspectionCascade.limited]);
  const disputed = [...affected.map((row) => row.id), ...inspectionCascade.disputed];
  return { credential: key.id, stopped, disputed, limited, inspectionDisputed: inspectionCascade.disputed };
}
