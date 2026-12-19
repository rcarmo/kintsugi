ARG RUNTIME_IMAGE=kintsugi-patched-docker:big-rewrite
FROM ${RUNTIME_IMAGE} AS runtime
FROM oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8
COPY --from=runtime /usr/local/bin/docker /usr/local/bin/docker
ARG VERSION=v1
ARG MODE=healthy
ARG EAGERLY_PRELOAD=[]
LABEL eagerly-preload=${EAGERLY_PRELOAD}
WORKDIR /opt/kintsugi-system
COPY .build/test-app.js .build/client.js .build/design-system.css ./
RUN printf '%s' "${VERSION}" > version && printf '%s' "${MODE}" > mode
CMD ["bun", "/opt/kintsugi-system/test-app.js"]
