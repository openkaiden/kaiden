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

import { createWriteStream, existsSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, normalize } from 'node:path';
import { pipeline } from 'node:stream/promises';

import AdmZip from 'adm-zip';
import * as tar from 'tar';

import { addHypervisorEntitlement } from './openshell-entitlements';
import { sha256 } from './sha256';

export interface ReleaseInfo {
  version: string;
  digests: Map<string, string>;
}

interface AssetSpec {
  /** Repository releasing the asset under the same tag, when it is not the repository of the download. */
  repository?: string;
  assetName: string | string[];
  binaryName: string;
  subdir?: string;
  entryPath?: string;
  postDownload?: (binaryPath: string) => Promise<void>;
}

export interface GitHubArtifactDownload {
  name: string;
  repository: string;
  tagPrefix?: string;
  assets: Record<string, AssetSpec[]>;
}

// Since 0.1.13, OpenShell releases no longer include the compute drivers. This repository builds them from
// ai-openshell/desktop, with the files the VM driver needs, in releases that have the tag of the OpenShell release.
const OPENSHELL_DRIVERS_REPOSITORY = 'openkaiden/openshell-drivers';

export const OPENSHELL_DOWNLOAD: GitHubArtifactDownload = {
  name: 'openshell',
  repository: 'ai-openshell/openshell',
  assets: {
    'darwin-arm64': [
      { assetName: 'openshell-aarch64-apple-darwin.tar.gz', binaryName: 'openshell' },
      {
        assetName: 'openshell-gateway-aarch64-apple-darwin.tar.gz',
        binaryName: 'openshell-gateway',
      },
      {
        repository: OPENSHELL_DRIVERS_REPOSITORY,
        assetName: 'openshell-driver-vm-aarch64-apple-darwin.tar.gz',
        binaryName: 'openshell-driver-vm',
        postDownload: addHypervisorEntitlement,
      },
      {
        repository: OPENSHELL_DRIVERS_REPOSITORY,
        assetName: 'openshell-driver-podman-aarch64-apple-darwin.tar.gz',
        binaryName: 'openshell-driver-podman',
      },
      // Runs inside the sandboxes, which are Linux on macOS too.
      {
        assetName: 'openshell-sandbox-aarch64-unknown-linux-musl.tar.gz',
        binaryName: 'openshell-sandbox',
      },
      {
        repository: OPENSHELL_DRIVERS_REPOSITORY,
        assetName: 'openshell-supervisor-aarch64-apple-darwin.tar.gz',
        binaryName: 'openshell-supervisor',
      },
      {
        repository: OPENSHELL_DRIVERS_REPOSITORY,
        assetName: 'openshell-vm-kernel-aarch64.tar.gz',
        binaryName: 'vm-kernel',
      },
    ],
    'linux-x64': [
      { assetName: 'openshell-x86_64-unknown-linux-musl.tar.gz', binaryName: 'openshell' },
      {
        assetName: 'openshell-gateway-x86_64-unknown-linux-gnu.tar.gz',
        binaryName: 'openshell-gateway',
      },
      {
        assetName: [
          'openshell-sandbox-x86_64-unknown-linux-musl.tar.gz',
          'openshell-sandbox-x86_64-unknown-linux-gnu.tar.gz',
        ],
        binaryName: 'openshell-sandbox',
      },
      {
        repository: OPENSHELL_DRIVERS_REPOSITORY,
        assetName: 'openshell-driver-vm-x86_64-unknown-linux-gnu.tar.gz',
        binaryName: 'openshell-driver-vm',
      },
      {
        repository: OPENSHELL_DRIVERS_REPOSITORY,
        assetName: 'openshell-driver-podman-x86_64-unknown-linux-gnu.tar.gz',
        binaryName: 'openshell-driver-podman',
      },
      {
        assetName: 'openshell-supervisor-x86_64-unknown-linux-gnu.tar.gz',
        binaryName: 'openshell-supervisor',
      },
      {
        repository: OPENSHELL_DRIVERS_REPOSITORY,
        assetName: 'openshell-vm-kernel-x86_64.tar.gz',
        binaryName: 'vm-kernel',
      },
    ],
    'linux-arm64': [
      { assetName: 'openshell-aarch64-unknown-linux-musl.tar.gz', binaryName: 'openshell' },
      {
        assetName: 'openshell-gateway-aarch64-unknown-linux-gnu.tar.gz',
        binaryName: 'openshell-gateway',
      },
      {
        assetName: [
          'openshell-sandbox-aarch64-unknown-linux-musl.tar.gz',
          'openshell-sandbox-aarch64-unknown-linux-gnu.tar.gz',
        ],
        binaryName: 'openshell-sandbox',
      },
      {
        repository: OPENSHELL_DRIVERS_REPOSITORY,
        assetName: 'openshell-driver-vm-aarch64-unknown-linux-gnu.tar.gz',
        binaryName: 'openshell-driver-vm',
      },
      {
        repository: OPENSHELL_DRIVERS_REPOSITORY,
        assetName: 'openshell-driver-podman-aarch64-unknown-linux-gnu.tar.gz',
        binaryName: 'openshell-driver-podman',
      },
      {
        assetName: 'openshell-supervisor-aarch64-unknown-linux-gnu.tar.gz',
        binaryName: 'openshell-supervisor',
      },
      {
        repository: OPENSHELL_DRIVERS_REPOSITORY,
        assetName: 'openshell-vm-kernel-aarch64.tar.gz',
        binaryName: 'vm-kernel',
      },
    ],
  },
};

export const OPENSHELL_IMAGE_BUILDER_DOWNLOAD: GitHubArtifactDownload = {
  name: 'openshell-build-image',
  repository: 'openkaiden/openshell-build-image',
  assets: {
    'darwin-arm64': [
      {
        assetName: 'openshell-build-image-aarch64-apple-darwin',
        binaryName: 'openshell-build-image',
      },
    ],
    'linux-x64': [
      {
        assetName: 'openshell-build-image-x86_64-unknown-linux-gnu',
        binaryName: 'openshell-build-image',
      },
    ],
    'linux-arm64': [
      {
        assetName: 'openshell-build-image-aarch64-unknown-linux-gnu',
        binaryName: 'openshell-build-image',
      },
    ],
    'win32-x64': [
      {
        assetName: 'openshell-build-image-x86_64-pc-windows-msvc.exe',
        binaryName: 'openshell-build-image.exe',
      },
    ],
    'win32-arm64': [
      {
        assetName: 'openshell-build-image-aarch64-pc-windows-msvc.exe',
        binaryName: 'openshell-build-image.exe',
      },
    ],
  },
};

export const OPENSHELL_WINDOWS_GATEWAY_DOWNLOAD: GitHubArtifactDownload = {
  name: 'openshell-windows-gateway',
  repository: 'jeffmaury/openshell-dist',
  tagPrefix: 'v',
  assets: {
    'win32-x64': [{ assetName: 'openshell-x86_64-pc-windows-msvc.zip', binaryName: 'openshell-gateway.exe' }],
    'win32-arm64': [{ assetName: 'openshell-aarch64-pc-windows-msvc.zip', binaryName: 'openshell-gateway.exe' }],
  },
};

export const MXC_DOWNLOAD: GitHubArtifactDownload = {
  name: 'mxc',
  repository: 'microsoft/mxc',
  assets: {
    'win32-x64': [{ assetName: 'mxc-release-binaries.zip', binaryName: 'wxc-exec.exe', entryPath: 'x64/wxc-exec.exe' }],
    'win32-arm64': [
      { assetName: 'mxc-release-binaries.zip', binaryName: 'wxc-exec.exe', entryPath: 'arm64/wxc-exec.exe' },
    ],
  },
};

export async function getRelease(downloadConfig: GitHubArtifactDownload, version: string): Promise<ReleaseInfo> {
  const headers: Record<string, string> = { Accept: 'application/vnd.github.v3+json' };
  const token = process.env['GITHUB_TOKEN'];
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  const prefix = downloadConfig.tagPrefix ?? 'v';
  const tag = `${prefix}${version}`;
  const assetNames = new Map<string, string[]>([[downloadConfig.repository, []]]);
  for (const asset of Object.values(downloadConfig.assets).flat()) {
    const repository = asset.repository ?? downloadConfig.repository;
    assetNames.set(repository, [...(assetNames.get(repository) ?? []), asset.assetName].flat());
  }
  const digests = new Map<string, string>();
  let resolvedVersion = version;
  for (const [repository, names] of assetNames) {
    const res = await fetch(`https://api.github.com/repos/${repository}/releases/tags/${tag}`, {
      headers,
      redirect: 'follow',
    });
    if (!res.ok) {
      throw new Error(
        `failed to fetch ${downloadConfig.name} release ${tag} of ${repository}: ${res.status} ${res.statusText}`,
      );
    }
    const data = (await res.json()) as { tag_name: string; assets: { name: string; digest: string | null }[] };
    if (repository === downloadConfig.repository) {
      resolvedVersion = prefix ? data.tag_name.replace(new RegExp(`^${prefix}`), '') : data.tag_name;
    }
    for (const asset of data.assets) {
      // A repository only vouches for its own assets: it must not replace the digest of another one's.
      if (asset.digest && names.includes(asset.name)) {
        digests.set(asset.name, asset.digest.replace(/^sha256:/, ''));
      }
    }
  }
  return { version: resolvedVersion, digests };
}

async function download(url: string, dest: string): Promise<void> {
  const headers: Record<string, string> = {};
  const token = process.env['GITHUB_TOKEN'];
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  const res = await fetch(url, { headers, redirect: 'follow' });
  if (!res.ok || !res.body) {
    throw new Error(`failed to download ${url}: ${res.status} ${res.statusText}`);
  }
  await pipeline(res.body, createWriteStream(dest));
}

async function verifyChecksum(digests: Map<string, string>, assetFileName: string, filePath: string): Promise<void> {
  const expected = digests.get(assetFileName);
  if (!expected) {
    throw new Error(`no digest found for ${assetFileName} in release assets`);
  }

  const actual = await sha256(filePath);
  if (actual !== expected) {
    throw new Error(`checksum mismatch for ${assetFileName}: expected ${expected}, got ${actual}`);
  }
  console.log(`checksum verified for ${assetFileName}`);
}

function isSafePath(entryName: string): boolean {
  const normalized = normalize(entryName.replace(/\\/g, '/'));
  return !normalized.startsWith('..') && !normalized.startsWith('/');
}

async function extract(archive: string, outDir: string): Promise<void> {
  await tar.extract({
    file: archive,
    cwd: outDir,
    filter: (path: string) => isSafePath(path),
  });
}

function extractZip(archive: string, outDir: string, entryPath?: string): void {
  const zip = new AdmZip(archive);
  for (const entry of zip.getEntries()) {
    if (entry.isDirectory) continue;
    if (!isSafePath(entry.entryName)) continue;
    if (entryPath && entry.entryName !== entryPath) continue;
    zip.extractEntryTo(entry, outDir, false, true);
  }
}

export async function downloadBinaries(
  downloadConfig: GitHubArtifactDownload,
  version: string,
  platform: string,
  arch: string,
  outputDir: string,
  digests: Map<string, string>,
): Promise<void> {
  const key = `${platform}-${arch}`;
  const assets = downloadConfig.assets[key];
  if (!assets) {
    throw new Error(`unsupported target: ${key}. Supported: ${Object.keys(downloadConfig.assets).join(', ')}`);
  }

  const versionFile = join(outputDir, `.${downloadConfig.name}-version`);
  const versionMarker = `${version}-${platform}-${arch}`;

  if (existsSync(versionFile)) {
    const existing = await readFile(versionFile, { encoding: 'utf-8' });
    const allPresent = assets.every(asset => {
      const dir = asset.subdir ? join(outputDir, asset.subdir) : outputDir;
      return existsSync(join(dir, asset.binaryName));
    });
    if (existing.trim() === versionMarker && allPresent) {
      console.log(`${downloadConfig.name} ${version} for ${platform}/${arch} already downloaded`);
      for (const asset of assets) {
        const dir = asset.subdir ? join(outputDir, asset.subdir) : outputDir;
        await asset.postDownload?.(join(dir, asset.binaryName));
      }
      return;
    }
  }

  await rm(outputDir, { recursive: true, force: true });
  await mkdir(outputDir, { recursive: true });

  for (const asset of assets) {
    const assetDir = asset.subdir ? join(outputDir, asset.subdir) : outputDir;
    await mkdir(assetDir, { recursive: true });

    const assetNames = Array.isArray(asset.assetName) ? asset.assetName : [asset.assetName];
    const assetName = assetNames.find(name => digests.has(name)) ?? assetNames[0];
    const prefix = downloadConfig.tagPrefix ?? 'v';
    const repository = asset.repository ?? downloadConfig.repository;
    const url = `https://github.com/${repository}/releases/download/${prefix}${version}/${assetName}`;
    const downloadPath = join(assetDir, assetName);
    const binaryPath = join(assetDir, asset.binaryName);

    console.log(`downloading ${asset.binaryName} ${version} for ${platform}/${arch}...`);
    await download(url, downloadPath);
    await verifyChecksum(digests, assetName, downloadPath);

    if (assetName.endsWith('.tar.gz')) {
      console.log(`extracting ${asset.binaryName}...`);
      await extract(downloadPath, assetDir);
      await rm(downloadPath);
    } else if (assetName.endsWith('.zip')) {
      console.log(`extracting ${asset.binaryName}...`);
      extractZip(downloadPath, assetDir, asset.entryPath);
      await rm(downloadPath);
    } else if (downloadPath !== binaryPath) {
      await rename(downloadPath, binaryPath);
    }

    if (!existsSync(binaryPath)) {
      throw new Error(`expected binary at ${binaryPath}`);
    }
    if (platform !== 'win32') {
      await chmod(binaryPath, 0o755);
    }
    await asset.postDownload?.(binaryPath);
  }

  await writeFile(versionFile, versionMarker, { encoding: 'utf-8' });
  console.log(`${downloadConfig.name} ${version} for ${platform}/${arch} ready`);
}
