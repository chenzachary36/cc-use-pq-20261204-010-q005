import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assign, at, caseReady, collectInspection, disputeInput, disputeReleaseInput,
  desk, enroll, establish, inspectionAssignInput, inspectionFindingInput,
  opinion, roundInput, supplementConsentInput,
} from './workflow.mjs';

const directory = mkdtempSync(join(tmpdir(), 'dispute-review-'));
try {
  const book = desk(join(directory, 'desk.sqlite'));
  book.put('init', 'registrar', 0, establish());
  const anna = enroll(book, 'anna', 'north', 1);
  const bai = enroll(book, 'bai', 'east', 1);
  const cai = enroll(book, 'cai', 'south', 1);
  const dan = enroll(book, 'dan', 'west', 1);
  book.put('review', 'chair', 2, roundInput());
  caseReady(book, 'case-a', 5);

  const seatA = assign(book, 'seat-a', anna, 6);
  const seatB = assign(book, 'seat-b', bai, 6);
  const seatC = assign(book, 'seat-c', cai, 6);
  opinion(book, seatA, 7, 'ready');
  opinion(book, seatB, 8, 'revise');
  opinion(book, seatC, 9, 'ready');

  book.put('dispute-a', 'intake', 16, disputeInput());
  book.put('supplement-consent-a', 'intake', 17,
    supplementConsentInput('dispute-a', ['source-line-1'], at(45)));
  const assigned = book.put('inspection-a', 'chair', 18,
    inspectionAssignInput('dispute-a', dan, at(22)));
  const inspection = { ...assigned, key: dan.key };
  const receipt = collectInspection(book, inspection, 19, 'inspection-a');
  const finding = book.put('finding-a', dan.reviewer, 20,
    inspectionFindingInput(inspection, receipt, 'finding-a', { continues: ['opinion-seat-a'] }));
  const release = book.put('dispute-release-a', 'chair', 21,
    disputeReleaseInput('case-a', 'dispute-a'));
  const verification = book.query('verify-release', {
    packet: { release: release.release, seal: release.seal, body: release.body },
  }, 21, 'auditor');
  const trace = book.query('dispute-trace', { dispute: 'dispute-a' }, 22, 'auditor');
  const annaProof = book.query('opinion-proof', { opinion: 'opinion-seat-a' }, 22, 'anna');
  const audit = book.audit();

  assert.equal(finding.outcome, 'resolved');
  assert.deepEqual(release.body.tally, { ready: 2, revise: 0, verdict: 'ready' });
  assert.deepEqual(release.continued, ['opinion-seat-a']);
  assert.deepEqual(release.excluded, ['opinion-seat-b']);
  assert.equal(verification.authentic, true);
  assert.equal(verification.current, true);
  assert.equal(trace.state, 'issued');
  assert.equal(trace.inspection.receipts[0].acknowledged, true);
  assert.equal(annaProof.verified, true);
  assert.equal(audit.consistent, true);

  console.log(JSON.stringify({
    dispute: trace.dispute,
    consent: trace.consent.items,
    checker: trace.inspection.checker.reviewer,
    received: receipt.received,
    finding: finding.outcome,
    release: release.release,
    tally: release.body.tally,
    continuations: trace.continuations,
    auditSequence: audit.sequence,
    auditCounts: { disputes: audit.disputes, inspections: audit.inspections, findings: audit.findings },
  }, null, 2));
} finally {
  rmSync(directory, { force: true, recursive: true });
}
