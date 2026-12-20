ARG RUNTIME_IMAGE=ghcr.io/rcarmo/kintsugi-docker@sha256:a4215c8ed9c1dbd13db5df81839f8cbb6ed0be90acd0e7e753f33a950f4f2503
FROM oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 AS bun
FROM ghcr.io/tailscale/tailscale:v1.102.3@sha256:8c42c4574ab066384fcb72f69e086a2ff1dd3652eb6f56856cee34bcf0d2f680 AS tailscale
FROM ${RUNTIME_IMAGE}
# Adapt executable names supplied by the pinned upstream runtime.
RUN test -x /usr/local/bin/kintsugi-dockerd || ln -s /usr/local/bin/agents-in-the-cloud-dockerd /usr/local/bin/kintsugi-dockerd
RUN test -x /usr/local/bin/kintsugi-image-transfer || ln -s /usr/local/bin/agents-in-the-cloud-image-transfer /usr/local/bin/kintsugi-image-transfer
# Keep incident-response tools in the System image, not the shared Docker runtime.
# Profiling needs host kernel support/permissions; installing systemd only supplies
# its diagnostic commands (the container still runs the Kintsugi supervisor).
RUN apt-get update && apt-get install -y --no-install-recommends \
    atop bpfcc-tools bpftrace btop coreutils dnsutils e2fsprogs htop iftop \
    iotop-c iproute2 iputils-ping linux-perf lsof mtr-tiny ncdu nethogs \
    nftables procps psmisc smem strace sysstat systemd udev tcpdump tmux util-linux \
    && rm -rf /var/lib/apt/lists/*
LABEL kintsugi.host-updater="1"
LABEL kintsugi.deployment-config="1"
LABEL kintsugi.installer-config="1" kintsugi.storage-drivers="erofs,overlayfs"
LABEL org.opencontainers.image.title="Kintsugi System"
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY --from=tailscale /usr/local/bin/tailscale /usr/local/bin/tailscale
COPY --from=tailscale /usr/local/bin/tailscaled /usr/local/bin/tailscaled
COPY .build/host-updater.js .build/install.sh /opt/kintsugi-system/
COPY .build/supervisor.js .build/client.js .build/design-system.css .build/NOTICE /opt/kintsugi-system/
ARG KINTSUGI_BUILD_AOT=0
RUN case "$KINTSUGI_BUILD_AOT" in \
      0) ;; \
      1) bun compile --compile-in-place --no-compile-runtime /opt/kintsugi-system/supervisor.js --outfile /opt/kintsugi-system/supervisor.aot ;; \
      *) echo 'KINTSUGI_BUILD_AOT must be 0 or 1' >&2; exit 1 ;; \
    esac \
 && printf '%s\n' '#!/bin/sh' \
    'if [ -f /opt/kintsugi-system/supervisor.aot ]; then exec bun --aot-program-file /opt/kintsugi-system/supervisor.aot "$@"; fi' \
    'exec bun /opt/kintsugi-system/supervisor.js "$@"' > /opt/kintsugi-system/start-supervisor \
 && chmod 755 /opt/kintsugi-system/start-supervisor
# Keep host service adoption independent of the released supervisor AOT mode.
ARG KINTSUGI_BUILD_UPDATER_AOT=0
LABEL kintsugi.host-updater-aot=$KINTSUGI_BUILD_UPDATER_AOT
RUN case "$KINTSUGI_BUILD_UPDATER_AOT" in \
      0) ;; \
      1) bun compile --compile-in-place --no-compile-runtime /opt/kintsugi-system/host-updater.js --outfile /opt/kintsugi-system/host-updater.aot ;; \
      *) echo 'KINTSUGI_BUILD_UPDATER_AOT must be 0 or 1' >&2; exit 1 ;; \
    esac
ENTRYPOINT ["/usr/bin/tini", "--", "/opt/kintsugi-system/start-supervisor"]
CMD []
