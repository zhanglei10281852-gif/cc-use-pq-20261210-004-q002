import { ImageCatalog } from '../images/catalog.js';
import { AddressSpace } from '../replay/address-space.js';
import { ProtectionReview } from '../replay/protection.js';
import { MAX_CAPTURE_BYTES, readCapture } from '../wire/capture.js';
import { localFile, readManifest } from './input.js';
import { validateAnalysis } from './qualification.js';

// Replay one collection into the frozen case analysis plus every observed
// instruction-address attribution. The observation ledger keeps unresolved
// addresses (stripped firmware, missing symbols, unproven mappings) so that a
// later debug-evidence supplement can be adjudicated against the same original
// capture without changing the registered analysis.
export async function analyzeBundleDetailed(path) {
  const { directory, manifest, manifestHash } = await readManifest(path);
  const { capture, caseId, station, session, images, policy } = manifest;
  const catalog = await ImageCatalog.load(images, directory);
  const addresses = new AddressSpace(catalog);
  const protection = new ProtectionReview(policy);
  const source = await localFile(directory, capture.file, MAX_CAPTURE_BYTES);
  const observations = [];
  const coverage = await readCapture(source, capture, session.pid, (event) => {
    if (event.kind === 'gap') {
      addresses.cover(event);
      protection.gap(event);
    } else if (event.kind === 'sample') {
      const attribution = addresses.attribute(event);
      observations.push(attribution);
      protection.sample(event, attribution);
    } else {
      addresses.cover(event);
      protection.event(event);
    }
  });
  const { incidents, diagnostics } = protection.finish();
  const analysis = {
    schema: 1,
    caseId,
    station,
    session,
    manifestHash,
    policy,
    coverage,
    images: catalog.inventory(),
    diagnostics: { ...diagnostics, ...addresses.diagnostics() },
    incidents,
  };
  validateAnalysis(analysis);
  return { analysis, observations };
}

export async function analyzeBundle(path) {
  return (await analyzeBundleDetailed(path)).analysis;
}
