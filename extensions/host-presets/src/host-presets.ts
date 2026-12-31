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

import type { HostPreset } from '@openkaiden/api';

// Exact hostnames only: a wildcard opens a DNS exfiltration channel, so it is avoided on purpose.
export const hostPresets: HostPreset[] = [
  {
    id: 'github',
    name: 'GitHub',
    description: 'Clone repositories and download sources and releases from GitHub',
    hosts: [
      { hostname: 'github.com' },
      { hostname: 'api.github.com' },
      { hostname: 'codeload.github.com' },
      { hostname: 'raw.githubusercontent.com' },
      { hostname: 'objects.githubusercontent.com' },
      { hostname: 'release-assets.githubusercontent.com' },
    ],
  },
  {
    id: 'python',
    name: 'Python',
    description: 'Install Python packages from PyPI',
    hosts: [{ hostname: 'pypi.org' }, { hostname: 'files.pythonhosted.org' }],
  },
  {
    id: 'javascript',
    name: 'JavaScript / TypeScript',
    description: 'Install packages from the npm and Yarn registries and download Node.js',
    hosts: [{ hostname: 'registry.npmjs.org' }, { hostname: 'registry.yarnpkg.com' }, { hostname: 'nodejs.org' }],
  },
  {
    id: 'java',
    name: 'Java',
    description: 'Download dependencies from Maven Central and Gradle',
    hosts: [
      { hostname: 'repo.maven.apache.org' },
      { hostname: 'repo1.maven.org' },
      { hostname: 'plugins.gradle.org' },
      { hostname: 'services.gradle.org' },
      { hostname: 'downloads.gradle.org' },
    ],
  },
  {
    id: 'rust',
    name: 'Rust',
    description: 'Download crates from crates.io and Rust toolchains',
    hosts: [
      { hostname: 'crates.io' },
      { hostname: 'index.crates.io' },
      { hostname: 'static.crates.io' },
      { hostname: 'static.rust-lang.org' },
    ],
  },
  {
    id: 'go',
    name: 'Go',
    description: 'Download Go modules and toolchains',
    hosts: [
      { hostname: 'proxy.golang.org' },
      { hostname: 'sum.golang.org' },
      { hostname: 'go.dev' },
      { hostname: 'dl.google.com' },
    ],
  },
];
