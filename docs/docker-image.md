# Kintsugi Docker image

Build the Kintsugi app and its matching default workspace image:

```sh
bun run image:build
```

By default the script builds `ghcr.io/rcarmo/kintsugi:<git-description>` and `ghcr.io/rcarmo/kintsugi:latest` from `apps/web/Dockerfile` and embeds the current git commit in `KINTSUGI_COMMIT_ID`. The default workspace image uses a deterministic content tag, so the build reuses it when that tag already exists locally (or in the registry during `image:publish`). Pass `--workspace` to force rebuilding that image.

Useful options:

```sh
bun run image:build -- --image ghcr.io/example/kintsugi --tag v0.1.0 --latest
bun run image:build -- --tag dev --workspace --progress plain
bun run image:build -- --tag dev --no-cache --progress plain
bun run image:publish -- --image ghcr.io/example/kintsugi --tag v0.1.0
bun run scripts/build-kintsugi-image.ts --push --image ghcr.io/example/kintsugi --tag v0.1.0 --platform linux/amd64
```

`image:publish` is the same build pipeline with `--push` enabled and defaults to `--platform linux/amd64,linux/arm64` for both the app and workspace images. The local Docker Buildx builder must support both platforms (native build nodes or QEMU emulation). Pass `--platform linux/amd64` to explicitly publish only one architecture. Publishing with `--stable` updates the installer’s default channel; changing the build command alone does not update existing registry tags.

The installer reads the default workspace image reference embedded in the app
image and pulls that exact image for the Docker host architecture. Shared
installations reuse retained image layers across private Docker daemons on demand.

## Deploy an unmerged branch normally

Do not use `bun run release` for this: that command deliberately releases
`origin/main`. From a clean checkout of the desired branch, use the normal image
pipeline with channel promotion disabled:

```sh
git switch docker-rewrite
git pull --ff-only
bun run check
bun run image:publish -- --tag docker-rewrite --tag "sha-$(git rev-parse HEAD)" --no-latest --progress plain
```

This builds/publishes **both complete images**, for amd64 and arm64, and bakes the
matching content-addressed workspace tag into the app. No runtime-file overlays,
source mounts, dev server or manually patched workspace are needed. In an Kintsugi
workspace, set `KINTSUGI_RELEASE_HELPER=user@hostname` and run
`bun run release --check` first to check the local and SSH helper Docker builders.
For a native split build of this branch, add `--builder <local-context>`,
`--helper-context <helper-context>`, and `--native-platform linux/amd64` (or
`linux/arm64` on an ARM workstation) to the image command above. The check logs
show the selected context names. Without those flags, the lower-level image
command uses a single builder. The check publishes nothing and does not change
the current branch.

On the deployment host, pin both the installer and image to the same released
commit. Download the installer from this fork, using the matching commit.

```sh
commit='<full-commit-sha>'
curl -fsSL "https://raw.githubusercontent.com/rcarmo/kintsugi/$commit/scripts/install.sh" -o /root/install-kintsugi.sh
sudo bash /root/install-kintsugi.sh --app-image "ghcr.io/rcarmo/kintsugi:sha-$commit" --system-image "ghcr.io/rcarmo/kintsugi-system:sha-$commit"
```

The installer replaces its existing `kintsugi` container and configures Tailscale
Serve. Do not run it alongside another independently started Kintsugi using the
same application/egress ports. Preserve any existing installation data before
changing which installation is running. New workspaces use the baked image;
existing containers are not silently converted.

Use disk-backed storage with enough free capacity for both compressed downloads
and extracted images. The normal data path is `/var/lib/kintsugi`; the owned runtime
rejects `tmpfs`/`ramfs` backing even when it is bind-mounted. A full `/tmp` or a host
with only a few GB free is not a suitable deployment target. This validation is
not cache eviction or a disk quota: shared layers can still grow indefinitely.

## Production resource isolation

Kintsugi System owns sibling cgroup v2 groups for management and collective workloads. It requires the CPU, memory, process and I/O controllers, at least 3 GiB of effective memory and an effective process limit of at least 2,048. System uses the host cgroup namespace to account for ancestor limits, while workspace containers retain private cgroup namespaces.

Workspaces, their descendants, Docker build RUN steps and cache conversion commands share the workload group. Management has CPU weight 1,000 versus workloads' 100; there is no workload CPU quota. Workloads leave management 20% of effective memory, bounded between 1 and 4 GiB, have a soft pressure threshold at 90% of their memory ceiling, and share a swap allowance (off by default). Their collective process ceiling is the smaller of 8,192 and the effective System ceiling minus 1,024. Management also receives memory.low protection. These limits protect against ordinary exhaustion, not privileged adversarial escape.

I/O weights are configured at the same 10:1 ratio, but their effect depends on the host block scheduler and storage stack. Docker daemon downloads, exports and layer bookkeeping remain management work; only build RUN processes and explicitly launched cache conversion are moved to workloads. Local developer runs without a System resource descriptor use their selected Docker context without these System protections.

The resulting container expects access to Docker so it can create Kintsugi workspace containers. Its entrypoint starts as root, grants the fixed container user `1000:1000` access to the mounted Docker socket, prepares the Kintsugi data directory, and then runs Kintsugi as that fixed user. Docker-run workspace containers use the same numeric uid/gid and the `default` namespace. Workspace app ports are published on the Docker host loopback. The Kintsugi container must run with host networking on Linux so Kintsugi and host-run Kintsugi both reach workspace apps at `127.0.0.1:<published-port>`. See [workspace networking](./workspace-networking.md) for the reasoning and experiments behind this model.

For production and branch evaluation, use the installer above. It supplies the
persistent same-path runtime mount, `--privileged`, the Tailscale LocalAPI socket,
and host resource controls. The image starts the shared snapshotter, registry,
BuildKit and app by default; no ownership flag is needed. A bare `docker run`
without the required mounts and privileges is not equivalent to an installed Kintsugi.

Nested image launches must explicitly pass `--nested` after the image reference
(and before an optional application command). This mode requires the inherited
`/.kintsugi/docker-runtime.json` connection and its socket/backing mounts; it runs
the app without starting another shared stack. Merely mounting a connection does
not switch modes. The old `--own-snapshotter` option is no longer accepted.

On hosts without cgroup swap controls, installation is allowed only when `/proc/meminfo` reports zero total swap. Keep swap disabled on these hosts; hosts with swap require working cgroup swap limits. The installer explicitly pulls images for the Docker server’s platform, so a release missing that platform fails at pull time rather than with an `exec format error`.

## Change workspace Docker support

Park the workspace, then confirm the change in **Properties → Docker support**. Both actions rebuild the container from a snapshot. The workspace stays parked until you unpark it. The rebuild can take some time, especially when System has to export and reimport the root filesystem. System reuses the workspace’s mounts and retains its ID, writable filesystem, network settings, and resource limits.

Enabling Docker gives the workspace privileged access and requires limited GPU and USB grants to be removed first. Disabling restores the unprivileged runtime, leaves the Docker store inactive on disk, and does not restore device grants. Template changes apply to new workspaces only. Removing privilege does not undo host changes already made from the workspace. If you suspect compromise, rebuild from a trusted image and review the host.

Use a matching App and System for both actions. System refuses unsupported runtime or startup settings instead of attempting an unsafe conversion. After a restart, it discards a replacement that was not ready to switch and finishes a prepared switch before Unpark. Wait for the change to settle before selecting an older App or System that cannot recover it. See the [workspace guide](deploy-in-workspace/kintsugi.md#change-docker-support-on-an-existing-workspace) for the UI steps.

## Workspace GPU and USB access

Both grants default to Off in the workspace launcher. They require Kintsugi
System and a workspace without privileged Docker support. Only a host operator
can approve devices. Use these grants for trusted workloads; they do not provide
hardware isolation, GPU quotas or a device-level USB safety policy.

GPU approvals live in `/data/supervisor/gpu/profiles.json` inside System. For
example, `{"version":1,"profiles":[{"id":"render","label":"Render GPU","devices":["/dev/dri/renderD128"]}]}`
approves one render node. For NVIDIA, use `"cdi":"nvidia.com/gpu=GPU-…"` instead of
`devices` and install the vendor's Container Device Interface (CDI) spec under
`/data/supervisor/gpu/cdi`. Its hooks and mount sources must be available inside
System. Install only trusted CDI specs; Docker can run their hooks with host
privileges. Workspaces still need compatible userspace drivers. System loads GPU
approvals at startup. Changes apply to new containers; removing an approval does
not revoke an existing GPU grant.

USB approvals live in `/data/supervisor/usb/profiles.json`. For example:

```json
{"version":1,"profiles":[{"id":"adapter","label":"USB adapter","port":"2-1.3","vendorId":"1234","productId":"abcd","serial":"example"}]}
```

Use the USB port name from `/sys/bus/usb/devices` and the device's four-digit
lowercase hex vendor and product IDs. Include its serial if it has one. System
reloads USB approvals while running. The default, `"access":"read-only"`, limits
how the USB device node can be opened. Set `"access":"read-write"` for tools that
need to send commands, and verify the peripheral is safe to share with the host.
System admits one workspace at a time through these grants for each approved
USB port. Privileged Docker support and host applications can access devices
independently of these grants.

Stop the workspace before unplugging, resetting or switching modes on a USB
device. System checks for changes on events and by polling. Direct passthrough
cannot guarantee atomic revocation when hardware is replaced. After a disconnect
or host reboot, unpark the workspace to resume without USB and keep its files.
To reconnect or remove a grant, park the workspace, then open **Properties → GPU
and USB access**. Save the change and unpark. Older System images without managed
CDI cannot start a workspace with a USB or GPU CDI grant. Remove those grants
before downgrading, or return to a compatible System to resume the workspace.
For older direct GPU grants, Kintsugi can remove generated `kintsugi-gpu-*`
group memberships. It leaves legacy `render` and `video` memberships alone if
it cannot distinguish them from groups the workspace already had.

## Token telemetry data

The opt-in Graphite exporter runs in the app. Its private `telemetry/config.json`
and `telemetry/usage.sqlite` are under the normal app data directory; retain that
volume during replacement and use the normal supported backup procedure. Retry
retention (seven days / 10 MiB) does not bound the entire deduplication database.
No extra image dependency, environment variable, System capability or workspace
LAN permission is required. Native CLI records are read from their managed data
paths; an app update does not change their cache policy. See [token telemetry](token-telemetry.md)
for configuration, accounting coverage and protocol limits. Nothing is sent until
an administrator explicitly enables a destination.
