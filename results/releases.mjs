import { code, digest, iso, need, present, same, shape, words } from '../storage/shape.mjs';
import { alias } from '../storage/signatures.mjs';
import { packed } from '../storage/store.mjs';
import { approvedFields } from '../intake/materials.mjs';
import { authenticOpinion } from '../panels/opinions.mjs';
import { closeDue, liveSeats } from '../panels/seats.mjs';
import { publicDisputeReview, verifyInspectionArchive } from '../panels/disputes.mjs';

export function qualifiedOpinions(s, id) {
  return s.all(`SELECT o.* FROM opinion o JOIN reviewer_key k ON k.id=o.credential
    WHERE o.case_id=? AND o.disputed_at IS NULL AND (k.closure IS NULL OR k.closure<>'suspect') ORDER BY o.id`, id);
}

function aggregate(items) {
  const ready = items.filter((item) => item.verdict === 'ready').length;
  const revise = items.length - ready;
  return { ready, revise, verdict: ready === revise ? null : ready > revise ? 'ready' : 'revise' };
}

function visibleItem(s, round, file, opinion) {
  return {
    label: alias(s.desk().alias_key, 'opinion', round.id, file.id, opinion.id),
    verdict: opinion.verdict, evidence: authenticOpinion(s, opinion),
  };
}

export function publish(s, raw, ctx) {
  shape(raw, ['kind', 'case', 'predecessor', 'note']);
  const file = s.file(code(raw.case));
  const round = s.round(file.round_id);
  s.operator(ctx.actor, ['chair'], round.school_id);
  approvedFields(file, [], ctx.now);
  need(round.intake_ends <= ctx.now && ctx.now < round.review_ends, 'release_window', '收件结束后才可出具复核结论');
  closeDue(s, round.id, ctx.now);
  need(!liveSeats(s, file.id, ctx.now).some((row) => row.phase !== 'filed'), 'review_open', '仍有实际获准办理的评阅席位');
  const openDispute = s.get(`SELECT id,state FROM dispute WHERE case_id=?
    AND state NOT IN ('issued','closed','canceled') ORDER BY created_at DESC,id DESC LIMIT 1`, file.id);
  need(!openDispute, 'dispute_open', '该材料存在未按有限核查流程完结的争议，不能沿用原多数直接发布');
  const prior = s.get('SELECT * FROM release WHERE case_id=? AND superseded_at IS NULL', file.id);
  need((prior?.id ?? null) === raw.predecessor && (!prior || prior.restricted_at !== null),
    'release_prior', '更正需要当前受限的原结论，不能跳过或分叉');
  const opinions = qualifiedOpinions(s, file.id);
  need(opinions.length >= round.quorum && new Set(opinions.map((row) => row.school_id)).size === opinions.length,
    'review_quorum', '合格独立机构数量不足');
  const tally = aggregate(opinions);
  need(tally.verdict !== null, 'review_split', '目前独立意见没有多数结论');
  const body = { round: round.id, label: file.label, material: file.digest, predecessor: prior?.id ?? null,
    issuedAt: iso(ctx.now), tally, opinions: opinions.map((row) => visibleItem(s, round, file, row)),
    note: words(raw.note, 500) };
  const seal = digest(body);
  s.run(`INSERT INTO release (id,case_id,predecessor,issued_at,chair,body,seal) VALUES (?,?,?,?,?,?,?)`,
    ctx.id, file.id, raw.predecessor, ctx.now, ctx.actor, packed(body), seal);
  for (const row of opinions) s.run('INSERT INTO endorsement VALUES (?,?)', ctx.id, row.id);
  if (prior) s.run('UPDATE release SET superseded_at=? WHERE id=?', ctx.now, prior.id);
  return { release: ctx.id, body, seal };
}

export function publishDisputeRelease(s, raw, ctx) {
  shape(raw, ['kind', 'case', 'dispute', 'predecessor', 'note']);
  const file = s.file(code(raw.case));
  const round = s.round(file.round_id);
  s.operator(ctx.actor, ['chair'], round.school_id);
  need(round.intake_ends <= ctx.now && ctx.now < round.review_ends, 'release_window', '收件结束后才可出具复核结论');
  approvedFields(file, [], ctx.now);
  closeDue(s, round.id, ctx.now);
  need(!liveSeats(s, file.id, ctx.now).some((row) => row.phase !== 'filed'), 'review_open', '仍有实际获准办理的基础评阅席位');

  const dispute = present(s.get('SELECT * FROM dispute WHERE id=?', code(raw.dispute)), '没有这次争议');
  need(dispute.case_id === file.id, 'dispute_scope', '争议不属于所发布材料');
  need(dispute.state === 'checked' && dispute.inspection_id !== null, 'dispute_state', '争议尚未完成可采用的有限核查');
  const inspection = present(s.get('SELECT * FROM inspection WHERE id=?', dispute.inspection_id), '缺少有限核查记录');
  const archive = verifyInspectionArchive(s, inspection);
  const { consent, finding } = archive;
  need(finding?.outcome === 'resolved', 'dispute_not_resolved', '有限核查没有形成可采用的获核结论');
  need(consent.withdrawn_at === null && ctx.now < consent.consent_until,
    'supplement_authorization', '补充授权已中止或过期，不能据此重新出具');
  need(inspection.phase === 'completed' && finding.disputed_at === null &&
    s.credential(inspection.credential).closure !== 'suspect',
    'inspection_unusable', '有限核查的凭据或结论已被限制');

  const continued = JSON.parse(finding.continues).sort();
  const pair = [dispute.opinion_a, dispute.opinion_b];
  const prior = s.get('SELECT * FROM release WHERE case_id=? AND superseded_at IS NULL', file.id);
  need((prior?.id ?? null) === raw.predecessor && (!prior || prior.restricted_at !== null),
    'release_prior', '更正需要当前受限的原结论，不能跳过或分叉');

  const qualified = qualifiedOpinions(s, file.id);
  const opinions = qualified.filter((opinion) => !pair.includes(opinion.id) || continued.includes(opinion.id));
  need(continued.every((id) => opinions.some((opinion) => opinion.id === id)),
    'continuation_scope', '被延续的原意见当前不具备合格状态');
  need(opinions.length >= round.quorum && new Set(opinions.map((row) => row.school_id)).size === opinions.length,
    'review_quorum', '可继续使用的合格独立机构意见数量不足；不足部分须补办普通评阅');
  const tally = aggregate(opinions);
  need(tally.verdict !== null, 'review_split', '剔除未获延续意见后仍没有多数结论');

  const disputeReview = publicDisputeReview(s, dispute, inspection, consent, finding, continued);
  const body = {
    round: round.id, label: file.label, material: file.digest, predecessor: prior?.id ?? null,
    issuedAt: iso(ctx.now), tally,
    opinions: opinions.map((row) => visibleItem(s, round, file, row)),
    disputeReview, note: words(raw.note, 500),
  };
  const seal = digest(body);
  s.run(`INSERT INTO release (id,case_id,predecessor,issued_at,chair,body,seal) VALUES (?,?,?,?,?,?,?)`,
    ctx.id, file.id, raw.predecessor, ctx.now, ctx.actor, packed(body), seal);
  for (const row of opinions) s.run('INSERT INTO endorsement VALUES (?,?)', ctx.id, row.id);
  s.run(`INSERT INTO release_inspection (release_id,inspection_id,dispute_id,finding_id,created_at)
    VALUES (?,?,?,?,?)`, ctx.id, inspection.id, dispute.id, finding.id, ctx.now);
  for (const opinionId of pair) {
    s.run(`INSERT INTO opinion_continuation (release_id,inspection_id,opinion_id,decision,at)
      VALUES (?,?,?,?,?)`, ctx.id, inspection.id, opinionId,
    continued.includes(opinionId) ? 'continued' : 'not-used', ctx.now);
  }
  if (prior) s.run('UPDATE release SET superseded_at=? WHERE id=?', ctx.now, prior.id);
  s.run("UPDATE dispute SET state='issued' WHERE id=?", dispute.id);
  return {
    release: ctx.id, body, seal, dispute: dispute.id, inspection: inspection.id,
    finding: finding.id, continued, excluded: pair.filter((id) => !continued.includes(id)),
    inspectionVote: false,
  };
}

export function statusOf(row, file, now) {
  if (row.superseded_at !== null) return 'superseded';
  if (row.restricted_at !== null || file.status === 'withdrawn') return 'restricted';
  if (now >= file.consent_until) return 'archived';
  return 'current';
}

export function releasePacket(s, raw, ctx) {
  shape(raw, ['release']);
  const row = present(s.get('SELECT * FROM release WHERE id=?', code(raw.release)), '没有该复核结论');
  const file = s.file(row.case_id);
  const round = s.round(file.round_id);
  const who = s.operator(ctx.actor, ['chair', 'intake', 'auditor']);
  need(who.role === 'auditor' || who.school_id === round.school_id, 'operator_scope', '没有此结论的经办范围');
  return { release: row.id, seal: row.seal, body: JSON.parse(row.body), status: statusOf(row, file, ctx.now) };
}

export function verifyRelease(s, raw, ctx) {
  shape(raw, ['packet']);
  shape(raw.packet, ['release', 'seal', 'body']);
  const row = present(s.get('SELECT * FROM release WHERE id=?', code(raw.packet.release)), '没有该复核结论');
  const who = s.operator(ctx.actor, ['chair', 'intake', 'auditor']);
  const file = s.file(row.case_id);
  const round = s.round(file.round_id);
  need(who.role === 'auditor' || who.school_id === round.school_id, 'operator_scope', '没有此结论的经办范围');
  const body = JSON.parse(row.body);
  need(raw.packet.seal === row.seal && same(raw.packet.body, body) && digest(body) === row.seal &&
    body.label === file.label && body.material === file.digest && body.round === round.id &&
    body.issuedAt === iso(row.issued_at) && body.predecessor === row.predecessor,
  'release_proof', '带来的结论不符合当初的签发');
  const opinions = s.all(`SELECT o.* FROM endorsement e JOIN opinion o ON o.id=e.opinion_id
    WHERE e.release_id=? ORDER BY o.id`, row.id);
  need(opinions.length >= round.quorum && new Set(opinions.map((item) => item.school_id)).size === opinions.length &&
    opinions.every((item) => item.case_id === file.id && item.school_id !== round.school_id && item.filed_at <= row.issued_at) &&
    same(aggregate(opinions), body.tally) &&
    same(opinions.map((item) => visibleItem(s, round, file, item)), body.opinions),
  'release_sources', '签发所用的实际评阅材料与冻结结论不符');
  const inspectionLink = s.get('SELECT * FROM release_inspection WHERE release_id=?', row.id);
  if (body.disputeReview !== undefined || inspectionLink) {
    need(body.disputeReview && inspectionLink, 'release_dispute_link', '有限核查结论缺少争议追溯链');
    const dispute = present(s.get('SELECT * FROM dispute WHERE id=?', inspectionLink.dispute_id), '争议追溯记录缺失');
    const inspection = present(s.get('SELECT * FROM inspection WHERE id=?', inspectionLink.inspection_id), '有限核查记录缺失');
    const archive = verifyInspectionArchive(s, inspection);
    need(archive.finding?.id === inspectionLink.finding_id && dispute.id === inspectionLink.dispute_id &&
      dispute.case_id === file.id, 'release_dispute_link', '发布关联的有限核查不一致');
    const continued = JSON.parse(archive.finding.continues).sort();
    const expectedReview = publicDisputeReview(s, dispute, inspection, archive.consent, archive.finding, continued);
    need(same(body.disputeReview, expectedReview), 'release_dispute_proof', '冻结的有限核查追溯与实际签发链不符');
    const continuations = s.all('SELECT * FROM opinion_continuation WHERE release_id=? ORDER BY opinion_id', row.id);
    need(continuations.length === 2 &&
      same(continuations.map((item) => [item.opinion_id, item.decision]).sort(),
        [dispute.opinion_a, dispute.opinion_b].sort().map((id) => [
          id, continued.includes(id) ? 'continued' : 'not-used',
        ]).sort()), 'continuation_integrity', '原意见延续范围与有限核查结论不符');
  }
  const status = statusOf(row, file, ctx.now);
  return { release: row.id, authentic: true, current: status === 'current', status, considered: opinions.length,
    reason: row.restriction, verdict: body.tally.verdict,
    disputeReview: body.disputeReview ? {
      dispute: body.disputeReview.dispute, check: body.disputeReview.check, outcome: body.disputeReview.outcome,
    } : null };
}
