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
import { glob, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

import { inject, injectable } from 'inversify';

import { Directories } from '/@/plugin/directories.js';

interface HostBlockRange {
  /** Index of the `Host` line. */
  start: number;
  /** Index of the line following the block, or the end of the file. */
  end: number;
}

/**
 * Sandbox and gateway a host block tunnels to, as declared by its
 * `ProxyCommand`.
 */
interface ProxyIdentity {
  sandbox: string;
  gateway: string;
}

/** A SSH config file split into lines, with the line ending it uses. */
interface ConfigDocument {
  lines: string[];
  eol: string;
}

/**
 * Manages the SSH config blocks Kaiden installs for OpenShell sandboxes.
 *
 * Host blocks are rendered by the `openshell sandbox ssh-config` command so
 * Kaiden inherits the upstream format, including the `ssh-proxy`
 * `ProxyCommand`. This class only merges them into a Kaiden-owned `ssh_config`
 * file that is included from the user SSH config once.
 *
 * The `Include` line is kept at the very top of the user SSH config, ahead of
 * every other directive: OpenSSH locks in each parameter at first match, so an
 * `Include` placed after a `Host` block (or after stray global directives)
 * never applies.
 *
 * A block is identified by the `--gateway-name` and `--name` values of its
 * `ProxyCommand`, which is what actually routes the connection. Upstream
 * aliases depend only on the sandbox and workspace, so the same sandbox name
 * on two gateways would share an alias and the second install would replace
 * the first block. When another gateway already owns the upstream alias,
 * Kaiden appends the gateway to it
 * (`openshell-<sandbox>.<workspace>.<gateway>`).
 *
 * Installs and removals are serialised so the wizard and the workspace row
 * action can run concurrently without losing each other's changes: each
 * operation reads the managed config only once it holds the queue.
 */
@injectable()
export class OpenshellSshConfig {
  private static readonly MANAGED_CONFIG_FILE = 'ssh_config';
  private static readonly PROXY_COMMAND_PREFIX = 'ProxyCommand ';
  private static readonly PROXY_SUBCOMMAND = 'ssh-proxy';
  private static readonly GATEWAY_ARGUMENT = '--gateway-name';
  private static readonly SANDBOX_ARGUMENT = '--name';
  private static readonly INCLUDE_KEYWORD = 'Include ';
  private static readonly INCLUDE_GLOB_PATTERN = /[*?[\]]/;
  private static readonly OWNER_ONLY_DIRECTORY_MODE = 0o700;
  private static readonly OWNER_ONLY_FILE_MODE = 0o600;

  /** Tail of the queue serialising operations on the SSH config files. */
  #pending: Promise<unknown> = Promise.resolve();

  constructor(
    @inject(Directories)
    private readonly directories: Directories,
  ) {}

  /**
   * Installs the block under an alias unique to its gateway and returns the
   * alias that was used.
   */
  async installHost(baseAlias: string, hostBlock: string, gatewayName: string): Promise<string> {
    return this.#serialize(async () => {
      const managedConfig = this.managedConfigPath();
      const document = await this.#read(managedConfig);
      const alias = this.#resolveAlias(document.lines, baseAlias, gatewayName);
      const block = this.#renderHostBlock(hostBlock, alias);
      await mkdir(dirname(managedConfig), { recursive: true, mode: OpenshellSshConfig.OWNER_ONLY_DIRECTORY_MODE });
      this.#upsertHostBlock(document.lines, alias, block);
      await this.#write(managedConfig, document);
      await this.#ensureInclude(this.userSshConfigPath(), managedConfig);
      return alias;
    });
  }

  /**
   * Removes the host blocks tunnelling to `sandboxName` on `gatewayName`.
   *
   * Blocks are matched on their `ProxyCommand` values only, so blocks written
   * by older builds or edited by hand are removed as well as long as they
   * still call `ssh-proxy` for that sandbox and gateway. Returns the number of
   * removed blocks.
   */
  async removeHost(sandboxName: string, gatewayName: string): Promise<number> {
    return this.#serialize(async () => {
      const managedConfig = this.managedConfigPath();
      const document = await this.#read(managedConfig);
      const spans = this.#hostBlockRanges(document.lines)
        .filter(range => this.#isIdentity(document.lines, range, sandboxName, gatewayName))
        .map(range => this.#removalSpan(document.lines, range));
      if (spans.length === 0) {
        return 0;
      }
      for (let index = spans.length - 1; index >= 0; index--) {
        const span = spans[index];
        if (span) {
          document.lines.splice(span.start, span.end - span.start);
          this.#isolateBlockAt(document.lines, span.start);
        }
      }
      await this.#write(managedConfig, document);
      return spans.length;
    });
  }

  /**
   * Alias under which `sandboxName` on `gatewayName` is reachable, looked up in
   * the user SSH config and, recursively, in the files it includes. Returns
   * `undefined` when no `Host` block tunnels to that sandbox.
   *
   * This also finds blocks written directly to the user config by
   * `openshell sandbox ssh-config --install`, before Kaiden owned the managed
   * config.
   */
  async findHostAlias(sandboxName: string, gatewayName: string): Promise<string | undefined> {
    return this.#serialize(() =>
      this.#findHostAlias(this.userSshConfigPath(), sandboxName, gatewayName, new Set<string>()),
    );
  }

  async #findHostAlias(
    configPath: string,
    sandboxName: string,
    gatewayName: string,
    visited: Set<string>,
  ): Promise<string | undefined> {
    if (visited.has(configPath)) {
      return undefined;
    }
    visited.add(configPath);
    const document = await this.#readForLookup(configPath);
    if (!document) {
      return undefined;
    }
    const alias = this.#findAlias(document.lines, sandboxName, gatewayName);
    if (alias) {
      return alias;
    }
    for (const include of await this.#includePaths(document.lines, configPath)) {
      const included = await this.#findHostAlias(include, sandboxName, gatewayName, visited);
      if (included) {
        return included;
      }
    }
    return undefined;
  }

  #findAlias(lines: string[], sandboxName: string, gatewayName: string): string | undefined {
    const range = this.#hostBlockRanges(lines).find(block => this.#isIdentity(lines, block, sandboxName, gatewayName));
    return range ? this.#concreteAlias(lines[range.start] ?? '') : undefined;
  }

  /**
   * First alias of a `Host` line that can be used verbatim, skipping patterns
   * and negations: a block declaring `Host openshell-* !other` is reachable as
   * none of its patterns alone.
   */
  #concreteAlias(hostLine: string): string | undefined {
    return hostLine
      .trimStart()
      .slice('Host '.length)
      .split(/\s+/)
      .find(alias => alias !== '' && !alias.startsWith('!') && !alias.includes('*') && !alias.includes('?'));
  }

  /**
   * Paths listed by the `Include` lines of a config, with the globs OpenSSH
   * accepts expanded. Relative paths are resolved from the directory of the
   * config declaring them, which is `~/.ssh` for the user config.
   */
  async #includePaths(lines: string[], configPath: string): Promise<string[]> {
    const paths: string[] = [];
    for (const line of lines) {
      if (!line.trimStart().startsWith(OpenshellSshConfig.INCLUDE_KEYWORD)) {
        continue;
      }
      for (const token of this.#includeTokens(line)) {
        const expanded = this.#expandIncludePath(token, configPath);
        if (!OpenshellSshConfig.INCLUDE_GLOB_PATTERN.test(expanded)) {
          paths.push(expanded);
          continue;
        }
        for await (const match of glob(expanded)) {
          paths.push(match);
        }
      }
    }
    return paths;
  }

  #includeTokens(line: string): string[] {
    const patterns = line
      .trimStart()
      .slice(OpenshellSshConfig.INCLUDE_KEYWORD.length)
      .matchAll(/"[^"]*"|'[^']*'|\S+/g);
    return [...patterns].map(match => this.#unquote(match[0]));
  }

  #unquote(token: string): string {
    const first = token[0];
    if (first !== undefined && (first === '"' || first === '\u0027') && token.endsWith(first)) {
      return token.slice(1, -1);
    }
    return token;
  }

  #expandIncludePath(token: string, configPath: string): string {
    if (token === '~') {
      return homedir();
    }
    if (token.startsWith('~/')) {
      return join(homedir(), token.slice(2));
    }
    return isAbsolute(token) ? token : join(dirname(configPath), token);
  }

  /**
   * Path of the user SSH config the managed config is included from. Protected
   * so tests can redirect it away from the real home directory.
   */
  protected userSshConfigPath(): string {
    return join(homedir(), '.ssh', 'config');
  }

  /** Path of the config Kaiden owns. Protected so tests can inspect it. */
  protected managedConfigPath(): string {
    return join(this.directories.getConfigurationDirectory(), OpenshellSshConfig.MANAGED_CONFIG_FILE);
  }

  /**
   * Runs `operation` once every previously queued operation settled, so the
   * read-modify-write of the SSH config files never interleaves. A failing
   * operation is reported to its caller but never blocks the queue.
   */
  async #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.#pending.then(operation);
    this.#pending = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  #resolveAlias(lines: string[], baseAlias: string, gatewayName: string): string {
    const range = this.#findHostRange(lines, baseAlias);
    if (!range) {
      return baseAlias;
    }
    const owner = this.#blockIdentity(lines, range)?.gateway;
    return owner === undefined || owner === gatewayName ? baseAlias : `${baseAlias}.${gatewayName}`;
  }

  #renderHostBlock(hostBlock: string, alias: string): string {
    const lines = hostBlock.split('\r\n').join('\n').trimEnd().split('\n');
    const hostIndex = lines.findIndex(line => this.#isHostLine(line));
    if (hostIndex === -1) {
      throw new Error(`cannot install an SSH host block without a Host line for alias "${alias}"`);
    }
    lines[hostIndex] = `Host ${alias}`;
    return lines.join('\n');
  }

  #upsertHostBlock(lines: string[], alias: string, block: string): void {
    const range = this.#findHostRange(lines, alias);
    if (!range) {
      this.#appendBlock(lines, block);
      return;
    }
    const trailing = lines.slice(range.end);
    lines.length = range.start;
    this.#appendBlock(lines, block);
    if (trailing.length > 0 && trailing[0] !== '') {
      lines.push('');
    }
    lines.push(...trailing);
  }

  #appendBlock(lines: string[], block: string): void {
    if (lines.length > 0 && lines[lines.length - 1] !== '') {
      lines.push('');
    }
    lines.push(...block.split('\n'));
  }

  /** Re-adds the blank separator a removed block used to provide. */
  #isolateBlockAt(lines: string[], index: number): void {
    const previous = index > 0 ? lines[index - 1] : undefined;
    const next = index < lines.length ? lines[index] : undefined;
    if (previous !== undefined && next !== undefined && previous !== '' && next !== '') {
      lines.splice(index, 0, '');
    }
  }

  async #ensureInclude(userConfig: string, managedConfig: string): Promise<void> {
    const document = await this.#read(userConfig);
    const includeLine = `${OpenshellSshConfig.INCLUDE_KEYWORD}"${managedConfig}"`;
    const updated: string[] = [includeLine];
    const remainder = this.#withoutInclude(document.lines, managedConfig);
    if (remainder.length > 0) {
      updated.push('', ...remainder);
    }
    if (updated.length === document.lines.length && updated.every((line, index) => line === document.lines[index])) {
      return;
    }
    await mkdir(dirname(userConfig), { recursive: true, mode: OpenshellSshConfig.OWNER_ONLY_DIRECTORY_MODE });
    await this.#write(userConfig, { lines: updated, eol: document.eol });
  }

  /**
   * Drops the managed config from every `Include`, so it can be re-added at the
   * top, and strips leading blank lines so they do not pile up under it.
   *
   * An `Include` listing other paths as well keeps those paths, in their
   * original order, and only loses the managed one.
   */
  #withoutInclude(lines: string[], path: string): string[] {
    const filtered: string[] = [];
    for (const line of lines) {
      const remaining = this.#withoutManagedPath(line, path);
      if (remaining === undefined) {
        filtered.push(line);
      } else if (remaining !== '') {
        filtered.push(remaining);
      }
    }
    const firstContent = filtered.findIndex(line => line !== '');
    return firstContent === -1 ? [] : filtered.slice(firstContent);
  }

  /**
   * Returns the line without the managed path, or `undefined` when the line is
   * not an `Include` of that path. Returns an empty string when the `Include`
   * only listed the managed path.
   */
  #withoutManagedPath(line: string, path: string): string | undefined {
    const trimmed = line.trim();
    if (!trimmed.startsWith(OpenshellSshConfig.INCLUDE_KEYWORD)) {
      return undefined;
    }
    const tokens = trimmed.slice(OpenshellSshConfig.INCLUDE_KEYWORD.length).split(/\s+/);
    const quoted = `"${path}"`;
    if (!tokens.some(token => token === quoted || token === path)) {
      return undefined;
    }
    const kept = tokens.filter(token => token !== quoted && token !== path);
    return kept.length > 0 ? `${OpenshellSshConfig.INCLUDE_KEYWORD}${kept.join(' ')}` : '';
  }

  /**
   * Ranges of the `Host` blocks. A block ends at the next `Host` or `Match`
   * line: directives of a `Match` subsection never belong to the preceding
   * `Host` block, so removing that block leaves the subsection untouched.
   */
  #hostBlockRanges(lines: string[]): HostBlockRange[] {
    const ranges: HostBlockRange[] = [];
    let current: HostBlockRange | undefined;
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index] ?? '';
      if (this.#isHostLine(line)) {
        if (current) {
          current.end = index;
        }
        current = { start: index, end: lines.length };
        ranges.push(current);
      } else if (current && this.#isMatchLine(line)) {
        current.end = index;
        current = undefined;
      }
    }
    return ranges;
  }

  #findHostRange(lines: string[], hostAlias: string): HostBlockRange | undefined {
    return this.#hostBlockRanges(lines).find(range => this.#hostLineMatchesAlias(lines[range.start] ?? '', hostAlias));
  }

  #isIdentity(lines: string[], range: HostBlockRange, sandboxName: string, gatewayName: string): boolean {
    const identity = this.#blockIdentity(lines, range);
    return identity?.sandbox === sandboxName && identity.gateway === gatewayName;
  }

  /** Sandbox and gateway the block at `range` tunnels to, if it declares them. */
  #blockIdentity(lines: string[], range: HostBlockRange): ProxyIdentity | undefined {
    const proxyLine = lines
      .slice(range.start, range.end)
      .find(line => line.trimStart().startsWith(OpenshellSshConfig.PROXY_COMMAND_PREFIX));
    return proxyLine ? this.#proxyIdentity(proxyLine) : undefined;
  }

  #proxyIdentity(line: string): ProxyIdentity | undefined {
    const words = this.#shellWords(line.trimStart().slice(OpenshellSshConfig.PROXY_COMMAND_PREFIX.length));
    const proxyIndex = words.indexOf(OpenshellSshConfig.PROXY_SUBCOMMAND);
    if (proxyIndex === -1) {
      return undefined;
    }
    const args = words.slice(proxyIndex + 1);
    const gateway = this.#argumentValue(args, OpenshellSshConfig.GATEWAY_ARGUMENT);
    const sandbox = this.#argumentValue(args, OpenshellSshConfig.SANDBOX_ARGUMENT);
    return gateway !== undefined && sandbox !== undefined ? { sandbox, gateway } : undefined;
  }

  #argumentValue(words: string[], flag: string): string | undefined {
    const index = words.indexOf(flag);
    return index === -1 ? undefined : words[index + 1];
  }

  /**
   * Splits a command line into words, dropping the single quotes and the
   * `\'` escapes that `OpenshellSshHostManager` emits. It is not a general
   * shell parser: double quotes, variable expansion and redirections are not
   * understood, and are not produced by Kaiden either.
   */
  #shellWords(command: string): string[] {
    const words: string[] = [];
    let current = '';
    let started = false;
    let quoted = false;
    for (let index = 0; index < command.length; index++) {
      const char = command[index];
      if (char === '\\' && command[index + 1] === '\u0027') {
        current += '\u0027';
        started = true;
        index++;
        continue;
      }
      if (char === '\u0027') {
        quoted = !quoted;
        started = true;
        continue;
      }
      if (!quoted && char !== undefined && /\s/.test(char)) {
        if (started) {
          words.push(current);
          current = '';
          started = false;
        }
        continue;
      }
      current += char;
      started = true;
    }
    if (started) {
      words.push(current);
    }
    return words;
  }

  /** Range to delete for a block, including its blank separator. */
  #removalSpan(lines: string[], range: HostBlockRange): HostBlockRange {
    if (range.start > 0 && lines[range.start - 1] === '') {
      return { start: range.start - 1, end: range.end };
    }
    if (range.end < lines.length && lines[range.end] === '') {
      return { start: range.start, end: range.end + 1 };
    }
    return range;
  }

  /** Splits a config file into lines, remembering the line ending it uses. */
  #toDocument(contents: string): ConfigDocument {
    const eol = contents.includes('\r\n') ? '\r\n' : '\n';
    const normalized = contents.endsWith(eol) ? contents.slice(0, -eol.length) : contents;
    return { lines: normalized === '' ? [] : normalized.split(/\r?\n/), eol };
  }

  #isHostLine(line: string): boolean {
    return line.trimStart().startsWith('Host ');
  }

  #isMatchLine(line: string): boolean {
    return line.trimStart().startsWith('Match ');
  }

  #hostLineMatchesAlias(line: string, hostAlias: string): boolean {
    if (!this.#isHostLine(line)) {
      return false;
    }
    return line
      .trimStart()
      .slice('Host '.length)
      .split(/\s+/)
      .some(token => token === hostAlias);
  }

  /**
   * Replaces the file in one step: the contents go to a temporary file next to
   * it (same filesystem, owner-only mode) which is then renamed over the
   * destination, so a reader never sees a half-written config.
   */
  async #write(path: string, document: ConfigDocument): Promise<void> {
    const contents = document.lines.length > 0 ? `${document.lines.join(document.eol)}${document.eol}` : '';
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, contents, { encoding: 'utf-8', mode: OpenshellSshConfig.OWNER_ONLY_FILE_MODE });
      await rename(temporary, path);
    } catch (err: unknown) {
      await rm(temporary, { force: true }).catch((cleanupError: unknown) => {
        console.error(`[openshell-ssh-config] failed to remove "${temporary}":`, cleanupError);
      });
      console.error(`[openshell-ssh-config] failed to write "${path}":`, err);
      throw err;
    }
  }

  async #read(path: string): Promise<ConfigDocument> {
    return this.#toDocument(await this.#readFileOrEmpty(path));
  }

  /**
   * Best-effort read for the alias lookup: a missing or unreadable file (an
   * `Include` can point at an absent path) simply has no host to contribute.
   */
  async #readForLookup(path: string): Promise<ConfigDocument | undefined> {
    try {
      return this.#toDocument(await readFile(path, 'utf-8'));
    } catch (err: unknown) {
      if (err instanceof Error && 'code' in err && err.code === 'ENOENT') {
        return undefined;
      }
      console.warn(`[openshell-ssh-config] cannot read "${path}" while looking up a host:`, err);
      return undefined;
    }
  }

  async #readFileOrEmpty(path: string): Promise<string> {
    try {
      return await readFile(path, 'utf-8');
    } catch (err: unknown) {
      if (err instanceof Error && 'code' in err && err.code === 'ENOENT') {
        return '';
      }
      console.error(`[openshell-ssh-config] failed to read "${path}":`, err);
      throw err;
    }
  }
}
