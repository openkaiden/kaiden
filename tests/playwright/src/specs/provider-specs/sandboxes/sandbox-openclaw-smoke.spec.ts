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

import { expect, test } from '/@/fixtures/provider-fixtures';
import { CODING_AGENT, OPENAI_SMOKE_MODEL, TERMINAL_READY_PATTERNS } from '/@/model/core/types';

import { registerSandboxLifecycleTests } from './helpers/sandbox-lifecycle-helper';

test.skip(true, 'OpenClaw is not part of the 0.4.0 release');

test.describe
  .serial('OpenClaw agent sandbox with Ollama model', { tag: '@sandbox-provider' }, () => {
    registerSandboxLifecycleTests(test, expect, {
      testIdPrefix: 'SBX-OLLAMA',
      sandboxName: 'openclaw-ollama',
      agent: CODING_AGENT.OPENCLAW,
      requiredResource: 'ollama',
      selectModel: async createPage => createPage.searchAndSelectByRuntime('ollama', 'Ollama'),
      terminalReadyPatterns: TERMINAL_READY_PATTERNS.OPENCLAW,
      prePrompts: [{ command: 'talk to agent', expectedResponse: /agent/i }],
      promptTimeout: 120_000,
      promptTest: {
        prompt: 'what is 123+456? reply with just the number',
        expectedResponse: /579/,
      },
    });
  });

test.describe
  .serial('OpenClaw agent sandbox with OpenAI model', { tag: '@sandbox-provider' }, () => {
    registerSandboxLifecycleTests(test, expect, {
      testIdPrefix: 'SBX-OPENAI',
      sandboxName: 'openclaw-openai',
      agent: CODING_AGENT.OPENCLAW,
      requiredResource: 'openai',
      selectModel: async createPage => createPage.searchAndSelectModel(OPENAI_SMOKE_MODEL),
      terminalReadyPatterns: TERMINAL_READY_PATTERNS.OPENCLAW,
      prePrompts: [{ command: 'talk to agent', expectedResponse: /agent/i }],
      promptTest: {
        prompt: 'what is 123+456? reply with just the number',
        expectedResponse: /579|insufficient|balance|credit|quota exceeded/i,
      },
    });
  });

test.describe
  .serial('OpenClaw agent sandbox without a project folder', { tag: '@sandbox-provider' }, () => {
    registerSandboxLifecycleTests(test, expect, {
      testIdPrefix: 'SBX-OPENAI-NOFOLDER',
      sandboxName: 'openclaw-nofolder',
      agent: CODING_AGENT.OPENCLAW,
      requiredResource: 'openai',
      noProjectFolder: true,
      selectModel: async createPage => createPage.searchAndSelectModel(OPENAI_SMOKE_MODEL),
      terminalReadyPatterns: TERMINAL_READY_PATTERNS.OPENCLAW,
      prePrompts: [{ command: 'talk to agent', expectedResponse: /agent/i }],
      promptTest: {
        prompt: 'what is 123+456? reply with just the number',
        expectedResponse: /579|insufficient|balance|credit|quota exceeded/i,
      },
    });
  });

test.describe
  .serial('OpenClaw agent sandbox with Anthropic model', { tag: '@sandbox-provider' }, () => {
    registerSandboxLifecycleTests(test, expect, {
      testIdPrefix: 'SBX-ANTHROPIC',
      sandboxName: 'openclaw-anthropic',
      agent: CODING_AGENT.OPENCLAW,
      requiredResource: 'claude',
      selectModel: async createPage => createPage.searchAndSelectDefault('claude', 'Claude'),
      terminalReadyPatterns: TERMINAL_READY_PATTERNS.OPENCLAW,
      prePrompts: [{ command: 'talk to agent', expectedResponse: /agent/i }],
      promptTest: {
        prompt: 'what is 2+2? reply with just the number',
        expectedResponse: /4|insufficient|balance|credit/i,
      },
    });
  });

test.describe
  .serial('OpenClaw agent sandbox with Gemini model', { tag: '@sandbox-provider' }, () => {
    registerSandboxLifecycleTests(test, expect, {
      testIdPrefix: 'SBX-GEMINI',
      sandboxName: 'openclaw-gemini',
      agent: CODING_AGENT.OPENCLAW,
      requiredResource: 'gemini',
      selectModel: async createPage => createPage.searchAndSelectDefault('gemini', 'Gemini'),
      terminalReadyPatterns: TERMINAL_READY_PATTERNS.OPENCLAW,
      prePrompts: [{ command: 'talk to agent', expectedResponse: /agent/i }],
      promptTest: {
        prompt: 'what is 123+456? reply with just the number',
        expectedResponse: /579|insufficient|balance|credit/i,
      },
    });
  });

test.describe
  .serial('OpenClaw agent sandbox with Mistral model', { tag: '@sandbox-provider' }, () => {
    registerSandboxLifecycleTests(test, expect, {
      testIdPrefix: 'SBX-MISTRAL',
      sandboxName: 'openclaw-mistral',
      agent: CODING_AGENT.OPENCLAW,
      requiredResource: 'mistral',
      selectModel: async createPage => createPage.searchAndSelectDefault('mistral', 'Mistral'),
      terminalReadyPatterns: TERMINAL_READY_PATTERNS.OPENCLAW,
      prePrompts: [{ command: 'talk to agent', expectedResponse: /agent/i }],
      promptTest: {
        prompt: 'what is 123+456? reply with just the number',
        expectedResponse: /579|insufficient|balance|credit/i,
      },
    });
  });
