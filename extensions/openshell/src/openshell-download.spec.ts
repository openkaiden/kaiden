/**********************************************************************
 * Copyright (C) 2026 Red Hat, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 *
 * SPDX-License-Identifier: Apache-2.0
 **********************************************************************/

import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import type { IZipEntry } from 'adm-zip';
import AdmZip from 'adm-zip';
import * as tar from 'tar';
import { afterEach, assert, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  downloadBinaries,
  getRelease,
  MXC_DOWNLOAD,
  OPENSHELL_DOWNLOAD,
  OPENSHELL_IMAGE_BUILDER_DOWNLOAD,
  OPENSHELL_WINDOWS_GATEWAY_DOWNLOAD,
} from './openshell-download';
import { addHypervisorEntitlement } from './openshell-entitlements';
import { sha256 } from './sha256';

vi.mock(import('node:fs'));
vi.mock(import('node:fs/promises'));
vi.mock(import('node:stream/promises'));
vi.mock('adm-zip', () => {
  const AdmZip = vi.fn();
  AdmZip.prototype.getEntries = vi.fn().mockReturnValue([]);
  AdmZip.prototype.extractEntryTo = vi.fn();
  return { default: AdmZip };
});
vi.mock(import('tar'));
vi.mock(import('./openshell-entitlements'));
vi.mock(import('./sha256'));

let fileMap: Map<string, boolean>;

function normPath(p: string): string {
  return path.posix.normalize(String(p).replace(/\\/g, '/'));
}

function stubDownloadFetch(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(() =>
      Promise.resolve({
        ok: true,
        body: new PassThrough(),
      }),
    ),
  );
}

function stubOpenShellExtraction(): void {
  vi.mocked(tar.extract).mockImplementation(async (opts: { cwd?: string; file?: string }) => {
    const cwd = opts.cwd ?? '';
    const archive = path.basename(opts.file ?? '');
    const binaryName = Object.values(OPENSHELL_DOWNLOAD.assets)
      .flat()
      .find(asset => [asset.assetName].flat().includes(archive))?.binaryName;
    assert(binaryName);
    fileMap.set(normPath(path.join(cwd, binaryName)), true);
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  fileMap = new Map();
  vi.mocked(existsSync).mockImplementation(p => fileMap.get(normPath(String(p))) ?? false);
  vi.mocked(sha256).mockResolvedValue('abc123');
  vi.mocked(rename).mockImplementation(async (_oldPath, newPath) => {
    fileMap.set(normPath(String(newPath)), true);
  });
  vi.mocked(writeFile).mockImplementation(async p => {
    fileMap.set(normPath(String(p)), true);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('downloadBinaries', () => {
  test('skips OpenShell download when the version and all binaries are cached', async () => {
    fileMap.set('/output/.openshell-version', true);
    fileMap.set('/output/openshell', true);
    fileMap.set('/output/openshell-gateway', true);
    fileMap.set('/output/openshell-sandbox', true);
    fileMap.set('/output/openshell-driver-vm', true);
    fileMap.set('/output/openshell-driver-podman', true);
    fileMap.set('/output/openshell-supervisor', true);
    fileMap.set('/output/vm-kernel', true);
    vi.mocked(readFile).mockResolvedValue('0.0.55-linux-x64');
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        throw new Error('fetch should not be called when cached');
      }),
    );

    await downloadBinaries(OPENSHELL_DOWNLOAD, '0.0.55', 'linux', 'x64', '/output', new Map());
    expect(addHypervisorEntitlement).not.toHaveBeenCalled();
  });

  test('adds the hypervisor entitlement to cached macOS binaries without downloading again', async () => {
    fileMap.set('/output/.openshell-version', true);
    fileMap.set('/output/openshell', true);
    fileMap.set('/output/openshell-gateway', true);
    fileMap.set('/output/openshell-driver-vm', true);
    fileMap.set('/output/openshell-driver-podman', true);
    fileMap.set('/output/openshell-sandbox', true);
    fileMap.set('/output/openshell-supervisor', true);
    fileMap.set('/output/vm-kernel', true);
    vi.mocked(readFile).mockResolvedValue('0.0.55-darwin-arm64');
    stubDownloadFetch();

    await downloadBinaries(OPENSHELL_DOWNLOAD, '0.0.55', 'darwin', 'arm64', '/output', new Map());

    expect(fetch).not.toHaveBeenCalled();
    expect(addHypervisorEntitlement).toHaveBeenCalledExactlyOnceWith(path.join('/output', 'openshell-driver-vm'));
  });

  test('skips image builder download when cached', async () => {
    fileMap.set('/output/.openshell-build-image-version', true);
    fileMap.set('/output/openshell-build-image', true);
    vi.mocked(readFile).mockResolvedValue('0.15.0-linux-x64');

    await downloadBinaries(OPENSHELL_IMAGE_BUILDER_DOWNLOAD, '0.15.0', 'linux', 'x64', '/output', new Map());

    expect(rename).not.toHaveBeenCalled();
  });

  test('re-downloads OpenShell when a binary is missing but the version marker exists', async () => {
    fileMap.set('/output/.openshell-version', true);
    fileMap.set('/output/openshell', false);
    vi.mocked(readFile).mockResolvedValue('0.0.55-linux-x64');
    stubDownloadFetch();
    stubOpenShellExtraction();
    const digests = new Map([
      ['openshell-x86_64-unknown-linux-musl.tar.gz', 'abc123'],
      ['openshell-gateway-x86_64-unknown-linux-gnu.tar.gz', 'abc123'],
      ['openshell-sandbox-x86_64-unknown-linux-gnu.tar.gz', 'abc123'],
      ['openshell-driver-vm-x86_64-unknown-linux-gnu.tar.gz', 'abc123'],
      ['openshell-driver-podman-x86_64-unknown-linux-gnu.tar.gz', 'abc123'],
      ['openshell-supervisor-x86_64-unknown-linux-gnu.tar.gz', 'abc123'],
      ['openshell-vm-kernel-x86_64.tar.gz', 'abc123'],
    ]);

    await downloadBinaries(OPENSHELL_DOWNLOAD, '0.0.55', 'linux', 'x64', '/output', digests);

    expect(vi.mocked(tar.extract)).toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining('openshell-sandbox-x86_64-unknown-linux-gnu.tar.gz'),
      expect.any(Object),
    );
  });

  test('extracts OpenShell archives and writes its version marker', async () => {
    stubDownloadFetch();
    stubOpenShellExtraction();
    const digests = new Map([
      ['openshell-x86_64-unknown-linux-musl.tar.gz', 'abc123'],
      ['openshell-gateway-x86_64-unknown-linux-gnu.tar.gz', 'abc123'],
      ['openshell-sandbox-x86_64-unknown-linux-musl.tar.gz', 'abc123'],
      ['openshell-driver-vm-x86_64-unknown-linux-gnu.tar.gz', 'abc123'],
      ['openshell-driver-podman-x86_64-unknown-linux-gnu.tar.gz', 'abc123'],
      ['openshell-supervisor-x86_64-unknown-linux-gnu.tar.gz', 'abc123'],
      ['openshell-vm-kernel-x86_64.tar.gz', 'abc123'],
    ]);

    await downloadBinaries(OPENSHELL_DOWNLOAD, '0.0.55', 'linux', 'x64', '/output', digests);

    expect(vi.mocked(tar.extract)).toHaveBeenCalledTimes(7);
    expect(writeFile).toHaveBeenCalledWith(
      expect.stringContaining('.openshell-version'),
      '0.0.55-linux-x64',
      expect.any(Object),
    );
    expect(chmod).toHaveBeenCalledTimes(7);
    expect(addHypervisorEntitlement).not.toHaveBeenCalled();
  });

  test('renames a direct image builder artifact and writes its version marker', async () => {
    stubDownloadFetch();
    const digests = new Map([['openshell-build-image-x86_64-unknown-linux-gnu', 'abc123']]);

    await downloadBinaries(OPENSHELL_IMAGE_BUILDER_DOWNLOAD, '0.15.0', 'linux', 'x64', '/output', digests);

    expect(tar.extract).not.toHaveBeenCalled();
    expect(rename).toHaveBeenCalledWith(
      path.join('/output', 'openshell-build-image-x86_64-unknown-linux-gnu'),
      path.join('/output', 'openshell-build-image'),
    );
    expect(writeFile).toHaveBeenCalledWith(
      expect.stringContaining('.openshell-build-image-version'),
      '0.15.0-linux-x64',
      expect.any(Object),
    );
    expect(chmod).toHaveBeenCalledWith(path.join('/output', 'openshell-build-image'), 0o755);
  });

  test('throws on checksum mismatch', async () => {
    stubDownloadFetch();
    const digests = new Map([['openshell-x86_64-unknown-linux-musl.tar.gz', 'wrongchecksum']]);

    await expect(downloadBinaries(OPENSHELL_DOWNLOAD, '0.0.55', 'linux', 'x64', '/output', digests)).rejects.toThrow(
      'checksum mismatch',
    );
  });

  test('throws on unsupported target', async () => {
    await expect(downloadBinaries(OPENSHELL_DOWNLOAD, '0.0.55', 'win32', 'x64', '/output', new Map())).rejects.toThrow(
      'unsupported target',
    );
  });

  test('handles darwin-arm64 OpenShell archives', async () => {
    stubDownloadFetch();
    stubOpenShellExtraction();
    const digests = new Map([
      ['openshell-aarch64-apple-darwin.tar.gz', 'abc123'],
      ['openshell-gateway-aarch64-apple-darwin.tar.gz', 'abc123'],
      ['openshell-driver-vm-aarch64-apple-darwin.tar.gz', 'abc123'],
      ['openshell-driver-podman-aarch64-apple-darwin.tar.gz', 'abc123'],
      ['openshell-sandbox-aarch64-unknown-linux-musl.tar.gz', 'abc123'],
      ['openshell-supervisor-aarch64-apple-darwin.tar.gz', 'abc123'],
      ['openshell-vm-kernel-aarch64.tar.gz', 'abc123'],
    ]);

    await downloadBinaries(OPENSHELL_DOWNLOAD, '0.0.55', 'darwin', 'arm64', '/output', digests);

    expect(mkdir).toHaveBeenCalledWith('/output', { recursive: true });
    expect(addHypervisorEntitlement).toHaveBeenCalledExactlyOnceWith(path.join('/output', 'openshell-driver-vm'));
    expect(addHypervisorEntitlement).toHaveBeenCalledAfter(vi.mocked(chmod));
    expect(writeFile).toHaveBeenCalledAfter(vi.mocked(addHypervisorEntitlement));
  });

  test.each([
    { platform: 'darwin', arch: 'arm64', triple: 'aarch64-apple-darwin' },
    { platform: 'linux', arch: 'x64', triple: 'x86_64-unknown-linux-gnu' },
    { platform: 'linux', arch: 'arm64', triple: 'aarch64-unknown-linux-gnu' },
  ])('bundles the Podman driver next to the gateway for $platform-$arch', async ({ platform, arch, triple }) => {
    stubDownloadFetch();
    stubOpenShellExtraction();
    const assetNames = OPENSHELL_DOWNLOAD.assets[`${platform}-${arch}`]?.flatMap(asset => asset.assetName) ?? [];
    const digests = new Map(assetNames.map(name => [name, 'abc123']));

    await downloadBinaries(OPENSHELL_DOWNLOAD, '0.1.11', platform, arch, '/output', digests);

    expect(fetch).toHaveBeenCalledWith(
      `https://github.com/openkaiden/openshell-drivers/releases/download/v0.1.11/openshell-driver-podman-${triple}.tar.gz`,
      expect.any(Object),
    );
    expect(tar.extract).toHaveBeenCalledWith(
      expect.objectContaining({
        file: path.join('/output', `openshell-driver-podman-${triple}.tar.gz`),
        cwd: '/output',
      }),
    );
    expect(fileMap.get('/output/openshell-driver-podman')).toBe(true);
    expect(chmod).toHaveBeenCalledWith(path.join('/output', 'openshell-driver-podman'), 0o755);
    expect(addHypervisorEntitlement).not.toHaveBeenCalledWith(path.join('/output', 'openshell-driver-podman'));
  });

  test.each([
    {
      platform: 'darwin',
      arch: 'arm64',
      core: ['openshell-gateway-aarch64-apple-darwin', 'openshell-sandbox-aarch64-unknown-linux-musl'],
      drivers: [
        'openshell-driver-vm-aarch64-apple-darwin',
        'openshell-supervisor-aarch64-apple-darwin',
        'openshell-vm-kernel-aarch64',
      ],
    },
    {
      platform: 'linux',
      arch: 'x64',
      core: ['openshell-gateway-x86_64-unknown-linux-gnu', 'openshell-supervisor-x86_64-unknown-linux-gnu'],
      drivers: ['openshell-driver-vm-x86_64-unknown-linux-gnu', 'openshell-vm-kernel-x86_64'],
    },
    {
      platform: 'linux',
      arch: 'arm64',
      core: ['openshell-gateway-aarch64-unknown-linux-gnu', 'openshell-supervisor-aarch64-unknown-linux-gnu'],
      drivers: ['openshell-driver-vm-aarch64-unknown-linux-gnu', 'openshell-vm-kernel-aarch64'],
    },
  ])('downloads each $platform-$arch asset from the repository releasing it', async ({
    platform,
    arch,
    core,
    drivers,
  }) => {
    stubDownloadFetch();
    stubOpenShellExtraction();
    const assetNames = OPENSHELL_DOWNLOAD.assets[`${platform}-${arch}`]?.flatMap(asset => asset.assetName) ?? [];

    await downloadBinaries(
      OPENSHELL_DOWNLOAD,
      '0.1.15',
      platform,
      arch,
      '/output',
      new Map(assetNames.map(name => [name, 'abc123'])),
    );

    const urls = vi.mocked(fetch).mock.calls.map(([url]) => url);
    expect(urls).toEqual(
      expect.arrayContaining([
        ...core.map(name => `https://github.com/ai-openshell/openshell/releases/download/v0.1.15/${name}.tar.gz`),
        ...drivers.map(
          name => `https://github.com/openkaiden/openshell-drivers/releases/download/v0.1.15/${name}.tar.gz`,
        ),
      ]),
    );
    expect(fileMap.get('/output/vm-kernel')).toBe(true);
    expect(fileMap.get('/output/openshell-sandbox')).toBe(true);
    expect(fileMap.get('/output/openshell-supervisor')).toBe(true);
  });

  test('re-downloads OpenShell when the cached version is missing the Podman driver', async () => {
    fileMap.set('/output/.openshell-version', true);
    fileMap.set('/output/openshell', true);
    fileMap.set('/output/openshell-gateway', true);
    fileMap.set('/output/openshell-driver-vm', true);
    vi.mocked(readFile).mockResolvedValue('0.1.11-darwin-arm64');
    stubDownloadFetch();
    stubOpenShellExtraction();
    const digests = new Map([
      ['openshell-aarch64-apple-darwin.tar.gz', 'abc123'],
      ['openshell-gateway-aarch64-apple-darwin.tar.gz', 'abc123'],
      ['openshell-driver-vm-aarch64-apple-darwin.tar.gz', 'abc123'],
      ['openshell-driver-podman-aarch64-apple-darwin.tar.gz', 'abc123'],
      ['openshell-sandbox-aarch64-unknown-linux-musl.tar.gz', 'abc123'],
      ['openshell-supervisor-aarch64-apple-darwin.tar.gz', 'abc123'],
      ['openshell-vm-kernel-aarch64.tar.gz', 'abc123'],
    ]);

    await downloadBinaries(OPENSHELL_DOWNLOAD, '0.1.11', 'darwin', 'arm64', '/output', digests);

    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining('openshell-driver-podman-aarch64-apple-darwin.tar.gz'),
      expect.any(Object),
    );
    expect(fileMap.get('/output/openshell-driver-podman')).toBe(true);
  });

  test('does not mark the download ready if adding the entitlement fails', async () => {
    stubDownloadFetch();
    stubOpenShellExtraction();
    vi.mocked(addHypervisorEntitlement).mockRejectedValue(new Error('codesign failed'));
    const digests = new Map([
      ['openshell-aarch64-apple-darwin.tar.gz', 'abc123'],
      ['openshell-gateway-aarch64-apple-darwin.tar.gz', 'abc123'],
      ['openshell-driver-vm-aarch64-apple-darwin.tar.gz', 'abc123'],
      ['openshell-driver-podman-aarch64-apple-darwin.tar.gz', 'abc123'],
      ['openshell-sandbox-aarch64-unknown-linux-musl.tar.gz', 'abc123'],
      ['openshell-supervisor-aarch64-apple-darwin.tar.gz', 'abc123'],
      ['openshell-vm-kernel-aarch64.tar.gz', 'abc123'],
    ]);

    await expect(downloadBinaries(OPENSHELL_DOWNLOAD, '0.0.55', 'darwin', 'arm64', '/output', digests)).rejects.toThrow(
      'codesign failed',
    );

    expect(writeFile).not.toHaveBeenCalled();
  });

  test('extracts Windows gateway from zip archive and skips chmod', async () => {
    stubDownloadFetch();
    const mockEntries: IZipEntry[] = [
      { isDirectory: false, entryName: 'openshell-gateway.exe' } as IZipEntry,
      { isDirectory: true, entryName: 'subdir/' } as IZipEntry,
    ];
    vi.mocked(AdmZip.prototype.getEntries).mockReturnValue(mockEntries);
    vi.mocked(AdmZip.prototype.extractEntryTo).mockImplementation((_entry: unknown, outDir: string) => {
      fileMap.set(normPath(path.join(outDir, 'openshell-gateway.exe')), true);
      return true;
    });
    const digests = new Map([['openshell-x86_64-pc-windows-msvc.zip', 'abc123']]);

    await downloadBinaries(OPENSHELL_WINDOWS_GATEWAY_DOWNLOAD, 'abc123', 'win32', 'x64', '/output', digests);

    expect(AdmZip).toHaveBeenCalled();
    expect(tar.extract).not.toHaveBeenCalled();
    expect(chmod).not.toHaveBeenCalled();
  });

  test('extracts only the matching entry when entryPath is specified', async () => {
    stubDownloadFetch();
    const mockEntries: IZipEntry[] = [
      { isDirectory: false, entryName: 'x64/wxc-exec.exe' } as IZipEntry,
      { isDirectory: false, entryName: 'arm64/wxc-exec.exe' } as IZipEntry,
      { isDirectory: false, entryName: 'x64/wxc-host-prep.exe' } as IZipEntry,
      { isDirectory: true, entryName: 'x64/' } as IZipEntry,
    ];
    vi.mocked(AdmZip.prototype.getEntries).mockReturnValue(mockEntries);
    vi.mocked(AdmZip.prototype.extractEntryTo).mockImplementation((_entry: unknown, outDir: string) => {
      fileMap.set(normPath(path.join(outDir, 'wxc-exec.exe')), true);
      return true;
    });
    const digests = new Map([['mxc-release-binaries.zip', 'abc123']]);

    await downloadBinaries(MXC_DOWNLOAD, '0.8.0', 'win32', 'x64', '/output', digests);

    expect(AdmZip.prototype.extractEntryTo).toHaveBeenCalledTimes(1);
    expect(AdmZip.prototype.extractEntryTo).toHaveBeenCalledWith(
      expect.objectContaining({ entryName: 'x64/wxc-exec.exe' }),
      '/output',
      false,
      true,
    );
    expect(chmod).not.toHaveBeenCalled();
  });

  test('skips MXC download when version marker and binary are cached', async () => {
    fileMap.set('/output/.mxc-version', true);
    fileMap.set('/output/wxc-exec.exe', true);
    vi.mocked(readFile).mockResolvedValue('0.8.0-win32-x64');
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        throw new Error('fetch should not be called when cached');
      }),
    );

    await downloadBinaries(MXC_DOWNLOAD, '0.8.0', 'win32', 'x64', '/output', new Map());
  });

  test('writes MXC version marker after download', async () => {
    stubDownloadFetch();
    const mockEntries: IZipEntry[] = [{ isDirectory: false, entryName: 'x64/wxc-exec.exe' } as IZipEntry];
    vi.mocked(AdmZip.prototype.getEntries).mockReturnValue(mockEntries);
    vi.mocked(AdmZip.prototype.extractEntryTo).mockImplementation((_entry: unknown, outDir: string) => {
      fileMap.set(normPath(path.join(outDir, 'wxc-exec.exe')), true);
      return true;
    });
    const digests = new Map([['mxc-release-binaries.zip', 'abc123']]);

    await downloadBinaries(MXC_DOWNLOAD, '0.8.0', 'win32', 'x64', '/output', digests);

    expect(writeFile).toHaveBeenCalledWith(
      expect.stringContaining('.mxc-version'),
      '0.8.0-win32-x64',
      expect.any(Object),
    );
  });

  test.each([
    { arch: 'x64', target: 'x86_64' },
    { arch: 'arm64', target: 'aarch64' },
  ])('downloads the image builder for Windows $arch', async ({ arch, target }) => {
    const assetName = `openshell-build-image-${target}-pc-windows-msvc.exe`;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, body: new PassThrough() }));
    stubOpenShellExtraction();

    await downloadBinaries(
      OPENSHELL_IMAGE_BUILDER_DOWNLOAD,
      '0.15.0',
      'win32',
      arch,
      '/output',
      new Map([[assetName, 'abc123']]),
    );

    expect(rename).toHaveBeenCalledWith(
      path.join('/output', assetName),
      path.join('/output', 'openshell-build-image.exe'),
    );
  });

  test('sends Authorization header when GITHUB_TOKEN is set', async () => {
    vi.stubEnv('GITHUB_TOKEN', 'test-token');
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, body: new PassThrough() });
    vi.stubGlobal('fetch', fetchMock);
    stubOpenShellExtraction();
    const digests = new Map([['openshell-build-image-x86_64-unknown-linux-gnu', 'abc123']]);

    await downloadBinaries(OPENSHELL_IMAGE_BUILDER_DOWNLOAD, '0.15.0', 'linux', 'x64', '/output', digests);

    expect(fetchMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer test-token' }) }),
    );
  });

  test('sends no Authorization header when GITHUB_TOKEN is unset', async () => {
    vi.stubEnv('GITHUB_TOKEN', '');
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, body: new PassThrough() });
    vi.stubGlobal('fetch', fetchMock);
    stubOpenShellExtraction();
    const digests = new Map([['openshell-build-image-x86_64-unknown-linux-gnu', 'abc123']]);

    await downloadBinaries(OPENSHELL_IMAGE_BUILDER_DOWNLOAD, '0.15.0', 'linux', 'x64', '/output', digests);

    expect(fetchMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ headers: expect.not.objectContaining({ Authorization: expect.any(String) }) }),
    );
  });
});

describe('getRelease', () => {
  test('strips the tag prefix and builds the digest map', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: () => ({
          tag_name: 'v0.0.55',
          assets: [
            { name: 'openshell-x86_64-unknown-linux-musl.tar.gz', digest: 'sha256:abc123' },
            { name: 'openshell-gateway-x86_64-unknown-linux-gnu.tar.gz', digest: 'sha256:def456' },
            { name: 'no-digest-asset.txt', digest: null },
          ],
        }),
      }),
    );

    const release = await getRelease(OPENSHELL_DOWNLOAD, '0.0.55');

    expect(release.version).toBe('0.0.55');
    expect(release.digests.get('openshell-x86_64-unknown-linux-musl.tar.gz')).toBe('abc123');
    expect(release.digests.get('openshell-gateway-x86_64-unknown-linux-gnu.tar.gz')).toBe('def456');
    expect(release.digests.has('no-digest-asset.txt')).toBe(false);
  });

  test('takes the digest of each asset from the repository releasing it only', async () => {
    const release = (toolDigest: string, driverDigest: string): Response =>
      Response.json({
        tag_name: 'v1.2.3',
        assets: [
          { name: 'tool.tar.gz', digest: `sha256:${toolDigest}` },
          { name: 'driver.tar.gz', digest: `sha256:${driverDigest}` },
        ],
      });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(release('abc123', 'not-its-asset'))
      .mockResolvedValueOnce(release('not-its-asset', 'def456'));
    vi.stubGlobal('fetch', fetchMock);

    const { version, digests } = await getRelease(
      {
        name: 'tool',
        repository: 'org/tool',
        assets: {
          'linux-x64': [
            { assetName: 'tool.tar.gz', binaryName: 'tool' },
            { repository: 'org/drivers', assetName: 'driver.tar.gz', binaryName: 'driver' },
          ],
        },
      },
      '1.2.3',
    );

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://api.github.com/repos/org/tool/releases/tags/v1.2.3',
      'https://api.github.com/repos/org/drivers/releases/tags/v1.2.3',
    ]);
    expect(version).toBe('1.2.3');
    expect(Object.fromEntries(digests)).toEqual({ 'tool.tar.gz': 'abc123', 'driver.tar.gz': 'def456' });
  });

  test('names the drivers repository when it has no release for the version', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ tag_name: 'v0.1.16', assets: [] }))
        .mockResolvedValueOnce(new Response(undefined, { status: 404, statusText: 'Not Found' })),
    );

    await expect(getRelease(OPENSHELL_DOWNLOAD, '0.1.16')).rejects.toThrow(
      'failed to fetch openshell release v0.1.16 of openkaiden/openshell-drivers: 404 Not Found',
    );
  });

  test('uses the configured GitHub repository', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () => ({ tag_name: 'v0.15.0', assets: [] }),
    });
    vi.stubGlobal('fetch', fetchMock);

    await getRelease(OPENSHELL_IMAGE_BUILDER_DOWNLOAD, '0.15.0');

    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.github.com/repos/openkaiden/openshell-build-image/releases/tags/v0.15.0',
      expect.any(Object),
    );
  });

  test('uses tag prefix for Windows gateway config', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () => ({ tag_name: 'v0.1.10', assets: [] }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const release = await getRelease(OPENSHELL_WINDOWS_GATEWAY_DOWNLOAD, '0.1.10');

    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.github.com/repos/jeffmaury/openshell-dist/releases/tags/v0.1.10',
      expect.any(Object),
    );
    expect(release.version).toBe('0.1.10');
  });

  test('uses default v tag prefix for MXC config', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () => ({ tag_name: 'v0.8.0', assets: [] }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const release = await getRelease(MXC_DOWNLOAD, '0.8.0');

    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.github.com/repos/microsoft/mxc/releases/tags/v0.8.0',
      expect.any(Object),
    );
    expect(release.version).toBe('0.8.0');
  });

  test('throws on fetch failure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 404,
        statusText: 'Not Found',
      }),
    );

    await expect(getRelease(OPENSHELL_DOWNLOAD, '0.0.99')).rejects.toThrow(
      'failed to fetch openshell release v0.0.99 of ai-openshell/openshell: 404 Not Found',
    );
  });
});
