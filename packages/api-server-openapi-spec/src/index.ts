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

import { Ajv, type ValidateFunction } from 'ajv';

import spec from './openapi.json' with { type: 'json' };

export type { components, operations, paths } from '../src-gen/openapi-schema.js';
export type { ValidateFunction };
export { spec };

const ajv = new Ajv({ strict: false });
// spec schemas reference each other as '#/components/schemas/X': register each one under that id
for (const [name, schema] of Object.entries(spec.components.schemas)) {
  ajv.addSchema(schema, `#/components/schemas/${name}`);
}

/** Compiles a JSON schema taken from the spec; its $ref to components/schemas resolve. T is the type the schema describes. */
export function createValidator<T = unknown>(schema: object): ValidateFunction<T> {
  return ajv.compile<T>(schema);
}
