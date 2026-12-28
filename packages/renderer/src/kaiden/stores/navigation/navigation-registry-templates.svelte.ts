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

import { faFolderOpen } from '@fortawesome/free-solid-svg-icons/faFolderOpen';

import { sandboxTemplateInfos } from '/@/kaiden/stores/sandbox-templates';
import type { NavigationRegistryEntry } from '/@/stores/navigation/navigation-registry';

let count = $state(0);

export function createNavigationTemplatesEntry(): NavigationRegistryEntry {
  sandboxTemplateInfos.subscribe(templates => {
    count = templates.length;
  });

  const registry: NavigationRegistryEntry = {
    name: 'Templates',
    icon: { faIcon: { definition: faFolderOpen, size: 'lg' } },
    link: '/templates',
    tooltip: 'Templates',
    type: 'entry',
    get counter() {
      return count;
    },
  };
  return registry;
}
