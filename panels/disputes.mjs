import { randomBytes } from 'node:crypto';
import {
  active, code, digest, enumValue, iso, list, need, present, shape, unique, utc, words,
} from '../storage/shape.mjs';
import { alias, prove } from '../storage/signatures.mjs';
import { packed } from '../storage/store.mjs';
import { eligible } from '../reviewers/credentials.mjs';
import { authenticOpinion } from './opinions.mjs';

const DISPUTE_OUTCOMES = ['resolved', 'insufficient', 'inconclusive'];

function disputeRow(s, id) {
  return present(s.get('SELECT * FROM dispute WHERE id=?', code(id)), '没有这次争议申请');
}

function consentRow(s, id) {
  return present(s.get('SELECT * FROM supplement_consent WHERE id=?', code(id)), '没有这次补充同意');
}

function inspectionRow(s, id) {
  return present(s.get('SELECT * FROM inspection WHERE id=?', code(id)), '没有这次有限核查');
}

function findingRow(s, inspectionId) {
  return s.get('SELECT * FROM inspection_finding WHERE inspection_id=? ORDER BY filed_at,id LIMIT 1', code(inspectionId));
}

function receiptRow(s, id) {
  return present(s.get('SELECT * FROM inspection_receipt WHERE id=?', code(id)), '没有这次核查领取回证');
}

function actorRole(s, actor) {
  return s.get('SELECT * FROM operator WHERE id=?', actor) ?? null;
}

function sameSchoolOperator(s, actor, round) {
  const who = s.operator(actor, ['intake', 'chair', 'auditor']);
  need(who.role === 'auditor' || who.school_id === round.school_id, 'operator_scope', '没有此学校的争议办理权限');
  return who;
}

export function supplementItemDigest(item) {
  return digest({ id: item.item_id, source: item.source, text: item.content });
}

function grantedItems(s, consent) {
  const ids = JSON.parse(consent.granted_items);
  return ids.map((itemId) => present(
    s.get('SELECT * FROM supplement_item WHERE dispute_id=? AND item_id=?', consent.dispute_id, itemId),
    '补充出处行与同意范围不一致',
  ));
}

function contentsDigest(items) {
  return digest(items.map((item) => item.digest));
}

function lineView(item) {
  return { id: item.item_id, source: item.source, text: item.content, digest: item.digest };
}

export function activeSupplementConsent(consent, now) {
  return consent.withdrawn_at === null && consent.consented_at <= now && now < consent.consent_until;
}

export function liveInspection(row, now) {
  if (row.phase === 'offered') return now < row.accept_ends;
  if (row.phase === 'opened') return now < row.due_at;
  return false;
}

function disputeOpinions(s, dispute) {
  const first = present(s.get('SELECT * FROM opinion WHERE id=?', dispute.opinion_a), '争议中的原意见不存在');
  const second = present(s.get('SELECT * FROM opinion WHERE id=?', dispute.opinion_b), '争议中的原意见不存在');
  need(first.case_id === dispute.case_id && second.case_id === dispute.case_id,
    'dispute_scope', '两条意见不属于同一份材料');
  s.assignment(first.assignment_id);
  s.assignment(second.assignment_id);
  authenticOpinion(s, first);
  authenticOpinion(s, second);
  need(first.verdict !== second.verdict, 'dispute_verdict', '本次有限核查只受理两条判断不同的基础意见');
  return [first, second];
}

function restrictReleaseIds(s, ids, reason, now) {
  const limited = [];
  for (const id of unique(ids)) {
    const result = s.run(`UPDATE release SET restricted_at=?, restriction=?
      WHERE id=? AND restricted_at IS NULL AND superseded_at IS NULL`, now, reason, id);
    if (result.changes) limited.push(id);
  }
  return limited;
}

function inspectionHandoffBody(s, row) {
  const dispute = disputeRow(s, row.dispute_id);
  const file = s.file(row.case_id);
  const consent = consentRow(s, row.consent_id);
  return {
    desk: s.desk().id,
    inspection: row.id,
    dispute: dispute.id,
    label: file.label,
    credential: row.credential,
    reviewer: row.reviewer,
    challenge: row.challenge,
    scope: row.scope_digest,
    purpose: consent.purpose,
    until: iso(consent.consent_until),
    items: JSON.parse(row.items),
    opinions: [dispute.opinion_a, dispute.opinion_b],
    issue: dispute.issue,
  };
}

function inspectionDiscloseBody(s, row, requestId) {
  const dispute = disputeRow(s, row.dispute_id);
  const file = s.file(row.case_id);
  const consent = consentRow(s, row.consent_id);
  return {
    desk: s.desk().id,
    inspection: row.id,
    dispute: dispute.id,
    label: file.label,
    credential: row.credential,
    scope: row.scope_digest,
    request: requestId,
    opinions: [dispute.opinion_a, dispute.opinion_b],
    purpose: consent.purpose,
  };
}

function inspectionAckBody(s, row, receipt, requestId) {
  const dispute = disputeRow(s, row.dispute_id);
  const file = s.file(row.case_id);
  return {
    desk: s.desk().id,
    inspection: row.id,
    receipt: receipt.id,
    label: file.label,
    credential: row.credential,
    scope: row.scope_digest,
    received: receipt.contents_digest,
    dispute: dispute.id,
    opinions: [dispute.opinion_a, dispute.opinion_b],
    resolves: { dispute: dispute.id, opinions: [dispute.opinion_a, dispute.opinion_b], issue: dispute.issue },
    request: requestId,
  };
}

function inspectionFindingBody(s, row, receipt, raw, requestId) {
  const dispute = disputeRow(s, row.dispute_id);
  return {
    desk: s.desk().id,
    inspection: row.id,
    receipt: receipt.id,
    credential: row.credential,
    scope: row.scope_digest,
    received: receipt.contents_digest,
    dispute: dispute.id,
    opinions: [dispute.opinion_a, dispute.opinion_b],
    outcome: raw.outcome,
    continues: [...raw.continues].sort(),
    explanation: raw.explanation,
    request: requestId,
  };
}

function inspectionAccess(s, id, actor, now, phases) {
  const row = inspectionRow(s, id);
  need(row.reviewer === actor && phases.includes(row.phase) && liveInspection(row, now),
    'inspection_scope', '此核查人当前没有本次有限核查的办理权');
  const round = s.round(row.round_id);
  const key = eligible(s, row.credential, round.topic, now);
  const file = s.file(row.case_id);
  const consent = consentRow(s, row.consent_id);
  need(activeSupplementConsent(consent, now), 'supplement_authorization', '补充同意未生效、已过期或已中止');
  need(row.scope_digest === consent.scope_digest &&
    sameJson(JSON.parse(row.items), JSON.parse(consent.granted_items)),
    'inspection_scope', '核查范围与参与者同意的范围不一致');
  const dispute = disputeRow(s, row.dispute_id);
  return { row, round, key, file, consent, dispute };
}

function sameJson(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function applyDisputeReview(s, raw, ctx) {
  shape(raw, ['kind', 'case', 'opinions', 'issue', 'lines']);
  const file = s.file(code(raw.case));
  const round = s.round(file.round_id);
  s.operator(ctx.actor, ['intake'], round.school_id);
  need(ctx.now >= round.intake_ends && active(round.starts, round.review_ends, ctx.now),
    'dispute_phase', '争议补充核查须在收件结束后的评阅阶段申请');
  const opinionIds = unique(list(raw.opinions, 2, 2, (id) => code(id))).sort();
  need(opinionIds.length === 2, 'dispute_opinions', '一次争议须绑定两条不同的基础意见');
  const opinions = opinionIds.map((id) => present(s.get('SELECT * FROM opinion WHERE id=?', id), '争议意见不存在'));
  need(opinions.every((opinion) => opinion.case_id === file.id), 'dispute_scope', '争议意见不属于该材料');
  const disputeLike = {
    opinion_a: opinionIds[0], opinion_b: opinionIds[1], case_id: file.id,
  };
  disputeOpinions(s, disputeLike);
  need(!s.get(`SELECT id FROM dispute WHERE case_id=? AND state NOT IN ('issued','closed','canceled')`, file.id),
    'dispute_open', '该材料已有一次尚未完结的争议有限核查');
  const issue = words(raw.issue, 500);
  const lines = list(raw.lines, 1, 12, (item) => {
    shape(item, ['id', 'source', 'text']);
    const id = code(item.id);
    const source = words(item.source, 240);
    const text = words(item.text, 1200);
    return { id, source, text, digest: digest({ id, source, text }) };
  });
  unique(lines.map((line) => line.id));
  s.run(`INSERT INTO dispute (id,case_id,round_id,opinion_a,opinion_b,issue,requested_items,created_by,created_at,state)
    VALUES (?,?,?,?,?,?,?,?,?,'requested')`,
  ctx.id, file.id, round.id, opinionIds[0], opinionIds[1], issue,
  packed(lines.map(({ id, source, digest: itemDigest }) => ({ id, source, digest: itemDigest }))),
  ctx.actor, ctx.now);
  for (const line of lines) {
    s.run(`INSERT INTO supplement_item (dispute_id,item_id,case_id,source,content,digest,created_at)
      VALUES (?,?,?,?,?,?,?)`, ctx.id, line.id, file.id, line.source, line.text, line.digest, ctx.now);
  }
  return {
    dispute: ctx.id, label: file.label, state: 'requested', issue,
    opinions: opinionIds, requestedItems: lines.map(({ id, source, digest: itemDigest }) =>
      ({ id, source, digest: itemDigest })),
  };
}

export function grantSupplementConsent(s, raw, ctx) {
  shape(raw, ['kind', 'dispute', 'items', 'purpose', 'until']);
  const dispute = disputeRow(s, raw.dispute);
  const file = s.file(dispute.case_id);
  const round = s.round(dispute.round_id);
  s.operator(ctx.actor, ['intake'], round.school_id);
  need(dispute.state === 'requested' && dispute.consent_id === null,
    'dispute_state', '这次争议不能重复取得补充同意');
  const requested = s.all('SELECT item_id FROM supplement_item WHERE dispute_id=? ORDER BY rowid', dispute.id)
    .map((row) => row.item_id);
  const granted = unique(list(raw.items, 1, requested.length, (id) => code(id))).sort();
  need(granted.every((id) => requested.includes(id)), 'supplement_scope', '只能同意本次申请中的出处行子集');
  const purpose = words(raw.purpose, 200);
  const until = utc(raw.until);
  need(ctx.now < until && until <= round.review_ends, 'supplement_window',
    '用途有效期须晚于当前且不超过本轮评阅结束');
  const rows = granted.map((id) => present(
    s.get('SELECT * FROM supplement_item WHERE dispute_id=? AND item_id=?', dispute.id, id),
    '补充出处行不存在',
  ));
  const scopeDigest = digest({
    dispute: dispute.id, purpose, until: iso(until),
    items: rows.map((item) => ({ id: item.item_id, digest: item.digest })),
  });
  s.run(`INSERT INTO supplement_consent (id,dispute_id,case_id,granted_items,scope_digest,purpose,
    consent_operator,consented_at,consent_until) VALUES (?,?,?,?,?,?,?,?,?)`,
  ctx.id, dispute.id, file.id, packed(granted), scopeDigest, purpose, ctx.actor, ctx.now, until);
  s.run('UPDATE dispute SET state=? , consent_id=? WHERE id=?', 'consented', ctx.id, dispute.id);
  return {
    consent: ctx.id, dispute: dispute.id, state: 'consented', purpose, until: iso(until),
    items: granted, scope: scopeDigest,
  };
}

export function revokeSupplementConsent(s, raw, ctx) {
  shape(raw, ['kind', 'consent', 'reason']);
  const consent = consentRow(s, raw.consent);
  const dispute = disputeRow(s, consent.dispute_id);
  const round = s.round(dispute.round_id);
  s.operator(ctx.actor, ['intake'], round.school_id);
  need(consent.withdrawn_at === null, 'consent_withdrawn', '这份补充同意已经中止');
  const reason = words(raw.reason, 400);
  s.run('UPDATE supplement_consent SET withdrawn_at=?,withdrawal_reason=? WHERE id=?',
    ctx.now, reason, consent.id);
  const active = s.all(`SELECT id FROM inspection WHERE consent_id=? AND phase IN ('offered','opened')`, consent.id);
  const stopped = [];
  for (const row of active) {
    s.run(`UPDATE inspection SET phase='blocked',final_at=?,termination=? WHERE id=?`,
      ctx.now, '补充同意已中止', row.id);
    stopped.push(row.id);
  }
  const releases = s.all(`SELECT DISTINCT r.id AS id FROM release r
    JOIN release_inspection ri ON ri.release_id=r.id
    JOIN inspection i ON i.id=ri.inspection_id WHERE i.consent_id=?`, consent.id);
  const limited = restrictReleaseIds(s, releases.map((row) => row.id), '有限核查的补充授权已中止', ctx.now);
  return { consent: consent.id, dispute: dispute.id, state: 'withdrawn', stopped, limited };
}

export function assignInspection(s, raw, ctx) {
  shape(raw, ['kind', 'dispute', 'credential', 'acceptUntil']);
  const dispute = disputeRow(s, raw.dispute);
  const file = s.file(dispute.case_id);
  const round = s.round(dispute.round_id);
  s.operator(ctx.actor, ['chair'], round.school_id);
  need(dispute.state === 'consented' && dispute.inspection_id === null && dispute.consent_id !== null,
    'dispute_state', '只有已取得有限补充同意的争议可以指定核查人');
  const consent = consentRow(s, dispute.consent_id);
  need(activeSupplementConsent(consent, ctx.now), 'supplement_authorization', '补充同意当前不可用');
  need(active(round.starts, round.review_ends, ctx.now), 'review_window', '本轮评阅窗口已结束');
  const key = eligible(s, raw.credential, round.topic, ctx.now);
  const [first, second] = disputeOpinions(s, dispute);
  const firstKey = s.credential(first.credential);
  const secondKey = s.credential(second.credential);
  const conflicts = JSON.parse(file.conflicts);
  need(key.school_id !== round.school_id && key.reviewer !== file.participant &&
    !conflicts.includes(key.school_id), 'reviewer_conflict', '核查机构或主体不满足独立性');
  need(key.reviewer !== firstKey.reviewer && key.reviewer !== secondKey.reviewer &&
    key.school_id !== firstKey.school_id && key.school_id !== secondKey.school_id,
    'inspection_independence', '核查人必须独立于两条原意见及其机构');
  need(!s.get(`SELECT 1 FROM assignment WHERE case_id=? AND (reviewer=? OR school_id=?)`,
    file.id, key.reviewer, key.school_id), 'inspection_panel_overlap', '该核查人或机构已参与本材料基础评阅');
  const ordinaryLoad = s.get(`SELECT count(*) AS n FROM assignment
    WHERE round_id=? AND reviewer=? AND phase IN ('offered','opened')`, round.id, key.reviewer).n;
  const inspectionLoad = s.get(`SELECT count(*) AS n FROM inspection
    WHERE round_id=? AND reviewer=? AND phase IN ('offered','opened')`, round.id, key.reviewer).n;
  need(ordinaryLoad + inspectionLoad < round.reviewer_cap, 'reviewer_capacity',
    '该核查人在本轮已有足量在途评阅或有限核查');
  const acceptUntil = utc(raw.acceptUntil);
  const due = Math.min(ctx.now + round.lease_ms, round.review_ends, consent.consent_until, key.ends);
  need(ctx.now < acceptUntil && acceptUntil < due, 'inspection_window', '核查接单窗口没有留下有效领取和核查时间');
  const items = JSON.parse(consent.granted_items);
  const row = {
    id: ctx.id, dispute_id: dispute.id, consent_id: consent.id, case_id: file.id, round_id: round.id,
    credential: key.id, reviewer: key.reviewer, school_id: key.school_id, chair: ctx.actor,
    invited_at: ctx.now, accept_ends: acceptUntil, due_at: due,
    challenge: randomBytes(24).toString('base64url'), items: packed(items), scope_digest: consent.scope_digest,
  };
  s.run(`INSERT INTO inspection (id,dispute_id,consent_id,case_id,round_id,credential,reviewer,school_id,chair,
    invited_at,accept_ends,due_at,challenge,items,scope_digest,phase)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'offered')`,
  row.id, row.dispute_id, row.consent_id, row.case_id, row.round_id, row.credential, row.reviewer,
  row.school_id, row.chair, row.invited_at, row.accept_ends, row.due_at, row.challenge,
  row.items, row.scope_digest);
  s.run('UPDATE dispute SET state=?,inspection_id=? WHERE id=?', 'assigned', row.id, dispute.id);
  return {
    inspection: row.id, dispute: dispute.id, reviewer: key.reviewer, school: key.school_id,
    acceptUntil: raw.acceptUntil, due: iso(due), handoff: inspectionHandoffBody(s, row),
  };
}

export function openInspection(s, raw, ctx) {
  shape(raw, ['kind', 'inspection', 'envelope']);
  const view = inspectionAccess(s, raw.inspection, ctx.actor, ctx.now, ['offered']);
  const expected = inspectionHandoffBody(s, view.row);
  const proof = prove(raw.envelope, 'inspection-open', view.key.public_key, expected);
  s.run('UPDATE inspection SET phase=?,opened_at=?,opening=? WHERE id=?',
    'opened', ctx.now, packed(raw.envelope), view.row.id);
  return { inspection: view.row.id, scope: view.row.scope_digest, due: iso(view.row.due_at), proof };
}

export function viewInspection(s, raw, ctx) {
  shape(raw, ['kind', 'inspection', 'envelope']);
  const view = inspectionAccess(s, raw.inspection, ctx.actor, ctx.now, ['opened']);
  const expected = inspectionDiscloseBody(s, view.row, ctx.id);
  const proof = prove(raw.envelope, 'inspection-disclose', view.key.public_key, expected);
  const items = grantedItems(s, view.consent);
  const received = contentsDigest(items);
  const target = packed({
    dispute: view.dispute.id, opinions: [view.dispute.opinion_a, view.dispute.opinion_b],
    issue: view.dispute.issue,
  });
  s.run(`INSERT INTO inspection_receipt (id,inspection_id,created_at,contents_digest,target,proof)
    VALUES (?,?,?,?,?,?)`, ctx.id, view.row.id, ctx.now, received, target, packed(raw.envelope));
  return {
    inspection: view.row.id, receipt: ctx.id, received, scope: view.row.scope_digest,
    items: items.map((item) => item.item_id), proof,
  };
}

export function renderInspectionDisclosure(s, raw, ctx, outcome) {
  const view = inspectionAccess(s, raw.inspection, ctx.actor, ctx.now, ['opened']);
  const receipt = receiptRow(s, outcome.receipt);
  need(receipt.inspection_id === view.row.id && receipt.contents_digest === outcome.received,
    'inspection_receipt', '实际领取回证与本次核查不匹配');
  const items = grantedItems(s, view.consent);
  need(contentsDigest(items) === receipt.contents_digest, 'inspection_content', '补充出处内容摘要不一致');
  prove(JSON.parse(receipt.proof), 'inspection-disclose', view.key.public_key,
    inspectionDiscloseBody(s, view.row, receipt.id));
  return { ...outcome, lines: items.map(lineView) };
}

export function acknowledgeInspection(s, raw, ctx) {
  shape(raw, ['kind', 'inspection', 'receipt', 'envelope']);
  const view = inspectionAccess(s, raw.inspection, ctx.actor, ctx.now, ['opened']);
  const receipt = receiptRow(s, raw.receipt);
  need(receipt.inspection_id === view.row.id && receipt.ack_at === null,
    'inspection_receipt', '领取回证不属于本次核查或已经签署认领');
  prove(JSON.parse(receipt.proof), 'inspection-disclose', view.key.public_key,
    inspectionDiscloseBody(s, view.row, receipt.id));
  const expected = inspectionAckBody(s, view.row, receipt, ctx.id);
  const proof = prove(raw.envelope, 'inspection-ack', view.key.public_key, expected);
  s.run('UPDATE inspection_receipt SET ack_at=?,ack_request=?,acknowledgement=? WHERE id=?',
    ctx.now, ctx.id, packed(raw.envelope), receipt.id);
  return { inspection: view.row.id, receipt: receipt.id, acknowledged: true, resolves: expected.resolves, proof };
}

export function fileInspectionFinding(s, raw, ctx) {
  shape(raw, ['kind', 'inspection', 'receipt', 'outcome', 'continues', 'explanation', 'envelope']);
  const view = inspectionAccess(s, raw.inspection, ctx.actor, ctx.now, ['opened']);
  const receipt = receiptRow(s, raw.receipt);
  need(receipt.inspection_id === view.row.id && receipt.ack_at !== null && receipt.acknowledgement !== null,
    'inspection_ack', '核查前须先签名认领实际领取的出处和争议范围');
  prove(JSON.parse(receipt.proof), 'inspection-disclose', view.key.public_key,
    inspectionDiscloseBody(s, view.row, receipt.id));
  prove(JSON.parse(receipt.acknowledgement), 'inspection-ack', view.key.public_key,
    inspectionAckBody(s, view.row, receipt, receipt.ack_request));
  const outcome = enumValue(raw.outcome, DISPUTE_OUTCOMES);
  const continues = unique(list(raw.continues, 0, 2, (id) => code(id))).sort();
  const pair = [view.dispute.opinion_a, view.dispute.opinion_b];
  if (outcome === 'resolved') {
    need(continues.length >= 1 && continues.every((id) => pair.includes(id)),
      'finding_scope', '获核结论只能延续本次争议中的一条或两条原意见');
  } else {
    need(continues.length === 0, 'finding_scope', '范围不足或无法判定时不能指定可继续使用的原意见');
  }
  const explanation = words(raw.explanation, 800);
  const expected = inspectionFindingBody(s, view.row, receipt, { outcome, continues, explanation }, ctx.id);
  const proof = prove(raw.envelope, 'inspection-finding', view.key.public_key, expected);
  s.run(`INSERT INTO inspection_finding (id,inspection_id,dispute_id,case_id,credential,reviewer,school_id,
    receipt_id,filed_at,outcome,continues,explanation,proof) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ctx.id, view.row.id, view.dispute.id, view.file.id, view.key.id, view.row.reviewer, view.row.school_id,
  receipt.id, ctx.now, outcome, packed(continues), explanation, packed(raw.envelope));
  s.run('UPDATE inspection SET phase=?,completed_at=?,final_at=? WHERE id=?',
    'completed', ctx.now, ctx.now, view.row.id);
  s.run('UPDATE dispute SET state=?,outcome=?,resolved_at=? WHERE id=?',
    'checked', outcome, ctx.now, view.dispute.id);
  return {
    finding: ctx.id, inspection: view.row.id, dispute: view.dispute.id, outcome,
    continues, proof, countedAsVote: false,
  };
}

export function closeDispute(s, raw, ctx) {
  shape(raw, ['kind', 'dispute', 'resolution', 'reason']);
  const dispute = disputeRow(s, raw.dispute);
  const round = s.round(dispute.round_id);
  s.operator(ctx.actor, ['chair'], round.school_id);
  need(!['issued', 'closed', 'canceled'].includes(dispute.state),
    'dispute_state', '这次争议已经终局，不能重复关闭');
  const resolution = enumValue(raw.resolution, ['remediated', 'canceled']);
  const reason = words(raw.reason, 500);
  const active = s.all(`SELECT id FROM inspection WHERE dispute_id=? AND phase IN ('offered','opened')`, dispute.id);
  const stopped = [];
  for (const row of active) {
    s.run(`UPDATE inspection SET phase='canceled',final_at=?,termination=? WHERE id=?`,
      ctx.now, reason, row.id);
    stopped.push(row.id);
  }
  const state = resolution === 'remediated' ? 'closed' : 'canceled';
  s.run('UPDATE dispute SET state=?,closed_at=?,closure_reason=? WHERE id=?',
    state, ctx.now, reason, dispute.id);
  return { dispute: dispute.id, state, resolution, stopped };
}

export function verifyInspectionArchive(s, row) {
  const dispute = disputeRow(s, row.dispute_id);
  const consent = consentRow(s, row.consent_id);
  const key = s.credential(row.credential);
  const round = s.round(row.round_id);
  const items = grantedItems(s, consent);
  const scope = digest({
    dispute: consent.dispute_id, purpose: consent.purpose, until: iso(consent.consent_until),
    items: items.map((item) => ({ id: item.item_id, digest: item.digest })),
  });
  need(row.reviewer === key.reviewer && row.school_id === key.school_id && row.credential === key.id &&
    row.case_id === consent.case_id && row.scope_digest === consent.scope_digest &&
    row.scope_digest === scope && JSON.parse(row.items).every((id) => JSON.parse(consent.granted_items).includes(id)),
    'inspection_integrity', '有限核查的身份、同意或范围失去对应');
  need(row.due_at <= round.review_ends && row.due_at <= consent.consent_until && row.due_at <= key.ends &&
    row.invited_at < row.accept_ends && row.accept_ends < row.due_at,
    'inspection_time', '有限核查期限超出公共授权窗口');
  if (row.opening) {
    prove(JSON.parse(row.opening), 'inspection-open', key.public_key, inspectionHandoffBody(s, row));
    need(row.opened_at !== null && row.invited_at <= row.opened_at && row.opened_at < row.accept_ends &&
      row.opened_at >= key.starts && row.opened_at < key.ends, 'inspection_time', '核查受理时间或签名不合');
  }
  const receipts = s.all('SELECT * FROM inspection_receipt WHERE inspection_id=? ORDER BY created_at,id', row.id);
  for (const receipt of receipts) {
    need(row.opened_at !== null && row.opened_at <= receipt.created_at && receipt.created_at < row.due_at &&
      receipt.contents_digest === contentsDigest(items), 'inspection_receipt_integrity', '领取记录的时间或内容不合');
    prove(JSON.parse(receipt.proof), 'inspection-disclose', key.public_key,
      inspectionDiscloseBody(s, row, receipt.id));
    const target = JSON.parse(receipt.target);
    need(target.dispute === dispute.id && sameJson(target.opinions, [dispute.opinion_a, dispute.opinion_b]),
      'inspection_target', '领取回证没有绑定本次意见分歧');
    if (receipt.acknowledgement) {
      need(receipt.ack_at !== null && receipt.ack_request !== null && receipt.ack_at >= receipt.created_at &&
        receipt.ack_at < row.due_at, 'inspection_ack_time', '认领签名时间不合');
      prove(JSON.parse(receipt.acknowledgement), 'inspection-ack', key.public_key,
        inspectionAckBody(s, row, receipt, receipt.ack_request));
    }
  }
  const finding = findingRow(s, row.id);
  if (finding) {
    const receipt = present(receipts.find((item) => item.id === finding.receipt_id), '核查结论缺少领取回证');
    need(receipt.acknowledgement !== null && finding.filed_at >= receipt.ack_at &&
      finding.filed_at < row.due_at && finding.filed_at < consent.consent_until &&
      (consent.withdrawn_at === null || finding.filed_at <= consent.withdrawn_at) &&
      finding.filed_at < key.ends && row.phase === 'completed' && row.completed_at === finding.filed_at &&
      row.final_at === finding.filed_at, 'inspection_finding_time', '核查结论与领取、授权或期限不一致');
    const continues = JSON.parse(finding.continues);
    const pair = [dispute.opinion_a, dispute.opinion_b];
    if (finding.outcome === 'resolved') {
      need(continues.length > 0 && continues.every((id) => pair.includes(id)) &&
        new Set(continues).size === continues.length, 'finding_integrity', '获核意见延续范围不合');
    } else {
      need(continues.length === 0, 'finding_integrity', '未获核结论不得指定延续意见');
    }
    prove(JSON.parse(finding.proof), 'inspection-finding', key.public_key,
      inspectionFindingBody(s, row, receipt, {
        outcome: finding.outcome, continues, explanation: finding.explanation,
      }, finding.id));
  }
  return { dispute, consent, key, receipts, finding };
}

export function publicDisputeReview(s, dispute, inspection, consent, finding, continued) {
  const file = s.file(dispute.case_id);
  const round = s.round(dispute.round_id);
  const pair = [dispute.opinion_a, dispute.opinion_b];
  return {
    scheme: 'blind-practice-review/limited-dispute-check/1',
    dispute: alias(s.desk().alias_key, 'dispute', round.id, file.id, dispute.id),
    check: alias(s.desk().alias_key, 'inspection', round.id, file.id, inspection.id),
    finding: alias(s.desk().alias_key, 'inspection-finding', round.id, file.id, finding.id),
    scope: inspection.scope_digest,
    purpose: consent.purpose,
    consentUntil: iso(consent.consent_until),
    outcome: finding.outcome,
    receipt: s.get('SELECT contents_digest FROM inspection_receipt WHERE id=?', finding.receipt_id).contents_digest,
    continuations: pair.map((opinionId) => {
      const opinion = s.get('SELECT verdict FROM opinion WHERE id=?', opinionId);
      return {
        opinion: alias(s.desk().alias_key, 'opinion', round.id, file.id, opinionId),
        verdict: opinion.verdict,
        decision: continued.includes(opinionId) ? 'continued' : 'not-used',
      };
    }),
  };
}

export function disputeTrace(s, raw, ctx) {
  shape(raw, ['dispute']);
  const dispute = disputeRow(s, raw.dispute);
  const round = s.round(dispute.round_id);
  const who = sameSchoolOperator(s, ctx.actor, round);
  const file = s.file(dispute.case_id);
  const items = s.all('SELECT item_id,source,digest FROM supplement_item WHERE dispute_id=? ORDER BY rowid', dispute.id);
  const consent = dispute.consent_id ? consentRow(s, dispute.consent_id) : null;
  const inspection = dispute.inspection_id ? inspectionRow(s, dispute.inspection_id) : null;
  const archive = inspection ? verifyInspectionArchive(s, inspection) : null;
  const finding = archive?.finding ?? null;
  const releases = s.all(`SELECT r.*, ri.inspection_id FROM release r
    JOIN release_inspection ri ON ri.release_id=r.id WHERE ri.dispute_id=? ORDER BY r.issued_at,ri.release_id`, dispute.id);
  const continuations = s.all(`SELECT * FROM opinion_continuation WHERE inspection_id=? ORDER BY opinion_id`,
    inspection?.id ?? '');
  return {
    dispute: dispute.id, label: file.label, state: dispute.state, issue: dispute.issue,
    closedAt: dispute.closed_at === null ? null : iso(dispute.closed_at),
    closureReason: dispute.closure_reason,
    opinions: [dispute.opinion_a, dispute.opinion_b],
    requestedItems: items.map((item) => ({ id: item.item_id, source: item.source, digest: item.digest })),
    consent: consent ? {
      id: consent.id, purpose: consent.purpose, until: iso(consent.consent_until),
      items: JSON.parse(consent.granted_items), scope: consent.scope_digest,
      operator: consent.consent_operator, at: iso(consent.consented_at),
      withdrawnAt: consent.withdrawn_at === null ? null : iso(consent.withdrawn_at),
      reason: consent.withdrawal_reason,
    } : null,
    inspection: inspection ? {
      id: inspection.id, phase: inspection.phase, scope: inspection.scope_digest,
      acceptUntil: iso(inspection.accept_ends), due: iso(inspection.due_at),
      openedAt: inspection.opened_at === null ? null : iso(inspection.opened_at),
      completedAt: inspection.completed_at === null ? null : iso(inspection.completed_at),
      verified: true,
      checker: who.role === 'auditor' || who.role === 'chair' ? {
        credential: inspection.credential, reviewer: inspection.reviewer, school: inspection.school_id,
      } : { credential: inspection.credential },
      receipts: archive.receipts.map((receipt) => ({
        receipt: receipt.id, at: iso(receipt.created_at), digest: receipt.contents_digest,
        acknowledged: receipt.ack_at !== null, acknowledgedAt: receipt.ack_at === null ? null : iso(receipt.ack_at),
      })),
      finding: finding ? {
        id: finding.id, at: iso(finding.filed_at), outcome: finding.outcome,
        continues: JSON.parse(finding.continues), explanation: finding.explanation,
        disputedAt: finding.disputed_at === null ? null : iso(finding.disputed_at),
      } : null,
    } : null,
    continuations: continuations.map((row) => ({
      release: row.release_id, opinion: row.opinion_id, decision: row.decision, at: iso(row.at),
    })),
    releases: releases.map((row) => ({
      release: row.id, at: iso(row.issued_at), seal: row.seal,
      restricted: row.restricted_at === null ? null : iso(row.restricted_at),
      superseded: row.superseded_at === null ? null : iso(row.superseded_at),
      restriction: row.restriction,
    })),
  };
}

export function inspectionProof(s, raw, ctx) {
  shape(raw, ['inspection']);
  const row = inspectionRow(s, raw.inspection);
  const round = s.round(row.round_id);
  const actor = actorRole(s, ctx.actor);
  const owner = row.reviewer === ctx.actor;
  const official = actor?.role === 'auditor' ||
    (actor?.role === 'chair' && actor.school_id === round.school_id);
  need(owner || official, 'operator_scope', '只有指定核查人或授权经办/审计人员可核有限核查');
  const archive = verifyInspectionArchive(s, row);
  return {
    inspection: row.id, dispute: row.dispute_id, phase: row.phase, verified: true,
    receipt: archive.receipts.map((receipt) => ({
      id: receipt.id, digest: receipt.contents_digest, acknowledged: receipt.ack_at !== null,
    })),
    finding: archive.finding ? {
      id: archive.finding.id, outcome: archive.finding.outcome,
      continues: JSON.parse(archive.finding.continues), proof: digest(JSON.parse(archive.finding.proof)),
    } : null,
    authorization: {
      scope: row.scope_digest, until: iso(archive.consent.consent_until),
      withdrawn: archive.consent.withdrawn_at !== null,
    },
  };
}

export function cascadeCaseWithdrawal(s, caseId, reason, now) {
  const consents = s.all('SELECT id FROM supplement_consent WHERE case_id=? AND withdrawn_at IS NULL', caseId);
  for (const consent of consents) {
    s.run('UPDATE supplement_consent SET withdrawn_at=?,withdrawal_reason=? WHERE id=?', now, reason, consent.id);
  }
  const inspections = s.all(`SELECT i.id FROM inspection i JOIN supplement_consent c ON c.id=i.consent_id
    WHERE c.case_id=? AND i.phase IN ('offered','opened')`, caseId);
  const stopped = [];
  for (const row of inspections) {
    s.run(`UPDATE inspection SET phase='blocked',final_at=?,termination=? WHERE id=?`, now, reason, row.id);
    stopped.push(row.id);
  }
  return { consents: consents.map((row) => row.id), stopped };
}

export function cascadeCredentialClosure(s, key, mode, reason, now) {
  const inspections = s.all(`SELECT id FROM inspection WHERE credential=? AND phase IN ('offered','opened')`, key.id);
  const stopped = [];
  for (const row of inspections) {
    s.run(`UPDATE inspection SET phase='blocked',final_at=?,termination=? WHERE id=?`,
      now, mode === 'suspect' ? '核查凭据来源存疑' : '核查凭据任期结束', row.id);
    stopped.push(row.id);
  }
  let disputed = [];
  let limited = [];
  if (mode === 'suspect') {
    const findings = s.all('SELECT id FROM inspection_finding WHERE credential=? AND disputed_at IS NULL', key.id);
    for (const row of findings) {
      s.run('UPDATE inspection_finding SET disputed_at=?,dispute_reason=? WHERE id=?', now, reason, row.id);
      disputed.push(row.id);
    }
    const releases = s.all(`SELECT DISTINCT r.id AS id FROM release r
      JOIN release_inspection ri ON ri.release_id=r.id
      JOIN inspection i ON i.id=ri.inspection_id WHERE i.credential=?`, key.id);
    limited = restrictReleaseIds(s, releases.map((row) => row.id), '所用有限核查凭据的来源存疑', now);
  }
  return { stopped, disputed, limited };
}

export function verifyDisputeArchive(s) {
  const disputes = s.all('SELECT * FROM dispute ORDER BY id');
  for (const dispute of disputes) {
    const items = s.all('SELECT * FROM supplement_item WHERE dispute_id=? ORDER BY rowid', dispute.id);
    need(items.length > 0, 'dispute_integrity', '争议缺少申请的出处行');
    for (const item of items) {
      need(supplementItemDigest(item) === item.digest, 'supplement_integrity', '补充出处摘要不匹配');
    }
    if (dispute.consent_id) {
      const consent = consentRow(s, dispute.consent_id);
      const granted = JSON.parse(consent.granted_items);
      need(granted.every((id) => items.some((item) => item.item_id === id)) &&
        new Set(granted).size === granted.length, 'supplement_consent_integrity', '补充同意包含不存在或重复的出处行');
      const inspection = dispute.inspection_id ? inspectionRow(s, dispute.inspection_id) : null;
      if (inspection) {
        const archive = verifyInspectionArchive(s, inspection);
        if (dispute.state === 'checked' || dispute.state === 'issued') {
          need(archive.finding?.filed_at === dispute.resolved_at && archive.finding.outcome === dispute.outcome,
            'dispute_state', '争议状态与核查结论不一致');
        }
      }
    }
  }
  const badContinuations = s.all(`SELECT c.release_id,c.opinion_id FROM opinion_continuation c
    JOIN release r ON r.id=c.release_id JOIN release_inspection ri ON ri.release_id=r.id
    WHERE c.inspection_id<>ri.inspection_id OR (c.decision='continued' AND NOT EXISTS (
      SELECT 1 FROM endorsement e WHERE e.release_id=c.release_id AND e.opinion_id=c.opinion_id))
    OR (c.decision='not-used' AND EXISTS (
      SELECT 1 FROM endorsement e WHERE e.release_id=c.release_id AND e.opinion_id=c.opinion_id))`);
  need(badContinuations.length === 0, 'continuation_integrity', '有限核查对原意见的延续记录与签发采用不一致');
  const badCurrent = s.all(`SELECT ri.release_id FROM release_inspection ri
    JOIN release r ON r.id=ri.release_id JOIN inspection i ON i.id=ri.inspection_id
    JOIN supplement_consent c ON c.id=i.consent_id JOIN inspection_finding f ON f.id=ri.finding_id
    WHERE r.restricted_at IS NULL AND r.superseded_at IS NULL AND
      (c.withdrawn_at IS NOT NULL OR f.disputed_at IS NOT NULL OR
       EXISTS (SELECT 1 FROM reviewer_key k WHERE k.id=i.credential AND k.closure='suspect'))`);
  need(badCurrent.length === 0, 'dispute_release_integrity', '有限核查授权失效后仍有未限制的争议结论');
  return { disputes: disputes.length, inspections: s.get('SELECT count(*) AS n FROM inspection').n,
    findings: s.get('SELECT count(*) AS n FROM inspection_finding').n };
}
