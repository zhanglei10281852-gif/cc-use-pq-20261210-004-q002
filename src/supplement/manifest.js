import { realpath } from 'node:fs/promises';
import { parseElf } from '../images/elf.js';
import { boundedFile, digest, fields, identifier, jsonBytes } from '../case/input.js';

const MANIFEST_LIMIT = 96 * 1024;
const SYMBOL_BYTES = 16 * 1024 * 1024;
const SYMBOL_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_SYMBOL_FILES = 16;
const HASH = /^[a-f0-9]{64}$/;
const BUILD_ID = /^(?:[0-9a-f]{2}){4,64}$/;
const TICK = /^(?:0|[1-9]\d{0,19})$/;
export const SUPPLEMENT_CHANNELS = Object.freeze(['thermal', 'power', 'insulation']);

function assert(condition, context) {
  if (!condition) {
    throw new Error(`补件声明约束失败：${context}`);
  }
}

function integer(value, low, high, context) {
  assert(Number.isSafeInteger(value) && value >= low && value <= high, context);
}

function tick(value, context) {
  assert(typeof value === 'string' && TICK.test(value), context);
  return BigInt(value);
}

// The vendor supplement manifest. Unlike a capture bundle it carries no trace;
// it binds factory symbol files to one running image identity and states the
// exact protection channel / clock interval that the formal licence covers.
export function parseSupplementManifest(value) {
  fields(value, ['schema', 'supplementId', 'package', 'vendor', 'target', 'symbols', 'license'],
    '调试补件声明');
  assert(value.schema === 1, '不支持的补件声明版本');
  identifier(value.supplementId, '补件标识');
  identifier(value.package, '补件包名');
  identifier(value.vendor, '维修商标识');

  const { target } = value;
  fields(target, ['slot', 'name', 'buildId', 'sha256'], '补件目标映像');
  integer(target.slot, 1, 0xffff, '目标映像槽');
  identifier(target.name, '目标映像名称');
  assert(typeof target.buildId === 'string' && BUILD_ID.test(target.buildId), '目标 GNU build-id');
  assert(typeof target.sha256 === 'string' && HASH.test(target.sha256), '目标映像摘要');

  assert(Array.isArray(value.symbols) && value.symbols.length >= 1
    && value.symbols.length <= MAX_SYMBOL_FILES, '符号文件数量');
  const names = new Set();
  for (const symbol of value.symbols) {
    fields(symbol, ['file', 'sha256'], '补件符号文件');
    // Reuse the package filename rule through the bounded reader later; keep the
    // manifest level check aligned with the capture bundle conventions.
    assert(typeof symbol.file === 'string'
      && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/.test(symbol.file)
      && !symbol.file.endsWith('.') && !names.has(symbol.file.toLowerCase()),
    '符号文件名无效或重复');
    assert(typeof symbol.sha256 === 'string' && HASH.test(symbol.sha256), '符号文件摘要');
    names.add(symbol.file.toLowerCase());
  }

  const licence = value.license;
  fields(licence, ['licenseId', 'grantor', 'diagnostic', 'formal'], '补件使用许可');
  identifier(licence.licenseId, '许可编号');
  identifier(licence.grantor, '授权方标识');
  assert(typeof licence.diagnostic === 'boolean', '诊断使用授权标记');
  if (licence.formal === null) {
    return value;
  }
  const scope = licence.formal;
  fields(scope, ['channels', 'fromTick', 'toTick'], '正式认定授权区间');
  assert(Array.isArray(scope.channels) && scope.channels.length >= 1
    && scope.channels.length <= SUPPLEMENT_CHANNELS.length, '授权保护通道');
  const channels = new Set();
  for (const channel of scope.channels) {
    assert(SUPPLEMENT_CHANNELS.includes(channel) && !channels.has(channel), '授权保护通道取值或重复');
    channels.add(channel);
  }
  const from = tick(scope.fromTick, '授权区间起点刻度');
  const to = tick(scope.toTick, '授权区间终点刻度');
  assert(from <= to, '授权区间起点不得晚于终点');
  return value;
}

export async function readSupplementPackage(path) {
  const directory = await realpath(path);
  const bytes = await boundedFile(directory, 'supplement.json', MANIFEST_LIMIT);
  const manifest = parseSupplementManifest(jsonBytes(bytes, '调试补件声明'));
  const manifestHash = digest(bytes);
  const symbols = [];
  let total = 0;
  for (const declaration of manifest.symbols) {
    const data = await boundedFile(directory, declaration.file, SYMBOL_BYTES);
    total += data.length;
    if (total > SYMBOL_TOTAL_BYTES) {
      throw new Error('补件符号文件总字节数超限');
    }
    const sha256 = digest(data);
    if (sha256 !== declaration.sha256) {
      throw new Error(`补件符号文件 ${declaration.file} 的 SHA-256 与声明不符`);
    }
    const elf = parseElf(data);
    if (elf.buildId !== manifest.target.buildId) {
      throw new Error(`补件符号文件 ${declaration.file} 的 build-id 与目标映像声明不符`);
    }
    symbols.push({
      file: declaration.file,
      sha256,
      bytes: data.length,
      buildId: elf.buildId,
      type: elf.type,
      functionCount: elf.functionCount,
      elf,
    });
  }
  return { directory, manifest, manifestHash, symbols };
}
