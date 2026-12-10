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

# Bump the OpenShell binary version, the matching SDK and the podman gateway image
# (pinned by digest), then refresh the lockfile.
# Usage: bump-openshell.sh <version>

set -euo pipefail

NEW="${1:?usage: $0 <version>}"
SDK="npm:@openkaiden/opnshll-sdk@$NEW"
GATEWAY_IMAGE_REPO="quay.io/ai-openshell/gateway"
GATEWAY_MANAGER="extensions/openshell-podman-gateway/src/manager/gateway-container-manager.ts"

# set_json <file> <value> <jq filter using $v>; fails (jq -e) if the filter yields false/null
set_json() {
  local tmp
  tmp=$(mktemp)
  jq -e --arg v "$2" "$3" "$1" > "$tmp"
  mv "$tmp" "$1"
}

set_json extensions/openshell/package.json "$NEW" 'select(has("openshellVersion")) | .openshellVersion = $v'
for f in package.json packages/extension-api/package.json; do
  set_json "$f" "$SDK" 'select(.dependencies | has("@nvidia/openshell-sdk")) | .dependencies["@nvidia/openshell-sdk"] = $v'
done

# Keep the root @bufbuild/protobuf on the SDK's range so pnpm resolves a single copy;
# two copies make create() reject the SDK's generated message schemas.
PROTOBUF=$(npm view "${SDK#npm:}" 'dependencies.@bufbuild/protobuf')
set_json package.json "${PROTOBUF:?no @bufbuild/protobuf dependency found for ${SDK#npm:}}" 'select(.dependencies | has("@bufbuild/protobuf")) | .dependencies["@bufbuild/protobuf"] = $v'

# Resolve the (multi-arch) manifest digest of the gateway image without pulling it;
# fails if the tag is not published.
DIGEST=$(skopeo inspect --no-tags --format '{{.Digest}}' "docker://$GATEWAY_IMAGE_REPO:$NEW")
if ! [[ "$DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  echo "Unexpected digest for $GATEWAY_IMAGE_REPO:$NEW: '$DIGEST'" >&2
  exit 1
fi
IMAGE_REF="$GATEWAY_IMAGE_REPO:$NEW@$DIGEST"

# Rewrite the gateway image literal (the GATEWAY_IMAGE value, which formatting may wrap onto
# its own line); fail if it is not found exactly once.
IMAGE_LITERAL_RE="'$GATEWAY_IMAGE_REPO:[^']*'"
if [ "$(grep -o "$IMAGE_LITERAL_RE" "$GATEWAY_MANAGER" | wc -l)" -ne 1 ]; then
  echo "Expected exactly one $GATEWAY_IMAGE_REPO reference in $GATEWAY_MANAGER" >&2
  exit 1
fi
sed -i "s|$IMAGE_LITERAL_RE|'$IMAGE_REF'|" "$GATEWAY_MANAGER"

pnpm install --lockfile-only
