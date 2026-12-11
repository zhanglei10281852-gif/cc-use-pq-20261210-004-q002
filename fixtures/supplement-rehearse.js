import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDebugScene, writeScenarioBundle, writeSupplementPackage } from './supplement.js';

const cliPath = fileURLToPath(new URL('../src/cli.js', import.meta.url));

function cli(expectedStatus, ...args) {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    encoding: 'utf8',
    timeout: 15000,
  });
  if (result.error) {
    throw result.error;
  }
  assert.equal(result.status, expectedStatus, result.stderr);
  return expectedStatus === 0 ? JSON.parse(result.stdout) : result.stderr;
}

const work = await mkdtemp(join(tmpdir(), 'charge-supplement-'));
const story = {};
try {
  const scene = await buildDebugScene(join(work, 'native'));
  const bundle = join(work, 'station-bundle');
  const caseId = 'station-supplement';
  await writeScenarioBundle(bundle, scene, { caseId });

  // 第二天维修商送来两份同名包：旧构建一份，本次运行对应的部分覆盖一份。
  const oldPackage = await writeSupplementPackage(join(work, 'delivery-old'), {
    kind: 'old', scene,
  });
  const currentPackage = await writeSupplementPackage(join(work, 'delivery-current'), {
    kind: 'current', scene,
  });
  assert.equal(oldPackage.directory.split('/').at(-1), 'controller-symbols');
  assert.equal(currentPackage.directory.split('/').at(-1), 'controller-symbols');

  const store = join(work, 'cases');
  const packetV1 = join(work, 'handover-shift.json');
  const packetV2 = join(work, 'handover-review.json');

  // 交接当班：凭真实运行地址与映像身份，把两项停机都登记为暂缓。
  const initial = cli(0, 'ingest', store, bundle);
  assert.equal(initial.incidents.length, 2);
  const [power, insulation] = initial.incidents;
  assert.equal(power.sequence, 5);
  assert.equal(power.channel, 'power');
  assert.deepEqual(power.reasons, ['insufficient-attribution']);
  assert.equal(insulation.sequence, 9);
  assert.deepEqual(insulation.reasons, ['insufficient-attribution']);
  assert.equal(power.evidence.length, 0);
  assert.equal(insulation.evidence.length, 0);

  cli(0, 'decide', store, caseId, '0', 'shift-power-hold', '5', 'shift-chief', 'hold',
    '功率停机有真实运行地址与 build-id，正式固件无函数符号，暂缓');
  cli(0, 'decide', store, caseId, '1', 'shift-insulation-hold', '9', 'shift-chief', 'hold',
    '绝缘停机同样只有地址归属，缺少厂内函数证据');
  const shiftPacket = cli(0, 'export', store, caseId, packetV1);
  assert.deepEqual(shiftPacket, {
    caseId, sha256: shiftPacket.sha256, revision: 2, accepted: 0, held: 2, supplements: 0,
  });
  cli(0, 'verify', packetV1, shiftPacket.sha256);

  // 同一次交接中，接收方用原来收到的摘要锚定移交包，独立查验两份补件与原始映像的关系。
  const wrongSummary = cli(1, 'supplement-check', oldPackage.directory, bundle,
    packetV1, 'f'.repeat(64));
  assert.match(wrongSummary, /接收方持有的摘要不匹配/);

  const oldCheck = cli(0, 'supplement-check', oldPackage.directory, bundle,
    packetV1, shiftPacket.sha256);
  assert.equal(oldCheck.handover.sha256, shiftPacket.sha256);
  assert.equal(oldCheck.supplement.identity.verdict, 'old-build');
  assert.equal(oldCheck.supplement.identity.declared.buildId, scene.old.buildId);
  assert.equal(oldCheck.supplement.identity.running.buildId, scene.current.buildId);
  const oldPower = oldCheck.supplement.incidents.find((item) => item.sequence === 5);
  assert.ok(oldPower.addresses.length === 3);
  assert.ok(oldPower.addresses.every((entry) => entry.classification === 'rejected-build'));
  assert.deepEqual(oldCheck.supplement.upgradeableIncidents, []);

  const currentCheck = cli(0, 'supplement-check', currentPackage.directory, bundle,
    packetV1, shiftPacket.sha256);
  const ledger = currentCheck.supplement;
  assert.equal(ledger.identity.verdict, 'matched');
  const powerView = ledger.incidents.find((item) => item.sequence === 5);
  const powerBySequence = Object.fromEntries(powerView.addresses.map((entry) => [entry.sequence, entry]));
  assert.equal(powerBySequence[2].classification, 'formal-covered');
  assert.equal(powerBySequence[2].supplement.symbol, 'power_guard');
  assert.equal(powerBySequence[2].licenseId, 'LIC-PWR-RUN-32');
  assert.equal(powerBySequence[4].classification, 'formal-covered');
  assert.equal(powerBySequence[4].supplement.displacement, '0x8');
  assert.equal(powerBySequence[3].classification, 'unproven');
  assert.equal(powerBySequence[3].reason, 'symbol-not-covered');
  assert.equal(powerView.formalEvidence.length, 2);
  assert.equal(powerView.effectiveEvidenceCount, 2);
  assert.equal(powerView.qualification, 'eligible');
  assert.equal(powerView.changedQualification, true);

  const insulationView = ledger.incidents.find((item) => item.sequence === 9);
  assert.deepEqual(insulationView.addresses.map((entry) => entry.classification),
    ['locate-only', 'locate-only']);
  assert.ok(insulationView.addresses.every((entry) => entry.supplement?.symbol === 'insulation_guard'));
  assert.match(insulationView.addresses[0].reason, /license-channel-out-of-scope/);
  assert.equal(insulationView.qualification, 'hold');
  assert.deepEqual(ledger.upgradeableIncidents, [5]);

  // 材料陆续到齐时，没有移交包也能凭原采集独立查验补件。
  const standalone = cli(0, 'supplement-check', currentPackage.directory, bundle);
  assert.equal(standalone.supplement.identity.verdict, 'matched');
  assert.equal(standalone.handover, undefined);

  // 维修处持有的符号补件登记进案件库：旧包留痕但不改变资格，新包补领成功。
  const admitOld = cli(0, 'supplement-admit', store, caseId, oldPackage.directory, bundle);
  assert.equal(admitOld.admitted.identityVerdict, 'old-build');
  assert.equal(admitOld.case.supplements.length, 1);
  const inspectAfterOld = cli(0, 'inspect', store, caseId);
  assert.equal(inspectAfterOld.incidents[0].supplement.qualification, 'hold');

  const admitCurrent = cli(0, 'supplement-admit', store, caseId, currentPackage.directory, bundle);
  assert.equal(admitCurrent.repeated, false);
  assert.equal(admitCurrent.admitted.identityVerdict, 'matched');
  assert.equal(admitCurrent.case.supplements.length, 2);
  const readmitCurrent = cli(0, 'supplement-admit', store, caseId, currentPackage.directory, bundle);
  assert.equal(readmitCurrent.repeated, true);
  assert.equal(readmitCurrent.case.supplements.length, 2);

  const inspect = cli(0, 'inspect', store, caseId);
  const powerState = inspect.incidents.find((item) => item.sequence === 5);
  const insulationState = inspect.incidents.find((item) => item.sequence === 9);
  assert.equal(powerState.supplement.qualification, 'eligible');
  assert.deepEqual(powerState.supplement.addedSequences, [2, 4]);
  assert.equal(insulationState.supplement.qualification, 'hold');
  assert.deepEqual(insulationState.supplement.addedSequences, []);

  // 授权窗外的同名函数不能为另一次停机解围。
  const blockedAccept = cli(1, 'decide', store, caseId, '2',
    'review-insulation-accept', '9', 'review-chief', 'accept', '补件里查到同名绝缘函数');
  assert.match(blockedAccept, /只能暂缓/);
  assert.match(blockedAccept, /使用许可未覆盖/);

  // 补件只够复核功率这一项停机：复核人凭许可覆盖的两条正式证据接受。
  const acceptedPower = cli(0, 'decide', store, caseId, '2',
    'review-power-supplement', '5', 'review-chief', 'accept',
    'LIC-PWR-RUN-32 覆盖功率通道运行区间 12..40，两条函数证据与原始映像 build-id 一致');
  assert.equal(acceptedPower.revision, 3);
  assert.equal(acceptedPower.basis.kind, 'supplement');
  assert.deepEqual(acceptedPower.basis.evidenceSequences, [2, 4]);
  const retryAccept = cli(0, 'decide', store, caseId, '2',
    'review-power-supplement', '5', 'review-chief', 'accept',
    'LIC-PWR-RUN-32 覆盖功率通道运行区间 12..40，两条函数证据与原始映像 build-id 一致');
  assert.equal(retryAccept.revision, 3);

  // 绝缘停机继续沿用当时掌握的事实，写明暂缓解因后交接。
  const keepInsulation = cli(0, 'decide', store, caseId, '3',
    'shift-insulation-keep-hold', '9', 'review-chief', 'hold',
    '绝缘地址的同名函数在授权通道与区间之外，仅供定位，仍待正式证据');
  assert.equal(keepInsulation.revision, 4);

  const reviewPacket = cli(0, 'export', store, caseId, packetV2);
  assert.equal(reviewPacket.accepted, 1);
  assert.equal(reviewPacket.held, 1);
  assert.equal(reviewPacket.supplements, 2);
  const verifiedV2 = cli(0, 'verify', packetV2, reviewPacket.sha256);
  assert.deepEqual(verifiedV2, reviewPacket);

  const supplementAudit = cli(0, 'supplement-audit', packetV2, bundle,
    currentPackage.directory, reviewPacket.sha256);
  assert.equal(supplementAudit.accepted, 1);
  assert.equal(supplementAudit.held, 1);
  assert.equal(supplementAudit.supplement.recordMatchesHandover, true);
  assert.deepEqual(supplementAudit.supplement.upgradeableIncidents, [5]);

  // 长期使用：当班原始移交包与原采集仍可读取、复验、重放。
  const v1Verify = cli(0, 'verify', packetV1, shiftPacket.sha256);
  assert.equal(v1Verify.held, 2);
  const v1Audit = cli(0, 'audit', packetV1, bundle, shiftPacket.sha256);
  assert.equal(v1Audit.replayedEvents, scene.events.length);
  const v2Replay = cli(0, 'audit', packetV2, bundle, reviewPacket.sha256);
  assert.equal(v2Replay.accepted, 1);

  story.ledger = {
    power: powerView.addresses.map((entry) => ({
      sequence: entry.sequence, tick: entry.tick, address: entry.pc,
      classification: entry.classification, symbol: entry.supplement?.symbol ?? null,
      reason: entry.reason,
    })),
    insulation: insulationView.addresses.map((entry) => ({
      sequence: entry.sequence, tick: entry.tick, address: entry.pc,
      classification: entry.classification, symbol: entry.supplement?.symbol ?? null,
      reason: entry.reason,
    })),
    oldPackageVerdict: oldCheck.supplement.identity.verdict,
    upgradeableIncidents: ledger.upgradeableIncidents,
    shiftHandover: shiftPacket,
    reviewedHandover: reviewPacket,
    supplementAudit: {
      caseId: supplementAudit.caseId,
      sha256: supplementAudit.sha256,
      accepted: supplementAudit.accepted,
      held: supplementAudit.held,
      recordMatchesHandover: supplementAudit.supplement.recordMatchesHandover,
    },
  };
  console.log(JSON.stringify(story, null, 2));
} finally {
  await rm(work, { recursive: true, force: true });
}
