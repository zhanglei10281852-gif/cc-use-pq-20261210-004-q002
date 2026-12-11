import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildController, nativeEvents, writeBundle } from '../fixtures/bundle.js';
import {
  POWER_LICENSE,
  buildDebugScene,
  writeScenarioBundle,
  writeSupplementPackage,
} from '../fixtures/supplement.js';
import { analyzeBundle, analyzeBundleDetailed } from '../src/case/analysis.js';
import { auditHandover } from '../src/case/audit.js';
import { readSupplementPackage } from '../src/supplement/manifest.js';
import { assessSupplement } from '../src/supplement/assess.js';
import { buildSupplementRecord } from '../src/supplement/record.js';
import { CaseStore, verifyPacketFile } from '../src/case/store.js';
import { auditSupplementHandover } from '../src/case/supplement-audit.js';
import { documentHash } from '../src/case/hash.js';
import { main } from '../src/cli.js';

const caseId = 'station-supplement';
let root;
let scene;
let bundle;
let currentPackage;
let oldPackage;

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'charge-supplement-tests-'));
  scene = await buildDebugScene(join(root, 'native'));
  bundle = join(root, 'station-bundle');
  await writeScenarioBundle(bundle, scene, { caseId });
  currentPackage = await writeSupplementPackage(join(root, 'delivery-current'), {
    kind: 'current', scene,
  });
  oldPackage = await writeSupplementPackage(join(root, 'delivery-old'), {
    kind: 'old', scene,
  });
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

async function ledgerFor(packageDirectory) {
  const detailed = await analyzeBundleDetailed(bundle);
  const package_ = await readSupplementPackage(packageDirectory);
  return { detailed, ledger: assessSupplement(package_, detailed.analysis, detailed.observations) };
}

function judgment(id, incident, action, note = '值班窗口复核合格') {
  return { id, incident, operator: 'shift-chief', action, note };
}

async function runCli(args) {
  const output = [];
  const errors = [];
  const code = await main(args,
    { write: (value) => { output.push(value); return true; } },
    { write: (value) => { errors.push(value); return true; } });
  const stdout = output.join('');
  const stderr = errors.join('');
  let json = null;
  if (stdout.trim()) {
    try {
      json = JSON.parse(stdout);
    } catch {
      // Non-JSON output such as --help usage.
    }
  }
  return { code, stdout, stderr, json };
}

test('同一停机原件的地址台账区分正式覆盖、仅供定位与仍待证，旧构建全部拒绝', async () => {
  const { ledger } = await ledgerFor(currentPackage.directory);
  assert.equal(ledger.identity.verdict, 'matched');
  assert.deepEqual(ledger.counts, {
    'formal-covered': 2, 'locate-only': 2, unproven: 1, 'rejected-build': 0,
  });
  const power = ledger.incidents.find((view) => view.sequence === 5);
  assert.deepEqual(power.formalEvidence.map((point) => [point.sequence, point.symbol, point.displacement]),
    [[2, 'power_guard', '0x0'], [4, 'power_guard', '0x8']]);
  assert.equal(power.effectiveEvidenceCount, 2);
  assert.equal(power.qualification, 'eligible');
  assert.equal(power.changedQualification, true);
  assert.equal(power.unproven[0].sequence, 3);
  assert.equal(power.unproven[0].reason, 'symbol-not-covered');
  assert.equal(power.addresses[1].classification, 'unproven');

  const insulation = ledger.incidents.find((view) => view.sequence === 9);
  assert.equal(insulation.locateOnly.length, 2);
  assert.ok(insulation.locateOnly.every((entry) =>
    entry.classification === 'locate-only' && entry.formal === false
    && entry.supplement?.symbol === 'insulation_guard'));
  assert.match(insulation.addresses[0].reason, /license-channel-out-of-scope/);
  assert.equal(insulation.qualification, 'hold');
  assert.deepEqual(ledger.upgradeableIncidents, [5]);

  const old = await ledgerFor(oldPackage.directory);
  assert.equal(old.ledger.identity.verdict, 'old-build');
  assert.equal(old.ledger.identity.declared.buildId, scene.old.buildId);
  assert.equal(old.ledger.identity.running.buildId, scene.current.buildId);
  assert.deepEqual(old.ledger.counts, {
    'formal-covered': 0, 'locate-only': 0, unproven: 0, 'rejected-build': 5,
  });
  assert.deepEqual(old.ledger.upgradeableIncidents, []);
});

test('使用许可的通道与运行区间决定正式资格，窗外同名函数只能定位', async () => {
  const channelOnly = await writeSupplementPackage(join(root, 'lic-channel'), {
    kind: 'current', scene, supplementId: 'lic-channel-only',
    license: { ...POWER_LICENSE, licenseId: 'LIC-CH',
      formal: { channels: ['power'], fromTick: '12', toTick: '62' } },
  });
  const channelLedger = (await ledgerFor(channelOnly.directory)).ledger;
  assert.deepEqual(channelLedger.upgradeableIncidents, [5]);
  const blockedInsulation = channelLedger.incidents.find((v) => v.sequence === 9);
  assert.equal(blockedInsulation.qualification, 'hold');
  assert.match(blockedInsulation.addresses[0].reason, /license-channel-out-of-scope/);

  const bothInWindow = await writeSupplementPackage(join(root, 'lic-both'), {
    kind: 'current', scene, supplementId: 'lic-both-window',
    license: { ...POWER_LICENSE, licenseId: 'LIC-BOTH',
      formal: { channels: ['power', 'insulation'], fromTick: '12', toTick: '62' } },
  });
  const bothLedger = (await ledgerFor(bothInWindow.directory)).ledger;
  assert.deepEqual(bothLedger.upgradeableIncidents.sort(), [5, 9]);
  const insulation = bothLedger.incidents.find((v) => v.sequence === 9);
  assert.equal(insulation.qualification, 'eligible');
  assert.equal(insulation.formalEvidence.length, 2);

  const intervalOnly = await writeSupplementPackage(join(root, 'lic-interval'), {
    kind: 'current', scene, supplementId: 'lic-interval-only',
    license: { ...POWER_LICENSE, licenseId: 'LIC-INTERVAL',
      formal: { channels: ['power', 'insulation'], fromTick: '12', toTick: '40' } },
  });
  const intervalLedger = (await ledgerFor(intervalOnly.directory)).ledger;
  const outOfInterval = intervalLedger.incidents.find((v) => v.sequence === 9);
  assert.match(outOfInterval.addresses[0].reason, /license-interval-out-of-scope/);
  assert.deepEqual(intervalLedger.upgradeableIncidents, [5]);

  const diagnosticOnly = await writeSupplementPackage(join(root, 'lic-diag'), {
    kind: 'current', scene, supplementId: 'lic-diagnostic-only',
    license: { licenseId: 'LIC-DIAG', grantor: 'factory-symbol-office', diagnostic: true, formal: null },
  });
  const diagLedger = (await ledgerFor(diagnosticOnly.directory)).ledger;
  assert.equal(diagLedger.counts['formal-covered'], 0);
  assert.equal(diagLedger.counts['locate-only'], 4);
  assert.deepEqual(diagLedger.upgradeableIncidents, []);
});

test('案件库登记旧包与部分补件后，只有许可覆盖的停机可改判，重试、封包与补件复验贯通', async () => {
  const base = await mkdtemp(join(root, 'flow-'));
  const storeRoot = join(base, 'cases');
  const store = new CaseStore(storeRoot);
  const detailed = await analyzeBundleDetailed(bundle);
  await store.register(detailed.analysis);

  const currentPackageLoaded = await readSupplementPackage(currentPackage.directory);
  const currentRecord = buildSupplementRecord(
    currentPackageLoaded,
    assessSupplement(currentPackageLoaded, detailed.analysis, detailed.observations),
    detailed.analysis);
  const oldDetailed = await analyzeBundleDetailed(bundle);
  const oldPackageLoaded = await readSupplementPackage(oldPackage.directory);
  const oldRecord = buildSupplementRecord(
    oldPackageLoaded,
    assessSupplement(oldPackageLoaded, oldDetailed.analysis, oldDetailed.observations),
    oldDetailed.analysis);

  await store.decide(caseId, 0, judgment('shift-power-hold', 5, 'hold', '当班凭地址暂缓功率'));
  await store.decide(caseId, 1, judgment('shift-ins-hold', 9, 'hold', '绝缘缺少函数证据'));

  const oldAdmitted = await store.registerSupplement(caseId, oldRecord);
  assert.equal(oldAdmitted.admitted.identityVerdict, 'old-build');
  await assert.rejects(
    store.decide(caseId, 2, judgment('try-power-with-old', 5, 'accept', '旧包同名函数')),
    /只能暂缓/);

  const admitted = await store.registerSupplement(caseId, currentRecord);
  assert.equal(admitted.repeated, false);
  assert.equal(admitted.admitted.identityVerdict, 'matched');
  const repeated = await store.registerSupplement(caseId, currentRecord);
  assert.equal(repeated.repeated, true);
  assert.equal(repeated.case.supplements.length, 2);

  await assert.rejects(
    store.decide(caseId, 2, judgment('try-ins-license', 9, 'accept', '窗外查到同名绝缘函数')),
    /使用许可未覆盖/);

  const accepted = await store.decide(caseId, 2,
    judgment('review-power-accept', 5, 'accept', '许可覆盖功率通道与运行区间'));
  assert.equal(accepted.revision, 3);
  assert.equal(accepted.basis.kind, 'supplement');
  assert.deepEqual(accepted.basis.evidenceSequences, [2, 4]);
  assert.equal(accepted.basis.supplementIds.length, 1);

  const retry = await store.decide(caseId, 2,
    judgment('review-power-accept', 5, 'accept', '许可覆盖功率通道与运行区间'));
  assert.equal(retry.revision, 3);

  await store.decide(caseId, 3, judgment('keep-ins-hold', 9, 'hold', '窗外函数仅供定位，仍待证'));

  const packetPath = join(base, 'handover.json');
  const receipt = await store.export(caseId, packetPath);
  assert.deepEqual(receipt, {
    caseId, sha256: receipt.sha256, revision: 4, accepted: 1, held: 1, supplements: 2,
  });
  assert.deepEqual(await verifyPacketFile(packetPath, receipt.sha256), receipt);

  const audited = await auditSupplementHandover(
    packetPath, bundle, currentPackage.directory, receipt.sha256);
  assert.equal(audited.accepted, 1);
  assert.equal(audited.held, 1);
  assert.equal(audited.supplement.recordMatchesHandover, true);
  assert.deepEqual(audited.supplement.upgradeableIncidents, [5]);

  const restarted = new CaseStore(storeRoot);
  const state = await restarted.inspect(caseId);
  assert.equal(state.revision, 4);
  assert.deepEqual(state.supplements.map((item) => item.identityVerdict), ['old-build', 'matched']);
  assert.equal(state.incidents[0].decision.action, 'accept');
  assert.equal(state.incidents[0].decision.basis.kind, 'supplement');
  assert.equal(state.incidents[1].decision.action, 'hold');

  // 决策之后又有补件陆续到齐时，既有复核链仍按其引用的台账片段复验。
  const latePackage = await writeSupplementPackage(join(root, 'late-diag'), {
    kind: 'current', scene, supplementId: 'late-diagnostic-only',
    license: {
      licenseId: 'LIC-LATE-DIAG', grantor: 'factory-symbol-office',
      diagnostic: true, formal: null,
    },
  });
  const lateDetailed = await analyzeBundleDetailed(bundle);
  const lateLoaded = await readSupplementPackage(latePackage.directory);
  const lateRecord = buildSupplementRecord(
    lateLoaded,
    assessSupplement(lateLoaded, lateDetailed.analysis, lateDetailed.observations),
    lateDetailed.analysis);
  const lateAdmitted = await store.registerSupplement(caseId, lateRecord);
  assert.equal(lateAdmitted.case.supplements.length, 3);
  const afterLate = await new CaseStore(storeRoot).inspect(caseId);
  assert.equal(afterLate.revision, 4);
  assert.equal(afterLate.incidents[0].decision.action, 'accept');
  const latePacketPath = join(base, 'handover-late.json');
  const lateReceipt = await store.export(caseId, latePacketPath);
  assert.equal(lateReceipt.supplements, 3);
  assert.deepEqual(await verifyPacketFile(latePacketPath, lateReceipt.sha256), lateReceipt);
});

test('补件符号摘要、build-id 或声明版本不符时拒绝读取', async () => {
  const tampered = await writeSupplementPackage(join(root, 'tamper-hash'), {
    kind: 'current', scene, supplementId: 'tamper-hash',
  });
  const symbolPath = join(tampered.directory, 'power-symbols.elf');
  const bytes = await readFile(symbolPath);
  await writeFile(symbolPath, bytes.subarray(0, bytes.length - 4));
  await assert.rejects(readSupplementPackage(tampered.directory), /SHA-256 与声明不符/);

  const wrongBuild = await writeSupplementPackage(join(root, 'tamper-build'), {
    kind: 'current', scene, supplementId: 'tamper-build',
  });
  const manifest = JSON.parse(await readFile(join(wrongBuild.directory, 'supplement.json'), 'utf8'));
  manifest.target.buildId = 'a'.repeat(40);
  await writeFile(join(wrongBuild.directory, 'supplement.json'), JSON.stringify(manifest));
  await assert.rejects(readSupplementPackage(wrongBuild.directory), /build-id 与目标映像声明不符/);

  const badSchemaPackage = await writeSupplementPackage(join(root, 'tamper-schema'), {
    kind: 'current', scene, supplementId: 'tamper-schema',
  });
  const badSchemaManifest = JSON.parse(
    await readFile(join(badSchemaPackage.directory, 'supplement.json'), 'utf8'));
  badSchemaManifest.schema = 2;
  await writeFile(join(badSchemaPackage.directory, 'supplement.json'),
    JSON.stringify(badSchemaManifest));
  await assert.rejects(readSupplementPackage(badSchemaPackage.directory),
    /不支持的补件声明版本/);
});

test('CLI 可在同一交接中完成查验、登记、改判、封包与补件复验', async () => {
  const base = await mkdtemp(join(root, 'cli-flow-'));
  const storeRoot = join(base, 'cases');
  const packetV1 = join(base, 'shift.json');
  const packetV2 = join(base, 'review.json');

  let result = await runCli(['ingest', storeRoot, bundle]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.json.incidents.length, 2);

  result = await runCli(['decide', storeRoot, caseId, '0', 'c1', '5', 'shift-chief', 'hold', '当班暂缓功率']);
  assert.equal(result.code, 0, result.stderr);
  result = await runCli(['decide', storeRoot, caseId, '1', 'c2', '9', 'shift-chief', 'hold', '绝缘暂缓']);
  assert.equal(result.code, 0, result.stderr);
  result = await runCli(['export', storeRoot, caseId, packetV1]);
  assert.equal(result.code, 0, result.stderr);
  const shiftReceipt = result.json;

  result = await runCli(['supplement-check', oldPackage.directory, bundle, packetV1, shiftReceipt.sha256]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.json.supplement.identity.verdict, 'old-build');
  assert.equal(result.json.handover.sha256, shiftReceipt.sha256);

  result = await runCli(['supplement-check', currentPackage.directory, bundle, packetV1, shiftReceipt.sha256]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.json.supplement.upgradeableIncidents, [5]);

  result = await runCli(['supplement-check', currentPackage.directory, bundle, packetV1, 'd'.repeat(64)]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /接收方持有的摘要不匹配/);

  result = await runCli(['supplement-admit', storeRoot, caseId, currentPackage.directory, bundle]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.json.admitted.identityVerdict, 'matched');

  result = await runCli(['supplement', 'list', storeRoot, caseId]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.json.supplements.length, 1);
  result = await runCli(['supplement', 'check', currentPackage.directory, bundle]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.json.supplement.identity.verdict, 'matched');
  result = await runCli(['supplement', 'frobnicate', 'a', 'b', 'c']);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /未知补领子命令/);

  result = await runCli(['decide', storeRoot, caseId, '2', 'c3', '9', 'review-chief', 'accept', '窗外同名函数']);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /只能暂缓/);
  assert.match(result.stderr, /使用许可未覆盖/);

  result = await runCli(['decide', storeRoot, caseId, '2', 'c4', '5', 'review-chief', 'accept', '许可覆盖功率区间']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.json.revision, 3);
  assert.deepEqual(result.json.basis.evidenceSequences, [2, 4]);

  result = await runCli(['decide', storeRoot, caseId, '3', 'c5', '9', 'review-chief', 'hold', '绝缘仍待证']);
  assert.equal(result.code, 0, result.stderr);

  result = await runCli(['export', storeRoot, caseId, packetV2]);
  assert.equal(result.code, 0, result.stderr);
  const reviewReceipt = result.json;
  assert.equal(reviewReceipt.accepted, 1);
  assert.equal(reviewReceipt.supplements, 1);

  result = await runCli(['verify', packetV2, reviewReceipt.sha256]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.json, reviewReceipt);

  result = await runCli(['supplement-audit', packetV2, bundle, currentPackage.directory, reviewReceipt.sha256]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.json.supplement.recordMatchesHandover, true);

  result = await runCli(['--help']);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /supplement-check/);
  assert.match(result.stdout, /supplement-audit/);

  result = await runCli(['supplement-check', currentPackage.directory]);
  assert.equal(result.code, 2);
});

test('没有补件字段的原移交文件仍可离线 verify 与 audit', async () => {
  const standard = await buildController(join(root, 'standard-controller'));
  const standardBundle = join(root, 'standard-bundle');
  const events = nativeEvents(standard.executable);
  await writeBundle(standardBundle, standard, events, { caseId: 'legacy-packet' });

  const base = await mkdtemp(join(root, 'legacy-'));
  const store = new CaseStore(join(base, 'cases'));
  await store.register(await analyzeBundle(standardBundle));
  await store.decide('legacy-packet', 0, judgment('legacy-thermal', 4, 'accept', '热保护证据完整'));
  await store.decide('legacy-packet', 1, judgment('legacy-power', 7, 'hold', '功率缺少函数样本'));
  const packetPath = join(base, 'legacy.json');
  const receipt = await store.export('legacy-packet', packetPath);

  const parsed = JSON.parse(await readFile(packetPath, 'utf8'));
  delete parsed.body.supplements;
  for (const entry of parsed.body.reviews) {
    delete entry.basis;
  }
  parsed.sha256 = documentHash(parsed.body);
  const legacyPath = join(base, 'legacy-no-supplement.json');
  await writeFile(legacyPath, JSON.stringify(parsed));

  const verified = await verifyPacketFile(legacyPath, parsed.sha256);
  assert.equal(verified.supplements, 0);
  assert.equal(verified.accepted, 1);
  assert.equal(verified.held, 1);
  const audited = await auditHandover(legacyPath, standardBundle, parsed.sha256);
  assert.equal(audited.accepted, 1);
  assert.equal(audited.replayedEvents, events.length);
  assert.deepEqual(await verifyPacketFile(packetPath, receipt.sha256), receipt);
});
