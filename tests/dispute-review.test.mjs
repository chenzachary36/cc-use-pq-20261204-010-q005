import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  assign, at, caseReady, disputeInput, disputeReleaseInput, enroll, finishInput,
  inspectionFindingInput, inspectionAssignInput, collectInspection,
  opinion, roundInput, supplementConsentInput,
} from '../samples/workflow.mjs';
import { environment, panel, refuseQuery, reject } from './support.mjs';

function disputePanel(t) {
  const env = panel(t, {
    members: [['anna', 'north'], ['bai', 'east'], ['cai', 'south'], ['dan', 'west']],
    round: { seatCap: 4 },
  });
  const { book, anna, bai, cai, dan } = env;
  const seatA = assign(book, 'seat-a', anna, 6);
  const seatB = assign(book, 'seat-b', bai, 6);
  const seatC = assign(book, 'seat-c', cai, 6);
  opinion(book, seatA, 7, 'ready');
  opinion(book, seatB, 8, 'revise');
  opinion(book, seatC, 9, 'ready');
  return { ...env, seatA, seatB, seatC, dan };
}

function runDispute(book, dan, options = {}) {
  const disputeId = options.disputeId ?? 'dispute-a';
  const consentId = options.consentId ?? 'supplement-consent-a';
  const inspectionId = options.inspectionId ?? 'inspection-a';
  const findingId = options.findingId ?? 'finding-a';
  const releaseId = options.releaseId ?? 'dispute-release-a';
  const items = options.items ?? ['source-line-1'];
  const until = options.until ?? at(45);
  const continues = options.continues ?? ['opinion-seat-a'];

  book.put(disputeId, 'intake', options.applyMinute ?? 16, disputeInput());
  const consent = book.put(consentId, 'intake', options.consentMinute ?? 17,
    supplementConsentInput(disputeId, items, until));
  const assigned = book.put(inspectionId, 'chair', options.assignMinute ?? 18,
    inspectionAssignInput(disputeId, dan, options.acceptUntil ?? at(22)));
  const inspection = { ...assigned, key: dan.key };
  const receipt = collectInspection(book, inspection, options.collectMinute ?? 19, inspectionId);
  const finding = book.put(findingId, dan.reviewer, options.findingMinute ?? 20,
    inspectionFindingInput(inspection, receipt, findingId, {
      outcome: options.outcome ?? 'resolved', continues,
    }));
  let bundle = null;
  if (options.publish !== false) {
    bundle = book.put(releaseId, 'chair', options.publishMinute ?? 21,
      disputeReleaseInput('case-a', disputeId));
  }
  return { consent, inspection, receipt, finding, bundle };
}

test('补充同意可部分授权，指定核查人签名领取并让原意见可追溯地继续使用', (t) => {
  const { book, anna, dan } = disputePanel(t);
  const flow = runDispute(book, dan, { publish: false });
  const { receipt } = flow;

  assert.deepEqual(receipt.lines.map((line) => line.id), ['source-line-1']);
  assert.match(receipt.received, /^[a-f0-9]{64}$/);
  assert.equal(receipt.lines[0].text.includes('第 12 页'), true);
  assert.equal(flow.finding.countedAsVote, false);

  const docketBefore = book.query('docket', { round: 'review' }, 20, 'chair');
  assert.equal(docketBefore.entries[0].action, 'dispute-ready-to-issue');
  const bundle = book.put('dispute-release-a', 'chair', 21,
    disputeReleaseInput('case-a', 'dispute-a'));

  assert.deepEqual(bundle.body.tally, { ready: 2, revise: 0, verdict: 'ready' });
  assert.deepEqual(bundle.continued, ['opinion-seat-a']);
  assert.deepEqual(bundle.excluded, ['opinion-seat-b']);
  assert.equal(bundle.inspectionVote, false);
  assert.equal(bundle.body.disputeReview.outcome, 'resolved');
  assert.equal(
    bundle.body.disputeReview.continuations.find((item) => item.decision === 'continued').verdict,
    'ready',
  );

  const verified = book.query('verify-release', {
    packet: { release: bundle.release, seal: bundle.seal, body: bundle.body },
  }, 21, 'auditor');
  assert.equal(verified.authentic, true);
  assert.equal(verified.current, true);
  assert.equal(verified.considered, 2);
  assert.equal(verified.disputeReview.check, bundle.body.disputeReview.check);

  const trace = book.query('dispute-trace', { dispute: 'dispute-a' }, 22, 'auditor');
  assert.equal(trace.state, 'issued');
  assert.equal(trace.consent.items[0], 'source-line-1');
  assert.equal(trace.inspection.checker.reviewer, 'dan');
  assert.equal(trace.inspection.receipts[0].acknowledged, true);
  assert.deepEqual(trace.inspection.finding.continues, ['opinion-seat-a']);
  assert.deepEqual(trace.continuations.map((row) => [row.opinion, row.decision]), [
    ['opinion-seat-a', 'continued'], ['opinion-seat-b', 'not-used'],
  ]);
  assert.equal(trace.releases[0].release, 'dispute-release-a');

  const checkerProof = book.query('inspection-proof', { inspection: 'inspection-a' }, 22, 'dan');
  assert.equal(checkerProof.verified, true);
  assert.equal(checkerProof.finding.outcome, 'resolved');

  const annaOpinion = book.query('opinion-proof', { opinion: 'opinion-seat-a' }, 22, 'anna');
  assert.equal(annaOpinion.verified, true);
  assert.equal(annaOpinion.verdict, 'ready');
  const annaHistory = book.query('access-history', { assignment: 'seat-a' }, 22, 'anna');
  assert.equal(annaHistory.accepted, true);
  assert.equal(annaHistory.disclosures.length, 1);
  assert.equal(JSON.stringify(annaHistory).includes('第 12 页'), false);
  refuseQuery(book, 'dispute-trace', 'anna', 22, { dispute: 'dispute-a' }, 'operator_scope');
  refuseQuery(book, 'inspection-proof', 'anna', 22, { inspection: 'inspection-a' }, 'operator_scope');

  const blob = JSON.stringify(bundle);
  for (const privateId of ['anna', 'bai', 'cai', 'dan', 'north', 'east', 'south', 'west', 'participant-a']) {
    assert.equal(blob.includes(privateId), false, `发布件泄漏 ${privateId}`);
  }
  assert.equal(book.audit().consistent, true);
});

test('补充同意不得超出申请行，未完成认领核查或授权中止时不能把核查当票发布', (t) => {
  const { book, bai, dan } = disputePanel(t);
  book.put('dispute-a', 'intake', 16, disputeInput());

  reject(book, 'intake', 'bad-subset', 17,
    supplementConsentInput('dispute-a', ['source-line-3'], at(45)), 'supplement_scope');
  reject(book, 'intake', 'empty-subset', 17,
    supplementConsentInput('dispute-a', [], at(45)), 'list');
  reject(book, 'intake', 'bad-until', 17,
    supplementConsentInput('dispute-a', ['source-line-1'], at(56)), 'supplement_window');
  const consent = book.put('supplement-consent-a', 'intake', 17,
    supplementConsentInput('dispute-a', ['source-line-1'], at(45)));

  reject(book, 'chair', 'bad-checker', 18,
    inspectionAssignInput('dispute-a', { credential: bai.credential, key: bai.key }, at(22)),
    'inspection_independence');
  const assigned = book.put('inspection-a', 'chair', 18,
    inspectionAssignInput('dispute-a', dan, at(22)));
  const inspection = { ...assigned, key: dan.key };

  reject(book, 'chair', 'publish-no-check', 19,
    disputeReleaseInput('case-a', 'dispute-a'), 'dispute_state');

  const receipt = collectInspection(book, inspection, 19, 'inspection-a');
  reject(book, 'chair', 'publish-before-finding', 20,
    disputeReleaseInput('case-a', 'dispute-a'), 'dispute_state');

  const insufficient = book.put('finding-insufficient', dan.reviewer, 20,
    inspectionFindingInput(inspection, receipt, 'finding-insufficient', {
      outcome: 'insufficient', continues: [], explanation: '获准的一行不足以核对完整出处链',
    }));
  assert.equal(insufficient.continues.length, 0);
  reject(book, 'chair', 'publish-insufficient', 21,
    disputeReleaseInput('case-a', 'dispute-a'), 'dispute_not_resolved');

  const revoked = book.put('revoke-supplement', 'intake', 22, {
    kind: 'revoke-supplement-consent', consent: consent.consent, reason: '参与者暂停补充出处使用',
  });
  assert.deepEqual(revoked.stopped, []);
  reject(book, 'chair', 'publish-revoked', 23,
    disputeReleaseInput('case-a', 'dispute-a'), 'dispute_not_resolved');
  const trace = book.query('dispute-trace', { dispute: 'dispute-a' }, 23, 'auditor');
  assert.equal(trace.consent.withdrawnAt, at(22));
  assert.equal(book.audit().consistent, true);
});

test('已获核但补充授权在出具前中止时，不得直接发布争议结论', (t) => {
  const { book, dan } = disputePanel(t);
  const flow = runDispute(book, dan, { publish: false });
  book.put('revoke-before-issue', 'intake', 22, {
    kind: 'revoke-supplement-consent', consent: flow.consent.consent, reason: '有效期内参与者中止授权',
  });
  reject(book, 'chair', 'publish-after-revoke', 23,
    disputeReleaseInput('case-a', 'dispute-a'), 'supplement_authorization');
  const trace = book.query('dispute-trace', { dispute: 'dispute-a' }, 23, 'auditor');
  assert.equal(trace.state, 'checked');
  assert.equal(trace.consent.withdrawnAt, at(22));
  assert.equal(book.audit().consistent, true);
});

test('核查后补充授权中止只限制争议结论，其他轮次仍可按原流程出具', (t) => {
  const env = environment(t);
  const { book } = env;
  const anna = enroll(book, 'anna', 'north', 1);
  const bai = enroll(book, 'bai', 'east', 1);
  const cai = enroll(book, 'cai', 'south', 1);
  const dan = enroll(book, 'dan', 'west', 1);
  book.put('review', 'chair', 2, roundInput());
  book.put('review-2', 'chair', 2, roundInput({
    title: '另一轮常规复核', starts: at(3), intakeEnds: at(14), reviewEnds: at(54),
    quorum: 2, seatCap: 3,
  }));
  caseReady(book, 'case-a', 5);
  caseReady(book, 'case-round2', 5, undefined, { round: 'review-2' });

  const a1 = assign(book, 'seat-a', anna, 6, 'case-a');
  const b1 = assign(book, 'seat-b', bai, 6, 'case-a');
  const c1 = assign(book, 'seat-c', cai, 6, 'case-a');
  const r2a = assign(book, 'round2-a', anna, 6, 'case-round2', { acceptUntil: 13 });
  const r2b = assign(book, 'round2-b', bai, 6, 'case-round2', { acceptUntil: 13 });
  opinion(book, a1, 7, 'ready');
  opinion(book, b1, 8, 'revise');
  opinion(book, c1, 9, 'ready');
  opinion(book, r2a, 10, 'ready');
  opinion(book, r2b, 11, 'ready');
  const ordinary = book.put('publish-round2', 'chair', 15,
    { kind: 'publish', case: 'case-round2', predecessor: null, note: '其他轮次按原权限办理' });
  assert.equal(ordinary.body.tally.ready, 2);

  const flow = runDispute(book, dan, {
    items: ['source-line-1', 'source-line-2'], until: at(50), acceptUntil: at(24),
    collectMinute: 19, findingMinute: 20, publishMinute: 21,
  });
  const disputePacket = flow.bundle;
  assert.equal(disputePacket.body.tally.ready, 2);

  const revoked = book.put('revoke-after-release', 'intake', 22, {
    kind: 'revoke-supplement-consent', consent: flow.consent.consent, reason: '补充授权事后中止',
  });
  assert.deepEqual(revoked.limited, ['dispute-release-a']);

  const disputedCheck = book.query('verify-release', {
    packet: { release: disputePacket.release, seal: disputePacket.seal, body: disputePacket.body },
  }, 23, 'auditor');
  assert.equal(disputedCheck.authentic, true);
  assert.equal(disputedCheck.status, 'restricted');
  const ordinaryCheck = book.query('verify-release', { packet: ordinary }, 23, 'auditor');
  assert.equal(ordinaryCheck.authentic, true);
  assert.equal(ordinaryCheck.current, true);
  assert.equal(ordinaryCheck.status, 'current');

  const inbox = book.query('receipt-inbox', { round: 'review-2' }, 23, 'intake');
  assert.equal(inbox.receipts.length, 0);
  assert.equal(book.audit().consistent, true);
});

test('未完结争议阻止普通多数发布；范围不足关闭争议后可由新独立席位补办并发布', (t) => {
  const { book, dan } = disputePanel(t);
  const flow = runDispute(book, dan, {
    publish: false, outcome: 'insufficient', continues: [],
  });
  assert.equal(flow.finding.outcome, 'insufficient');

  reject(book, 'chair', 'ordinary-bypass-dispute', 21, finishInput('case-a'), 'dispute_open');
  reject(book, 'chair', 'special-insufficient', 21,
    disputeReleaseInput('case-a', 'dispute-a'), 'dispute_not_resolved');

  const closed = book.put('close-dispute-a', 'chair', 22, {
    kind: 'close-dispute', dispute: 'dispute-a', resolution: 'remediated',
    reason: '获准出处行不足以解决分歧，另请未参与机构补办评阅',
  });
  assert.equal(closed.state, 'closed');

  const eve = enroll(book, 'eve', 'river', 24);
  const remedy = assign(book, 'seat-remedy', eve, 25, 'case-a', { acceptUntil: 29 });
  opinion(book, remedy, 26, 'ready');

  const published = book.put('publish-remedy', 'chair', 27, finishInput('case-a'));
  assert.deepEqual(published.body.tally, { ready: 3, revise: 1, verdict: 'ready' });
  assert.equal(published.body.disputeReview, undefined);

  const trace = book.query('dispute-trace', { dispute: 'dispute-a' }, 28, 'auditor');
  assert.equal(trace.state, 'closed');
  assert.equal(trace.closedAt, at(22));
  assert.match(trace.closureReason, /补办/);
  const proof = book.query('verify-release', {
    packet: { release: published.release, seal: published.seal, body: published.body },
  }, 28, 'auditor');
  assert.equal(proof.authentic, true);
  assert.equal(proof.considered, 4);
  assert.equal(book.audit().consistent, true);
});

test('审计可发现补充出处摘要损坏，且不把补充正文放入事件查询', (t) => {
  const { book, path, dan } = disputePanel(t);
  runDispute(book, dan);
  const raw = new DatabaseSync(path);
  t.after(() => raw.close());
  raw.prepare(`UPDATE supplement_item SET digest=? WHERE dispute_id='dispute-a' AND item_id='source-line-1'`)
    .run('0'.repeat(64));
  const damaged = book.call(['audit', 'auditor']);
  assert.equal(damaged.exit, 1);
  assert.equal(damaged.answer.code, 'supplement_integrity');

  const events = book.events(0, 100);
  assert.equal(events.some((event) => event.action === 'view-inspection'), true);
  assert.equal(JSON.stringify(events).includes('第 12 页'), false);
});
