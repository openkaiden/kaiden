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

import { isIP } from 'node:net';

import { injectable } from 'inversify';
import { parse } from 'yaml';
import { z } from 'zod';

import { type ModelRef, type RouterConfig, RouterConfigSchema } from '/@/api/router-config-schema';

// validates what the user provides when creating a semantic router, before anything is created
@injectable()
export class SemanticRouterConfigParser {
  /**
   * The name is used as a folder name for the router configuration, so it must be valid on all platforms.
   */
  validateName(name: string): void {
    const invalid = (reason: string): Error => new Error(`Invalid semantic router name '${name}': ${reason}`);
    if (name.trim().length === 0) {
      throw invalid('name must not be empty');
    }
    if (name.length > 255) {
      throw invalid('name must not exceed 255 characters');
    }
    if (/[<>:"/\\|?*]/.test(name) || [...name].some(c => c.charCodeAt(0) < 0x20)) {
      throw invalid('name must not contain any of < > : " / \\ | ? * or control characters');
    }
    // also rejects '.' and '..'
    if (/[. ]$/.test(name)) {
      throw invalid('name must not end with a dot or a space');
    }
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(name)) {
      throw invalid('name is a reserved system name');
    }
  }

  parseConfig(config: string): RouterConfig {
    let raw: unknown;
    try {
      raw = parse(config);
    } catch (err: unknown) {
      throw new Error(`Invalid semantic router configuration: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }
    const result = RouterConfigSchema.safeParse(raw);
    if (!result.success) {
      throw new Error(`Invalid semantic router configuration: ${z.prettifyError(result.error)}`, {
        cause: result.error,
      });
    }
    this.validateListeners(result.data);
    const { decisions, defaultModelRef } = result.data.routing;
    for (const ref of decisions.flatMap(decision => decision.rules.flatMap(rule => rule.modelRefs))) {
      this.parseModelUrl(ref);
    }
    if (defaultModelRef) {
      this.parseModelUrl(defaultModelRef);
    }
    return result.data;
  }

  // the listener is where the router is published on the host: its address, port and timeout are all used
  private validateListeners(config: RouterConfig): void {
    const invalid = (reason: string): Error => new Error(`Invalid semantic router configuration: ${reason}`);
    if (config.listeners.length !== 1) {
      throw invalid(`exactly one listener is required, found ${config.listeners.length}`);
    }
    const [{ address, port, timeout }] = config.listeners;
    if (!isIP(address)) {
      throw invalid(`listener address '${address}' must be an IP address`);
    }
    // a port of 0 or less means that a free port is picked
    if (port > 0 && (port < 1024 || port > 65535)) {
      throw invalid(`listener port ${port} must be between 1024 and 65535`);
    }
    if (timeout !== undefined && timeout <= 0) {
      throw invalid(`listener timeout ${timeout} must be a positive number of seconds`);
    }
  }

  /**
   * Parses the URL of a model reference, the endpoint of its connection.
   * @throws Error when it is not an http or https URL
   */
  parseModelUrl(ref: ModelRef): URL {
    const invalid = (reason: string, cause?: unknown): Error =>
      new Error(
        `Invalid semantic router configuration: model '${ref.modelId}' has invalid URL '${ref.url}': ${reason}`,
        {
          cause,
        },
      );
    let url: URL;
    try {
      url = new URL(ref.url);
    } catch (err: unknown) {
      throw invalid('expected an http or https URL', err);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw invalid('expected an http or https URL');
    }
    return url;
  }
}
