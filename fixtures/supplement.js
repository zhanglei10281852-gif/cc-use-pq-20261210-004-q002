import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest } from '../src/case/input.js';
import { encodeFrame } from '../src/wire/frame.js';
import { nativeEvents } from './bundle.js';

const fixtureDirectory = fileURLToPath(new URL('.', import.meta.url));

export function buildElf(source, output) {
  execFileSync('/usr/bin/gcc-12', [
    '-std=c11', '-Wall', '-Wextra', '-Werror', '-O0',
    '-fPIE', '-pie', '-Wl,--build-id=sha1', source, '-o', output,
  ], { timeout: 15000 });
  const notes = execFileSync('/usr/bin/readelf', ['-n', output], { encoding: 'utf8', timeout: 5000 });
  const buildId = /Build ID: ([a-f0-9]+)/.exec(notes)?.[1];
  if (!buildId) {
    throw new Error('未从独立工具获得补件样例映像的 build-id');
  }
  return buildId;
}

// Builds the running controller (full symbols, used to record real addresses),
// the stripped formal firmware returned with the station collection, and an
// older build with a distinct GNU build-id.
export async function buildDebugScene(directory) {
  await mkdir(directory, { recursive: true });
  const currentElf = join(directory, 'debug-controller.elf');
  const oldElf = join(directory, 'debug-controller-old.elf');
  const currentBuildId = buildElf(join(fixtureDirectory, 'debug-controller.c'), currentElf);
  const oldBuildId = buildElf(join(fixtureDirectory, 'debug-controller-old.c'), oldElf);

  const firmware = join(directory, 'controller.elf');
  await copyFile(currentElf, firmware);
  execFileSync('/usr/bin/strip', ['--strip-all', firmware], { timeout: 5000 });
  const currentImageSha = digest(await readFile(firmware));

  const oldFirmware = join(directory, 'controller-old.elf');
  await copyFile(oldElf, oldFirmware);
  execFileSync('/usr/bin/strip', ['--strip-all', oldFirmware], { timeout: 5000 });
  const oldImageSha = digest(await readFile(oldFirmware));

  const events = nativeEvents(currentElf);
  return {
    directory,
    current: { elf: currentElf, buildId: currentBuildId },
    old: { elf: oldElf, buildId: oldBuildId },
    firmware,
    currentImageSha,
    oldFirmware,
    oldImageSha,
    events,
  };
}

export async function writeScenarioBundle(bundleDirectory, scene, overrides = {}) {
  await mkdir(bundleDirectory, { recursive: true });
  const trace = Buffer.concat(scene.events.map(encodeFrame));
  const image = await readFile(scene.firmware);
  const manifest = {
    schema: 1,
    caseId: overrides.caseId ?? 'station-supplement',
    station: overrides.station ?? 'pilot-charger',
    session: { pid: scene.events[0]?.pid ?? 1, boot: 'power-cycle-02', tickHz: 1000 },
    capture: {
      file: 'capture.bin',
      sha256: digest(trace),
      first: 1,
      last: overrides.last ?? scene.events.at(-1)?.sequence ?? 10,
    },
    images: [{
      slot: 1,
      name: 'controller',
      file: 'controller.elf',
      sha256: scene.currentImageSha,
      buildId: scene.current.buildId,
    }],
    policy: { lookbackTicks: 20, recoveryTicks: 30, minSamples: 2 },
  };
  await writeFile(join(bundleDirectory, 'controller.elf'), image);
  await writeFile(join(bundleDirectory, 'capture.bin'), trace);
  await writeFile(join(bundleDirectory, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

// Formal licence for the current delivery: power channel only, covering ticks
// 12..40 (the power window and trip at tick 32). The insulation downtime at
// ticks 52..62 is deliberately outside both channel and interval scope.
export const POWER_LICENSE = Object.freeze({
  licenseId: 'LIC-PWR-RUN-32',
  grantor: 'factory-symbol-office',
  diagnostic: true,
  formal: { channels: ['power'], fromTick: '12', toTick: '40' },
});

// Writes a vendor supplement package. Both deliveries use the same leaf package
// name `controller-symbols`; `parentDirectory` differs per delivery.
export async function writeSupplementPackage(parentDirectory, options) {
  const directory = join(parentDirectory, options.packageName ?? 'controller-symbols');
  await mkdir(directory, { recursive: true });
  const kind = options.kind === 'old' ? 'old' : 'current';
  const files = [];
  let target;
  let supplementId;

  if (kind === 'current') {
    // Partial factory symbols: power_sensor_read is deliberately omitted, so
    // one of the three power addresses stays uncovered.
    const file = 'power-symbols.elf';
    const path = join(directory, file);
    await copyFile(options.scene.current.elf, path);
    execFileSync('/usr/bin/objcopy', ['-N', 'power_sensor_read', path], { timeout: 5000 });
    files.push({ file, bytes: await readFile(path) });
    target = {
      slot: 1, name: 'controller',
      buildId: options.scene.current.buildId,
      sha256: options.scene.currentImageSha,
    };
    supplementId = options.supplementId ?? 'vendor-symbols-current';
  } else {
    const file = 'old-symbols.elf';
    const path = join(directory, file);
    await copyFile(options.scene.old.elf, path);
    files.push({ file, bytes: await readFile(path) });
    target = {
      slot: 1, name: 'controller',
      buildId: options.scene.old.buildId,
      sha256: options.scene.oldImageSha,
    };
    supplementId = options.supplementId ?? 'vendor-symbols-old';
  }

  const manifest = {
    schema: 1,
    supplementId,
    package: options.packageName ?? 'controller-symbols',
    vendor: options.vendor ?? 'north-repair',
    target,
    symbols: files.map(({ file, bytes }) => ({ file, sha256: digest(bytes) })),
    license: options.license ?? POWER_LICENSE,
  };
  await writeFile(join(directory, 'supplement.json'), JSON.stringify(manifest, null, 2) + '\n');
  return { directory, manifest };
}

export async function rewriteSupplementManifest(packageDirectory, manifest) {
  await writeFile(join(packageDirectory, 'supplement.json'),
    JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}
