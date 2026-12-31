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

import '@testing-library/jest-dom/vitest';

import { fireEvent, render, screen } from '@testing-library/svelte';
import { beforeEach, expect, test, vi } from 'vitest';

import { projectInfos } from '/@/kaiden/stores/projects';
import type { ProjectInfo } from '/@api/project-info';

import AgentSandboxCreateStepWorkspace from './AgentSandboxCreateStepWorkspace.svelte';

const api: ProjectInfo = { name: 'api', displayName: 'My API', path: '/code/api' };

const defaultProps = {
  sourcePath: '',
  sessionName: '',
  description: '',
  nameManuallyEdited: false,
  descriptionOpen: false,
  projectOpen: false,
  onProjectChange: vi.fn(),
};

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.resetAllMocks();
  projectInfos.set([{ name: 'web', displayName: 'Web', path: '/code/web' }, api]);
});

test('Expect step heading is displayed', () => {
  render(AgentSandboxCreateStepWorkspace, defaultProps);

  expect(screen.getByText('Sandbox')).toBeInTheDocument();
});

test('Expect step description is displayed', () => {
  render(AgentSandboxCreateStepWorkspace, defaultProps);

  expect(screen.getByText(/Choose the project to work on/)).toBeInTheDocument();
});

test('Expect sandbox name input is rendered', () => {
  render(AgentSandboxCreateStepWorkspace, defaultProps);

  expect(screen.getByPlaceholderText('e.g., front-refactor')).toBeInTheDocument();
});

test('Expect description section is collapsed by default', () => {
  render(AgentSandboxCreateStepWorkspace, defaultProps);

  expect(
    screen.queryByPlaceholderText(
      'e.g. Debug the login timeout — reproduce issue #42 and propose a fix (optional, max 500 chars)',
    ),
  ).not.toBeInTheDocument();
});

test('Expect description section expands when toggle is clicked', async () => {
  render(AgentSandboxCreateStepWorkspace, defaultProps);

  await fireEvent.click(screen.getByRole('button', { name: /Description/ }));

  expect(
    screen.getByPlaceholderText(
      'e.g. Debug the login timeout — reproduce issue #42 and propose a fix (optional, max 500 chars)',
    ),
  ).toBeInTheDocument();
});

test('Expect description textarea is shown when descriptionOpen is true', () => {
  render(AgentSandboxCreateStepWorkspace, { ...defaultProps, descriptionOpen: true });

  expect(
    screen.getByPlaceholderText(
      'e.g. Debug the login timeout — reproduce issue #42 and propose a fix (optional, max 500 chars)',
    ),
  ).toBeInTheDocument();
});

test('Expect description field has maxlength and shows character counter', async () => {
  render(AgentSandboxCreateStepWorkspace, { ...defaultProps, descriptionOpen: true, description: 'Hello world' });

  const textarea = screen.getByRole('textbox', { name: 'Description' });
  expect(textarea).toHaveAttribute('maxlength', '500');
  expect(textarea).toHaveValue('Hello world');
  expect(screen.getByText('11/500')).toBeInTheDocument();
});

test('Expect description hides character counter when empty', () => {
  render(AgentSandboxCreateStepWorkspace, { ...defaultProps, descriptionOpen: true, description: '' });

  expect(screen.queryByText(/\/500/)).not.toBeInTheDocument();
});

test('lists the projects in the order of the sidebar, after No project', async () => {
  render(AgentSandboxCreateStepWorkspace, defaultProps);

  const picker = screen.getByRole('button', { name: 'Project' });
  expect(picker).toHaveTextContent('No project');
  await fireEvent.click(picker);

  const options = screen.getAllByRole('button', { name: /^(No project|Folder of the template|Web|My API)$/ });
  expect(options.map(option => option.textContent?.trim())).toEqual(['No project', 'Web', 'My API']);
});

test('reports the selected project, then no project', async () => {
  const { rerender } = render(AgentSandboxCreateStepWorkspace, defaultProps);
  await fireEvent.click(screen.getByRole('button', { name: 'Project' }));
  await fireEvent.click(screen.getByRole('button', { name: 'My API' }));
  expect(defaultProps.onProjectChange).toHaveBeenLastCalledWith(api);

  await rerender({ projectName: api.name, sourcePath: api.path });
  expect(screen.getByText('/code/api')).toBeInTheDocument();
  await fireEvent.click(screen.getByRole('button', { name: 'Project' }));
  await fireEvent.click(screen.getByRole('button', { name: 'No project' }));
  expect(defaultProps.onProjectChange).toHaveBeenLastCalledWith(undefined);
});

test('shows the folder of a template that is not a project', async () => {
  render(AgentSandboxCreateStepWorkspace, { ...defaultProps, sourcePath: '/code/other' });

  const picker = screen.getByRole('button', { name: 'Project' });
  expect(picker).toHaveTextContent('Folder of the template');
  expect(screen.getByText('/code/other')).toBeInTheDocument();

  await fireEvent.click(picker);
  await fireEvent.click(screen.getByRole('button', { name: 'Folder of the template' }));
  expect(defaultProps.onProjectChange).not.toHaveBeenCalled();
});

test('Expect sandbox name input renders initial value', () => {
  render(AgentSandboxCreateStepWorkspace, { ...defaultProps, sessionName: 'my-sandbox' });

  expect((screen.getByPlaceholderText('e.g., front-refactor') as HTMLInputElement).value).toBe('my-sandbox');
});

test('shows validation error when sandbox name exceeds hostname limit', () => {
  render(AgentSandboxCreateStepWorkspace, {
    ...defaultProps,
    sessionName: 'a'.repeat(20),
  });

  expect(screen.getByText(/must not exceed 19 characters/)).toBeInTheDocument();
  expect(screen.getByPlaceholderText('e.g., front-refactor')).toHaveAttribute('aria-invalid', 'true');
});

test('shows validation error when basename-derived name exceeds hostname limit', () => {
  render(AgentSandboxCreateStepWorkspace, {
    ...defaultProps,
    sourcePath: `/home/user/${'a'.repeat(20)}`,
    sessionName: '',
  });

  expect(screen.getByText(/must not exceed 19 characters/)).toBeInTheDocument();
});

test('accepts sandbox name at exactly the hostname limit', () => {
  render(AgentSandboxCreateStepWorkspace, {
    ...defaultProps,
    sessionName: 'a'.repeat(19),
  });

  expect(screen.queryByText(/must not exceed 19 characters/)).not.toBeInTheDocument();
  expect(screen.getByPlaceholderText('e.g., front-refactor')).toHaveAttribute('aria-invalid', 'false');
});

test('shows validation error when sandbox name contains uppercase letters', () => {
  render(AgentSandboxCreateStepWorkspace, {
    ...defaultProps,
    sessionName: 'MyWorkspace',
  });

  expect(screen.getByText(/must contain only lowercase letters/)).toBeInTheDocument();
  expect(screen.getByPlaceholderText('e.g., front-refactor')).toHaveAttribute('aria-invalid', 'true');
});

test('shows validation error when sandbox name contains spaces', () => {
  render(AgentSandboxCreateStepWorkspace, {
    ...defaultProps,
    sessionName: 'my sandbox',
  });

  expect(screen.getByText(/must contain only lowercase letters/)).toBeInTheDocument();
});

test('shows validation error when sandbox name has leading hyphen', () => {
  render(AgentSandboxCreateStepWorkspace, {
    ...defaultProps,
    sessionName: '-sandbox',
  });

  expect(screen.getByText(/must not start or end with a hyphen/)).toBeInTheDocument();
});

test('shows validation error when sandbox name has trailing hyphen', () => {
  render(AgentSandboxCreateStepWorkspace, {
    ...defaultProps,
    sessionName: 'sandbox-',
  });

  expect(screen.getByText(/must not start or end with a hyphen/)).toBeInTheDocument();
});

test('shows validation error when sandbox name has consecutive hyphens', () => {
  render(AgentSandboxCreateStepWorkspace, {
    ...defaultProps,
    sessionName: 'my--sandbox',
  });

  expect(screen.getByText(/must not contain consecutive hyphens/)).toBeInTheDocument();
});

test('shows config-exists notification when configExists is true', () => {
  render(AgentSandboxCreateStepWorkspace, {
    ...defaultProps,
    configExists: true,
    onStartAsIs: vi.fn(),
  });

  expect(screen.getByText(/existing sandbox configuration was found/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Start sandbox as-is' })).toBeInTheDocument();
});

test('hides config-exists notification when configExists is false', () => {
  render(AgentSandboxCreateStepWorkspace, defaultProps);

  expect(screen.queryByText(/existing sandbox configuration was found/)).not.toBeInTheDocument();
});

test('calls onStartAsIs when Start sandbox as-is button is clicked', async () => {
  const onStartAsIs = vi.fn();
  render(AgentSandboxCreateStepWorkspace, {
    ...defaultProps,
    configExists: true,
    onStartAsIs,
  });

  await fireEvent.click(screen.getByRole('button', { name: 'Start sandbox as-is' }));

  expect(onStartAsIs).toHaveBeenCalledOnce();
});

test('shows merge/replace radio buttons when configExists is true', () => {
  render(AgentSandboxCreateStepWorkspace, {
    ...defaultProps,
    configExists: true,
    configAction: 'merge',
  });

  expect(screen.getByLabelText('Merge with existing')).toBeInTheDocument();
  expect(screen.getByLabelText('Replace existing')).toBeInTheDocument();
});

test('selects replace radio when clicked', async () => {
  render(AgentSandboxCreateStepWorkspace, {
    ...defaultProps,
    configExists: true,
    configAction: 'merge',
  });

  await fireEvent.click(screen.getByLabelText('Replace existing'));

  expect(screen.getByLabelText('Replace existing')).toBeChecked();
});

test('shows name error when errors.name is set', () => {
  render(AgentSandboxCreateStepWorkspace, {
    ...defaultProps,
    errors: { name: 'A sandbox with this name already exists. Please choose a different name.' },
  });

  expect(screen.getByText(/sandbox with this name already exists/)).toBeInTheDocument();
});

test('hides name error when errors is empty', () => {
  render(AgentSandboxCreateStepWorkspace, { ...defaultProps, errors: {} });

  expect(screen.queryByText(/sandbox with this name already exists/)).not.toBeInTheDocument();
});
