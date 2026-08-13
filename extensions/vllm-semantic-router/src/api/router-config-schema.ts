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

import { z } from 'zod';

// the semantic router configuration passed by Kaiden to the factory, as YAML: the configuration of the router created
// in Kaiden, with each model reference resolved to the model id, the endpoint of its connection and its API token

const ListenerSchema = z.object({
  address: z.string(),
  // 0 or less: a free port is picked
  port: z.number().int(),
  // in seconds
  timeout: z.number().int().optional(),
});

const KeywordGroupSchema = z.object({
  name: z.string(),
  operator: z.enum(['OR', 'AND']),
  keywords: z.array(z.string()),
  caseSensitive: z.boolean(),
});

const RuleConditionSchema = z.object({
  type: z.string(),
  name: z.string(),
});

const ModelRefSchema = z.object({
  modelId: z.string(),
  url: z.string(),
  apiToken: z.string().optional(),
  useReasoning: z.boolean(),
});

const DecisionRuleSchema = z.object({
  operator: z.enum(['AND', 'OR']),
  conditions: z.array(RuleConditionSchema),
  modelRefs: z.array(ModelRefSchema),
});

const DecisionSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  priority: z.number().int(),
  rules: z.array(DecisionRuleSchema),
});

export const RouterConfigSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  listeners: z.array(ListenerSchema),
  routing: z.object({
    keywords: z.array(KeywordGroupSchema),
    decisions: z.array(DecisionSchema),
    defaultModelRef: ModelRefSchema.optional(),
  }),
});

export type RouterConfig = z.infer<typeof RouterConfigSchema>;
export type ModelRef = z.infer<typeof ModelRefSchema>;
