#!/usr/bin/env bash
#
# Copyright (C) 2026 Red Hat, Inc.
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
# http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
#
# SPDX-License-Identifier: Apache-2.0

set -euo pipefail

: "${KAIDEN_REPOSITORY:?Testing Farm did not provide KAIDEN_REPOSITORY}"
: "${KAIDEN_REF:?Testing Farm did not provide KAIDEN_REF}"
: "${KAIDEN_TEST_USER:?the tmt plan did not provide KAIDEN_TEST_USER}"

# Mirrors the Windows workflow's npm_target input, limited to specs
# with scenarios that run here; unset (scheduled runs, local tmt) means the full
# suite. Fail fast on anything else.
KAIDEN_NPM_TARGET="${KAIDEN_NPM_TARGET:-test:e2e:sandboxes}"
case "$KAIDEN_NPM_TARGET" in
  test:e2e:sandboxes) run_target="test:e2e:sandboxes:run" ;;
  test:e2e:sandboxes:opencode | test:e2e:sandboxes:goose | test:e2e:sandboxes:filesystem-network)
    run_target="$KAIDEN_NPM_TARGET"
    ;;
  *)
    echo "Unsupported KAIDEN_NPM_TARGET '${KAIDEN_NPM_TARGET}'" >&2
    exit 1
    ;;
esac

# Testing Farm runs tests as root. Do the system-level setup (Node) here, then
# re-run as the unprivileged user the plan's prepare step created so Podman is
# rootless (OpenShell requires it) and that user needs no sudo. runuser keeps
# the environment (provider keys, tmt variables) apart from HOME/USER.
if [ "$(id -u)" -eq 0 ]; then
  # This plan pins arch: x86_64; fail clearly if it ever lands on another guest
  # rather than failing later on the hardcoded linux-x64 Node tarball.
  arch="$(uname -m)"
  if [ "$arch" != "x86_64" ]; then
    echo "sandbox-provider plan supports x86_64 only (got ${arch})" >&2
    exit 1
  fi

  # Install the Node version pinned in .nvmrc at the tested SHA into /usr/local,
  # verifying the tarball against the official checksum before extracting it.
  node_dir="$(mktemp -d)"
  curl --fail --silent --show-error --location -o "$node_dir/.nvmrc" \
    "https://raw.githubusercontent.com/${KAIDEN_REPOSITORY}/${KAIDEN_REF}/.nvmrc"
  node_version="$(tr -d '[:space:]' < "$node_dir/.nvmrc")"
  node_tarball="node-v${node_version}-linux-x64.tar.xz"
  node_base="https://nodejs.org/dist/v${node_version}"
  curl --fail --silent --show-error --location -o "$node_dir/${node_tarball}" "${node_base}/${node_tarball}"
  curl --fail --silent --show-error --location -o "$node_dir/SHASUMS256.txt" "${node_base}/SHASUMS256.txt"
  (cd "$node_dir" && grep " ${node_tarball}\$" SHASUMS256.txt | sha256sum -c -)
  tar -xJ --strip-components=1 -C /usr/local -f "$node_dir/${node_tarball}"
  rm -rf "$node_dir"
  # corepack reads the pinned pnpm version from package.json's packageManager
  # field, so there is nothing to hardcode here.
  corepack enable
  node --version

  # The workflow's ollama leg sets KAIDEN_OLLAMA_MODEL; the server runs as the
  # test user below. Fedora's ollama package hard-depends on ~5 GiB of ROCm
  # libraries (minutes to install), so install the pinned upstream release,
  # verified against its checksum, without its GPU backends: this guest is
  # CPU only.
  if [[ -n "${KAIDEN_OLLAMA_MODEL:-}" ]]; then
    # To bump: change the version; the checksum comes from that release's
    # sha256sum.txt. Renovate/dependabot don't see this pin.
    ollama_version=0.40.11
    ollama_dir="$(mktemp -d)"
    ollama_base="https://github.com/ollama/ollama/releases/download/v${ollama_version}"
    curl --fail --silent --show-error --location -o "$ollama_dir/ollama-linux-amd64.tar.zst" \
      "${ollama_base}/ollama-linux-amd64.tar.zst"
    curl --fail --silent --show-error --location -o "$ollama_dir/sha256sum.txt" "${ollama_base}/sha256sum.txt"
    (cd "$ollama_dir" && grep ' \./ollama-linux-amd64\.tar\.zst$' sha256sum.txt | sha256sum -c -)
    tar --zstd -x -C /usr/local --exclude='lib/ollama/cuda_*' --exclude='lib/ollama/vulkan' \
      -f "$ollama_dir/ollama-linux-amd64.tar.zst"
    rm -rf "$ollama_dir"
  fi

  # The workflow's ramalama leg sets KAIDEN_RAMALAMA_MODEL; the server runs as
  # the test user below. Pinned release, in a venv to keep pip off the system
  # Python. Renovate/dependabot don't see this pin.
  if [[ -n "${KAIDEN_RAMALAMA_MODEL:-}" ]]; then
    python3 -m venv /opt/ramalama
    /opt/ramalama/bin/pip install --quiet 'ramalama==0.26.0'
    ln -sf /opt/ramalama/bin/ramalama /usr/local/bin/ramalama
  fi

  uid="$(id -u "$KAIDEN_TEST_USER")"
  mkdir -p "$TMT_TEST_DATA"
  chown -R "$KAIDEN_TEST_USER" "$TMT_TEST_DATA"
  # Copy the script where the user can read it; cleanup deletes the copy.
  KAIDEN_SCRIPT_COPY="$(mktemp /tmp/sandbox-provider.XXXXXX.sh)"
  cp "$0" "$KAIDEN_SCRIPT_COPY"
  chown "$KAIDEN_TEST_USER" "$KAIDEN_SCRIPT_COPY"
  export KAIDEN_SCRIPT_COPY
  export XDG_RUNTIME_DIR="/run/user/$uid"
  export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
  cd /tmp
  # runuser keeps root's PATH; the OpenShell VM driver fails on its /root/*
  # entries, which the test user cannot read, instead of skipping them.
  PATH="$(printf '%s' "$PATH" | tr ':' '\n' | grep -v '^/root' | paste -sd: -)"
  export PATH
  exec runuser -u "$KAIDEN_TEST_USER" -- bash "$KAIDEN_SCRIPT_COPY"
fi

# This job covers the OpenAI and Gemini providers only: ANTHROPIC_API_KEY and
# MISTRAL_API_KEY are not available to this repo (the workflow receives them
# empty), so Claude and Mistral scenarios skip by design (requiredResource).
# Fail fast if a covered key is missing so its scenarios can't skip silently.
# The ollama and ramalama legs (KAIDEN_OLLAMA_MODEL, KAIDEN_RAMALAMA_MODEL) run
# only their local-runtime scenarios, kept out of the cloud-provider run because
# a running local runtime changes which models the wizard offers, so the
# workflow sends them no provider keys.
provider_keys="OPENAI_API_KEY GEMINI_API_KEY"
if [[ -n "${KAIDEN_OLLAMA_MODEL:-}${KAIDEN_RAMALAMA_MODEL:-}" ]]; then
  provider_keys=""
fi
for key in $provider_keys; do
  if [ -z "${!key:-}" ]; then
    echo "Missing required provider secret ${key}; scenarios would silently skip" >&2
    exit 1
  fi
done

repo_dir="$(mktemp -d /tmp/kaiden-e2e.XXXXXX)"
test_data_dir="$TMT_TEST_DATA"
# The tmt tree ($TMT_TREE) is only tests/tmt, so fetch just the pinned SHA into
# a clean workdir to build Kaiden.
git -C "$repo_dir" init --quiet
git -C "$repo_dir" remote add origin "https://github.com/${KAIDEN_REPOSITORY}.git"
git -C "$repo_dir" fetch --depth 1 origin "$KAIDEN_REF"
git -C "$repo_dir" checkout --detach FETCH_HEAD
cd "$repo_dir"
# testing_build runs check out the build's commit; builds from before the
# workspace -> sandbox rename only have the test:e2e:workspaces* scripts.
grep -q "\"${run_target}\":" package.json || run_target="${run_target/sandboxes/workspaces}"
pnpm --version

mkdir -p "$test_data_dir"

# Testing Farm publishes $TMT_TEST_DATA as (publicly readable) artifacts, and the
# specs enter these secrets in the UI, so they can end up in clear text in the
# published logs and reports. Build a redaction list for the sanitizer in
# cleanup (mktemp already creates the file mode 0600).
secrets_file="$(mktemp)"
for key in $provider_keys; do
  printf '%s=%s\n' "$key" "${!key}" >> "$secrets_file"
done

cleanup() {
  # Best effort: a failing copy must not replace the suite's real exit status.
  set +e
  if [[ -d tests/playwright/output ]]; then
    dest="$test_data_dir/playwright-output"
    mkdir -p "$dest"
    # Allow-list the plain-text reports the sanitizer redacts (test-results.json,
    # junit-results.xml, *.log), failure.png, video.webm and trace.zip. The
    # frames are not redacted: this assumes the specs enter secrets only into
    # password fields (fillSecret) and never reveal them, so frames show dots.
    # The test fixture removes the secret values from each trace when it is
    # saved and deletes a trace it cannot clean. Everything else is dropped:
    # the HTML report only repackages these files, and error-context.md holds
    # page snapshots.
    while IFS= read -r -d '' file; do
      rel="${file#tests/playwright/output/}"
      mkdir -p "$dest/$(dirname "$rel")"
      cp "$file" "$dest/$rel"
    done < <(find tests/playwright/output -type f \
      \( -name 'test-results.json' -o -name 'junit-results.xml' -o -name '*.log' \
      -o -name 'failure.png' -o -name 'video.webm' -o -name 'trace.zip' \) -print0)
    # Fail closed: if redaction fails, drop the artifacts rather than publish
    # unredacted provider keys.
    if ! SECRETS_FILE="$secrets_file" bash .github/scripts/pde2e/sanitize-collected-logs.sh "$dest"; then
      echo "::error::artifact sanitization failed; dropping collected artifacts" >&2
      rm -rf "$dest"
    fi
  fi
  rm -rf "$repo_dir" "${build_dir:-}"
  rm -f "$secrets_file" "${KAIDEN_SCRIPT_COPY:-}"
  if [[ -n "${ollama_pid:-}" ]]; then
    kill "$ollama_pid"
  fi
}
trap cleanup EXIT

export PODMAN_ENABLED=true
export VITE_CI=true
# Forward Electron main stderr (incl. the OpenShell gateway) and renderer console.
export KAIDEN_E2E_VERBOSE_LOGS=true

playwright_args=()
if [[ -n "${KAIDEN_OLLAMA_MODEL:-}" ]]; then
  # Serve on 127.0.0.1:11434, where the ollama extension auto-detects it, like
  # the GHA setup-ollama action. Fail closed: a missing model would make the
  # Ollama scenarios skip silently.
  # Published as-is, outside the sanitizer: this leg receives no provider keys
  # and the server log holds none.
  ollama serve > "$test_data_dir/ollama-serve.log" 2>&1 &
  ollama_pid=$!
  for _ in $(seq 30); do ollama list > /dev/null 2>&1 && break; sleep 2; done
  if ! ollama list > /dev/null 2>&1; then
    echo "Ollama server failed to start; see ollama-serve.log" >&2
    exit 1
  fi
  for attempt in 1 2 3; do
    ollama pull "$KAIDEN_OLLAMA_MODEL" && break
    if [[ "$attempt" -eq 3 ]]; then
      echo "Failed to pull Ollama model ${KAIDEN_OLLAMA_MODEL}" >&2
      exit 1
    fi
    sleep $((attempt * 10))
  done
  ollama list
  export OLLAMA_ENABLED=true
  # Same contract as the GHA setup-ollama action.
  export INFERENCE_MODEL="$KAIDEN_OLLAMA_MODEL"
  playwright_args=(--grep 'with Ollama model')
fi
if [[ -n "${KAIDEN_RAMALAMA_MODEL:-}" ]]; then
  # Serve in a rootless Podman container labelled ai.ramalama.*, which the
  # ramalama extension discovers through the user's Podman socket, like the GHA
  # setup-ramalama action. Fail closed: a missing server would make the RamaLama
  # scenarios skip silently. The guest is discarded after the run, so the
  # detached container is left running.
  export RAMALAMA_CONTAINER_ENGINE=podman
  ramalama_model="ollama://${KAIDEN_RAMALAMA_MODEL}"
  ramalama_port=8080
  ramalama_url="http://127.0.0.1:${ramalama_port}/v1/models"
  for attempt in 1 2 3; do
    ramalama pull "$ramalama_model" && break
    if [[ "$attempt" -eq 3 ]]; then
      echo "Failed to pull RamaLama model ${KAIDEN_RAMALAMA_MODEL}" >&2
      exit 1
    fi
    sleep $((attempt * 10))
  done
  ramalama list
  # serve waits for its own health check and may exit non-zero on a slow CPU
  # load; the readiness loop below decides.
  ramalama serve --detach --port "$ramalama_port" "$ramalama_model" || echo "ramalama serve exited non-zero; waiting for readiness" >&2
  # The first request loads the model on CPU; allow up to 5 minutes.
  ramalama_deadline=$((SECONDS + 300))
  until curl --fail --silent --max-time 10 "$ramalama_url" > /dev/null; do
    ((SECONDS < ramalama_deadline)) || break
    sleep 2
  done
  # Published as-is, outside the sanitizer: this leg receives no provider keys.
  podman ps --all --filter label=ai.ramalama --format '{{.ID}}' \
    | xargs --no-run-if-empty podman logs > "$test_data_dir/ramalama-serve.log" 2>&1 || true
  if ! curl --fail --silent --max-time 10 "$ramalama_url" > /dev/null; then
    echo "RamaLama server failed to start; see ramalama-serve.log" >&2
    exit 1
  fi
  export RAMALAMA_ENABLED=true
  playwright_args=(--grep 'with RamaLama model')
fi

# Same steps as the selected npm target (as the Windows workflow runs it), split
# only so the run output can go to a *.log that cleanup redacts and publishes;
# tmt publishes stdout (output.txt) unredacted.
if [[ -n "${KAIDEN_BUILD_URL:-}" ]]; then
  # Test a packaged testing build (the workflow's testing_build input) instead
  # of a source build: the Playwright fixture launches KAIDEN_BINARY.
  : "${KAIDEN_BUILD_SHA256:?Testing Farm did not provide KAIDEN_BUILD_SHA256}"
  build_dir="$(mktemp -d /tmp/kaiden-build.XXXXXX)"
  curl --fail --silent --show-error --location -o "$build_dir/kaiden.tar.gz" "$KAIDEN_BUILD_URL"
  echo "${KAIDEN_BUILD_SHA256}  $build_dir/kaiden.tar.gz" | sha256sum -c -
  # electron-builder's tarball holds a single kaiden-<version>-x64/ directory.
  tar -xz --strip-components=1 -C "$build_dir" -f "$build_dir/kaiden.tar.gz"
  rm -f "$build_dir/kaiden.tar.gz"
  KAIDEN_BINARY="$build_dir/kaiden"
  if [[ ! -x "$KAIDEN_BINARY" ]]; then
    echo "No kaiden executable found in ${KAIDEN_BUILD_URL}" >&2
    exit 1
  fi
  export KAIDEN_BINARY
  echo "Testing packaged build: ${KAIDEN_BINARY}"
  # Release builds lack the VITE_CI plaintext safeStorage fallback, so give
  # Electron a Secret Service to store provider keys in: an unlocked login
  # keyring on the user's D-Bus session (an empty password would prompt), picked
  # over basic_text via the GNOME desktop hint. The daemon is left running: the
  # Testing Farm guest is discarded after the run.
  printf 'kaiden-ci' | gnome-keyring-daemon --unlock --components=secrets > /dev/null
  export XDG_CURRENT_DESKTOP=GNOME
  # The binary bundles the app, so install only the Playwright workspace and
  # skip postinstall scripts (e.g. OpenShell binary downloads), like the
  # Windows workflow's test:e2e:pde2e:install.
  pnpm install --frozen-lockfile --filter @openkaiden/tests-playwright... --ignore-scripts
else
  pnpm install --frozen-lockfile
  pnpm run test:e2e:build
fi
pnpm exec playwright install chromium
mkdir -p tests/playwright/output
echo "Sandbox-Provider run output (${KAIDEN_NPM_TARGET}): playwright-output/sandbox-provider-run.log"
pnpm run "$run_target" "${playwright_args[@]}" > tests/playwright/output/sandbox-provider-run.log 2>&1
