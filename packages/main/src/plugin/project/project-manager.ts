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

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

import { inject, injectable } from 'inversify';
import { z } from 'zod';

import { IPCHandle } from '/@/plugin/api.js';
import { Directories } from '/@/plugin/directories.js';
import { SandboxTemplateManager } from '/@/plugin/sandbox-template/sandbox-template-manager.js';
import { NotificationRegistry } from '/@/plugin/tasks/notification-registry.js';
import type { AtomicFileWriter } from '/@/plugin/util/atomic-file-writer.js';
import { AtomicFileWriterFactory } from '/@/plugin/util/atomic-file-writer-factory.js';
import { resolveHomePath } from '/@/plugin/util/resolve-home-path.js';
import { ApiSenderType } from '/@api/api-sender/api-sender-type.js';
import type {
  ProjectCreateOptions,
  ProjectFolderAnalysis,
  ProjectInfo,
  ProjectStartShortcutCreateOptions,
  ProjectUpdateOptions,
} from '/@api/project-info.js';
import { ProjectValidator } from '/@api/project-validator.js';

@injectable()
export class ProjectManager {
  private readonly fileName = 'projects.json';
  private readonly maxPathLength = 4096;

  private readonly nameSchema = z.string('Project name must be a string').superRefine((name, context) => {
    const message = this.projectValidator.getNameValidationError(name);
    if (message) {
      context.addIssue({ code: 'custom', message });
    }
  });
  private readonly displayNameSchema = z
    .string('Project display name must be a string')
    .trim()
    .min(1, 'Project display name cannot be empty');
  // not trimmed: a folder name can start or end with a space
  private readonly pathSchema = z
    .string('Project path must be a string')
    .max(this.maxPathLength, 'Project path is too long')
    .refine(path => !/\p{Cc}/u.test(path), 'Project path cannot contain control characters')
    .refine(path => !this.isNetworkPath(path), 'Project path cannot be a network path');

  private readonly createOptionsSchema = z.object(
    { name: this.nameSchema, displayName: this.displayNameSchema.optional(), path: this.pathSchema },
    'Invalid project options',
  );
  // unknown keys are dropped, so a name cannot be changed by an update
  private readonly updateOptionsSchema = z.object(
    { displayName: this.displayNameSchema.optional(), path: this.pathSchema.optional() },
    'Invalid project options',
  );
  private readonly startShortcutOptionsSchema = z.object(
    {
      template: z.string('Shortcut template must be a string').min(1, 'Shortcut template cannot be empty'),
      agent: z.string('Shortcut agent must be a string').min(1, 'Shortcut agent cannot be empty'),
      model: z.string('Shortcut model must be a string').min(1, 'Shortcut model cannot be empty'),
    },
    'Invalid start shortcut',
  );
  private readonly fileSchema = z.array(
    z.object({
      name: this.nameSchema,
      displayName: z.string(),
      path: z.string(),
      startShortcuts: z.array(this.startShortcutOptionsSchema.extend({ id: z.string() })).optional(),
    }),
  );

  private projects: Map<string, ProjectInfo> = new Map();
  /** Undefined when saving could destroy a file that was neither loaded nor backed up. */
  private writer: AtomicFileWriter | undefined;
  private pendingChange: Promise<void> = Promise.resolve();

  constructor(
    @inject(ApiSenderType) private readonly apiSender: ApiSenderType,
    @inject(IPCHandle) private readonly ipcHandle: IPCHandle,
    @inject(Directories) private readonly directories: Directories,
    @inject(AtomicFileWriterFactory) private readonly writerFactory: AtomicFileWriterFactory,
    @inject(NotificationRegistry) private readonly notificationRegistry: NotificationRegistry,
    @inject(ProjectValidator) private readonly projectValidator: ProjectValidator,
    @inject(SandboxTemplateManager) private readonly sandboxTemplateManager: SandboxTemplateManager,
  ) {}

  async init(): Promise<void> {
    await mkdir(this.directories.getDataDirectory(), { recursive: true });
    const filePath = join(this.directories.getDataDirectory(), this.fileName);
    if (await this.loadFromDisk(filePath)) {
      this.writer = this.writerFactory.create(filePath, () => JSON.stringify(this.list(), undefined, 2) + '\n');
    }

    this.ipcHandle('project-manager:list', async (): Promise<ProjectInfo[]> => {
      return this.list();
    });

    this.ipcHandle('project-manager:get', async (_listener: unknown, name: string): Promise<ProjectInfo> => {
      return this.get(name);
    });

    this.ipcHandle(
      'project-manager:create',
      async (_listener: unknown, options: ProjectCreateOptions): Promise<ProjectInfo> => {
        return this.create(options);
      },
    );

    this.ipcHandle(
      'project-manager:update',
      async (_listener: unknown, name: string, options: ProjectUpdateOptions): Promise<ProjectInfo> => {
        return this.update(name, options);
      },
    );

    this.ipcHandle(
      'project-manager:analyze-folder',
      async (_listener: unknown, path: string): Promise<ProjectFolderAnalysis> => {
        return this.analyzeFolder(path);
      },
    );

    this.ipcHandle(
      'project-manager:add-start-shortcut',
      async (_listener: unknown, name: string, options: ProjectStartShortcutCreateOptions): Promise<ProjectInfo> => {
        return this.addStartShortcut(name, options);
      },
    );

    this.ipcHandle('project-manager:remove', async (_listener: unknown, name: string): Promise<void> => {
      return this.remove(name);
    });
  }

  list(): ProjectInfo[] {
    return Array.from(this.projects.values());
  }

  get(name: string): ProjectInfo {
    const project = this.projects.get(name);
    if (!project) {
      throw new Error(`Project "${name}" not found`);
    }
    return project;
  }

  /** Checks a folder with the same rules as `create`, before the project is created. */
  async analyzeFolder(inputPath: string): Promise<ProjectFolderAnalysis> {
    const path = await this.resolveProjectPath(this.validate(this.pathSchema, inputPath));
    const { gitRepository, gitBranch } = await this.sandboxTemplateManager.analyze(path);
    const project = this.list().find(candidate => candidate.path === path);
    return { path, project, gitRepository, gitBranch };
  }

  async create(options: ProjectCreateOptions): Promise<ProjectInfo> {
    const { name, displayName = name, path: inputPath } = this.validate(this.createOptionsSchema, options);
    const path = await this.resolveProjectPath(inputPath);

    return this.runExclusive(async () => {
      const nameError = this.projectValidator.getNameValidationError(name, Array.from(this.projects.keys()));
      if (nameError) {
        throw new Error(nameError);
      }
      this.checkPathIsUnique(path, name);
      const project: ProjectInfo = { name, displayName, path };
      await this.save(new Map(this.projects).set(name, project));
      return project;
    });
  }

  async update(name: string, options: ProjectUpdateOptions): Promise<ProjectInfo> {
    this.get(name);
    const { displayName, path: inputPath } = this.validate(this.updateOptionsSchema, options);
    const path = inputPath === undefined ? undefined : await this.resolveProjectPath(inputPath);

    return this.runExclusive(async () => {
      // read here: the project may have changed or been removed while the path was resolved
      const existing = this.get(name);
      if (path !== undefined) {
        this.checkPathIsUnique(path, name);
      }
      const updated: ProjectInfo = {
        ...existing,
        displayName: displayName ?? existing.displayName,
        path: path ?? existing.path,
      };
      await this.save(new Map(this.projects).set(name, updated));
      return updated;
    });
  }

  /** Adds a start shortcut, unless the project already has the same one. */
  async addStartShortcut(name: string, options: ProjectStartShortcutCreateOptions): Promise<ProjectInfo> {
    const { template, agent, model } = this.validate(this.startShortcutOptionsSchema, options);
    this.sandboxTemplateManager.get(template);

    return this.runExclusive(async () => {
      const existing = this.get(name);
      const shortcuts = existing.startShortcuts ?? [];
      if (shortcuts.some(other => other.template === template && other.agent === agent && other.model === model)) {
        return existing;
      }
      const updated: ProjectInfo = {
        ...existing,
        startShortcuts: [...shortcuts, { id: randomUUID(), template, agent, model }],
      };
      await this.save(new Map(this.projects).set(name, updated));
      return updated;
    });
  }

  /** Forgets the project. The folder on disk is not touched. */
  async remove(name: string): Promise<void> {
    return this.runExclusive(async () => {
      this.get(name);
      const projects = new Map(this.projects);
      projects.delete(name);
      await this.save(projects);
    });
  }

  /** Runs changes one at a time, so that a failed save only undoes its own change. */
  private runExclusive<T>(change: () => Promise<T>): Promise<T> {
    const result = this.pendingChange.then(change);
    // the error is reported through the returned promise
    this.pendingChange = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  /** Checks values coming from the renderer, whose types are not guaranteed at runtime. */
  private validate<T>(schema: z.ZodType<T>, value: unknown): T {
    const result = schema.safeParse(value);
    if (!result.success) {
      throw new Error(result.error.issues.map(issue => issue.message).join('; '));
    }
    return result.data;
  }

  private async resolveProjectPath(inputPath: string): Promise<string> {
    const expanded = resolveHomePath(inputPath);
    if (!isAbsolute(expanded)) {
      throw new Error('Project path must be absolute');
    }

    let resolved: string;
    let isDirectory: boolean;
    try {
      resolved = await realpath(expanded);
      isDirectory = (await stat(resolved)).isDirectory();
    } catch (error: unknown) {
      if (this.isNotFound(error)) {
        throw new Error('Project path does not exist');
      }
      console.error(`Unable to access project path "${expanded}"`, error);
      throw new Error('Unable to access project path');
    }
    // a mapped drive or a link can lead to a network share
    if (this.isNetworkPath(resolved)) {
      throw new Error('Project path cannot be a network path');
    }
    if (!isDirectory) {
      throw new Error('Project path is not a folder');
    }
    return resolved;
  }

  private checkPathIsUnique(path: string, name: string): void {
    const other = this.list().find(project => project.path === path && project.name !== name);
    if (other) {
      throw new Error(`This folder is already used by project "${other.name}"`);
    }
  }

  private async save(projects: Map<string, ProjectInfo>): Promise<void> {
    if (!this.writer) {
      throw new Error('Projects cannot be changed because the saved projects could not be loaded');
    }
    const previous = this.projects;
    this.projects = projects;
    try {
      await this.writer.write();
    } catch (error: unknown) {
      this.projects = previous;
      console.error(`Unable to save ${this.fileName}`, error);
      throw new Error('Unable to save projects');
    }
    this.apiSender.send('project-update');
  }

  /** @returns whether the file can be written without losing projects */
  private async loadFromDisk(filePath: string): Promise<boolean> {
    let content: string;
    try {
      content = await readFile(filePath, 'utf-8');
    } catch (error: unknown) {
      if (this.isNotFound(error)) {
        return true;
      }
      console.error(`Unable to read ${filePath}`, error);
      this.notifyLoadFailure(
        `The file ${filePath} could not be read. Projects cannot be changed until it is readable and the application is restarted.`,
      );
      return false;
    }

    try {
      const projects = this.fileSchema.parse(JSON.parse(content));
      this.projects = new Map(projects.map(project => [project.name, project]));
      return true;
    } catch (error: unknown) {
      console.error(`Invalid content in ${filePath}`, error);
    }

    // move the invalid file away, otherwise the next save would destroy its content
    const backupPath = `${filePath}.backup-${Date.now()}`;
    try {
      await rename(filePath, backupPath);
    } catch (error: unknown) {
      console.error(`Unable to move ${filePath} to ${backupPath}`, error);
      this.notifyLoadFailure(
        `The file ${filePath} is invalid and could not be backed up. Projects cannot be changed until it is fixed or removed and the application is restarted.`,
      );
      return false;
    }
    this.notifyLoadFailure(
      `The file ${filePath} was invalid. It was moved to ${backupPath} and the list is now empty.`,
    );
    return true;
  }

  private notifyLoadFailure(body: string): void {
    this.notificationRegistry.addNotification({
      title: 'Projects could not be loaded',
      body,
      extensionId: 'core',
      type: 'warn',
      highlight: true,
      silent: true,
    });
  }

  private isNetworkPath(path: string): boolean {
    return /^[\\/]{2}/.test(path);
  }

  private isNotFound(error: unknown): boolean {
    return error instanceof Error && 'code' in error && error.code === 'ENOENT';
  }
}
