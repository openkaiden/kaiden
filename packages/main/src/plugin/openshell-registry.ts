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

import { create } from '@bufbuild/protobuf';
import {
  NetworkAccessPreset,
  NetworkEnforcementMode,
  ProviderCredentialRefreshStrategy,
  ProviderProfileCategory,
  ProviderProfileSchema,
} from '@nvidia/openshell-sdk/raw';
import type {
  CancellationToken,
  OpenShellCLI,
  OpenShellGateway,
  ProviderConnectionStatus,
  ProviderProfile,
} from '@openkaiden/api';
import { inject, injectable, preDestroy } from 'inversify';
import { parse as parseYaml } from 'yaml';
import z from 'zod';

import { Properties } from '/@/plugin/util/properties.js';
import { ApiSenderType } from '/@api/api-sender/api-sender-type.js';
import type { IDisposable } from '/@api/disposable.js';
import type { Event } from '/@api/event.js';

import { Emitter } from './events/emitter.js';
import { Disposable } from './types/disposable.js';

export interface OpenShellGatewayLifecycleEvent {
  readonly id: string;
}

export interface OpenShellGatewayWillStartEvent extends OpenShellGatewayLifecycleEvent {
  readonly token: CancellationToken;
  waitUntil(promise: Promise<unknown>): void;
}

export type OpenShellGatewayDidStopEvent = OpenShellGatewayLifecycleEvent;

@injectable()
export class OpenShellRegistry implements IDisposable {
  protected buildEnumLookup(
    enumObj: Record<string, number | string>,
    keyTransform?: (key: string) => string,
  ): Map<string, number> {
    const transform = keyTransform ?? ((k: string): string => k);
    return new Map(
      Object.entries(enumObj)
        .filter((entry): entry is [string, number] => typeof entry[1] === 'number')
        .map(([key, value]) => [transform(key.toLowerCase()), value]),
    );
  }

  private readonly categories = this.buildEnumLookup(ProviderProfileCategory);
  private readonly strategies = this.buildEnumLookup(ProviderCredentialRefreshStrategy);
  private readonly enforcements = this.buildEnumLookup(NetworkEnforcementMode);
  private readonly accesses = this.buildEnumLookup(NetworkAccessPreset, k => k.replaceAll('_', '-'));

  private readonly EndpointsProviderSchema = z.looseObject({
    enforcement: z
      .string()
      .transform(str => this.enforcements.get(str.toLowerCase()) ?? NetworkEnforcementMode.UNSPECIFIED)
      .default(NetworkEnforcementMode.UNSPECIFIED),
    access: z
      .string()
      .transform(str => this.accesses.get(str.toLowerCase()) ?? NetworkAccessPreset.UNSPECIFIED)
      .default(NetworkAccessPreset.UNSPECIFIED),
  });

  private readonly CredentialsRefreshProviderSchema = z.looseObject({
    strategy: z
      .string()
      .transform(str => this.strategies.get(str.toLowerCase()) ?? ProviderCredentialRefreshStrategy.UNSPECIFIED)
      .default(ProviderCredentialRefreshStrategy.UNSPECIFIED),
  });

  private readonly CredentialsProviderSchema = z.looseObject({
    refresh: this.CredentialsRefreshProviderSchema.optional(),
  });

  private readonly OpenshellProviderProfileSchema = z.looseObject({
    id: z.string(),
    display_name: z.string(),
    binaries: z.array(z.string().transform(str => ({ path: str }))).optional(),
    category: z
      .string()
      .transform(str => this.categories.get(str.toLowerCase()) ?? ProviderProfileCategory.UNSPECIFIED)
      .optional(),
    credentials: z.array(this.CredentialsProviderSchema).optional(),
    endpoints: z.array(this.EndpointsProviderSchema).optional(),
  });
  private intervalId: NodeJS.Timeout | undefined;

  constructor(
    @inject(ApiSenderType) private apiSender: ApiSenderType,
    @inject(Properties) private properties: Properties,
  ) {
    this.startGatewayStatusPolling();
  }

  private gateways = new Map<string, OpenShellGateway>();
  private gatewayStatuses = new Map<string, ProviderConnectionStatus>();
  private clis: OpenShellCLI[] = [];
  private profiles = new Map<string, ProviderProfile>();

  private readonly _onDidRegisterGateway = new Emitter<OpenShellGateway>();
  readonly onDidRegisterGateway: Event<OpenShellGateway> = this._onDidRegisterGateway.event;

  private readonly _onDidUnregisterGateway = new Emitter<OpenShellGateway>();
  readonly onDidUnregisterGateway: Event<OpenShellGateway> = this._onDidUnregisterGateway.event;

  private readonly _onDidUpdateGateway = new Emitter<OpenShellGateway>();
  readonly onDidUpdateGateway: Event<OpenShellGateway> = this._onDidUpdateGateway.event;

  private readonly _onWillStartGateway = new Emitter<OpenShellGatewayWillStartEvent>();
  readonly onWillStartGateway: Event<OpenShellGatewayWillStartEvent> = this._onWillStartGateway.event;

  private readonly _onDidStopGateway = new Emitter<OpenShellGatewayDidStopEvent>();
  readonly onDidStopGateway: Event<OpenShellGatewayDidStopEvent> = this._onDidStopGateway.event;

  private readonly _onDidRegisterCLI = new Emitter<OpenShellCLI>();
  readonly onDidRegisterCLI: Event<OpenShellCLI> = this._onDidRegisterCLI.event;

  private readonly _onDidUnregisterCLI = new Emitter<OpenShellCLI>();
  readonly onDidUnregisterCLI: Event<OpenShellCLI> = this._onDidUnregisterCLI.event;

  private readonly _onDidRegisterProfile = new Emitter<ProviderProfile>();
  readonly onDidRegisterProfile: Event<ProviderProfile> = this._onDidRegisterProfile.event;

  private readonly _onDidUnregisterProfile = new Emitter<ProviderProfile>();
  readonly onDidUnregisterProfile: Event<ProviderProfile> = this._onDidUnregisterProfile.event;

  private readonly _onDidUpdateProfile = new Emitter<ProviderProfile>();
  readonly onDidUpdateProfile: Event<ProviderProfile> = this._onDidUpdateProfile.event;

  registerGateway(gateway: OpenShellGateway): Disposable {
    if (this.gateways.has(gateway.id)) {
      throw new Error(`OpenShell gateway with id '${gateway.id}' is already registered`);
    }

    this.gateways.set(gateway.id, gateway);
    this.gatewayStatuses.set(gateway.id, gateway.status());
    this.apiSender.send('openshell-registry:gateway-update');
    this._onDidRegisterGateway.fire(gateway);

    return Disposable.create(() => {
      this.gateways.delete(gateway.id);
      this.gatewayStatuses.delete(gateway.id);
      this.apiSender.send('openshell-registry:gateway-update');
      this._onDidUnregisterGateway.fire(gateway);
    });
  }

  /** Fires onWillStartGateway and waits for every promise given to waitUntil. */
  async fireWillStartGateway(id: string, token: CancellationToken): Promise<void> {
    const promises: Promise<unknown>[] = [];
    let delivered = false;
    this._onWillStartGateway.fire({
      id,
      token,
      waitUntil: promise => {
        if (delivered) {
          throw new Error('waitUntil can only be called synchronously');
        }
        promises.push(promise);
      },
    });
    delivered = true;
    await Promise.all(promises);
  }

  fireDidStopGateway(id: string): void {
    this._onDidStopGateway.fire({ id });
  }

  registerCLI(cli: OpenShellCLI): Disposable {
    this.clis.push(cli);
    this.apiSender.send('openshell-registry:cli-update');
    this._onDidRegisterCLI.fire(cli);

    return Disposable.create(() => {
      const index = this.clis.indexOf(cli);
      if (index >= 0) {
        this.clis.splice(index, 1);
      }
      this.apiSender.send('openshell-registry:cli-update');
      this._onDidUnregisterCLI.fire(cli);
    });
  }

  registerProfile(profileOrYaml: string | ProviderProfile): Disposable {
    const profile = typeof profileOrYaml === 'string' ? this.parseYamlProfile(profileOrYaml) : profileOrYaml;

    if (this.profiles.has(profile.id)) {
      throw new Error(`OpenShell profile with id '${profile.id}' is already registered`);
    }

    this.profiles.set(profile.id, profile);
    this.apiSender.send('openshell-registry:profile-update');
    this._onDidRegisterProfile.fire(profile);

    return Disposable.create(() => {
      this.profiles.delete(profile.id);
      this.apiSender.send('openshell-registry:profile-update');
      this._onDidUnregisterProfile.fire(profile);
    });
  }

  private parseYamlProfile(yamlContent: string): ProviderProfile {
    const raw = parseYaml(yamlContent);
    const parsed = this.OpenshellProviderProfileSchema.parse(raw);
    return create(ProviderProfileSchema, this.properties.renameKeys(parsed));
  }

  getGateways(): readonly OpenShellGateway[] {
    return Array.from(this.gateways.values());
  }

  getCLIs(): readonly OpenShellCLI[] {
    return Array.from(this.clis);
  }

  getProfiles(): readonly ProviderProfile[] {
    return Array.from(this.profiles.values());
  }

  startGatewayStatusPolling(): void {
    this.intervalId = setInterval(() => {
      for (const gateway of this.gateways.values()) {
        const status = gateway.status();
        if (status !== this.gatewayStatuses.get(gateway.id)) {
          this.gatewayStatuses.set(gateway.id, status);
          this.apiSender.send('openshell-registry:gateway-update');
          this._onDidUpdateGateway.fire(gateway);
        }
      }
    }, 5000);
  }

  @preDestroy()
  dispose(): void {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = undefined;
    }
  }
}
