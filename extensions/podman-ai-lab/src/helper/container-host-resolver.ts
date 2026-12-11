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

import { networkInterfaces } from 'node:os';

import { env } from '@openkaiden/api';
import { injectable } from 'inversify';

/**
 * Resolves the host name that agent containers use to reach the AI Lab daemon.
 */
@injectable()
export class ContainerHostResolver {
  // WSL2: host.containers.internal doesn't reach Windows loopback.
  // Use the first non-internal IPv4 address: WSL2 NAT has no IPv6 route, and model IDs are split on '::'.
  // The AI Lab API server listens on 0.0.0.0 (LISTENING_ADDRESS in its apiServer.ts), so it is
  // reachable on this address without extra setup.
  getReachableHost(): string {
    if (env.isWindows) {
      for (const entries of Object.values(networkInterfaces())) {
        for (const entry of entries ?? []) {
          if (entry.family === 'IPv4' && !entry.internal) {
            return entry.address;
          }
        }
      }
    }
    return 'localhost';
  }
}
