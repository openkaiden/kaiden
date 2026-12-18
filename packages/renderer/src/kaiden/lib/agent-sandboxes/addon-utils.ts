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

import type { Addon } from '@openkaiden/api';

import { matchesAllTokens } from '/@/stores/search-util';

export class AddonUtils {
  // agents are picked from the agent cards, not from the addons catalog
  private static readonly AGENT_ADDON_CATEGORY = 'agents';

  /** Addons the user can pick: everything but the agents. */
  getCatalogAddons(addons: readonly Addon[]): Addon[] {
    return addons.filter(addon => addon.category !== AddonUtils.AGENT_ADDON_CATEGORY);
  }

  /** Sorted unique categories of the given addons. */
  getAddonCategories(addons: readonly Addon[]): string[] {
    return [...new Set(addons.flatMap(addon => (addon.category ? [addon.category] : [])))].toSorted((a, b) =>
      a.localeCompare(b),
    );
  }

  /** Addons of the given category (all when undefined) matching every keyword of the search term. */
  filterAddons(addons: readonly Addon[], searchTerm: string, category: string | undefined): Addon[] {
    return addons.filter(
      addon =>
        (category === undefined || addon.category === category) &&
        matchesAllTokens(`${addon.displayName} ${addon.description ?? ''} ${addon.category ?? ''}`, searchTerm),
    );
  }

  /** OCI images of the selected addons, in registry order. Unknown or no longer selectable ids are ignored. */
  getSelectedAddonImages(addons: readonly Addon[], selectedAddonIds: readonly string[]): string[] {
    return this.getCatalogAddons(addons)
      .filter(addon => selectedAddonIds.includes(addon.id))
      .map(addon => addon.ociImage);
  }

  /** The agent's unique addon images, each with its catalog addon when the catalog has one. */
  getAgentAddons(
    addons: readonly Addon[],
    agentAddonImages: readonly string[] | undefined,
  ): { ociImage: string; addon?: Addon }[] {
    return [...new Set(agentAddonImages)].map(ociImage => ({
      ociImage,
      addon: addons.find(addon => addon.ociImage === ociImage),
    }));
  }

  /** Selected ids with the given id added, or removed when already selected. */
  toggleAddon(selectedAddonIds: readonly string[], id: string): string[] {
    return selectedAddonIds.includes(id)
      ? selectedAddonIds.filter(selectedId => selectedId !== id)
      : [...selectedAddonIds, id];
  }
}
