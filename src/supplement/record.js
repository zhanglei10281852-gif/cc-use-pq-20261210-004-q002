import { fields, identifier } from '../case/input.js';
import { documentHash } from '../case/hash.js';
import { parseSupplementManifest } from './manifest.js';
import { CLASSIFICATION, VERDICT } from './assess.js';

const HASH = /^[a-f0-9]{64}$/;
const RECORD_KEYS = ['schema', 'supplementId', 'package', 'vendor', 'manifestHash',
  'manifest', 'files', 'analysisHash', 'assessment'];
const ASSESSMENT_KEYS = ['schema', 'supplementId', 'package', 'vendor', 'manifestHash',
  'identity', 'license', 'symbols', 'incidents', 'outsideAddresses', 'counts',
  'upgradeableIncidents'];
const VIEW_KEYS = ['sequence', 'channel', 'code', 'tick', 'windowStart', 'recoveryDeadline',
  'outcome', 'originalReadiness', 'originalReasons', 'requiredSamples', 'addresses',
  'formalEvidence', 'locateOnly', 'unproven', 'effectiveEvidenceCount', 'missingSamples',
  'structuralBlockers', 'qualification', 'changedQualification'];
const ENTRY_KEYS = ['sequence', 'tick', 'channel', 'channelName', 'supplementId', 'pc',
  'originalStatus', 'classification', 'formal', 'reason', 'supplement', 'licenseId'];

function assert(condition, context) {
  if (!condition) {
    throw new Error(`补件记录约束失败：${context}`);
  }
}

// Persisted/admitted record. The symbol ELF bytes stay in the vendor package;
// the record keeps their hashes and the full adjudicated ledger so the review
// chain and handover packet can be re-checked offline.
export function buildSupplementRecord(package_, assessment, analysis) {
  return {
    schema: 1,
    supplementId: package_.manifest.supplementId,
    package: package_.manifest.package,
    vendor: package_.manifest.vendor,
    manifestHash: package_.manifestHash,
    manifest: package_.manifest,
    files: package_.symbols.map((symbol) => ({
      file: symbol.file,
      sha256: symbol.sha256,
      bytes: symbol.bytes,
      buildId: symbol.buildId,
      type: symbol.type,
      functionCount: symbol.functionCount,
    })),
    analysisHash: documentHash(analysis),
    assessment,
  };
}

function validateAddressEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error('补件地址台账必须为对象');
  }
  for (const key of ENTRY_KEYS) {
    // Identity/address enrichment keys are optional; the core classification
    // keys are mandatory.
    if (['sequence', 'tick', 'channel', 'channelName', 'supplementId', 'pc',
      'originalStatus', 'classification', 'formal', 'reason'].includes(key)
      && !Object.hasOwn(entry, key)) {
      throw new Error(`补件地址台账缺少字段 ${key}`);
    }
  }
  assert([...Object.values(CLASSIFICATION)].includes(entry.classification), '地址分类取值无效');
  assert(typeof entry.formal === 'boolean', '正式认定标记无效');
  if (entry.classification === CLASSIFICATION.FORMAL) {
    assert(entry.formal === true && entry.supplement && entry.licenseId, '正式证据必须带函数与许可');
  }
}

export function validateSupplementRecord(record) {
  fields(record, RECORD_KEYS, '已登记补件');
  assert(record.schema === 1, '补件记录版本');
  identifier(record.supplementId, '补件标识');
  identifier(record.package, '补件包名');
  identifier(record.vendor, '维修商标识');
  assert(HASH.test(record.manifestHash) && HASH.test(record.analysisHash), '补件摘要身份');
  parseSupplementManifest(record.manifest);
  assert(record.manifest.supplementId === record.supplementId
    && record.manifest.package === record.package
    && record.manifest.vendor === record.vendor, '补件记录与声明身份不一致');
  assert(Array.isArray(record.files) && record.files.length >= 1, '补件符号文件清单');
  for (const file of record.files) {
    fields(file, ['file', 'sha256', 'bytes', 'buildId', 'type', 'functionCount'], '补件符号文件记录');
    assert(HASH.test(file.sha256) && Number.isSafeInteger(file.bytes) && file.bytes > 0, '符号文件身份');
  }

  const assessment = record.assessment;
  fields(assessment, ASSESSMENT_KEYS, '补件评估台账');
  assert(assessment.schema === 1
    && assessment.supplementId === record.supplementId
    && assessment.manifestHash === record.manifestHash, '评估台账身份');
  fields(assessment.identity, ['verdict', 'matched', 'declared', 'running'], '补件映像身份判定');
  assert([VERDICT.MATCHED, VERDICT.OLD_BUILD].includes(assessment.identity.verdict)
    && assessment.identity.matched === (assessment.identity.verdict === VERDICT.MATCHED),
  '补件映像身份判定');
  fields(assessment.license, ['licenseId', 'grantor', 'diagnostic', 'formal'], '补件许可台账');
  assert(Array.isArray(assessment.incidents), '补件停机台账');
  for (const view of assessment.incidents) {
    fields(view, VIEW_KEYS, '补件停机评估');
    assert(['eligible', 'hold'].includes(view.qualification), '补件复核资格取值');
    assert(Array.isArray(view.addresses) && Array.isArray(view.formalEvidence), '补件地址证据');
    for (const entry of view.addresses) {
      validateAddressEntry(entry);
    }
    for (const point of view.formalEvidence) {
      assert(point.status === 'resolved' && typeof point.symbol === 'string'
        && point.source === 'supplement' && point.supplementId === record.supplementId,
      '补件正式取证点身份');
    }
  }
  assert(Array.isArray(assessment.upgradeableIncidents), '可改变资格的停机清单');
  return record;
}
