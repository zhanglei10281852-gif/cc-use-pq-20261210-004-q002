import { pathToFileURL } from 'node:url';
import { analyzeBundle } from './case/analysis.js';
import { auditHandover } from './case/audit.js';
import { CaseStore, verifyPacketFile } from './case/store.js';
import {
  admitSupplement,
  auditSupplementHandover,
  checkSupplement,
} from './case/supplement-audit.js';

const USAGE = [
  '用法',
  '  charge-trace ingest <案件库> <采集包目录>',
  '  charge-trace inspect <案件库> <案件标识>',
  '  charge-trace decide <案件库> <案件标识> <预期版本> <请求标识> <停机序号> <复核人> <accept|hold> <说明>',
  '  charge-trace export <案件库> <案件标识> <移交包路径>',
  '  charge-trace verify <移交包路径> [预期摘要]',
  '  charge-trace audit <移交包路径> <采集包目录> [预期摘要]',
  '  charge-trace supplement-check <补件目录> <采集包目录> [移交包路径] [预期摘要]',
  '  charge-trace supplement-admit <案件库> <案件标识> <补件目录> <采集包目录>',
  '  charge-trace supplement-audit <移交包路径> <采集包目录> <补件目录> [预期摘要]',
  '  charge-trace supplement [check|admit|audit|list] ...（与上述扁平命令等价的分组形式）',
].join('\n');

function ordinal(text, minimum, name) {
  const value = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(value) || value < minimum) {
    throw new Error(`${name}必须为有效整数`);
  }
  return value;
}

const operations = {
  ingest: {
    parameters: [2],
    async run([root, bundle]) {
      const analysis = await analyzeBundle(bundle);
      const store = new CaseStore(root);
      return store.register(analysis);
    },
  },
  inspect: {
    parameters: [2],
    run: ([root, id]) => new CaseStore(root).inspect(id),
  },
  decide: {
    parameters: [8],
    run([root, caseId, revision, id, incident, operator, action, note]) {
      const store = new CaseStore(root);
      return store.decide(caseId, ordinal(revision, 0, '版本'), {
        id,
        incident: ordinal(incident, 1, '停机序号'),
        operator,
        action,
        note,
      });
    },
  },
  export: {
    parameters: [3],
    run: ([root, id, destination]) => new CaseStore(root).export(id, destination),
  },
  audit: {
    parameters: [2, 3],
    run: ([packet, bundle, expected]) => auditHandover(packet, bundle, expected),
  },
  verify: {
    parameters: [1, 2],
    run: ([packet, expected]) => verifyPacketFile(packet, expected),
  },
  'supplement-check': {
    parameters: [2, 3, 4],
    run: ([supplement, bundle, packet, expected]) =>
      checkSupplement(supplement, bundle, packet, expected),
  },
  'supplement-admit': {
    parameters: [4],
    run: ([root, caseId, supplement, bundle]) =>
      admitSupplement(root, caseId, supplement, bundle),
  },
  'supplement-audit': {
    parameters: [3, 4],
    run: ([packet, bundle, supplement, expected]) =>
      auditSupplementHandover(packet, bundle, supplement, expected),
  },
  // Grouped form of the same debug-evidence supplement operations.
  supplement: {
    parameters: [3, 4, 5],
    async run(arguments_) {
      const [action, ...rest] = arguments_;
      if (action === 'check') {
        const [supplement, bundle, packet, expected] = rest;
        return checkSupplement(supplement, bundle, packet, expected);
      }
      if (action === 'admit') {
        const [root, caseId, supplement, bundle] = rest;
        return admitSupplement(root, caseId, supplement, bundle);
      }
      if (action === 'audit') {
        const [packet, bundle, supplement, expected] = rest;
        return auditSupplementHandover(packet, bundle, supplement, expected);
      }
      if (action === 'list') {
        const [root, caseId] = rest;
        return new CaseStore(root).inspect(caseId);
      }
      throw new Error(`未知补领子命令：${action}（支持 check、admit、audit、list）`);
    },
  },
};

export async function main(argv, stdout = process.stdout, stderr = process.stderr) {
  const [command, ...arguments_] = argv;
  if (command === '--help' && !arguments_.length) {
    stdout.write(USAGE + '\n');
    return 0;
  }
  const operation = Object.hasOwn(operations, command) && operations[command];
  if (!operation || !operation.parameters.includes(arguments_.length)) {
    stderr.write(USAGE + '\n');
    return 2;
  }
  try {
    const outcome = await operation.run(arguments_);
    stdout.write(JSON.stringify(outcome, null, 2) + '\n');
    return 0;
  } catch (error) {
    stderr.write(`操作失败：${error.message}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
