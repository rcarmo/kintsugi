# Kintsugi workspace image

Workspace containers are assembled in two layers:

1. Kintsugi modules contribute `workspace-image.json` files at their package roots. These compose the default Kintsugi workspace image.
2. A repository can optionally add `.kintsugi/Dockerfile` to build its final workspace image on top of that default image.

Module manifests are internal to Kintsugi packages, for example:

```txt
packages/workspace-image/workspace-image.json
packages/workspace-terminal/workspace-image.json
packages/vscode/workspace-image.json
```

## Default image

The default workspace image is built from Kintsugi's package `workspace-image.json` files. It includes the Docker CLI and daemon, Compose, Buildx, and `fuse-overlayfs`. Only workspaces with **Docker support** on run a private nested Docker daemon.

In local development, `bun run web` writes a temporary Docker build context under `/tmp`, ensures the deterministic local image tag exists before starting the dev server, and only builds when that image tag is missing from Docker (unless the existing explicit no-cache setting is enabled). This also applies to shared runtimes: an already-cached default is reused by both the dev launcher and its server without another build, publication or pull. Repository Dockerfiles still re-solve their current context. After Kintsugi builds a default or repository image, it starts a non-blocking Docker prune for older unused Kintsugi images of the same kind. Images created after that build began are excluded, and Docker retains images referenced by containers.

When publishing Kintsugi with `bun run image:publish`, the publish script also builds and pushes the corresponding default workspace image to:

```txt
ghcr.io/rcarmo/kintsugi-workspace:<hash>
```

The Kintsugi app image is built with that exact default workspace image reference baked into `/app/.kintsugi-default-workspace-image`.

## Workspace Docker startup and storage

The default init reads `/etc/kintsugi/docker-support`. When support is on, it enables the private `docker.socket`. When support is off, it masks the Docker socket, Docker service and containerd service. Disabling also restores the ordinary unprivileged container runtime. The workspace uses the storage driver selected by its installation.

The private engine stores Docker data in `/data/docker` and containerd data in `/data/containerd` on the workspace's `/data` mount. Parking stops the daemon. Both directions of the [Docker support change](../../docs/deploy-in-workspace/kintsugi.md#change-docker-support-on-an-existing-workspace) rebuild the parked container and reattach this mount. The store is inactive with support off. Re-enabling uses the same store. Deleting the workspace removes its store.

The repository image builder has a separate Docker store. Workspace Docker support does not control repository image builds.

## Repository Dockerfile

If a workspace repo has `.kintsugi/Dockerfile`, Kintsugi builds a local derived image on demand. The Dockerfile must start with:

```Dockerfile
FROM kintsugi-workspace
```

Before building the repository Dockerfile, Kintsugi tags the resolved default workspace image as the local Docker image `kintsugi-workspace`. The repository Dockerfile can then use normal Dockerfile features:

```Dockerfile
FROM kintsugi-workspace
# Kintsugi image version: 1

RUN apt-get update \
 && apt-get install -y --no-install-recommends libpq-dev postgresql-client

ENV EXAMPLE=value
COPY .kintsugi/image/example.conf /etc/example.conf
RUN chmod 0644 /etc/example.conf
```

Kintsugi automatically adds BuildKit apt cache mounts to simple repository Dockerfile instructions that start with `RUN apt-get update`, so users can keep these Dockerfiles readable without writing cache mount boilerplate.

Repository image reuse is based on the default workspace image plus `.kintsugi/Dockerfile` contents only, not the full repository contents. Normal source changes therefore do not rebuild the workspace image. If the Dockerfile depends on another repository file through `COPY` or `ADD`, bump a version comment in `.kintsugi/Dockerfile` when that file changes.

If the repo has no `.kintsugi/Dockerfile`, workspace creation pulls/uses the baked default workspace image directly and does not build a repository image.

Workspace template settings can also store a custom workspace Dockerfile. This override takes priority over `.kintsugi/Dockerfile`, without changing the repository file. Clear the setting to restore repository/default behavior. Both sources must start with `FROM kintsugi-workspace` and use the workspace repository as build context. Changes affect newly created workspaces, not existing containers (workspace copies retain their source image). Image reuse includes the selected Dockerfile contents.
