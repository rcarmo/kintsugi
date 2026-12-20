#!/usr/bin/env bash
# Exercise the packaged updater without ever mounting the host Docker socket or state.
set -euo pipefail
image=${1:?Usage: verify-host-updater-aot.sh LOCAL_SYSTEM_IMAGE}
artifact=/opt/kintsugi-system/host-updater.aot
label=$(docker image inspect --format '{{index .Config.Labels "kintsugi.host-updater-aot"}}' "$image")
test "$label" = 1
container=$(docker create --network none --user 0:0 --entrypoint /usr/local/bin/bun "$image" \
  --aot-program-file "$artifact" --installer /opt/kintsugi-system/install.sh)
cleanup() {
  local status=$?
  if [ "$status" -ne 0 ]; then docker logs "$container" >&2 || :; fi
  docker rm -f "$container" >/dev/null
}
trap cleanup EXIT
docker start "$container" >/dev/null
for ((attempt=0; attempt<30; attempt++)); do
  if docker exec "$container" test -S /run/kintsugi-updater/control.sock; then break; fi
  test "$(docker inspect --format '{{.State.Running}}' "$container")" = true
  sleep 1
done
docker top "$container" -eo pid,args | grep -F "bun --aot-program-file $artifact"
docker exec "$container" bun -e '
  import { strict as assert } from "node:assert";
  import { stat } from "node:fs/promises";
  const unix = "/run/kintsugi-updater/control.sock";
  assert.equal((await stat(unix)).mode & 0o777, 0o600);
  const response = await fetch("http://updater/status", { unix, signal: AbortSignal.timeout(3000) });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).phase, "idle");
'
docker stop --time 10 "$container" >/dev/null
test "$(docker inspect --format '{{.State.ExitCode}}' "$container")" = 0
printf '%s\n' 'PASS: packaged AOT host updater served its private socket and shut down cleanly'
