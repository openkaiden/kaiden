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
import { CODING_AGENT, OPENAI_SMOKE_MODEL, TERMINAL_READY_PATTERNS, TIMEOUTS } from '/@/model/core/types';

import { registerSandboxLifecycleTests } from './helpers/sandbox-lifecycle-helper';

test.describe
  .serial('OpenCode agent sandbox with OpenAI model', { tag: '@sandbox-provider' }, () => {
    registerSandboxLifecycleTests(test, expect, {
      testIdPrefix: 'SBX-OPENAI',
      sandboxName: 'opencode-openai',
      agent: CODING_AGENT.OPENCODE,
      requiredResource: 'openai',
      selectModel: async createPage => createPage.searchAndSelectModel(OPENAI_SMOKE_MODEL),
      terminalReadyPatterns: TERMINAL_READY_PATTERNS.OPENCODE,
      promptTimeout: TIMEOUTS.MODEL_RESPONSE,
      promptTest: {
        prompt: 'what is 123+456? reply with just the number',
        expectedResponse: /579|insufficient|balance|credit|quota exceeded/i,
      },
    });
  });

test.describe
  .serial('OpenCode agent sandbox without a project folder', { tag: '@sandbox-provider' }, () => {
    registerSandboxLifecycleTests(test, expect, {
      testIdPrefix: 'SBX-OPENAI-NOFOLDER',
      sandboxName: 'opencode-nofolder',
      agent: CODING_AGENT.OPENCODE,
      requiredResource: 'openai',
      noProjectFolder: true,
      selectModel: async createPage => createPage.searchAndSelectModel(OPENAI_SMOKE_MODEL),
      terminalReadyPatterns: TERMINAL_READY_PATTERNS.OPENCODE,
      promptTimeout: TIMEOUTS.MODEL_RESPONSE,
      promptTest: {
        prompt: 'what is 123+456? reply with just the number',
        expectedResponse: /579|insufficient|balance|credit|quota exceeded/i,
      },
    });
  });

test.describe
  .serial('OpenCode agent sandbox with Gemini model', { tag: '@sandbox-provider' }, () => {
    test.skip(true, 'Gemini is not part of the 0.4.0 release');

    registerSandboxLifecycleTests(test, expect, {
      testIdPrefix: 'SBX-GEMINI',
      sandboxName: 'opencode-gemini',
      agent: CODING_AGENT.OPENCODE,
      requiredResource: 'gemini',
      selectModel: async createPage => createPage.searchAndSelectDefault('gemini', 'Gemini'),
      terminalReadyPatterns: TERMINAL_READY_PATTERNS.OPENCODE,
      promptTest: {
        prompt: 'what is 123+456? reply with just the number',
        expectedResponse: /579|insufficient|balance|credit/i,
      },
    });
  });

test.describe
  .serial('OpenCode agent sandbox with Anthropic model', { tag: '@sandbox-provider' }, () => {
    registerSandboxLifecycleTests(test, expect, {
      testIdPrefix: 'SBX-ANTHROPIC',
      sandboxName: 'opencode-anthropic',
      agent: CODING_AGENT.OPENCODE,
      requiredResource: 'claude',
      selectModel: async createPage => createPage.searchAndSelectDefault('claude', 'Claude'),
      terminalReadyPatterns: TERMINAL_READY_PATTERNS.OPENCODE,
      promptTest: {
        prompt: 'what is 2+2? reply with just the number',
        expectedResponse: /4|insufficient|balance|credit/i,
      },
    });
  });

test.describe
  .serial('OpenCode agent sandbox with Mistral model', { tag: '@sandbox-provider' }, () => {
    registerSandboxLifecycleTests(test, expect, {
      testIdPrefix: 'SBX-MISTRAL',
      sandboxName: 'opencode-mistral',
      agent: CODING_AGENT.OPENCODE,
      requiredResource: 'mistral',
      selectModel: async createPage => createPage.searchAndSelectDefault('mistral', 'Mistral'),
      terminalReadyPatterns: TERMINAL_READY_PATTERNS.OPENCODE,
      promptTest: {
        prompt: 'what is 123+456? reply with just the number',
        expectedResponse: /579|insufficient|balance|credit/i,
      },
    });
  });

test.describe
  .serial('OpenCode agent sandbox with Ollama model', { tag: '@sandbox-provider' }, () => {
    registerSandboxLifecycleTests(test, expect, {
      testIdPrefix: 'SBX-OLLAMA',
      sandboxName: 'opencode-ollama',
      agent: CODING_AGENT.OPENCODE,
      requiredResource: 'ollama',
      selectModel: async createPage => createPage.searchAndSelectByRuntime('ollama', 'Ollama'),
      terminalReadyPatterns: TERMINAL_READY_PATTERNS.OPENCODE,
      promptTimeout: 120_000,
      promptTest: {
        prompt: 'what is 123+456? reply with just the number',
        expectedResponse: /579/,
      },
    });
  });

test.describe
  .serial('OpenCode agent sandbox with RamaLama model', { tag: '@sandbox-provider' }, () => {
    registerSandboxLifecycleTests(test, expect, {
      testIdPrefix: 'SBX-RAMALAMA',
      sandboxName: 'opencode-ramalama',
      agent: CODING_AGENT.OPENCODE,
      requiredResource: 'ramalama',
      selectModel: async createPage => createPage.searchAndSelectByRuntime('ramalama', 'RamaLama'),
      terminalReadyPatterns: TERMINAL_READY_PATTERNS.OPENCODE,
      promptTimeout: 120_000,
      promptTest: {
        prompt: 'what is 123+456? reply with just the number',
        expectedResponse: /579/,
      },
    });
  });
