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

import { mkdir, readFile, realpath, rename, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { assert, beforeEach, describe, expect, test, vi } from 'vitest';

import type { IPCHandle } from '/@/plugin/api.js';
import { LegacyDirectories } from '/@/plugin/directories-legacy.js';
import { SandboxTemplateManager } from '/@/plugin/sandbox-template/sandbox-template-manager.js';
import { NotificationRegistry } from '/@/plugin/tasks/notification-registry.js';
import type { TaskManager } from '/@/plugin/tasks/task-manager.js';
import { AtomicFileWriter } from '/@/plugin/util/atomic-file-writer.js';
import { AtomicFileWriterFactory } from '/@/plugin/util/atomic-file-writer-factory.js';
import type { ApiSenderType } from '/@api/api-sender/api-sender-type.js';
import type { ProjectInfo, ProjectStartShortcutCreateOptions } from '/@api/project-info.js';
import { ProjectValidator } from '/@api/project-validator.js';

import { ProjectManager } from './project-manager.js';

vi.mock(import('node:fs/promises'));
vi.mock(import('/@/plugin/directories-legacy.js'));
vi.mock(import('/@/plugin/sandbox-template/sandbox-template-manager.js'));
vi.mock(import('/@/plugin/tasks/notification-registry.js'));
vi.mock(import('/@/plugin/util/atomic-file-writer.js'));
vi.mock(import('/@/plugin/util/atomic-file-writer-factory.js'));

const DATA_DIR = resolve('/test/data');
const PROJECTS_FILE = join(DATA_DIR, 'projects.json');
const API_PATH = resolve('/code/api');
const WEB_PATH = resolve('/code/web');

const apiSender: ApiSenderType = { send: vi.fn(), receive: vi.fn() };
const ipcHandle: IPCHandle = vi.fn();
const directories = new LegacyDirectories();
const notificationRegistry = new NotificationRegistry(apiSender, {} as TaskManager);

const sandboxTemplateManager: SandboxTemplateManager = Object.create(SandboxTemplateManager.prototype);

const writerFactory = new AtomicFileWriterFactory();
let writer: AtomicFileWriter;

const api: ProjectInfo = { name: 'api', displayName: 'My API', path: API_PATH };
const web: ProjectInfo = { name: 'web', displayName: 'Web', path: WEB_PATH };

function notFound(): Error {
  return Object.assign(new Error('no such file or directory'), { code: 'ENOENT' });
}

async function createManager(content?: string): Promise<ProjectManager> {
  if (content === undefined) {
    vi.mocked(readFile).mockRejectedValue(notFound());
  } else {
    vi.mocked(readFile).mockResolvedValue(content);
  }
  const manager = new ProjectManager(
    apiSender,
    ipcHandle,
    directories,
    writerFactory,
    notificationRegistry,
    new ProjectValidator(),
    sandboxTemplateManager,
  );
  await manager.init();
  return manager;
}

function persistedContent(): string {
  expect(writer.write).toHaveBeenCalledOnce();
  const getData = vi.mocked(writerFactory.create).mock.lastCall?.[1];
  assert(getData);
  return getData();
}

function expectUnchanged(manager: ProjectManager, projects: ProjectInfo[]): void {
  expect(manager.list()).toEqual(projects);
  expect(writer.write).not.toHaveBeenCalled();
  expect(apiSender.send).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(directories.getDataDirectory).mockReturnValue(DATA_DIR);
  writer = new AtomicFileWriter(PROJECTS_FILE, () => '');
  vi.mocked(writerFactory.create).mockReturnValue(writer);
  vi.mocked(realpath).mockImplementation(async path => String(path));
  vi.mocked(stat, { partial: true }).mockResolvedValue({ isDirectory: () => true });
});

describe('init', () => {
  test('creates the data directory and starts empty when there is no file', async () => {
    const manager = await createManager();

    expect(mkdir).toHaveBeenCalledWith(DATA_DIR, { recursive: true });
    expect(manager.list()).toEqual([]);
    expect(rename).not.toHaveBeenCalled();
    expect(notificationRegistry.addNotification).not.toHaveBeenCalled();
  });

  test('loads projects without checking that their folder exists', async () => {
    vi.mocked(realpath).mockRejectedValue(notFound());

    const manager = await createManager(JSON.stringify([api, web]));

    expect(manager.list()).toEqual([api, web]);
    expect(manager.get('web')).toEqual(web);
  });

  test.each([
    { reason: 'invalid JSON', content: '{ not json' },
    { reason: 'an invalid schema', content: JSON.stringify([{ name: 'api' }]) },
  ])('backs up a file with $reason, notifies the user and starts empty', async ({ content }) => {
    const manager = await createManager(content);

    expect(manager.list()).toEqual([]);
    expect(rename).toHaveBeenCalledWith(PROJECTS_FILE, expect.stringContaining(`${PROJECTS_FILE}.backup-`));
    expect(notificationRegistry.addNotification).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.stringContaining(`moved to ${PROJECTS_FILE}.backup-`) }),
    );
    await manager.create({ name: 'web', displayName: 'Web', path: WEB_PATH });
    expect(manager.list()).toEqual([web]);
  });

  test('refuses changes when an invalid file cannot be backed up', async () => {
    vi.mocked(rename).mockRejectedValue(new Error('permission denied'));

    const manager = await createManager('{ not json');

    await expect(manager.create({ name: 'api', path: API_PATH })).rejects.toThrow('Projects cannot be changed');
    expect(notificationRegistry.addNotification).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.stringContaining('could not be backed up') }),
    );
    expect(writerFactory.create).not.toHaveBeenCalled();
    expectUnchanged(manager, []);
  });

  test('keeps a file that cannot be read and refuses changes', async () => {
    vi.mocked(readFile).mockRejectedValue(new Error('too many open files'));
    const manager = new ProjectManager(
      apiSender,
      ipcHandle,
      directories,
      writerFactory,
      notificationRegistry,
      new ProjectValidator(),
      sandboxTemplateManager,
    );

    await manager.init();

    await expect(manager.create({ name: 'api', path: API_PATH })).rejects.toThrow('Projects cannot be changed');
    expect(rename).not.toHaveBeenCalled();
    expect(notificationRegistry.addNotification).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.stringContaining('could not be read') }),
    );
    expect(writerFactory.create).not.toHaveBeenCalled();
    expectUnchanged(manager, []);
  });

  test.each([
    'list',
    'get',
    'analyze-folder',
    'create',
    'update',
    'add-start-shortcut',
    'remove',
  ])('registers the %s IPC handler', async action => {
    await createManager();

    expect(ipcHandle).toHaveBeenCalledWith(`project-manager:${action}`, expect.any(Function));
  });
});

describe('create', () => {
  test('persists the project across restarts and notifies', async () => {
    const manager = await createManager();

    const created = await manager.create({ name: 'api', displayName: ' My API ', path: API_PATH });

    expect(created).toEqual(api);
    expect(writerFactory.create).toHaveBeenCalledWith(PROJECTS_FILE, expect.any(Function));
    expect(apiSender.send).toHaveBeenCalledWith('project-update');
    const restarted = await createManager(persistedContent());
    expect(restarted.list()).toEqual([api]);
  });

  test('uses the name as default display name', async () => {
    const manager = await createManager();

    const created = await manager.create({ name: 'api', path: API_PATH });

    expect(created.displayName).toBe('api');
  });

  test('expands the home folder', async () => {
    const manager = await createManager();

    const created = await manager.create({ name: 'api', path: '~/api' });

    expect(created.path).toBe(join(homedir(), 'api'));
  });

  test.each([
    '',
    ' ',
    'My-App',
    'my app',
    'my_app',
    'my.app',
    '-app',
    'app-',
    'my--app',
    '../app',
  ])('rejects the invalid name "%s"', async name => {
    const manager = await createManager();

    await expect(manager.create({ name, path: API_PATH })).rejects.toThrow('Invalid project name');

    expectUnchanged(manager, []);
  });

  test('rejects a duplicate name', async () => {
    const manager = await createManager(JSON.stringify([api]));

    await expect(manager.create({ name: 'api', path: WEB_PATH })).rejects.toThrow('Project "api" already exists');

    expectUnchanged(manager, [api]);
  });

  test('rejects a blank display name', async () => {
    const manager = await createManager();

    await expect(manager.create({ name: 'api', displayName: '  ', path: API_PATH })).rejects.toThrow(
      'Project display name cannot be empty',
    );

    expectUnchanged(manager, []);
  });

  test.each(['', '  ', 'relative/path'])('rejects the non-absolute path "%s"', async path => {
    const manager = await createManager();

    await expect(manager.create({ name: 'api', path })).rejects.toThrow('Project path must be absolute');

    expectUnchanged(manager, []);
  });

  test.each([
    { reason: 'control characters', path: `${API_PATH}\0`, message: 'Project path cannot contain control characters' },
    { reason: 'a UNC path', path: '\\\\server\\share', message: 'Project path cannot be a network path' },
    { reason: 'a UNC path with slashes', path: '//server/share', message: 'Project path cannot be a network path' },
    { reason: 'a too long path', path: `/${'a'.repeat(4096)}`, message: 'Project path is too long' },
  ])('rejects $reason without accessing the disk', async ({ path, message }) => {
    const manager = await createManager();

    await expect(manager.create({ name: 'api', path })).rejects.toThrow(message);

    expect(realpath).not.toHaveBeenCalled();
    expectUnchanged(manager, []);
  });

  test('rejects a path that leads to a network share', async () => {
    vi.mocked(realpath).mockResolvedValue('\\\\server\\share\\code');
    const manager = await createManager();

    await expect(manager.create({ name: 'api', path: API_PATH })).rejects.toThrow(
      'Project path cannot be a network path',
    );

    expectUnchanged(manager, []);
  });

  test('keeps the spaces of a folder name on create and update', async () => {
    const manager = await createManager(JSON.stringify([api]));

    const created = await manager.create({ name: 'web', path: `${API_PATH} ` });
    const updated = await manager.update('web', { path: `${WEB_PATH} ` });

    expect(created.path).toBe(`${API_PATH} `);
    expect(updated.path).toBe(`${WEB_PATH} `);
  });

  test('rejects a path that does not exist', async () => {
    vi.mocked(realpath).mockRejectedValue(notFound());
    const manager = await createManager();

    await expect(manager.create({ name: 'api', path: API_PATH })).rejects.toThrow('Project path does not exist');

    expectUnchanged(manager, []);
  });

  test('hides the system error when a path cannot be accessed', async () => {
    vi.mocked(realpath).mockRejectedValue(new Error('permission denied'));
    const manager = await createManager();

    await expect(manager.create({ name: 'api', path: API_PATH })).rejects.toThrow(/^Unable to access project path$/);

    expectUnchanged(manager, []);
  });

  test('rejects a path that is not a folder', async () => {
    vi.mocked(stat, { partial: true }).mockResolvedValue({ isDirectory: () => false });
    const manager = await createManager();

    await expect(manager.create({ name: 'api', path: API_PATH })).rejects.toThrow('Project path is not a folder');

    expectUnchanged(manager, []);
  });

  test('rejects a path already used by another project', async () => {
    const manager = await createManager(JSON.stringify([api]));

    await expect(manager.create({ name: 'other', path: API_PATH })).rejects.toThrow(
      'This folder is already used by project "api"',
    );

    expectUnchanged(manager, [api]);
  });

  test('rejects a symbolic link to the path of another project', async () => {
    vi.mocked(realpath).mockResolvedValue(API_PATH);
    const manager = await createManager(JSON.stringify([api]));

    await expect(manager.create({ name: 'other', path: resolve('/code/link') })).rejects.toThrow(
      'This folder is already used by project "api"',
    );

    expectUnchanged(manager, [api]);
  });

  test('accepts only one of two concurrent projects with the same path', async () => {
    const manager = await createManager();

    const results = await Promise.allSettled([
      manager.create({ name: 'first', path: API_PATH }),
      manager.create({ name: 'second', path: API_PATH }),
    ]);

    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(manager.list()).toHaveLength(1);
  });
});

describe('analyzeFolder', () => {
  const git = { gitRepository: 'https://github.com/acme/api.git', gitBranch: 'main' };

  beforeEach(() => {
    vi.mocked(sandboxTemplateManager.analyze).mockResolvedValue({ name: 'Unused', folder: 'unused', ...git });
  });

  test('returns the resolved folder and its git details', async () => {
    vi.mocked(realpath).mockResolvedValue(WEB_PATH);
    const manager = await createManager(JSON.stringify([api]));

    const analysis = await manager.analyzeFolder('~/link-to-web');

    expect(realpath).toHaveBeenCalledWith(join(homedir(), 'link-to-web'));
    expect(sandboxTemplateManager.analyze).toHaveBeenCalledWith(WEB_PATH);
    expect(analysis).toEqual({ path: WEB_PATH, project: undefined, ...git });
  });

  test('finds the project that already uses the folder behind a link', async () => {
    vi.mocked(realpath).mockResolvedValue(API_PATH);
    const manager = await createManager(JSON.stringify([web, api]));

    const analysis = await manager.analyzeFolder(resolve('/code/link-to-api'));

    expect(analysis.project).toEqual(api);
  });

  test.each([
    { path: 'relative/path', message: 'Project path must be absolute' },
    { path: '//server/share', message: 'Project path cannot be a network path' },
  ])('rejects $path like create does', async ({ path, message }) => {
    const manager = await createManager();

    await expect(manager.analyzeFolder(path)).rejects.toThrow(message);

    expect(sandboxTemplateManager.analyze).not.toHaveBeenCalled();
  });

  test('rejects a file', async () => {
    vi.mocked(stat, { partial: true }).mockResolvedValue({ isDirectory: () => false });
    const manager = await createManager();

    await expect(manager.analyzeFolder(API_PATH)).rejects.toThrow('Project path is not a folder');
  });
});

describe('malformed IPC payloads', () => {
  async function invoke(action: string, ...args: unknown[]): Promise<unknown> {
    const listener = vi.mocked(ipcHandle).mock.calls.find(([channel]) => channel === `project-manager:${action}`)?.[1];
    assert(listener, `no handler for ${action}`);
    return listener({} as Parameters<typeof listener>[0], ...args);
  }

  test.each([
    { options: undefined, message: 'Invalid project options' },
    { options: { name: 123, path: API_PATH }, message: 'Project name must be a string' },
    { options: { name: ['api'], path: API_PATH }, message: 'Project name must be a string' },
    { options: { name: 'other', displayName: 1, path: API_PATH }, message: 'Project display name must be a string' },
    { options: { name: 'other', path: 1 }, message: 'Project path must be a string' },
  ])('create rejects $options', async ({ options, message }) => {
    const manager = await createManager(JSON.stringify([api]));

    await expect(invoke('create', options)).rejects.toThrow(message);

    expectUnchanged(manager, [api]);
  });

  test.each([
    { options: undefined, message: 'Invalid project options' },
    { options: { displayName: 1 }, message: 'Project display name must be a string' },
    { options: { path: [WEB_PATH] }, message: 'Project path must be a string' },
  ])('update rejects $options', async ({ options, message }) => {
    const manager = await createManager(JSON.stringify([api]));

    await expect(invoke('update', 'api', options)).rejects.toThrow(message);

    expectUnchanged(manager, [api]);
  });

  test.each([
    { options: undefined, message: 'Invalid start shortcut' },
    { options: { template: ['t'], agent: 'claude', model: 'm' }, message: 'Shortcut template must be a string' },
    { options: { template: '', agent: 'claude', model: 'm' }, message: 'Shortcut template cannot be empty' },
    { options: { template: 't', agent: '', model: 'm' }, message: 'Shortcut agent cannot be empty' },
    { options: { template: 't', agent: 'claude' }, message: 'Shortcut model must be a string' },
  ])('add-start-shortcut rejects $options', async ({ options, message }) => {
    const manager = await createManager(JSON.stringify([api]));

    await expect(invoke('add-start-shortcut', 'api', options)).rejects.toThrow(message);

    expectUnchanged(manager, [api]);
  });

  test('analyze-folder rejects a path that is not a string', async () => {
    await createManager();

    await expect(invoke('analyze-folder', [API_PATH])).rejects.toThrow('Project path must be a string');
  });

  test.each(['get', 'update', 'remove'])('%s rejects a name that is not a string', async action => {
    const manager = await createManager(JSON.stringify([api]));

    await expect(invoke(action, ['api'], {})).rejects.toThrow('Project "api" not found');

    expectUnchanged(manager, [api]);
  });
});

describe('update', () => {
  test('persists the changes across restarts and notifies', async () => {
    const manager = await createManager(JSON.stringify([api]));
    const expected: ProjectInfo = { name: 'api', displayName: 'Renamed', path: WEB_PATH };

    const updated = await manager.update('api', { displayName: 'Renamed', path: WEB_PATH });

    expect(updated).toEqual(expected);
    expect(apiSender.send).toHaveBeenCalledWith('project-update');
    const restarted = await createManager(persistedContent());
    expect(restarted.list()).toEqual([expected]);
  });

  test('keeps the fields that are not given', async () => {
    const manager = await createManager(JSON.stringify([api]));

    expect(await manager.update('api', { displayName: 'Renamed' })).toEqual({ ...api, displayName: 'Renamed' });
  });

  test('accepts the current path of the project', async () => {
    const manager = await createManager(JSON.stringify([api]));

    expect(await manager.update('api', { path: API_PATH })).toEqual(api);
  });

  test('never changes the name', async () => {
    const manager = await createManager(JSON.stringify([api]));
    const options = { name: 'renamed', displayName: 'Renamed' };

    const updated = await manager.update('api', options);

    expect(updated.name).toBe('api');
    expect(manager.list()).toEqual([{ ...api, displayName: 'Renamed' }]);
  });

  test('rejects a path already used by another project', async () => {
    const manager = await createManager(JSON.stringify([api, web]));

    await expect(manager.update('web', { path: API_PATH })).rejects.toThrow(
      'This folder is already used by project "api"',
    );

    expectUnchanged(manager, [api, web]);
  });

  test('rejects a blank display name', async () => {
    const manager = await createManager(JSON.stringify([api]));

    await expect(manager.update('api', { displayName: ' ' })).rejects.toThrow('Project display name cannot be empty');

    expectUnchanged(manager, [api]);
  });

  test('does not restore a project removed in the meantime', async () => {
    const manager = await createManager(JSON.stringify([api]));

    const update = manager.update('api', { path: WEB_PATH });
    const removal = manager.remove('api');

    await expect(update).rejects.toThrow('Project "api" not found');
    await removal;
    expect(manager.list()).toEqual([]);
  });
});

describe('addStartShortcut', () => {
  const claude: ProjectStartShortcutCreateOptions = {
    template: 'feature',
    agent: 'claude',
    model: 'anthropic::sonnet::',
  };
  const goose: ProjectStartShortcutCreateOptions = { ...claude, agent: 'goose' };

  test('persists the shortcuts across restarts and notifies', async () => {
    const manager = await createManager(JSON.stringify([api, web]));

    const updated = await manager.addStartShortcut('api', claude);

    expect(updated).toEqual({ ...api, startShortcuts: [{ ...claude, id: expect.any(String) }] });
    expect(apiSender.send).toHaveBeenCalledWith('project-update');
    const restarted = await createManager(persistedContent());
    expect(restarted.list()).toEqual([updated, web]);
  });

  test('adds a shortcut after the existing ones, with its own id', async () => {
    const manager = await createManager(JSON.stringify([api]));

    await manager.addStartShortcut('api', claude);
    const { startShortcuts } = await manager.addStartShortcut('api', goose);

    expect(startShortcuts).toEqual([expect.objectContaining(claude), expect.objectContaining(goose)]);
    expect(new Set(startShortcuts?.map(shortcut => shortcut.id)).size).toBe(2);
  });

  test('does not add the same shortcut twice', async () => {
    const existing: ProjectInfo = { ...api, startShortcuts: [{ ...claude, id: '1' }] };
    const manager = await createManager(JSON.stringify([existing]));

    expect(await manager.addStartShortcut('api', claude)).toEqual(existing);

    expectUnchanged(manager, [existing]);
  });

  test('keeps the shortcuts when the project is updated', async () => {
    const existing: ProjectInfo = { ...api, startShortcuts: [{ ...claude, id: '1' }] };
    const manager = await createManager(JSON.stringify([existing]));

    expect(await manager.update('api', { displayName: 'Renamed' })).toEqual({ ...existing, displayName: 'Renamed' });
  });

  test('rejects an unknown template', async () => {
    vi.mocked(sandboxTemplateManager.get).mockImplementation(() => {
      throw new Error('Sandbox template "feature" not found');
    });
    const manager = await createManager(JSON.stringify([api]));

    await expect(manager.addStartShortcut('api', claude)).rejects.toThrow('Sandbox template "feature" not found');

    expectUnchanged(manager, [api]);
  });

  test('rejects an unknown project', async () => {
    const manager = await createManager(JSON.stringify([api]));

    await expect(manager.addStartShortcut('unknown', claude)).rejects.toThrow('Project "unknown" not found');

    expectUnchanged(manager, [api]);
  });
});

test('remove persists across restarts and notifies', async () => {
  const manager = await createManager(JSON.stringify([api, web]));

  await manager.remove('api');

  expect(apiSender.send).toHaveBeenCalledWith('project-update');
  const restarted = await createManager(persistedContent());
  expect(restarted.list()).toEqual([web]);
});

describe('when the file cannot be written', () => {
  const changes = [
    {
      action: 'create',
      change: (manager: ProjectManager): Promise<unknown> => manager.create({ name: 'web', path: WEB_PATH }),
    },
    {
      action: 'update',
      change: (manager: ProjectManager): Promise<unknown> => manager.update('api', { displayName: 'Renamed' }),
    },
    {
      action: 'addStartShortcut',
      change: (manager: ProjectManager): Promise<unknown> =>
        manager.addStartShortcut('api', { template: 'feature', agent: 'claude', model: 'anthropic::sonnet::' }),
    },
    { action: 'remove', change: (manager: ProjectManager): Promise<unknown> => manager.remove('api') },
  ];

  test.each(changes)('$action reports the failure and is undone', async ({ change }) => {
    vi.mocked(writer.write).mockRejectedValueOnce(new Error('disk full'));
    const manager = await createManager(JSON.stringify([api]));

    await expect(change(manager)).rejects.toThrow(/^Unable to save projects$/);

    expect(manager.list()).toEqual([api]);
    expect(apiSender.send).not.toHaveBeenCalled();
  });

  test('a failed change does not undo a concurrent one', async () => {
    vi.mocked(writer.write).mockRejectedValueOnce(new Error('disk full'));
    const manager = await createManager();

    const results = await Promise.allSettled([
      manager.create({ name: 'api', displayName: 'My API', path: API_PATH }),
      manager.create({ name: 'web', displayName: 'Web', path: WEB_PATH }),
    ]);

    expect(results.map(result => result.status)).toEqual(['rejected', 'fulfilled']);
    expect(manager.list()).toEqual([web]);
  });
});

test('get, update and remove reject an unknown project', async () => {
  const manager = await createManager(JSON.stringify([api]));

  expect(() => manager.get('unknown')).toThrow('Project "unknown" not found');
  await expect(manager.update('unknown', { displayName: 'X' })).rejects.toThrow('Project "unknown" not found');
  await expect(manager.remove('unknown')).rejects.toThrow('Project "unknown" not found');

  expectUnchanged(manager, [api]);
});
