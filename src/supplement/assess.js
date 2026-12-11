import { channels } from '../wire/frame.js';
import { documentHash } from '../case/hash.js';

export const CLASSIFICATION = Object.freeze({
  FORMAL: 'formal-covered',
  LOCATE_ONLY: 'locate-only',
  UNPROVEN: 'unproven',
  REJECTED_BUILD: 'rejected-build',
});

export const VERDICT = Object.freeze({
  MATCHED: 'matched',
  OLD_BUILD: 'old-build',
});

function hexAddress(value) {
  return '0x' + value.toString(16);
}

// Bind a supplement's declared target identity to the image inventory recorded
// by the original collection. The original summary/handover chain is the anchor
// supplied by the receiver; here we only compare identities.
export function matchTarget(target, images) {
  const exact = images.find((image) =>
    image.buildId === target.buildId && image.sha256 === target.sha256);
  if (exact) {
    return { verdict: VERDICT.MATCHED, image: exact };
  }
  const slotImage = images.find((image) => image.slot === target.slot);
  const sameBuild = images.find((image) => image.buildId === target.buildId);
  return { verdict: VERDICT.OLD_BUILD, image: slotImage ?? sameBuild ?? images[0] ?? null };
}

function assessObservation(observation, supplementId, identity, licence, packageSymbols) {
  const entry = {
    sequence: observation.sequence,
    tick: observation.tick,
    channel: observation.channel,
    channelName: channels[observation.channel] ?? null,
    supplementId,
    pc: observation.pc,
    originalStatus: observation.status,
  };
  for (const key of ['mapSequence', 'slot', 'fileOffset', 'image', 'buildId', 'imageHash', 'imageAddress']) {
    if (observation[key] !== undefined) {
      entry[key] = observation[key];
    }
  }

  if (identity.verdict !== VERDICT.MATCHED) {
    // A package for another build can never attribute this run's addresses,
    // even if it happens to carry a function with the same name.
    return { ...entry, classification: CLASSIFICATION.REJECTED_BUILD, formal: false,
      reason: 'target-build-mismatch', supplement: null, licenseId: null };
  }
  if (!observation.imageAddress) {
    // The original replay could not translate the runtime address (mapping
    // unproven, unknown image, or non-executable offset); the shift's facts
    // stand and no supplement can repair the mapping proof.
    return { ...entry, classification: CLASSIFICATION.UNPROVEN, formal: false,
      reason: `original-${observation.status}`, supplement: null, licenseId: null };
  }

  const address = BigInt(observation.imageAddress);
  let hit = null;
  for (const symbolFile of packageSymbols) {
    const found = symbolFile.elf.lookupAddress(address);
    if (found.status === 'resolved') {
      hit = {
        file: symbolFile.file,
        symbol: found.symbol,
        address: hexAddress(found.address),
        displacement: hexAddress(found.displacement),
      };
      break;
    }
  }
  if (!hit) {
    return { ...entry, classification: CLASSIFICATION.UNPROVEN, formal: false,
      reason: 'symbol-not-covered', supplement: null, licenseId: licence.licenseId };
  }

  const scope = licence.formal;
  const channelAuthorized = scope ? scope.channels.includes(entry.channelName) : false;
  const tick = BigInt(observation.tick);
  const intervalAuthorized = scope
    ? tick >= BigInt(scope.fromTick) && tick <= BigInt(scope.toTick)
    : false;

  if (channelAuthorized && intervalAuthorized) {
    return { ...entry, classification: CLASSIFICATION.FORMAL, formal: true, reason: null,
      licenseId: licence.licenseId, supplement: hit };
  }
  const reason = !scope
    ? 'no-formal-grant'
    : !channelAuthorized
      ? 'license-channel-out-of-scope'
      : 'license-interval-out-of-scope';
  // Identified functions remain available to the maintenance crew for locating
  // and diagnosis, but never change formal review qualification.
  return { ...entry, classification: CLASSIFICATION.LOCATE_ONLY, formal: false, reason,
    licenseId: licence.licenseId, supplement: hit };
}

function buildIncidentView(incident, entries, minSamples) {
  const lower = BigInt(incident.windowStart);
  const upper = BigInt(incident.tick);
  const addresses = entries.filter((entry) =>
    entry.channelName === incident.channel
    && entry.sequence < incident.sequence
    && BigInt(entry.tick) >= lower
    && BigInt(entry.tick) <= upper);

  const originalSequences = new Set(incident.evidence.map((point) => point.sequence));
  const formalEvidence = addresses
    .filter((entry) => entry.classification === CLASSIFICATION.FORMAL
      && !originalSequences.has(entry.sequence))
    .map((entry) => ({
      sequence: entry.sequence,
      tick: entry.tick,
      channel: entry.channel,
      pc: entry.pc,
      mapSequence: entry.mapSequence,
      slot: entry.slot,
      fileOffset: entry.fileOffset,
      status: 'resolved',
      image: entry.image,
      buildId: entry.buildId,
      imageHash: entry.imageHash,
      symbol: entry.supplement.symbol,
      imageAddress: entry.imageAddress,
      displacement: entry.supplement.displacement,
      source: 'supplement',
      supplementId: entry.supplementId,
      licenseId: entry.licenseId,
    }));

  const structuralBlockers = incident.reasons.filter((reason) => reason !== 'insufficient-attribution');
  const effectiveEvidenceCount = incident.evidence.length + formalEvidence.length;
  let qualification = 'hold';
  let changedQualification = false;
  let missingSamples = 0;
  if (structuralBlockers.length === 0 && effectiveEvidenceCount >= minSamples) {
    qualification = 'eligible';
    changedQualification = incident.readiness !== 'eligible';
  } else if (structuralBlockers.length === 0) {
    missingSamples = minSamples - effectiveEvidenceCount;
  }

  return {
    sequence: incident.sequence,
    channel: incident.channel,
    code: incident.code,
    tick: incident.tick,
    windowStart: incident.windowStart,
    recoveryDeadline: incident.recoveryDeadline,
    outcome: incident.outcome,
    originalReadiness: incident.readiness,
    originalReasons: [...incident.reasons],
    requiredSamples: minSamples,
    addresses,
    formalEvidence,
    locateOnly: addresses.filter((entry) => entry.classification === CLASSIFICATION.LOCATE_ONLY),
    unproven: addresses.filter((entry) =>
      entry.classification === CLASSIFICATION.UNPROVEN
      || entry.classification === CLASSIFICATION.REJECTED_BUILD),
    effectiveEvidenceCount,
    missingSamples,
    structuralBlockers,
    qualification,
    changedQualification,
  };
}

// Adjudicate one vendor supplement against one replayed original collection.
// The result is the single ledger explaining, for every relevant runtime
// address, whether it is locating-only, qualification-changing, or still
// unproven.
export function assessSupplement(package_, analysis, observations) {
  const { manifest, manifestHash, symbols } = package_;
  const identity = matchTarget(manifest.target, analysis.images);
  const entries = observations.map((observation) =>
    assessObservation(observation, manifest.supplementId, identity, manifest.license, symbols));
  const incidentViews = analysis.incidents.map((incident) =>
    buildIncidentView(incident, entries, analysis.policy.minSamples));

  const groupedSequences = new Set(incidentViews.flatMap((view) => view.addresses.map((a) => a.sequence)));
  const outsideAddresses = entries
    .filter((entry) => !groupedSequences.has(entry.sequence))
    .map((entry) => ({
      sequence: entry.sequence, tick: entry.tick, channelName: entry.channelName,
      pc: entry.pc, classification: entry.classification, formal: entry.formal,
      reason: entry.reason, supplement: entry.supplement,
    }));

  const counts = {
    [CLASSIFICATION.FORMAL]: 0,
    [CLASSIFICATION.LOCATE_ONLY]: 0,
    [CLASSIFICATION.UNPROVEN]: 0,
    [CLASSIFICATION.REJECTED_BUILD]: 0,
  };
  for (const entry of entries) {
    counts[entry.classification] = (counts[entry.classification] ?? 0) + 1;
  }

  return {
    schema: 1,
    supplementId: manifest.supplementId,
    package: manifest.package,
    vendor: manifest.vendor,
    manifestHash,
    identity: {
      verdict: identity.verdict,
      matched: identity.verdict === VERDICT.MATCHED,
      declared: { ...manifest.target },
      running: identity.image ? {
        slot: identity.image.slot,
        name: identity.image.name,
        buildId: identity.image.buildId,
        sha256: identity.image.sha256,
      } : null,
    },
    license: {
      licenseId: manifest.license.licenseId,
      grantor: manifest.license.grantor,
      diagnostic: manifest.license.diagnostic,
      formal: manifest.license.formal ? {
        channels: [...manifest.license.formal.channels],
        fromTick: manifest.license.formal.fromTick,
        toTick: manifest.license.formal.toTick,
      } : null,
    },
    symbols: symbols.map((symbol) => ({
      file: symbol.file,
      sha256: symbol.sha256,
      buildId: symbol.buildId,
      type: symbol.type,
      functionCount: symbol.functionCount,
    })),
    incidents: incidentViews,
    outsideAddresses,
    counts,
    upgradeableIncidents: incidentViews
      .filter((view) => view.qualification === 'eligible' && view.changedQualification)
      .map((view) => view.sequence),
  };
}

// Merge all admitted supplements for one incident into the effective evidence
// view used by the review state machine. Only identity-matched records with
// licence-covered formal points contribute; gap/outcome blockers can never be
// cured by symbols. The basis cites only records that actually supplied new
// evidence, so later-arriving supplements cannot invalidate earlier entries.
export function effectiveViewForIncident(incident, records, minSamples) {
  const addedPoints = [];
  const seenSequences = new Set(incident.evidence.map((point) => point.sequence));
  const contributing = [];

  for (const record of records ?? []) {
    const assessment = record?.assessment;
    if (!assessment || assessment.schema !== 1 || assessment.identity?.verdict !== VERDICT.MATCHED) {
      continue;
    }
    const view = assessment.incidents?.find((item) => item.sequence === incident.sequence);
    if (!view) {
      continue;
    }
    const before = addedPoints.length;
    for (const point of view.formalEvidence ?? []) {
      if (seenSequences.has(point.sequence)) {
        continue;
      }
      seenSequences.add(point.sequence);
      addedPoints.push(point);
    }
    if (addedPoints.length > before) {
      contributing.push(record);
    }
  }
  addedPoints.sort((left, right) => left.sequence - right.sequence);

  const blockers = incident.reasons.filter((reason) => reason !== 'insufficient-attribution');
  const effectiveEvidenceCount = incident.evidence.length + addedPoints.length;
  const eligible = blockers.length === 0 && effectiveEvidenceCount >= minSamples;
  const basis = addedPoints.length > 0 ? {
    kind: 'supplement',
    supplementIds: [...new Set(contributing.map((record) => record.supplementId))].sort(),
    manifestHashes: [...new Set(contributing.map((record) => record.manifestHash))].sort(),
    assessmentHashes: [...new Set(contributing.map((record) => documentHash(record.assessment)))].sort(),
    evidenceSequences: addedPoints.map((point) => point.sequence),
  } : null;
  return { eligible, addedPoints, effectiveEvidenceCount, blockers, basis };
}

// Re-validate a sealed review entry's stored basis against exactly the
// supplement records it cites. Used when replaying a chain after more
// supplements have been admitted or when verifying a handover packet.
export function reconstructBasis(incident, storedBasis, records, minSamples) {
  if (storedBasis === null || storedBasis === undefined) {
    return null;
  }
  if (typeof storedBasis !== 'object' || Array.isArray(storedBasis)
      || storedBasis.kind !== 'supplement' || !Array.isArray(storedBasis.assessmentHashes)) {
    throw new Error('案件复核日志的补件依据格式无效');
  }
  const cited = new Set(storedBasis.assessmentHashes);
  const subset = (records ?? []).filter((record) => cited.has(documentHash(record.assessment)));
  if (subset.length !== cited.size) {
    throw new Error('复核依据引用的补件台账缺失或摘要不符');
  }
  const view = effectiveViewForIncident(incident, subset, minSamples);
  if (!view.eligible || !view.basis) {
    throw new Error('复核日志的补件依据不足以支持该接受结论');
  }
  return view.basis;
}
