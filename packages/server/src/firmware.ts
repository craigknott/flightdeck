import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, join, sep } from 'node:path';
import { z } from 'zod';
import type { FirmwareOffer } from './wire.ts';

export const maxFirmwareBytes = 4 * 1024 * 1024;
export const minFirmwareOfferBytes = 100_001;
export const maxFirmwareOfferBytes = 0x330000 - 1;
const esp32Magic = 0xe9;
const versionPattern = /^[0-9A-Za-z._-]{1,23}$/;
const sha256Pattern = /^[0-9a-f]{64}$/i;

const manifestSchema = z.object({
  version: z.string().trim().regex(versionPattern),
  file: z.string().min(1).max(120).default('firmware.bin'),
  sha256: z.string().regex(sha256Pattern).optional(),
});

export interface FirmwareStatus {
  readonly available: FirmwareOffer | null;
  readonly error: string | null;
}

export interface FirmwareBundle {
  readonly offer: FirmwareOffer;
  readonly bytes: Buffer;
}

interface Spec {
  readonly version: string;
  readonly file: string;
  readonly expectedSha: string | undefined;
  readonly metaMtimeMs: number;
  readonly metaSize: number;
}

interface CachedOffer {
  readonly version: string;
  readonly file: string;
  readonly expectedSha: string | undefined;
  readonly metaMtimeMs: number;
  readonly metaSize: number;
  readonly binMtimeMs: number;
  readonly binSize: number;
  readonly offer: FirmwareOffer;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function safeFirmwarePath(folder: string, file: string): string | { readonly error: string } {
  if (file.includes('\0') || file.includes('/') || file.includes('\\') || file === '.' || file === '..') {
    return { error: 'The firmware filename must stay inside the firmware folder.' };
  }
  if (basename(file) !== file) {
    return { error: 'The firmware filename must stay inside the firmware folder.' };
  }
  const folderReal = realpathSync(folder);
  const candidate = join(folderReal, file);
  if (!existsSync(candidate)) {
    return { error: `The firmware file "${file}" is missing.` };
  }
  const linkInfo = lstatSync(candidate);
  if (linkInfo.isSymbolicLink()) {
    const resolved = realpathSync(candidate);
    if (!resolved.startsWith(folderReal + sep)) {
      return { error: 'The firmware file must stay inside the firmware folder.' };
    }
    if (!statSync(resolved).isFile()) {
      return { error: 'The firmware path is not a regular file.' };
    }
    return resolved;
  }
  const resolved = realpathSync(candidate);
  if (!resolved.startsWith(folderReal + sep)) {
    return { error: 'The firmware file must stay inside the firmware folder.' };
  }
  if (!linkInfo.isFile()) {
    return { error: 'The firmware path is not a regular file.' };
  }
  return resolved;
}

export class FirmwareStore {
  private readonly folder: string;
  private cached: CachedOffer | undefined;

  constructor(folder: string) {
    this.folder = folder;
  }

  status(): FirmwareStatus {
    try {
      const spec = this.loadSpec();
      if (spec === undefined) {
        this.cached = undefined;
        return { available: null, error: null };
      }
      if ('error' in spec) {
        this.cached = undefined;
        return { available: null, error: spec.error };
      }
      const binPath = safeFirmwarePath(this.folder, spec.file);
      if (typeof binPath !== 'string') {
        this.cached = undefined;
        return { available: null, error: binPath.error };
      }
      const binStat = statSync(binPath);
      if (binStat.size <= 0) {
        this.cached = undefined;
        return { available: null, error: 'The firmware file is empty.' };
      }
      if (binStat.size > maxFirmwareBytes) {
        this.cached = undefined;
        return { available: null, error: 'The firmware file is larger than 4 MB.' };
      }
      if (binStat.size < minFirmwareOfferBytes) {
        this.cached = undefined;
        return { available: null, error: 'The firmware file is too small for the wall.' };
      }
      if (binStat.size > maxFirmwareOfferBytes) {
        this.cached = undefined;
        return { available: null, error: 'The firmware file is too large for the wall partition.' };
      }
      const { cached } = this;
      if (
        cached &&
        cached.version === spec.version &&
        cached.file === spec.file &&
        cached.expectedSha === spec.expectedSha &&
        cached.metaMtimeMs === spec.metaMtimeMs &&
        cached.metaSize === spec.metaSize &&
        cached.binMtimeMs === binStat.mtimeMs &&
        cached.binSize === binStat.size
      ) {
        return { available: cached.offer, error: null };
      }
      const bytes = readFileSync(binPath);
      const validated = this.validateBytes(bytes, spec);
      if ('error' in validated) {
        this.cached = undefined;
        return { available: null, error: validated.error };
      }
      this.cached = {
        version: spec.version,
        file: spec.file,
        expectedSha: spec.expectedSha,
        metaMtimeMs: spec.metaMtimeMs,
        metaSize: spec.metaSize,
        binMtimeMs: binStat.mtimeMs,
        binSize: binStat.size,
        offer: validated.offer,
      };
      return { available: validated.offer, error: null };
    } catch {
      this.cached = undefined;
      return { available: null, error: 'The firmware folder could not be read.' };
    }
  }

  current(): FirmwareOffer | undefined {
    return this.status().available ?? undefined;
  }

  read(): FirmwareBundle | undefined {
    try {
      const spec = this.loadSpec();
      if (spec === undefined || 'error' in spec) return undefined;
      const binPath = safeFirmwarePath(this.folder, spec.file);
      if (typeof binPath !== 'string') return undefined;
      const binStat = statSync(binPath);
      if (
        binStat.size <= 0 ||
        binStat.size > maxFirmwareBytes ||
        binStat.size < minFirmwareOfferBytes ||
        binStat.size > maxFirmwareOfferBytes
      ) {
        return undefined;
      }
      const bytes = readFileSync(binPath);
      const validated = this.validateBytes(bytes, spec);
      if ('error' in validated) return undefined;
      return { offer: validated.offer, bytes };
    } catch {
      return undefined;
    }
  }

  private loadSpec(): Spec | { readonly error: string } | undefined {
    if (!existsSync(this.folder)) return undefined;
    const manifestPath = join(this.folder, 'manifest.json');
    const versionPath = join(this.folder, 'VERSION');
    const defaultBinPath = join(this.folder, 'firmware.bin');

    if (existsSync(manifestPath)) {
      const safeManifest = safeFirmwarePath(this.folder, 'manifest.json');
      if (typeof safeManifest !== 'string') return safeManifest;
      const metaStat = statSync(safeManifest);
      if (metaStat.size > 64 * 1024) return { error: 'manifest.json is too large.' };
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(readFileSync(safeManifest, 'utf8'));
      } catch {
        return { error: 'manifest.json is not valid JSON.' };
      }
      const parsed = manifestSchema.safeParse(parsedJson);
      if (!parsed.success) {
        return { error: 'manifest.json is not valid.' };
      }
      return {
        version: parsed.data.version,
        file: parsed.data.file,
        expectedSha: parsed.data.sha256?.toLowerCase(),
        metaMtimeMs: metaStat.mtimeMs,
        metaSize: metaStat.size,
      };
    }

    if (existsSync(versionPath)) {
      const safeVersion = safeFirmwarePath(this.folder, 'VERSION');
      if (typeof safeVersion !== 'string') return safeVersion;
      const metaStat = statSync(safeVersion);
      if (metaStat.size > 256) return { error: 'VERSION is too large.' };
      const version = readFileSync(safeVersion, 'utf8').trim();
      if (!versionPattern.test(version)) {
        return { error: 'VERSION must contain a valid version string.' };
      }
      return {
        version,
        file: 'firmware.bin',
        expectedSha: undefined,
        metaMtimeMs: metaStat.mtimeMs,
        metaSize: metaStat.size,
      };
    }

    if (existsSync(defaultBinPath)) {
      return { error: 'firmware.bin is missing a VERSION file or manifest.json.' };
    }
    return undefined;
  }

  private validateBytes(
    bytes: Buffer,
    spec: Spec,
  ): { readonly offer: FirmwareOffer } | { readonly error: string } {
    if (bytes.length <= 0) return { error: 'The firmware file is empty.' };
    if (bytes.length > maxFirmwareBytes) return { error: 'The firmware file is larger than 4 MB.' };
    if (bytes.length < minFirmwareOfferBytes) {
      return { error: 'The firmware file is too small for the wall.' };
    }
    if (bytes.length > maxFirmwareOfferBytes) {
      return { error: 'The firmware file is too large for the wall partition.' };
    }
    if (bytes[0] !== esp32Magic) {
      return { error: 'The firmware file is not a valid ESP32 image.' };
    }
    const sha256 = sha256Hex(bytes);
    if (spec.expectedSha !== undefined && sha256 !== spec.expectedSha) {
      return { error: 'The firmware checksum does not match manifest.json.' };
    }
    return {
      offer: {
        version: spec.version,
        sha256,
        size: bytes.length,
      },
    };
  }
}
