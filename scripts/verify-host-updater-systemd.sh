#!/usr/bin/env bash
# This deliberately runs the normal installer, including its host systemd unit.
# Only a throwaway GitHub-hosted runner with no existing install is permitted.
set -euo pipefail
test "${GITHUB_ACTIONS:-}" = true
test "${RUNNER_ENVIRONMENT:-}" = github-hosted
test "$(id -u)" = 0
scenario=${1:-handoff}
case "$scenario" in handoff|clean) ;; *) echo "Unknown scenario: $scenario" >&2; exit 1 ;; esac
repo=$(cd "$(dirname "$0")/.." && pwd)
receipt="$repo/artifacts/systemd/acceptance.json"
unit=kintsugi-updater.service
system=kintsugi-system
socket=/run/kintsugi-updater/control.sock
ns=ghcr.io/aot-host-fixture
for name in "$system" kintsugi-fixture-registry; do
  if docker container inspect "$name" >/dev/null 2>&1; then echo "Existing container: $name" >&2; exit 1; fi
done
if [ -n "$(docker volume ls -q --filter name='^kintsugi-system$')" ] || [ -e "/etc/systemd/system/$unit" ] || [ -e /etc/systemd/system/kintsugi-updater.service.d ]; then
  echo 'Existing host installation; refusing the fixture' >&2; exit 1
fi
test "$(awk '/^MemAvailable:/ {print $2}' /proc/meminfo)" -ge 4194304
scratch=$(mktemp -d)
cp /etc/hosts "$scratch/hosts.before"
if [ -f /etc/docker/daemon.json ]; then cp /etc/docker/daemon.json "$scratch/daemon.before"; fi
cleanup() {
  local rc=$?
  if [ "$rc" != 0 ]; then
    systemctl status "$unit" --no-pager || :
    journalctl -u "$unit" -n 40 --no-pager || :
    tail -30 /var/lib/kintsugi-updater/diagnostics.log 2>/dev/null || :
    docker logs --tail 25 "$system" || :
  fi
  systemctl stop "$unit" kintsugi-fixture-dns.service 2>/dev/null || :
  docker stop --time 30 "$system" kintsugi-fixture-registry >/dev/null 2>&1 || :
  cp "$scratch/hosts.before" /etc/hosts
  if [ -f "$scratch/daemon.before" ]; then cp "$scratch/daemon.before" /etc/docker/daemon.json; else rm -f /etc/docker/daemon.json; fi
  rm -f /usr/local/share/ca-certificates/kintsugi-fixture.crt
  update-ca-certificates >/dev/null 2>&1 || :
  rm -rf "$scratch"
}
trap cleanup EXIT
cd "$scratch"
cp "$repo/scripts/install.sh" ./install.sh
cp "$repo/images/system/.build/host-updater.js" "$repo/artifacts/systemd/host-updater.aot" .
sed -n '/  const journal = `/,/^  `;/p' "$repo/scripts/verify-installation-updater.ts" | sed '1d;$d' > journal.js
test -s journal.js
# Serve a fixture namespace under the supported registry hostname, isolated to
# this disposable machine. Neither the fixture CA nor the namespace leaves it.
host=$(docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}')
mkdir -m 700 registry-tls
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=Disposable AOT fixture CA' -keyout registry-tls/ca.key -out registry-tls/ca.crt > tls.log 2>&1
openssl req -new -newkey rsa:2048 -nodes -subj '/CN=ghcr.io' -keyout registry-tls/server.key -out registry-tls/server.csr >> tls.log 2>&1
printf 'subjectAltName=DNS:ghcr.io\nextendedKeyUsage=serverAuth\n' > registry-tls/server.ext
openssl x509 -req -in registry-tls/server.csr -CA registry-tls/ca.crt -CAkey registry-tls/ca.key -CAcreateserial -days 1 -extfile registry-tls/server.ext -out registry-tls/server.crt >> tls.log 2>&1
cp registry-tls/ca.crt fixture-ca.crt
# App boot pulls its baked workspace pin, copies the home defaults and runs
# the inotify helper using /bin/sh. No workspace container is created.
printf '%s\n' 'Systemd acceptance only' > workspace-fixture.txt
docker build -q -t "$ns/workspace:fixture" -f - . <<'WORKSPACE'
FROM alpine:3.23@sha256:85fe1e81d6758c208f3e1eed4338a1997e19d4be002d4dd32d3100c9a8c010a0
LABEL kintsugi.storage-drivers="erofs,overlayfs"
COPY workspace-fixture.txt /opt/kintsugi/home-defaults/fixture.txt
WORKSPACE
for stage in legacy aot-one aot-two aot-three; do
  docker build -q -t "$ns/kintsugi-system:$stage" -f - . <<SYSTEM
FROM aot-fixture-system-base:local
LABEL org.opencontainers.image.revision="$stage"
COPY fixture-ca.crt /usr/local/share/ca-certificates/kintsugi-fixture.crt
RUN update-ca-certificates
ENV NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/kintsugi-fixture.crt
SYSTEM
  if [ "$stage" != legacy ]; then
    docker tag "$ns/kintsugi-system:$stage" aot-fixture-system-trust:local
    docker build -q -t "$ns/kintsugi-system:$stage" -f - . <<'SYSTEM'
FROM aot-fixture-system-trust:local
LABEL kintsugi.host-updater-aot=1
COPY install.sh host-updater.js host-updater.aot /opt/kintsugi-system/
SYSTEM
  fi
  docker build -q -t "$ns/kintsugi:$stage" -f - . <<APP
FROM aot-fixture-app-base:local
LABEL org.opencontainers.image.revision="$stage" eagerly-preload='["$ns/workspace:fixture"]'
RUN printf '%s\\n' '$ns/workspace:fixture' > /app/.kintsugi-default-workspace-image
APP
done
install -m 0644 fixture-ca.crt /usr/local/share/ca-certificates/kintsugi-fixture.crt
update-ca-certificates
printf '%s ghcr.io\n' "$host" >> /etc/hosts
upstream=/run/systemd/resolve/resolv.conf
[ -r "$upstream" ] || upstream=/etc/resolv.conf
systemd-run --unit=kintsugi-fixture-dns -- /usr/sbin/dnsmasq --no-daemon --bind-interfaces --listen-address="$host" --no-hosts --address="/ghcr.io/$host" --resolv-file="$upstream"
mkdir -p /etc/docker
if [ -f "$scratch/daemon.before" ]; then config="$scratch/daemon.before"; else printf '{}\n' > base-daemon.json; config=base-daemon.json; fi
jq --arg dns "$host" '.dns=[$dns]' "$config" > /etc/docker/daemon.json
systemctl restart docker
install -d "/etc/systemd/system/$unit.d"
printf '[Service]\nEnvironment=NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/kintsugi-fixture.crt\n' > "/etc/systemd/system/$unit.d/fixture-ca.conf"
docker run -d --name kintsugi-fixture-registry --network host \
  -v "$PWD/registry-tls:/certs:ro" -e "REGISTRY_HTTP_ADDR=$host:443" \
  -e REGISTRY_HTTP_TLS_CERTIFICATE=/certs/server.crt -e REGISTRY_HTTP_TLS_KEY=/certs/server.key \
  registry:3@sha256:5899cc96578f6bebce9d7cf8a910ced5f15b42ca5914544d2552ba8e89cfb92a
for i in $(seq 1 30); do if curl --noproxy '*' -fsS https://ghcr.io/v2/; then break; fi; sleep 1; done
curl --noproxy '*' -fsS https://ghcr.io/v2/
docker push "$ns/workspace:fixture" | tail -1
revision() { docker "$@" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}'; }
# Only this VM has the fixture CA and route for this disposable repository.
point_latest() {
  for name in kintsugi kintsugi-system; do
    docker tag "$ns/$name:$1" "$ns/$name:latest"
    docker push "$ns/$name:latest" | tail -1
  done
}
updater() { curl --fail-with-body --silent --show-error --max-time 10 --unix-socket "$socket" "http://updater/$1" "${@:2}"; }
post() { updater "$1" -H 'content-type: application/json' --data "$2"; }
wait_phase() {
  local wanted=$1 end=$((SECONDS+$2)) raw phase
  while (( SECONDS < end )); do
    if raw=$(updater status 2>/dev/null) && phase=$(jq -er .phase <<<"$raw"); then
      if [ "$phase" = "$wanted" ]; then jq -c '{phase,message}' <<<"$raw"; return; fi
      case "$phase" in failed) jq -c '{phase,message}' <<<"$raw" >&2; return 1 ;; esac
    fi
    sleep 2
  done
  echo "Timed out waiting for $wanted" >&2; return 1
}
process_cmdline() {
  local pid
  pid=$(systemctl show -p MainPID --value "$unit")
  [[ "$pid" =~ ^[1-9][0-9]*$ ]]
  local child cmd
  for child in $pid $(cat "/proc/$pid/task/$pid/children"); do
    cmd=$(tr '\0' ' ' < "/proc/$child/cmdline") || continue
    if [[ "$cmd" == /usr/local/lib/kintsugi-updater/* ]]; then printf "%s" "$cmd"; return; fi
  done
  return 1
}
assert_mode() {
  local mode=$1 expected_dir=${2:-} cmd pid end=$((SECONDS+45))
  while ((SECONDS < end)); do
    if cmd=$(process_cmdline 2>/dev/null) && [ -S "$socket" ] && updater status >/dev/null 2>&1; then
      if [[ "$mode" = aot && "$cmd" =~ /aot-[a-f0-9]{64}/bun\ --aot-program-file\ .*/updater\.aot\  ]] || [[ "$mode" = js && "$cmd" = *'/usr/local/lib/kintsugi-updater/bun /usr/local/lib/kintsugi-updater/updater.js '* ]]; then
        if [ -n "$expected_dir" ] && [[ "$cmd" != /usr/local/lib/kintsugi-updater/$expected_dir/* ]]; then sleep 1; continue; fi
        test "$(stat -c '%a:%u' "$socket")" = '600:0'
        systemctl is-active --quiet "$unit"
        pid=$(systemctl show -p MainPID --value "$unit")
        printf 'PASS: systemd %s PID %s: %s\n' "$mode" "$pid" "$cmd"
        return
      fi
    fi
    sleep 1
  done
  echo "Expected $mode host updater, got: ${cmd:-no active process}" >&2; return 1
}
assert_pair() {
  local expected=$1 end=$((SECONDS+90)) sys app
  while ((SECONDS < end)); do
    sys=$(revision inspect "$system" 2>/dev/null || :)
    app=$(docker exec "$system" docker inspect kintsugi --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' 2>/dev/null || :)
    if [ "$sys" = "$expected" ] && [ "$app" = "$expected" ] &&
      docker exec "$system" bun --smol -e 'const r=await fetch("http://127.0.0.1:3001/status", {signal:AbortSignal.timeout(3000)}); if (!r.ok || (await r.json()).healthy !== true) process.exit(1);' >/dev/null 2>&1; then
      printf 'PASS: App and System %s healthy\n' "$expected"; return
    fi
    sleep 2
  done
  printf 'Expected %s pair; got System=%s App=%s\n' "$expected" "$sys" "$app" >&2; return 1
}
turn() { docker exec "$system" docker exec --user agent --workdir /app/packages/builtin-agent kintsugi bun --smol -e "$(cat journal.js)" "$1"; }
apply_latest() {
  local id='' message old_pid new_pid end=$((SECONDS+90))
  # The App can check for updates concurrently. Wait for a plan instead of
  # interpreting the old snapshot returned by a check already in progress.
  while ((SECONDS < end)); do
    if message=$(post check '{}' 2>/dev/null) && id=$(jq -er 'select(.phase=="available") | .plan.id | select(type=="string")' <<<"$message"); then
      break
    fi
    sleep 2
  done
  test -n "$id"
  jq -c '{phase,message,planId:.plan.id}' <<<"$message"
  post prepare "$(jq -cn --arg id "$id" '{id:$id}')" | jq -c '{phase,message}'
  wait_phase ready 300
  old_pid=$(systemctl show -p MainPID --value "$unit")
  post apply "$(jq -cn --arg id "$id" '{id:$id}')" | jq -c '{phase,message}'
  wait_phase succeeded 360
  end=$((SECONDS+60))
  while ((SECONDS < end)); do
    new_pid=$(systemctl show -p MainPID --value "$unit")
    if [[ "$new_pid" =~ ^[1-9][0-9]*$ ]] && [ "$new_pid" != "$old_pid" ] && updater status >/dev/null 2>&1; then
      echo "PASS: systemd restarted updater after handoff ($old_pid → $new_pid)"
      return
    fi
    sleep 1
  done
  echo 'Updater did not restart after the handoff' >&2; return 1
}
install_latest() {
  point_latest "$1"
  bash ./install.sh --non-interactive --action install --source-repository "$ns/kintsugi" \
    --storage-driver overlayfs --access-mode proxy --public-origin http://localhost:3081 \
    --preview-ports 41000:41009 --ui-publish 127.0.0.1:3081:3081 --acknowledge-lan-trust \
    --tailscale-hostname kintsugi-updater-systemd-test --result-file "$scratch/install.json"
}
if [ "$scenario" = clean ]; then
  install_latest aot-three
  assert_pair aot-three
  expected=$(docker inspect --format '{{.Image}}' "$system")
  assert_mode aot "aot-${expected#sha256:}"
  turn seed > before-journal.json
  pid=$(systemctl show -p MainPID --value "$unit")
  systemctl restart "$unit"
  assert_mode aot "aot-${expected#sha256:}"
  [ "$(systemctl show -p MainPID --value "$unit")" != "$pid" ]
  turn read > after-restart.json
  cmp before-journal.json after-restart.json
  jq -n --arg arch "$(uname -m)" '{arch:$arch,aotCleanInstall:true,systemdRestart:true,durableJournalRetained:true}' | tee "$receipt"
  exit 0
fi
install_latest legacy
assert_mode js
assert_pair legacy
turn seed > before-journal.json
# The released installer cannot select an AOT artifact. It transfers the new
# installer/JavaScript service first; the next update can select the AOT unit.
point_latest aot-one
apply_latest
assert_pair aot-one
assert_mode js
turn read > after-bridge.json
cmp before-journal.json after-bridge.json
point_latest aot-two
apply_latest
assert_pair aot-two
expected=$(docker inspect --format '{{.Image}}' "$system")
assert_mode aot "aot-${expected#sha256:}"
turn read > after-handoff.json
cmp before-journal.json after-handoff.json
pid=$(systemctl show -p MainPID --value "$unit")
systemctl restart "$unit"
assert_mode aot "aot-${expected#sha256:}"
[ "$(systemctl show -p MainPID --value "$unit")" != "$pid" ]
point_latest aot-three
apply_latest
assert_pair aot-three
expected=$(docker inspect --format '{{.Image}}' "$system")
assert_mode aot "aot-${expected#sha256:}"
turn read > after-aot-update.json
cmp before-journal.json after-aot-update.json
post rollback '{}' | jq -c '{phase,message}'
wait_phase rolled-back 360
assert_pair aot-two
# Rollback restores the images, not the current updater generation.
assert_mode aot "aot-${expected#sha256:}"
turn read > after-rollback.json
cmp before-journal.json after-rollback.json
jq -n --arg arch "$(uname -m)" '{arch:$arch,legacyCleanInstall:true,automaticHandoffToAot:true,systemdRestart:true,aotToAotUpdate:true,aotDrivenRollback:true,durableJournalRetained:true}' | tee "$receipt"
