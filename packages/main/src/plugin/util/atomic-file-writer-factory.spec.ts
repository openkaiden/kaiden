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

import { rename, writeFile } from 'node:fs/promises';

import { beforeEach, expect, test, vi } from 'vitest';

import { AtomicFileWriterFactory } from './atomic-file-writer-factory.js';

vi.mock(import('node:fs/promises'));

beforeEach(() => {
  vi.resetAllMocks();
});

test('creates a writer for the given file and content', async () => {
  const writer = new AtomicFileWriterFactory().create('/data/file.json', () => 'content');

  writer.schedule();
  await writer.flush();

  expect(writeFile).toHaveBeenCalledWith(expect.any(String), 'content', 'utf-8');
  expect(rename).toHaveBeenCalledWith(expect.any(String), '/data/file.json');
});
