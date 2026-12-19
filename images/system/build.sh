#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
bun run build:system
docker build -f images/system/Dockerfile "$@" images/system
