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
 ***********************************************************************/

import { strict as assert } from 'node:assert';
import { access, copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { beforeEach, describe, expect, test, vi } from 'vitest';

import type { AgentSandboxCreateOptions, NetworkConfiguration } from '/@api/agent-sandbox-info.js';

import { HostPresetRegistry } from './host-preset-registry.js';
import { SandboxConfigWriter } from './sandbox-config-writer.js';

vi.mock(import('node:fs/promises'));
vi.mock(import('./host-preset-registry.js'));

function mockEnoent(): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error('ENOENT');
  err.code = 'ENOENT';
  return err;
}

const defaultOptions: AgentSandboxCreateOptions = {
  sourcePath: '/tmp/my-project',
  agent: 'claude',
  model: 'anthropic::claude-sonnet-4::',
  gateway: 'kaiden',
};

const CONFIG_DIR = '/tmp/ws1/.kaiden';

let writer: SandboxConfigWriter;

beforeEach(() => {
  vi.resetAllMocks();
  writer = new SandboxConfigWriter(HostPresetRegistry.prototype);
});

describe('writeSandboxConfig', () => {
  test('writes sandbox.json with skills', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(readFile).mockRejectedValue(mockEnoent());

    await writer.writeWorkspaceConfig({
      ...defaultOptions,
      skills: ['/home/user/.kaiden/skills/kubernetes', '/home/user/.kaiden/skills/code-review'],
    });

    expect(mkdir).toHaveBeenCalledWith(join('/tmp/my-project', '.kaiden'), { recursive: true });
    const call = vi.mocked(writeFile).mock.calls[0];
    assert(call !== undefined, 'writeFile was not called');
    assert(typeof call[1] === 'string', 'writeFile second argument is not a string');
    const parsed = JSON.parse(call[1]);
    expect(parsed.skills).toEqual(['/home/user/.kaiden/skills/kubernetes', '/home/user/.kaiden/skills/code-review']);
  });

  test('merges skills into existing sandbox.json', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(readFile).mockResolvedValue(JSON.stringify({ mcp: { servers: [] } }));

    await writer.writeWorkspaceConfig({
      ...defaultOptions,
      skills: ['/home/user/.kaiden/skills/kubernetes'],
    });

    const call = vi.mocked(writeFile).mock.calls[0];
    assert(call !== undefined, 'writeFile was not called');
    assert(typeof call[1] === 'string', 'writeFile second argument is not a string');
    const parsed = JSON.parse(call[1]);
    expect(parsed.mcp).toEqual({ servers: [] });
    expect(parsed.skills).toEqual(['/home/user/.kaiden/skills/kubernetes']);
  });

  test('writes sandbox.json with network', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(readFile).mockRejectedValue(mockEnoent());

    await writer.writeWorkspaceConfig({
      ...defaultOptions,
      network: { mode: 'deny', hosts: ['registry.npmjs.org', 'pypi.org'] },
    });

    expect(mkdir).toHaveBeenCalledWith(join('/tmp/my-project', '.kaiden'), { recursive: true });
    const call = vi.mocked(writeFile).mock.calls[0];
    assert(call !== undefined, 'writeFile was not called');
    assert(typeof call[1] === 'string', 'writeFile second argument is not a string');
    const parsed = JSON.parse(call[1]);
    expect(parsed.network).toEqual({ mode: 'deny', hosts: ['registry.npmjs.org', 'pypi.org'] });
  });

  test('write empty sandbox.json when no skills, network, secrets, mcp, mounts or workspaceConfiguration provided', async () => {
    vi.mocked(readFile).mockRejectedValue(mockEnoent());
    await writer.writeWorkspaceConfig(defaultOptions);

    expect(writeFile).toHaveBeenCalled();
  });

  test('writes sandbox.json with mounts', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(readFile).mockRejectedValue(mockEnoent());

    await writer.writeWorkspaceConfig({
      ...defaultOptions,
      mounts: [
        { host: '/home/user/data', target: '/workspace/data', ro: false },
        { host: '$HOME/.gitconfig', target: '$HOME/.gitconfig', ro: true },
      ],
    });

    expect(mkdir).toHaveBeenCalledWith(join('/tmp/my-project', '.kaiden'), { recursive: true });
    const call = vi.mocked(writeFile).mock.calls[0];
    assert(call !== undefined, 'writeFile was not called');
    assert(typeof call[1] === 'string', 'writeFile second argument is not a string');
    const parsed = JSON.parse(call[1]);
    expect(parsed.mounts).toEqual([
      { host: '/home/user/data', target: '/workspace/data', ro: false },
      { host: '$HOME/.gitconfig', target: '$HOME/.gitconfig', ro: true },
    ]);
  });

  test('merges mounts into existing sandbox.json preserving other fields', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(readFile).mockResolvedValue(JSON.stringify({ mcp: { servers: [] }, network: { mode: 'allow' } }));

    await writer.writeWorkspaceConfig({
      ...defaultOptions,
      mounts: [{ host: '$HOME', target: '$HOME', ro: false }],
    });

    const call = vi.mocked(writeFile).mock.calls[0];
    assert(call !== undefined, 'writeFile was not called');
    assert(typeof call[1] === 'string', 'writeFile second argument is not a string');
    const parsed = JSON.parse(call[1]);
    expect(parsed.mcp).toEqual({ servers: [] });
    expect(parsed.network).toEqual({ mode: 'allow' });
    expect(parsed.mounts).toEqual([{ host: '$HOME', target: '$HOME', ro: false }]);
  });

  test('merges network into existing sandbox.json', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(readFile).mockResolvedValue(JSON.stringify({ mcp: { servers: [] } }));

    await writer.writeWorkspaceConfig({
      ...defaultOptions,
      network: { mode: 'allow' },
    });

    const call = vi.mocked(writeFile).mock.calls[0];
    assert(call !== undefined, 'writeFile was not called');
    assert(typeof call[1] === 'string', 'writeFile second argument is not a string');
    const parsed = JSON.parse(call[1]);
    expect(parsed.mcp).toEqual({ servers: [] });
    expect(parsed.network).toEqual({ mode: 'allow' });
  });

  describe('host presets', () => {
    beforeEach(() => {
      vi.mocked(HostPresetRegistry.prototype.getHostnames).mockReturnValue(['github.com', '*.github.com']);
    });

    test.each<{
      scenario: string;
      existing?: NetworkConfiguration;
      selected?: NetworkConfiguration;
      expected: NetworkConfiguration;
    }>([
      {
        scenario: 'added to the selected hosts without duplicates',
        selected: { mode: 'deny', hosts: ['registry.npmjs.org', 'github.com'] },
        expected: { mode: 'deny', hosts: ['registry.npmjs.org', 'github.com', '*.github.com'] },
      },
      {
        scenario: 'added when all hosts are denied',
        selected: { mode: 'deny' },
        expected: { mode: 'deny', hosts: ['github.com', '*.github.com'] },
      },
      {
        scenario: 'added to the hosts of the existing sandbox.json when no network is selected',
        existing: { mode: 'deny', hosts: ['example.com'] },
        expected: { mode: 'deny', hosts: ['example.com', 'github.com', '*.github.com'] },
      },
      {
        scenario: 'the only hosts when there is no network configuration',
        expected: { mode: 'deny', hosts: ['github.com', '*.github.com'] },
      },
    ])('hosts are $scenario', async ({ existing, selected, expected }) => {
      vi.mocked(readFile).mockResolvedValue(JSON.stringify({ network: existing }));

      const result = await writer.writeWorkspaceConfig({
        ...defaultOptions,
        network: selected,
        hostPresets: ['github'],
      });

      expect(HostPresetRegistry.prototype.getHostnames).toHaveBeenCalledWith(['github']);
      expect(result.network).toEqual(expected);
      const content = vi.mocked(writeFile).mock.calls[0]?.[1];
      assert(typeof content === 'string', 'writeFile second argument is not a string');
      expect(JSON.parse(content).network).toEqual(expected);
    });

    test('presets are ignored when all hosts are allowed', async () => {
      vi.mocked(readFile).mockRejectedValue(mockEnoent());

      const result = await writer.writeWorkspaceConfig({
        ...defaultOptions,
        network: { mode: 'allow' },
        hostPresets: ['github'],
      });

      expect(HostPresetRegistry.prototype.getHostnames).not.toHaveBeenCalled();
      expect(result.network).toEqual({ mode: 'allow' });
    });

    test('does not write sandbox.json when a preset is not registered', async () => {
      vi.mocked(HostPresetRegistry.prototype.getHostnames).mockImplementation(() => {
        throw new Error(`Host preset with id 'unknown' is not registered`);
      });
      vi.mocked(readFile).mockRejectedValue(mockEnoent());

      await expect(
        writer.writeWorkspaceConfig({ ...defaultOptions, network: { mode: 'deny' }, hostPresets: ['unknown'] }),
      ).rejects.toThrow(`Host preset with id 'unknown' is not registered`);

      expect(writeFile).not.toHaveBeenCalled();
    });
  });

  test('writes sandbox.json with both skills and network', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(readFile).mockRejectedValue(mockEnoent());

    await writer.writeWorkspaceConfig({
      ...defaultOptions,
      skills: ['/home/user/.kaiden/skills/kubernetes'],
      network: { mode: 'deny', hosts: ['registry.npmjs.org'] },
    });

    const call = vi.mocked(writeFile).mock.calls[0];
    assert(call !== undefined, 'writeFile was not called');
    assert(typeof call[1] === 'string', 'writeFile second argument is not a string');
    const parsed = JSON.parse(call[1]);
    expect(parsed.skills).toEqual(['/home/user/.kaiden/skills/kubernetes']);
    expect(parsed.network).toEqual({ mode: 'deny', hosts: ['registry.npmjs.org'] });
  });

  test('writes sandbox.json with secrets', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(readFile).mockRejectedValue(mockEnoent());

    await writer.writeWorkspaceConfig({
      ...defaultOptions,
      secrets: ['github-token', 'anthropic-key'],
    });

    expect(mkdir).toHaveBeenCalledWith(join('/tmp/my-project', '.kaiden'), { recursive: true });
    const call = vi.mocked(writeFile).mock.calls[0];
    assert(call !== undefined, 'writeFile was not called');
    assert(typeof call[1] === 'string', 'writeFile second argument is not a string');
    const parsed = JSON.parse(call[1]);
    expect(parsed.secrets).toEqual(['github-token', 'anthropic-key']);
  });

  test('merges secrets into existing sandbox.json preserving other fields', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(readFile).mockResolvedValue(JSON.stringify({ mcp: { servers: [] } }));

    await writer.writeWorkspaceConfig({
      ...defaultOptions,
      secrets: ['github-token'],
    });

    const call = vi.mocked(writeFile).mock.calls[0];
    assert(call !== undefined, 'writeFile was not called');
    assert(typeof call[1] === 'string', 'writeFile second argument is not a string');
    const parsed = JSON.parse(call[1]);
    expect(parsed.mcp).toEqual({ servers: [] });
    expect(parsed.secrets).toEqual(['github-token']);
  });

  test('writes sandbox.json with both skills and secrets', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(readFile).mockRejectedValue(mockEnoent());

    await writer.writeWorkspaceConfig({
      ...defaultOptions,
      skills: ['/home/user/.kaiden/skills/kubernetes'],
      secrets: ['github-token', 'anthropic-key'],
    });

    const call = vi.mocked(writeFile).mock.calls[0];
    assert(call !== undefined, 'writeFile was not called');
    assert(typeof call[1] === 'string', 'writeFile second argument is not a string');
    const parsed = JSON.parse(call[1]);
    expect(parsed.skills).toEqual(['/home/user/.kaiden/skills/kubernetes']);
    expect(parsed.secrets).toEqual(['github-token', 'anthropic-key']);
  });

  test('writes sandbox.json with command-based MCP servers and adds Python feature for uvx', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(readFile).mockRejectedValue(mockEnoent());

    await writer.writeWorkspaceConfig({
      ...defaultOptions,
      mcp: {
        commands: [{ name: 'pypi-server', command: 'uvx', args: ['mcp-server==1.0.0'], env: { API_KEY: 'test' } }],
      },
    });

    const calls = vi.mocked(writeFile).mock.calls;
    const configCall = calls.find(c => String(c[0]).endsWith('sandbox.json'));
    assert(configCall !== undefined, 'writeFile was not called with sandbox.json');
    assert(typeof configCall[1] === 'string', 'writeFile second argument is not a string');
    const parsed = JSON.parse(configCall[1]);
    expect(parsed.mcp.commands).toEqual([
      {
        name: 'pypi-server',
        command: 'uvx',
        args: ['mcp-server==1.0.0'],
        env: { API_KEY: 'test', UV_SYSTEM_CERTS: '1' },
      },
    ]);
    expect(parsed.features).toEqual({ './uv-feature': {} });
    expect(parsed.network).toBeUndefined();
  });

  test('writes sandbox.json with both remote and command-based MCP servers', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(readFile).mockRejectedValue(mockEnoent());

    await writer.writeWorkspaceConfig({
      ...defaultOptions,
      mcp: {
        servers: [{ name: 'github', url: 'https://mcp.github.com/sse' }],
        commands: [{ name: 'playwright', command: 'npx', args: ['-y', '@playwright/mcp'] }],
      },
    });

    const call = vi.mocked(writeFile).mock.calls[0];
    assert(call !== undefined, 'writeFile was not called');
    assert(typeof call[1] === 'string', 'writeFile second argument is not a string');
    const parsed = JSON.parse(call[1]);
    expect(parsed.mcp.servers).toEqual([{ name: 'github', url: 'https://mcp.github.com/sse' }]);
    expect(parsed.mcp.commands).toEqual([{ name: 'playwright', command: 'npx', args: ['-y', '@playwright/mcp'] }]);
    expect(parsed.features).toEqual({ 'ghcr.io/devcontainers/features/node:1': { version: '22' } });
  });

  test('preserves existing feature config rather than overwriting', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(readFile).mockResolvedValue(
      JSON.stringify({
        features: { './uv-feature': { version: '3.12' } },
      }),
    );

    await writer.writeWorkspaceConfig({
      ...defaultOptions,
      mcp: {
        commands: [{ name: 'pypi-server', command: 'uvx', args: ['mcp-server==1.0.0'] }],
      },
    });

    const calls = vi.mocked(writeFile).mock.calls;
    const configCall = calls.find(c => String(c[0]).endsWith('sandbox.json'));
    assert(configCall !== undefined, 'writeFile was not called with sandbox.json');
    assert(typeof configCall[1] === 'string', 'writeFile second argument is not a string');
    const parsed = JSON.parse(configCall[1]);
    expect(parsed.features).toEqual({ './uv-feature': { version: '3.12' } });
  });

  test('writes sandbox.json with environment and mounts from workspaceConfiguration', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(readFile).mockRejectedValue(mockEnoent());

    await writer.writeWorkspaceConfig({
      ...defaultOptions,
      sandboxConfiguration: {
        environment: [
          { name: 'CLAUDE_CODE_USE_VERTEX', value: '1' },
          { name: 'CLOUD_ML_REGION', value: 'us-east5' },
        ],
        mounts: [
          {
            host: '$HOME/.config/gcloud/application_default_credentials.json',
            target: '$HOME/.config/gcloud/application_default_credentials.json',
            ro: true,
          },
        ],
      },
    });

    expect(mkdir).toHaveBeenCalledWith(join('/tmp/my-project', '.kaiden'), { recursive: true });
    const call = vi.mocked(writeFile).mock.calls[0];
    assert(call !== undefined, 'writeFile was not called');
    assert(typeof call[1] === 'string', 'writeFile second argument is not a string');
    const parsed = JSON.parse(call[1]);
    expect(parsed.environment).toEqual([
      { name: 'CLAUDE_CODE_USE_VERTEX', value: '1' },
      { name: 'CLOUD_ML_REGION', value: 'us-east5' },
    ]);
    expect(parsed.mounts).toEqual([
      {
        host: '$HOME/.config/gcloud/application_default_credentials.json',
        target: '$HOME/.config/gcloud/application_default_credentials.json',
        ro: true,
      },
    ]);
  });

  test('merges sandboxConfiguration environment into existing sandbox.json', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(readFile).mockResolvedValue(JSON.stringify({ environment: [{ name: 'EXISTING_VAR', value: 'keep' }] }));

    await writer.writeWorkspaceConfig({
      ...defaultOptions,
      sandboxConfiguration: {
        environment: [{ name: 'NEW_VAR', value: 'added' }],
      },
    });

    const call = vi.mocked(writeFile).mock.calls[0];
    assert(call !== undefined, 'writeFile was not called');
    assert(typeof call[1] === 'string', 'writeFile second argument is not a string');
    const parsed = JSON.parse(call[1]);
    expect(parsed.environment).toEqual([
      { name: 'EXISTING_VAR', value: 'keep' },
      { name: 'NEW_VAR', value: 'added' },
    ]);
  });

  test('deduplicates environment entries by name keeping first occurrence', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(readFile).mockResolvedValue(
      JSON.stringify({ environment: [{ name: 'CLOUD_ML_REGION', value: 'existing-region' }] }),
    );

    await writer.writeWorkspaceConfig({
      ...defaultOptions,
      sandboxConfiguration: {
        environment: [
          { name: 'CLOUD_ML_REGION', value: 'new-region' },
          { name: 'NEW_VAR', value: 'added' },
        ],
      },
    });

    const call = vi.mocked(writeFile).mock.calls[0];
    assert(call !== undefined, 'writeFile was not called');
    assert(typeof call[1] === 'string', 'writeFile second argument is not a string');
    const parsed = JSON.parse(call[1]);
    expect(parsed.environment).toEqual([
      { name: 'CLOUD_ML_REGION', value: 'existing-region' },
      { name: 'NEW_VAR', value: 'added' },
    ]);
  });

  test('deduplicates mounts by host and target keeping first occurrence', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(readFile).mockResolvedValue(
      JSON.stringify({
        mounts: [{ host: '$HOME/.config/gcloud/adc.json', target: '$HOME/.config/gcloud/adc.json', ro: true }],
      }),
    );

    await writer.writeWorkspaceConfig({
      ...defaultOptions,
      sandboxConfiguration: {
        mounts: [
          { host: '$HOME/.config/gcloud/adc.json', target: '$HOME/.config/gcloud/adc.json', ro: false },
          { host: '$HOME/.ssh/config', target: '$HOME/.ssh/config', ro: true },
        ],
      },
    });

    const call = vi.mocked(writeFile).mock.calls[0];
    assert(call !== undefined, 'writeFile was not called');
    assert(typeof call[1] === 'string', 'writeFile second argument is not a string');
    const parsed = JSON.parse(call[1]);
    expect(parsed.mounts).toEqual([
      { host: '$HOME/.config/gcloud/adc.json', target: '$HOME/.config/gcloud/adc.json', ro: true },
      { host: '$HOME/.ssh/config', target: '$HOME/.ssh/config', ro: true },
    ]);
  });

  test('merges sandboxConfiguration secrets with explicit secrets deduplicating', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(readFile).mockRejectedValue(mockEnoent());

    await writer.writeWorkspaceConfig({
      ...defaultOptions,
      secrets: ['github-token', 'shared-secret'],
      sandboxConfiguration: {
        secrets: ['vertex-creds', 'shared-secret'],
      },
    });

    const call = vi.mocked(writeFile).mock.calls[0];
    assert(call !== undefined, 'writeFile was not called');
    assert(typeof call[1] === 'string', 'writeFile second argument is not a string');
    const parsed = JSON.parse(call[1]);
    expect(parsed.secrets).toEqual(['github-token', 'shared-secret', 'vertex-creds']);
  });

  test('writes sandbox.json with sandboxConfiguration alone when no other options set', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(readFile).mockRejectedValue(mockEnoent());

    await writer.writeWorkspaceConfig({
      ...defaultOptions,
      sandboxConfiguration: {
        environment: [{ name: 'FOO', value: 'bar' }],
      },
    });

    expect(writeFile).toHaveBeenCalled();
    const call = vi.mocked(writeFile).mock.calls[0];
    assert(call !== undefined, 'writeFile was not called');
    assert(typeof call[1] === 'string', 'writeFile second argument is not a string');
    const parsed = JSON.parse(call[1]);
    expect(parsed.environment).toEqual([{ name: 'FOO', value: 'bar' }]);
  });

  test('writes sandbox.json combining sandboxConfiguration with explicit skills and network', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(readFile).mockRejectedValue(mockEnoent());

    await writer.writeWorkspaceConfig({
      ...defaultOptions,
      skills: ['/home/user/.kaiden/skills/kubernetes'],
      network: { mode: 'deny', hosts: ['registry.npmjs.org'] },
      sandboxConfiguration: {
        environment: [{ name: 'CLAUDE_CODE_USE_VERTEX', value: '1' }],
        mounts: [{ host: '$HOME/.config/gcloud/adc.json', target: '$HOME/.config/gcloud/adc.json', ro: true }],
      },
    });

    const call = vi.mocked(writeFile).mock.calls[0];
    assert(call !== undefined, 'writeFile was not called');
    assert(typeof call[1] === 'string', 'writeFile second argument is not a string');
    const parsed = JSON.parse(call[1]);
    expect(parsed.skills).toEqual(['/home/user/.kaiden/skills/kubernetes']);
    expect(parsed.network).toEqual({ mode: 'deny', hosts: ['registry.npmjs.org'] });
    expect(parsed.environment).toEqual([{ name: 'CLAUDE_CODE_USE_VERTEX', value: '1' }]);
    expect(parsed.mounts).toEqual([
      { host: '$HOME/.config/gcloud/adc.json', target: '$HOME/.config/gcloud/adc.json', ro: true },
    ]);
  });

  test('writes sandbox.json to overrideConfigDir when provided', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(readFile).mockRejectedValue(mockEnoent());

    await writer.writeWorkspaceConfig(
      { ...defaultOptions, sourcePath: undefined, skills: ['/path/to/skill'] },
      '/global/agent-workspaces/gw/my-sandbox',
    );

    expect(mkdir).toHaveBeenCalledWith('/global/agent-workspaces/gw/my-sandbox', { recursive: true });
    expect(writeFile).toHaveBeenCalledWith(
      join('/global/agent-workspaces/gw/my-sandbox', 'sandbox.json'),
      expect.any(String),
      'utf-8',
    );
    const call = vi.mocked(writeFile).mock.calls[0];
    assert(call !== undefined, 'writeFile was not called');
    assert(typeof call[1] === 'string', 'writeFile second argument is not a string');
    const parsed = JSON.parse(call[1]);
    expect(parsed.skills).toEqual(['/path/to/skill']);
  });

  test('falls back to sourcePath/.kaiden when overrideConfigDir is not provided', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(readFile).mockRejectedValue(mockEnoent());

    await writer.writeWorkspaceConfig(defaultOptions);

    expect(mkdir).toHaveBeenCalledWith(join('/tmp/my-project', '.kaiden'), { recursive: true });
    expect(writeFile).toHaveBeenCalledWith(
      join('/tmp/my-project', '.kaiden', 'sandbox.json'),
      expect.any(String),
      'utf-8',
    );
  });

  test('merges into existing config at overrideConfigDir', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(readFile).mockResolvedValue(JSON.stringify({ skills: ['/existing/skill'] }));

    await writer.writeWorkspaceConfig(
      { ...defaultOptions, sourcePath: undefined, network: { mode: 'allow' } },
      '/global/agent-workspaces/gw/my-sandbox',
    );

    const call = vi.mocked(writeFile).mock.calls[0];
    assert(call !== undefined, 'writeFile was not called');
    assert(typeof call[1] === 'string', 'writeFile second argument is not a string');
    const parsed = JSON.parse(call[1]);
    expect(parsed.skills).toEqual(['/existing/skill']);
    expect(parsed.network).toEqual({ mode: 'allow' });
  });

  test('preserves existing sandbox.json secrets when no secrets provided', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(readFile).mockResolvedValue(
      JSON.stringify({ secrets: ['existing-secret'], skills: ['/home/user/.kaiden/skills/k8s'] }),
    );

    await writer.writeWorkspaceConfig({
      ...defaultOptions,
      skills: ['/home/user/.kaiden/skills/kubernetes'],
    });

    const call = vi.mocked(writeFile).mock.calls[0];
    assert(call !== undefined, 'writeFile was not called');
    assert(typeof call[1] === 'string', 'writeFile second argument is not a string');
    const parsed = JSON.parse(call[1]);
    expect(parsed.secrets).toEqual(['existing-secret']);
  });

  test('writes description to sandbox.json when provided', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(readFile).mockRejectedValue(mockEnoent());

    await writer.writeWorkspaceConfig({
      ...defaultOptions,
      description: 'My sandbox description',
    });

    const call = vi.mocked(writeFile).mock.calls[0];
    assert(call !== undefined, 'writeFile was not called');
    assert(typeof call[1] === 'string', 'writeFile second argument is not a string');
    const parsed = JSON.parse(call[1]);
    expect(parsed.description).toBe('My sandbox description');
  });

  test('omits description from sandbox.json when not provided', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(readFile).mockRejectedValue(mockEnoent());

    await writer.writeWorkspaceConfig(defaultOptions);

    const call = vi.mocked(writeFile).mock.calls[0];
    assert(call !== undefined, 'writeFile was not called');
    assert(typeof call[1] === 'string', 'writeFile second argument is not a string');
    const parsed = JSON.parse(call[1]);
    expect(parsed.description).toBeUndefined();
  });

  test('writes image to sandbox.json when provided', async () => {
    vi.mocked(readFile).mockRejectedValue(mockEnoent());

    await writer.writeWorkspaceConfig({
      ...defaultOptions,
      image: 'ghcr.io/my-org/my-custom-agent:1.0.0',
    });

    const call = vi.mocked(writeFile).mock.calls[0];
    assert(call !== undefined, 'writeFile was not called');
    assert(typeof call[1] === 'string', 'writeFile second argument is not a string');
    const parsed = JSON.parse(call[1]);
    expect(parsed.image).toBe('ghcr.io/my-org/my-custom-agent:1.0.0');
  });

  test('omits image from sandbox.json when not provided', async () => {
    vi.mocked(readFile).mockRejectedValue(mockEnoent());

    await writer.writeWorkspaceConfig(defaultOptions);

    const call = vi.mocked(writeFile).mock.calls[0];
    assert(call !== undefined, 'writeFile was not called');
    assert(typeof call[1] === 'string', 'writeFile second argument is not a string');
    const parsed = JSON.parse(call[1]);
    expect(parsed.image).toBeUndefined();
  });

  test('clears existing image when not provided in options', async () => {
    vi.mocked(readFile).mockResolvedValue(JSON.stringify({ image: 'existing-image:latest' }));

    await writer.writeWorkspaceConfig(defaultOptions);

    const call = vi.mocked(writeFile).mock.calls[0];
    assert(call !== undefined, 'writeFile was not called');
    assert(typeof call[1] === 'string', 'writeFile second argument is not a string');
    const parsed = JSON.parse(call[1]);
    expect(parsed.image).toBeUndefined();
  });
});

describe('updateSandboxConfig', () => {
  test('merges update into existing sandbox.json', async () => {
    vi.mocked(readFile).mockResolvedValue(JSON.stringify({ skills: ['/path/to/skill1'] }));

    await writer.updateWorkspaceConfig(CONFIG_DIR, { network: { mode: 'deny', hosts: ['api.example.com'] } });

    const call = vi.mocked(writeFile).mock.calls[0];
    assert(call !== undefined, 'writeFile was not called');
    assert(typeof call[1] === 'string', 'writeFile second argument is not a string');
    const parsed = JSON.parse(call[1]);
    expect(parsed.skills).toEqual(['/path/to/skill1']);
    expect(parsed.network).toEqual({ mode: 'deny', hosts: ['api.example.com'] });
  });

  test('creates new sandbox.json when file does not exist', async () => {
    vi.mocked(readFile).mockRejectedValue(mockEnoent());

    await writer.updateWorkspaceConfig(CONFIG_DIR, { skills: ['/path/to/skill1'] });

    expect(writeFile).toHaveBeenCalledWith(join(CONFIG_DIR, 'sandbox.json'), expect.any(String), 'utf-8');
    const call = vi.mocked(writeFile).mock.calls[0];
    assert(call !== undefined, 'writeFile was not called');
    assert(typeof call[1] === 'string', 'writeFile second argument is not a string');
    const parsed = JSON.parse(call[1]);
    expect(parsed.skills).toEqual(['/path/to/skill1']);
  });

  test('overwrites existing fields when update contains the same key', async () => {
    vi.mocked(readFile).mockResolvedValue(JSON.stringify({ skills: ['/old/skill'], network: { mode: 'allow' } }));

    await writer.updateWorkspaceConfig(CONFIG_DIR, { skills: ['/new/skill'] });

    const call = vi.mocked(writeFile).mock.calls[0];
    assert(call !== undefined, 'writeFile was not called');
    assert(typeof call[1] === 'string', 'writeFile second argument is not a string');
    const parsed = JSON.parse(call[1]);
    expect(parsed.skills).toEqual(['/new/skill']);
    expect(parsed.network).toEqual({ mode: 'allow' });
  });

  test('propagates non-ENOENT read errors', async () => {
    const permError: NodeJS.ErrnoException = new Error('EACCES');
    permError.code = 'EACCES';
    vi.mocked(readFile).mockRejectedValue(permError);

    await expect(writer.updateWorkspaceConfig(CONFIG_DIR, { skills: [] })).rejects.toThrow('EACCES');
  });

  test('writes to correct path under configurationPath', async () => {
    vi.mocked(readFile).mockRejectedValue(mockEnoent());

    await writer.updateWorkspaceConfig('/custom/config/path', { ports: [8080] });

    expect(writeFile).toHaveBeenCalledWith(join('/custom/config/path', 'sandbox.json'), expect.any(String), 'utf-8');
  });
});

describe('readConfig', () => {
  test('returns the parsed sandbox.json', async () => {
    vi.mocked(readFile).mockResolvedValue(JSON.stringify({ skills: ['/path/to/skill'] }));

    const result = await writer.readConfig(CONFIG_DIR);

    expect(readFile).toHaveBeenCalledWith(join(CONFIG_DIR, 'sandbox.json'), 'utf-8');
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ skills: ['/path/to/skill'] });
  });

  test('falls back to the legacy workspace.json when sandbox.json does not exist', async () => {
    vi.mocked(readFile)
      .mockRejectedValueOnce(mockEnoent())
      .mockResolvedValueOnce(JSON.stringify({ ports: [8080] }));

    const result = await writer.readConfig(CONFIG_DIR);

    expect(readFile).toHaveBeenLastCalledWith(join(CONFIG_DIR, 'workspace.json'), 'utf-8');
    expect(result).toEqual({ ports: [8080] });
  });

  test('returns an empty configuration when neither file exists', async () => {
    vi.mocked(readFile).mockRejectedValue(mockEnoent());

    await expect(writer.readConfig(CONFIG_DIR)).resolves.toEqual({});
  });

  test('reads sandbox.json again when the legacy file was migrated by a concurrent save', async () => {
    vi.mocked(readFile)
      .mockRejectedValueOnce(mockEnoent())
      .mockRejectedValueOnce(mockEnoent())
      .mockResolvedValueOnce(JSON.stringify({ ports: [8080] }));

    await expect(writer.readConfig(CONFIG_DIR)).resolves.toEqual({ ports: [8080] });
    expect(readFile).toHaveBeenLastCalledWith(join(CONFIG_DIR, 'sandbox.json'), 'utf-8');
  });

  test.each(['sandbox.json', 'workspace.json'])('propagates non-ENOENT errors when reading %s', async file => {
    const permError: NodeJS.ErrnoException = new Error('EACCES');
    permError.code = 'EACCES';
    vi.mocked(readFile).mockImplementation(async path => {
      if (path === join(CONFIG_DIR, file)) throw permError;
      throw mockEnoent();
    });

    await expect(writer.readConfig(CONFIG_DIR)).rejects.toThrow('EACCES');
  });

  test.each([
    'sandbox.json',
    'workspace.json',
  ])('propagates malformed JSON in %s instead of replacing it', async file => {
    vi.mocked(readFile).mockImplementation(async path => {
      if (path === join(CONFIG_DIR, file)) return '{not json';
      throw mockEnoent();
    });

    await expect(writer.readConfig(CONFIG_DIR)).rejects.toThrow(SyntaxError);
  });
});

describe('legacy workspace.json migration on save', () => {
  test('updateWorkspaceConfig merges the legacy file into sandbox.json and removes it', async () => {
    vi.mocked(readFile)
      .mockRejectedValueOnce(mockEnoent())
      .mockResolvedValueOnce(JSON.stringify({ network: { mode: 'allow' } }));

    await writer.updateWorkspaceConfig(CONFIG_DIR, { skills: ['/new/skill'] });

    const call = vi.mocked(writeFile).mock.calls[0];
    assert(call !== undefined, 'writeFile was not called');
    expect(writeFile).toHaveBeenCalledWith(join(CONFIG_DIR, 'sandbox.json'), expect.any(String), 'utf-8');
    assert(typeof call[1] === 'string', 'writeFile second argument is not a string');
    expect(JSON.parse(call[1])).toEqual({ network: { mode: 'allow' }, skills: ['/new/skill'] });
    expect(rm).toHaveBeenCalledWith(join(CONFIG_DIR, 'workspace.json'), { force: true });
  });

  test('writeWorkspaceConfig removes the legacy file after writing sandbox.json', async () => {
    vi.mocked(readFile).mockRejectedValue(mockEnoent());

    await writer.writeWorkspaceConfig(defaultOptions);

    const configDir = join('/tmp/my-project', '.kaiden');
    expect(writeFile).toHaveBeenCalledWith(join(configDir, 'sandbox.json'), expect.any(String), 'utf-8');
    expect(rm).toHaveBeenCalledWith(join(configDir, 'workspace.json'), { force: true });
    const [writeOrder] = vi.mocked(writeFile).mock.invocationCallOrder;
    const [rmOrder] = vi.mocked(rm).mock.invocationCallOrder;
    assert(writeOrder !== undefined && rmOrder !== undefined);
    expect(writeOrder).toBeLessThan(rmOrder);
  });

  test('copies the legacy file to sandbox.json before writing when only the legacy file exists', async () => {
    vi.mocked(readFile).mockRejectedValueOnce(mockEnoent()).mockResolvedValueOnce('{}');
    vi.mocked(access).mockRejectedValue(mockEnoent());

    await writer.updateWorkspaceConfig(CONFIG_DIR, { ports: [8080] });

    expect(access).toHaveBeenCalledWith(join(CONFIG_DIR, 'sandbox.json'));
    expect(copyFile).toHaveBeenCalledWith(join(CONFIG_DIR, 'workspace.json'), join(CONFIG_DIR, 'sandbox.json'));
    expect(writeFile).toHaveBeenCalledWith(join(CONFIG_DIR, 'sandbox.json'), expect.any(String), 'utf-8');
    expect(rm).toHaveBeenCalledWith(join(CONFIG_DIR, 'workspace.json'), { force: true });
    const [copyOrder] = vi.mocked(copyFile).mock.invocationCallOrder;
    const [writeOrder] = vi.mocked(writeFile).mock.invocationCallOrder;
    const [rmOrder] = vi.mocked(rm).mock.invocationCallOrder;
    assert(copyOrder !== undefined && writeOrder !== undefined && rmOrder !== undefined);
    expect(copyOrder).toBeLessThan(writeOrder);
    expect(writeOrder).toBeLessThan(rmOrder);
  });

  test('writes sandbox.json when neither file exists', async () => {
    vi.mocked(readFile).mockRejectedValue(mockEnoent());
    vi.mocked(access).mockRejectedValue(mockEnoent());
    vi.mocked(copyFile).mockRejectedValue(mockEnoent());

    await writer.updateWorkspaceConfig(CONFIG_DIR, { ports: [8080] });

    expect(writeFile).toHaveBeenCalledWith(join(CONFIG_DIR, 'sandbox.json'), expect.any(String), 'utf-8');
  });

  test.each([
    'access',
    'copyFile',
  ] as const)('does not write or remove anything when %s fails with a non-ENOENT error', async step => {
    const permError: NodeJS.ErrnoException = new Error('EACCES');
    permError.code = 'EACCES';
    vi.mocked(readFile).mockRejectedValue(mockEnoent());
    vi.mocked(access).mockRejectedValue(step === 'access' ? permError : mockEnoent());
    vi.mocked(copyFile).mockRejectedValue(permError);

    await expect(writer.updateWorkspaceConfig(CONFIG_DIR, { ports: [8080] })).rejects.toThrow('EACCES');

    expect(writeFile).not.toHaveBeenCalled();
    expect(rm).not.toHaveBeenCalled();
  });

  test('rejects when removing the legacy file fails after sandbox.json is written', async () => {
    const permError: NodeJS.ErrnoException = new Error('EACCES');
    permError.code = 'EACCES';
    vi.mocked(readFile).mockRejectedValue(mockEnoent());
    vi.mocked(rm).mockImplementation(async path => {
      if (path === join(CONFIG_DIR, 'workspace.json')) throw permError;
    });

    await expect(writer.updateWorkspaceConfig(CONFIG_DIR, { ports: [8080] })).rejects.toThrow('EACCES');

    expect(writeFile).toHaveBeenCalledWith(join(CONFIG_DIR, 'sandbox.json'), expect.any(String), 'utf-8');
    expect(rm).toHaveBeenCalledWith(join(CONFIG_DIR, 'workspace.json'), { force: true });
  });

  test('uses sandbox.json when both files exist and removes the legacy file on save', async () => {
    vi.mocked(readFile).mockImplementation(async path =>
      path === join(CONFIG_DIR, 'sandbox.json') ? JSON.stringify({ ports: [1] }) : JSON.stringify({ ports: [2] }),
    );

    await expect(writer.readConfig(CONFIG_DIR)).resolves.toEqual({ ports: [1] });
    await writer.updateWorkspaceConfig(CONFIG_DIR, { skills: [] });

    const content = vi.mocked(writeFile).mock.calls[0]?.[1];
    assert(typeof content === 'string', 'writeFile second argument is not a string');
    expect(JSON.parse(content)).toEqual({ ports: [1], skills: [] });
    expect(copyFile).not.toHaveBeenCalled();
    expect(rm).toHaveBeenCalledWith(join(CONFIG_DIR, 'workspace.json'), { force: true });
  });

  test('keeps the legacy file when writing sandbox.json fails', async () => {
    vi.mocked(readFile).mockRejectedValue(mockEnoent());
    vi.mocked(writeFile).mockRejectedValue(new Error('ENOSPC'));

    await expect(writer.updateWorkspaceConfig(CONFIG_DIR, { ports: [8080] })).rejects.toThrow('ENOSPC');

    expect(rm).not.toHaveBeenCalled();
  });
});

describe('configExists', () => {
  test.each(['sandbox.json', 'workspace.json'])('returns true when only %s exists', async file => {
    vi.mocked(access).mockImplementation(async path => {
      if (path !== join(CONFIG_DIR, file)) throw mockEnoent();
    });

    await expect(writer.configExists(CONFIG_DIR)).resolves.toBe(true);
  });

  test('returns false when neither file exists', async () => {
    vi.mocked(access).mockRejectedValue(mockEnoent());

    await expect(writer.configExists(CONFIG_DIR)).resolves.toBe(false);
    expect(access).toHaveBeenCalledWith(join(CONFIG_DIR, 'sandbox.json'));
    expect(access).toHaveBeenCalledWith(join(CONFIG_DIR, 'workspace.json'));
  });

  test.each([
    'sandbox.json',
    'workspace.json',
  ])('returns false and traces when %s fails with a non-ENOENT error', async file => {
    const traceSpy = vi.spyOn(console, 'trace').mockImplementation(() => undefined);
    const permError: NodeJS.ErrnoException = new Error('EACCES');
    permError.code = 'EACCES';
    vi.mocked(access).mockImplementation(async path => {
      if (path === join(CONFIG_DIR, file)) throw permError;
      throw mockEnoent();
    });

    await expect(writer.configExists(CONFIG_DIR)).resolves.toBe(false);
    expect(traceSpy).toHaveBeenCalledWith(`cannot access ${file} in ${CONFIG_DIR}`, permError);
  });

  test('stops at a non-ENOENT error on sandbox.json without checking the legacy file', async () => {
    vi.spyOn(console, 'trace').mockImplementation(() => undefined);
    const permError: NodeJS.ErrnoException = new Error('EACCES');
    permError.code = 'EACCES';
    vi.mocked(access).mockRejectedValueOnce(permError).mockResolvedValue(undefined);

    await expect(writer.configExists(CONFIG_DIR)).resolves.toBe(false);
    expect(access).toHaveBeenCalledTimes(1);
  });
});

describe('replacing the configuration', () => {
  const SANDBOX = join(CONFIG_DIR, 'sandbox.json');
  const LEGACY = join(CONFIG_DIR, 'workspace.json');
  let files: Map<string, string>;

  beforeEach(() => {
    files = new Map();
    vi.mocked(access).mockImplementation(async path => {
      if (!files.has(String(path))) throw mockEnoent();
    });
    vi.mocked(rm).mockImplementation(async path => {
      files.delete(String(path));
    });
    vi.mocked(rename).mockImplementation(async (from, to) => {
      const content = files.get(String(from));
      if (content === undefined) throw mockEnoent();
      files.delete(String(from));
      files.set(String(to), content);
    });
  });

  test.each([
    { description: 'sandbox.json', previous: [[SANDBOX, 'previous']] },
    { description: 'the legacy workspace.json', previous: [[LEGACY, 'previous']] },
    { description: 'no configuration', previous: [] },
  ] satisfies { description: string; previous: [string, string][] }[])('restores $description', async ({
    previous,
  }) => {
    files = new Map(previous);

    await writer.backupConfig(CONFIG_DIR);
    expect(files.has(SANDBOX)).toBe(false);
    expect(files.has(LEGACY)).toBe(false);

    files.set(SANDBOX, 'new');
    await writer.restoreConfig(CONFIG_DIR);

    expect([...files]).toEqual(previous);
  });

  test('keeps only the new configuration once the backup is deleted', async () => {
    files.set(SANDBOX, 'previous');

    await writer.backupConfig(CONFIG_DIR);
    files.set(SANDBOX, 'new');
    await writer.deleteBackup(CONFIG_DIR);

    expect([...files]).toEqual([[SANDBOX, 'new']]);
  });

  test('does not restore the backup of an earlier interrupted creation', async () => {
    files.set(`${LEGACY}.bak`, 'interrupted');
    files.set(SANDBOX, 'previous');

    await writer.backupConfig(CONFIG_DIR);
    await writer.restoreConfig(CONFIG_DIR);

    expect([...files]).toEqual([[SANDBOX, 'previous']]);
  });

  test('keeps the backup of an earlier creation when it is the only copy', async () => {
    files.set(`${SANDBOX}.bak`, 'previous');

    await writer.backupConfig(CONFIG_DIR);
    files.set(SANDBOX, 'new');
    await writer.restoreConfig(CONFIG_DIR);

    expect([...files]).toEqual([[SANDBOX, 'previous']]);
  });

  test('can still restore the configuration in a new attempt after a failed restore', async () => {
    files.set(SANDBOX, 'previous');
    await writer.backupConfig(CONFIG_DIR);
    files.set(SANDBOX, 'new');
    vi.mocked(rename).mockRejectedValueOnce(new Error('EACCES'));
    await expect(writer.restoreConfig(CONFIG_DIR)).rejects.toThrow('EACCES');

    await writer.backupConfig(CONFIG_DIR);
    await writer.restoreConfig(CONFIG_DIR);

    expect([...files]).toEqual([[SANDBOX, 'previous']]);
  });

  describe('when only a part of the configuration can be set aside', () => {
    let failingPaths: string[];

    beforeEach(() => {
      console.error = vi.fn();
      files.set(SANDBOX, 'previous');
      files.set(LEGACY, 'legacy');
      failingPaths = [LEGACY];
      const renameFile = vi.mocked(rename).getMockImplementation();
      vi.mocked(rename).mockImplementation(async (from, to) => {
        if (failingPaths.includes(String(from))) throw new Error(`cannot move ${from}`);
        await renameFile?.(from, to);
      });
    });

    test('puts back the files already moved', async () => {
      await expect(writer.backupConfig(CONFIG_DIR)).rejects.toThrow(`cannot move ${LEGACY}`);

      expect(files).toEqual(
        new Map([
          [SANDBOX, 'previous'],
          [LEGACY, 'legacy'],
        ]),
      );
      expect(console.error).not.toHaveBeenCalled();
    });

    test('reports the first error and logs the other one when they cannot be put back', async () => {
      failingPaths.push(`${SANDBOX}.bak`);

      await expect(writer.backupConfig(CONFIG_DIR)).rejects.toThrow(`cannot move ${LEGACY}`);

      expect(console.error).toHaveBeenCalledWith(expect.stringContaining(CONFIG_DIR), expect.any(Error));
      expect(files.get(`${SANDBOX}.bak`)).toBe('previous');
    });
  });

  test('propagates backup errors', async () => {
    files.set(SANDBOX, 'previous');
    const permError: NodeJS.ErrnoException = new Error('EACCES');
    permError.code = 'EACCES';
    vi.mocked(rename).mockRejectedValue(permError);

    await expect(writer.backupConfig(CONFIG_DIR)).rejects.toThrow('EACCES');
  });
});
