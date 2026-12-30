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

import z from 'zod';

export const GatewayHealthSchema = z.enum(['healthy', 'degraded', 'unhealthy', 'unknown']);

export type GatewayHealth = z.output<typeof GatewayHealthSchema>;

export const GatewayProcessStateSchema = z.object({
  pid: z.number().int().positive().optional(),
  status: z.enum(['running', 'not-running', 'unknown']),
});

export type GatewayProcessState = z.output<typeof GatewayProcessStateSchema>;

export const GatewayStateSchema = z.object({
  reachable: z.boolean(),
  health: GatewayHealthSchema,
  /**
   * Whether the gateway reported a version that is at least `MIN_GATEWAY_VERSION`.
   * Only meaningful when `reachable` is true: the version cannot be checked
   * without a connection, so unreachable gateways are reported as compatible
   * and `isUsableGateway()` blocks them through `reachable` instead.
   */
  compatible: z.boolean(),
  process: GatewayProcessStateSchema.optional(),
});

export type GatewayState = z.output<typeof GatewayStateSchema>;

export type LocalGatewayDriver = 'vm' | 'podman' | 'docker';

export const KAIDEN_LOCAL_GATEWAY_NAME = 'kaiden-local';

/** Gateway types, as reported by the OpenShell CLI in `openshell gateway list`. */
export const GatewayTypeSchema = z.enum(['local', 'remote', 'cloud']);

export type GatewayType = z.output<typeof GatewayTypeSchema>;

export const GatewayInfoSchema = z.object({
  name: z.string(),
  endpoint: z.string(),
  active: z.boolean().optional(),
  /** True when this Kaiden instance spawned the gateway process and it is still running. */
  canStop: z.boolean(),
  /** True when this Kaiden instance manages the gateway and it is stopped and unreachable, so it can be started. */
  canStart: z.boolean(),
  auth: z.string().optional(),
  type: GatewayTypeSchema.optional(),
  source: z.string().optional(),
  is_remote: z.boolean().optional(),
  remote_host: z.string().nullable().optional(),
  resolved_host: z.string().nullable().optional(),
  gatewayState: GatewayStateSchema.optional(),
  driver: z.enum(['vm', 'podman', 'docker']).optional(),
  version: z.string().optional(),
});

export type GatewayInfo = z.output<typeof GatewayInfoSchema>;

export const SandboxInfoSchema = z.object({
  id: z.string(),
  name: z.string(),
  phase: z.enum([
    'Provisioning',
    'Ready',
    'Error',
    'Deleting',
    'Unknown',
    'Unspecified',
    'Starting',
    'Stopping',
    'Stopped',
    'Completed',
    'Suspending',
    'Suspended',
  ]),
  created_at: z
    .string()
    .transform(ts => {
      if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(ts) && !/Z$/i.test(ts) && !/[+-]\d{2}:?\d{2}$/.test(ts)) {
        return `${ts.replace(' ', 'T')}Z`;
      }
      return ts;
    })
    .optional(),
  current_policy_version: z.number().optional(),
  labels: z.record(z.string(), z.string()).optional(),
  resource_version: z.number().optional(),
});

export type SandboxInfo = z.output<typeof SandboxInfoSchema> & {
  sourcePath?: string;
  /**
   * Name of the project the sandbox belongs to, decoded from `PROJECT_LABEL`. Undefined when the sandbox has no project.
   * The project may no longer exist. Kaiden 0.5.0 stored the template id in this label, so a sandbox created from a
   * template with that version reports the template id here.
   */
  project?: string;
  /** Id of the sandbox template the sandbox was created from, decoded from `TEMPLATE_LABEL`. Undefined when the sandbox was not created from a template. */
  template?: string;
  /** OCI images of the sandbox addons, decoded from `ADDON_IMAGES_LABEL`. Undefined when the sandbox has no addon images. */
  addonImages?: string[];
};

export type SandboxPhase = SandboxInfo['phase'];

export const WORKSPACE_LABEL = 'ai.openkaiden.kaiden.workspace';
export const AGENT_LABEL = 'ai.openkaiden.kaiden.agent';
export const SECRET_LABEL = 'ai.openkaiden.kaiden.secret';
export const PROFILE_LABEL = 'ai.openkaiden.kaiden.profile';
export const MCP_PROVIDERS_LABEL = 'ai.openkaiden.kaiden.mcp-providers';
export const PROJECT_LABEL = 'ai.openkaiden.kaiden.project';
export const TEMPLATE_LABEL = 'ai.openkaiden.kaiden.template';
export const ADDON_IMAGES_LABEL = 'ai.openkaiden.kaiden.addon-images';

export function decodeWorkspaceLabels(labels: Record<string, string>, labelKey = WORKSPACE_LABEL): string | undefined {
  let encoded = labels[labelKey];
  if (encoded === undefined) {
    const chunks = Object.entries(labels)
      .flatMap(([key, value]) => {
        if (!key.startsWith(`${labelKey}.`)) {
          return [];
        }
        const suffix = key.slice(labelKey.length + 1);
        if (!/^\d+$/.test(suffix)) {
          return [];
        }
        return [{ index: Number(suffix), value }];
      })
      .sort((a, b) => a.index - b.index);
    if (chunks.length === 0 || chunks.some((chunk, i) => chunk.index !== i)) {
      return undefined;
    }
    encoded = chunks.map(chunk => chunk.value).join('');
  }
  try {
    const base64 = encoded.replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(base64);
    const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

export interface OpenshellUpload {
  local: string;
  remote: string;
}

export interface OpenshellBindMount {
  type: 'bind';
  source: string;
  target: string;
  read_only: boolean;
}

export interface GatewayAddOptions {
  endpoint: string;
  name?: string;
  /** SSH destination for remote mTLS gateway (conflicts with `local`). */
  remote?: string;
  /** Use local mTLS gateway in Docker (conflicts with `remote`). */
  local?: boolean;
}

export interface OpenshellGatewayStartOptions {
  /** Defaults to the VM driver on macOS and Linux, and to the Podman driver on other platforms. */
  driver?: LocalGatewayDriver;
  port?: number;
  bindAddress?: string;
  disableTls?: boolean;
  /** Skip CLI registration when restarting an already-registered gateway. */
  skipRegistration?: boolean;
  /** Override the supervisor container image. When unset, the image tag is pinned to the gateway binary version. */
  supervisorImage?: string;
}

export interface CreateLocalGatewayOptions {
  name: string;
  bindAddress: string;
  port: number;
  /** Defaults to the VM driver on macOS and Linux, and to the Podman driver on other platforms. */
  driver?: LocalGatewayDriver;
}

export const GATEWAY_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

export const GatewayRuntimeInfoSchema = z.looseObject({
  status: GatewayHealthSchema,
  gateway_version: z.string().optional(),
  compute_drivers: z.array(
    z.looseObject({
      capabilities: z.looseObject({
        driver_name: z.string(),
      }),
      name: z.string(),
    }),
  ),
});

export type GatewayRuntimeInfo = z.output<typeof GatewayRuntimeInfoSchema>;

/**
 * Minimum gateway version required for compatibility with this Kaiden release.
 * Gateways reporting a version below this are treated as unusable.
 *
 * Note: `extensions/openshell/package.json` declares `openshellVersion` for the
 * bundled CLI binary version. There's strictly no need to keep these versions in
 * sync, Kaiden could support an older version than what is embedded.
 */
export const MIN_GATEWAY_VERSION = '0.1.10';

export function isUsableGateway(gateway: GatewayInfo): boolean {
  return gateway.gatewayState?.reachable === true && gateway.gatewayState.compatible;
}

export interface GatewaySandboxes {
  gateway: GatewayInfo;
  sandboxes: SandboxInfo[];
}

export const OpenshellProfileCredentialSchema = z.looseObject({
  name: z.string(),
  required: z.boolean(),
  description: z.string().optional(),
  env_vars: z.array(z.string()).optional(),
});

export type OpenshellProfileCredential = z.output<typeof OpenshellProfileCredentialSchema>;

export const OpenshellProfileSchema = z.looseObject({
  id: z.string(),
  display_name: z.string(),
  description: z.string().optional(),
  credentials: z.array(OpenshellProfileCredentialSchema).optional(),
  binaries: z.array(z.string()).optional(),
});

export type OpenshellProfile = z.output<typeof OpenshellProfileSchema>;

export interface CreateProviderOptions {
  name: string;
  type: string;
  credentials: Record<string, string>;
  config?: Record<string, string>;
  flags?: string[];
  env?: Record<string, string>;
}

// ── Gateway metadata (on-disk config folder schema) ───────────────────

export const GatewayMetadataSourceSchema = z.enum(['user', 'system']);

export type GatewayMetadataSource = z.output<typeof GatewayMetadataSourceSchema>;

export const GatewayMetadataSchema = z.looseObject({
  name: z.string(),
  gateway_endpoint: z.string(),
  is_remote: z.boolean().default(false),
  gateway_port: z.number().default(0),
  remote_host: z.string().nullish(),
  resolved_host: z.string().nullish(),
  auth_mode: z.string().optional(),
  edge_team_domain: z.string().optional(),
  edge_auth_url: z.string().optional(),
  oidc_issuer: z.string().optional(),
  oidc_client_id: z.string().optional(),
  oidc_audience: z.string().optional(),
  oidc_scopes: z.string().optional(),
  vm_driver_state_dir: z.string().optional(),
});

export type GatewayMetadata = z.output<typeof GatewayMetadataSchema>;

export interface ListedGateway {
  metadata: GatewayMetadata;
  source: GatewayMetadataSource;
}
