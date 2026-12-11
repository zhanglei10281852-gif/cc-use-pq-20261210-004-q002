import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readdir, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { PACKET_BYTES, readPacket } from './audit.js';
import { boundedFile, identifier, jsonBytes } from './input.js';
import { CaseReview, documentHash, sealHandover, verifyHandover } from './review.js';
import { validateSupplementRecord } from '../supplement/record.js';

const ANALYSIS_BYTES = 16 * 1024 * 1024;
const ENTRY_BYTES = 8 * 1024;
const SUPPLEMENT_BYTES = 16 * 1024 * 1024;
const ENTRY_PATTERN = /^review-(\d{6})\.json$/;
const SUPPLEMENT_PATTERN = /^supplement-(\d{6})\.json$/;
const MAX_SUPPLEMENTS = 256;

async function readDocument(directory, filename, maximum) {
  const bytes = await boundedFile(directory, filename, maximum);
  return jsonBytes(bytes, filename);
}

async function ensureDirectory(path) {
  await mkdir(path, { recursive: true });
  if (!(await lstat(path)).isDirectory()) {
    throw new Error('案件存储须为普通目录');
  }
}

async function syncDirectory(path) {
  if (process.platform === 'win32') {
    return;
  }
  const directory = await open(path, 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

// Link a complete file at its final name without replacing an existing revision.
async function writeNew(path, document, maximum) {
  const bytes = Buffer.from(JSON.stringify(document) + '\n', 'utf8');
  if (bytes.length > maximum) {
    throw new Error('案件文件超出保存容量');
  }
  const directory = dirname(path);
  const staging = join(directory, `.pending-${randomUUID()}`);
  const handle = await open(staging, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await link(staging, path);
    await syncDirectory(directory);
  } finally {
    await unlink(staging);
  }
}

function entryName(revision) {
  return `review-${String(revision).padStart(6, '0')}.json`;
}

function supplementName(sequence) {
  return `supplement-${String(sequence).padStart(6, '0')}.json`;
}

export class CaseStore {
  #root;

  constructor(root) {
    this.#root = resolve(root);
  }

  #directory(caseId) {
    return join(this.#root, identifier(caseId, '案件'));
  }

  async register(analysis) {
    const directory = this.#directory(analysis.caseId);
    await ensureDirectory(this.#root);
    await ensureDirectory(directory);
    await syncDirectory(this.#root);
    try {
      await writeNew(join(directory, 'analysis.json'), analysis, ANALYSIS_BYTES);
    } catch (error) {
      if (error.code !== 'EEXIST') {
        throw error;
      }
      const previous = await readDocument(directory, 'analysis.json', ANALYSIS_BYTES);
      if (documentHash(previous) !== documentHash(analysis)) {
        throw new Error('案件标识已绑定不同采集证据');
      }
    }
    return (await this.#load(analysis.caseId)).summary();
  }

  async #loadSupplements(directory, analysis) {
    const names = (await readdir(directory)).filter((name) => SUPPLEMENT_PATTERN.test(name)).sort();
    if (names.length > MAX_SUPPLEMENTS) {
      throw new Error('案件调试补件数量超出上限');
    }
    const records = [];
    for (const name of names) {
      if (name !== supplementName(records.length + 1)) {
        throw new Error('案件补件记录缺少中间版本');
      }
      const record = await readDocument(directory, name, SUPPLEMENT_BYTES);
      validateSupplementRecord(record);
      if (record.analysisHash !== documentHash(analysis)) {
        throw new Error('补件记录绑定的案件分析与当前案件不符');
      }
      records.push(record);
    }
    return records;
  }

  async #load(caseId) {
    const directory = this.#directory(caseId);
    if (!(await lstat(directory)).isDirectory()) {
      throw new Error('案件目录必须为普通目录');
    }
    const analysis = await readDocument(directory, 'analysis.json', ANALYSIS_BYTES);
    if (analysis.caseId !== caseId) {
      throw new Error('案件目录与分析标识不符');
    }
    const names = (await readdir(directory)).filter((name) => ENTRY_PATTERN.test(name)).sort();
    if (names.length > 2048) {
      throw new Error('案件复核记录超出上限');
    }
    const supplements = await this.#loadSupplements(directory, analysis);
    const review = new CaseReview(analysis, supplements);
    for (const name of names) {
      if (name !== entryName(review.revision + 1)) {
        throw new Error('案件复核记录缺少中间版本');
      }
      review.replay(await readDocument(directory, name, ENTRY_BYTES));
    }
    return review;
  }

  async registerSupplement(caseId, record) {
    validateSupplementRecord(record);
    const review = await this.#load(caseId);
    if (record.analysisHash !== review.analysisHash) {
      throw new Error('补件绑定的案件分析与当前案件不符');
    }
    const existing = review.supplementRecords.find((item) => item.supplementId === record.supplementId);
    if (existing) {
      if (documentHash(existing) !== documentHash(record)) {
        throw new Error('补件标识已绑定不同补件内容');
      }
      return {
        repeated: true,
        admitted: {
          sequence: review.supplementRecords.indexOf(existing) + 1,
          supplementId: record.supplementId,
          recordHash: documentHash(record),
          identityVerdict: record.assessment.identity.verdict,
        },
        case: review.summary(),
      };
    }
    const sequence = review.supplementRecords.length + 1;
    const path = join(this.#directory(caseId), supplementName(sequence));
    try {
      await writeNew(path, record, SUPPLEMENT_BYTES);
    } catch (error) {
      if (error.code !== 'EEXIST') {
        throw error;
      }
      const current = await this.#load(caseId);
      const raced = current.supplementRecords.find((item) => item.supplementId === record.supplementId);
      if (raced && documentHash(raced) === documentHash(record)) {
        return {
          repeated: true,
          admitted: {
            sequence: current.supplementRecords.indexOf(raced) + 1,
            supplementId: record.supplementId,
            recordHash: documentHash(record),
            identityVerdict: record.assessment.identity.verdict,
          },
          case: current.summary(),
        };
      }
      throw new Error('补件登记版本冲突，请重新查验后再登记');
    }
    const loaded = await this.#load(caseId);
    return {
      repeated: false,
      admitted: {
        sequence,
        supplementId: record.supplementId,
        recordHash: documentHash(record),
        identityVerdict: record.assessment.identity.verdict,
      },
      case: loaded.summary(),
    };
  }

  async inspect(caseId) {
    return (await this.#load(caseId)).summary();
  }

  async decide(caseId, expectedRevision, request) {
    const review = await this.#load(caseId);
    const { entry, repeated } = review.propose(request, expectedRevision);
    if (!repeated) {
      const path = join(this.#directory(caseId), entryName(entry.revision));
      try {
        await writeNew(path, entry, ENTRY_BYTES);
      } catch (error) {
        if (error.code !== 'EEXIST') {
          throw error;
        }
        const current = await this.#load(caseId);
        const raced = current.propose(request, expectedRevision);
        return raced.entry;
      }
    }
    return entry;
  }

  async export(caseId, destination) {
    const packet = sealHandover(await this.#load(caseId));
    try {
      await writeNew(resolve(destination), packet, PACKET_BYTES);
    } catch (error) {
      if (error.code !== 'EEXIST') {
        throw error;
      }
      const existing = await verifyPacketFile(destination, packet.sha256);
      return existing;
    }
    return verifyHandover(packet);
  }
}

export async function verifyPacketFile(path, expectedHash) {
  return verifyHandover(await readPacket(path), expectedHash);
}
