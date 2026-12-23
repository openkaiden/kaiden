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

import type { ContainerInfo } from 'dockerode';

export enum SemanticRouterLabel {
  NAME = 'ai.openkaiden.vllm-semantic-router.name',
  ROLE = 'ai.openkaiden.vllm-semantic-router.role',
}

// image of the router container
export enum SemanticRouterImage {
  ROUTER = 'ghcr.io/vllm-project/semantic-router/vllm-sr:v0.5.0',
}

// port the router serves its listener on inside the container
export enum SemanticRouterPort {
  ROUTER_LISTEN = 8899,
}

export enum SemanticRouterRole {
  ROUTER = 'router',
}

// only the name label is guaranteed: it is the label checked by ContainerFinder
export type SemanticRouterContainerInfo = ContainerInfo & {
  Labels: {
    [SemanticRouterLabel.NAME]: string;
  } & Record<string, string>;
};
