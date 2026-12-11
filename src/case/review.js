import { fields, identifier } from './input.js';
import { documentHash } from './hash.js';
import { validateAnalysis } from './qualification.js';
import { effectiveViewForIncident, reconstructBasis } from '../supplement/assess.js';
import { validateSupplementRecord } from '../supplement/record.js';

const MAX_REVIEWS = 2048;

export { documentHash };

function reviewNote(value) {
  if (typeof value !== 'string' || value.trim() !== value
      || value.length < 1 || value.length > 400 || /[\p{Cc}\p{Cs}]/u.test(value)) {
    throw new Error('复核说明须为 1 至 400 字符的单行文本');
  }
}

function validateRequest(request) {
  fields(request, ['id', 'incident', 'operator', 'action', 'note'], '复核请求');
  identifier(request.id, '复核请求');
  identifier(request.operator, '复核人');
  if (!Number.isSafeInteger(request.incident) || request.incident < 1) {
    throw new Error('停机序号无效');
  }
  if (!['accept', 'hold'].includes(request.action)) {
    throw new Error('复核操作须为 accept 或 hold');
  }
  reviewNote(request.note);
}

function validateEntryShape(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error('复核日志必须为对象');
  }
  for (const key of ['revision', 'previous', 'request', 'hash']) {
    if (!Object.hasOwn(entry, key)) {
      throw new Error('复核日志字段与协议不一致');
    }
  }
  if (entry.basis !== undefined && entry.basis !== null
      && (typeof entry.basis !== 'object' || Array.isArray(entry.basis))) {
    throw new Error('复核日志补件依据格式无效');
  }
}

export class CaseReview {
  #analysis;
  #supplements;
  #incidentBySequence;
  #decisions = new Map();
  #basisByIncident = new Map();
  #requests = new Map();
  #entries = [];
  #head;

  constructor(analysis, supplements = []) {
    validateAnalysis(analysis);
    if (!Array.isArray(supplements)) {
      throw new Error('补件记录必须为数组');
    }
    for (const record of supplements) {
      validateSupplementRecord(record);
      if (record.analysisHash !== documentHash(analysis)) {
        throw new Error('补件记录绑定的案件分析与当前分析不符');
      }
    }
    this.#analysis = analysis;
    this.#supplements = [...supplements];
    this.#incidentBySequence = new Map(analysis.incidents.map((item) => [item.sequence, item]));
    if (this.#incidentBySequence.size !== analysis.incidents.length) {
      throw new Error('分析中存在重复停机序号');
    }
    this.#head = documentHash(analysis);
  }

  get revision() {
    return this.#entries.length;
  }

  get head() {
    return this.#head;
  }

  get analysisHash() {
    return documentHash(this.#analysis);
  }

  get supplementRecords() {
    return this.#supplements;
  }

  #basisFor(request) {
    if (request.action !== 'accept') {
      return null;
    }
    const incident = this.#incidentBySequence.get(request.incident);
    if (!incident || incident.readiness === 'eligible') {
      return null;
    }
    return effectiveViewForIncident(incident, this.#supplements, this.#analysis.policy.minSamples).basis;
  }

  #acceptanceError(incident) {
    const view = effectiveViewForIncident(incident, this.#supplements, this.#analysis.policy.minSamples);
    if (view.blockers.length) {
      return new Error(`采集或恢复证据不足，只能暂缓此停机结论：仍存在${view.blockers.join('、')}缺口或未收束状态`);
    }
    return new Error(`采集或恢复证据不足，只能暂缓此停机结论：正式函数证据 ${view.effectiveEvidenceCount}/${this.#analysis.policy.minSamples}，补件未覆盖该地址或使用许可未覆盖该保护通道与运行区间`);
  }

  propose(request, expectedRevision) {
    validateRequest(request);
    const previous = this.#requests.get(request.id);
    if (previous) {
      if (Object.keys(request).some((key) => request[key] !== previous.request[key])) {
        throw new Error('复核请求标识已经用于另一操作');
      }
      return { entry: previous, repeated: true };
    }
    if (expectedRevision !== this.revision) {
      throw new Error(`案件版本已变化，当前版本 ${this.revision}`);
    }
    if (this.revision >= MAX_REVIEWS) {
      throw new Error('单案人工复核次数超限');
    }
    const incident = this.#incidentBySequence.get(request.incident);
    if (!incident) {
      throw new Error('指定序号没有停机事件');
    }
    const existing = this.#decisions.get(request.incident);
    if (existing?.action === 'accept') {
      throw new Error('已接受的停机结论已固定');
    }
    let basis = null;
    if (request.action === 'accept' && incident.readiness !== 'eligible') {
      const view = effectiveViewForIncident(incident, this.#supplements, this.#analysis.policy.minSamples);
      if (!view.eligible) {
        throw this.#acceptanceError(incident);
      }
      basis = view.basis;
    }
    const record = { revision: this.revision + 1, previous: this.head, request };
    const entry = { ...record, hash: documentHash(record), basis };
    return { entry, repeated: false };
  }

  replay(entry) {
    validateEntryShape(entry);
    const { revision, previous, request, hash } = entry;
    if (revision !== this.revision + 1 || previous !== this.head) {
      throw new Error('案件复核日志版本或前序摘要断链');
    }
    const proposal = this.propose(request, this.revision);
    if (proposal.repeated || proposal.entry.hash !== hash) {
      throw new Error('案件复核日志内容摘要不符或存在重复操作');
    }
    const incident = this.#incidentBySequence.get(request.incident);
    const reconstructed = reconstructBasis(
      incident, entry.basis ?? null, this.#supplements, this.#analysis.policy.minSamples);
    if (documentHash(reconstructed ?? null) !== documentHash(entry.basis ?? null)) {
      throw new Error('案件复核日志的补件依据与登记补件不符');
    }
    this.#entries.push(entry);
    this.#head = hash;
    this.#decisions.set(request.incident, request);
    this.#basisByIncident.set(request.incident, entry.basis ?? null);
    this.#requests.set(request.id, entry);
  }

  #incidentSupplementView(incident) {
    if (!this.#supplements.length) {
      return null;
    }
    const view = effectiveViewForIncident(incident, this.#supplements, this.#analysis.policy.minSamples);
    return {
      qualification: view.eligible ? 'eligible' : 'hold',
      effectiveEvidenceCount: view.effectiveEvidenceCount,
      requiredSamples: this.#analysis.policy.minSamples,
      addedSequences: view.addedPoints.map((point) => point.sequence),
      blockers: view.blockers,
      basis: view.basis,
    };
  }

  summary() {
    return {
      caseId: this.#analysis.caseId,
      revision: this.revision,
      head: this.head,
      supplements: this.#supplements.map((record, index) => ({
        sequence: index + 1,
        supplementId: record.supplementId,
        package: record.package,
        vendor: record.vendor,
        manifestHash: record.manifestHash,
        recordHash: documentHash(record),
        identityVerdict: record.assessment.identity.verdict,
        upgradeableIncidents: record.assessment.upgradeableIncidents,
      })),
      incidents: this.#analysis.incidents.map((incident) => {
        const request = this.#decisions.get(incident.sequence) ?? null;
        return {
          ...incident,
          supplement: this.#incidentSupplementView(incident),
          decision: request ? { ...request, basis: this.#basisByIncident.get(incident.sequence) ?? null } : null,
        };
      }),
    };
  }

  handover() {
    if (!this.#analysis.incidents.length) {
      throw new Error('案件无停机事件可移交');
    }
    if (this.#decisions.size !== this.#analysis.incidents.length) {
      throw new Error('每次停机都需要人工复核才能移交');
    }
    return {
      schema: 1,
      analysis: this.#analysis,
      reviews: [...this.#entries],
      supplements: [...this.#supplements],
      head: this.head,
    };
  }
}

export function sealHandover(review) {
  const body = review.handover();
  return { body, sha256: documentHash(body) };
}

export function verifyHandover(packet, expectedHash) {
  fields(packet, ['body', 'sha256'], '移交包');
  const { body, sha256 } = packet;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('移交内容必须为对象');
  }
  for (const key of ['schema', 'analysis', 'reviews', 'head']) {
    if (!Object.hasOwn(body, key)) {
      throw new Error('移交内容字段与协议不一致');
    }
  }
  if (body.schema !== 1 || !Array.isArray(body.reviews) || body.reviews.length > MAX_REVIEWS) {
    throw new Error('移交协议版本或复核数量无效');
  }
  const supplements = body.supplements === undefined ? [] : body.supplements;
  if (!Array.isArray(supplements)) {
    throw new Error('移交包补件记录必须为数组');
  }
  if (documentHash(body) !== sha256) {
    throw new Error('移交包内容摘要不符');
  }
  if (expectedHash !== undefined && expectedHash !== sha256) {
    throw new Error('移交包与接收方持有的摘要不匹配');
  }
  for (const record of supplements) {
    validateSupplementRecord(record);
    if (record.analysisHash !== documentHash(body.analysis)) {
      throw new Error('补件记录绑定的案件分析与移交内容不符');
    }
  }
  const review = new CaseReview(body.analysis, supplements);
  for (const entry of body.reviews) {
    review.replay(entry);
  }
  if (review.head !== body.head) {
    throw new Error('移交包复核日志末端不符');
  }
  review.handover();
  const accepted = review.summary().incidents.filter(({ decision }) => decision.action === 'accept').length;
  return {
    caseId: body.analysis.caseId,
    sha256,
    revision: review.revision,
    accepted,
    held: body.analysis.incidents.length - accepted,
    supplements: supplements.length,
  };
}
