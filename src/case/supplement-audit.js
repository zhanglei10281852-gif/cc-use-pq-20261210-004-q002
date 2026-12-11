import { analyzeBundleDetailed } from './analysis.js';
import { auditHandover, readPacket } from './audit.js';
import { CaseStore } from './store.js';
import { documentHash } from './hash.js';
import { readSupplementPackage } from '../supplement/manifest.js';
import { assessSupplement } from '../supplement/assess.js';
import { buildSupplementRecord } from '../supplement/record.js';

// Replay the original collection and adjudicate one supplement package. When a
// handover packet plus the receiver-held expected summary are supplied, the
// original handover is verified first: that summary anchors the image identity
// against which the supplement relationship is independently checked. The same
// entry point therefore re-verifies an old-build package against the original
// received summary.
export async function checkSupplement(supplementPath, bundlePath, packetPath, expectedHash) {
  const handover = packetPath
    ? await auditHandover(packetPath, bundlePath, expectedHash)
    : null;
  const detailed = await analyzeBundleDetailed(bundlePath);
  const package_ = await readSupplementPackage(supplementPath);
  const supplement = assessSupplement(package_, detailed.analysis, detailed.observations);
  return {
    caseId: detailed.analysis.caseId,
    manifestSha256: detailed.analysis.manifestHash,
    captureSha256: detailed.analysis.coverage.sha256,
    ...(handover ? { handover } : {}),
    supplement,
  };
}

// Build the admitted record from the original collection and register it in the
// case store. The original analysis.json is never rewritten.
export async function admitSupplement(root, caseId, supplementPath, bundlePath) {
  const detailed = await analyzeBundleDetailed(bundlePath);
  const package_ = await readSupplementPackage(supplementPath);
  const assessment = assessSupplement(package_, detailed.analysis, detailed.observations);
  const record = buildSupplementRecord(package_, assessment, detailed.analysis);
  return new CaseStore(root).registerSupplement(caseId, record);
}

// Verify a sealed handover that carries admitted supplements, then re-run the
// supplement adjudication from the vendor files and the original capture and
// prove the sealed ledger and review basis match.
export async function auditSupplementHandover(packetPath, bundlePath, supplementPath, expectedHash) {
  const receipt = await auditHandover(packetPath, bundlePath, expectedHash);
  const packet = await readPacket(packetPath);
  const detailed = await analyzeBundleDetailed(bundlePath);
  const package_ = await readSupplementPackage(supplementPath);
  const assessment = assessSupplement(package_, detailed.analysis, detailed.observations);

  const records = packet.body.supplements ?? [];
  const record = records.find((item) =>
    item.supplementId === assessment.supplementId
    && item.manifestHash === assessment.manifestHash);
  if (!record) {
    throw new Error('移交包中没有与该补件声明一致的登记记录');
  }
  if (documentHash(record.assessment) !== documentHash(assessment)) {
    throw new Error('补件评估台账与移交包登记内容不符');
  }
  if (record.analysisHash !== documentHash(detailed.analysis)) {
    throw new Error('补件绑定的案件分析与原始采集重放不符');
  }
  const assessmentHashes = new Set(records.map((item) => documentHash(item.assessment)));
  for (const entry of packet.body.reviews) {
    const basis = entry.basis ?? null;
    if (basis?.manifestHashes?.includes(assessment.manifestHash)) {
      for (const hash of basis.assessmentHashes ?? []) {
        if (!assessmentHashes.has(hash)) {
          throw new Error('复核依据引用的补件台账不在移交包内');
        }
      }
    }
  }

  return {
    ...receipt,
    supplement: { ...assessment, recordMatchesHandover: true },
  };
}
