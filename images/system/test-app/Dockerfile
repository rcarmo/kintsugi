ARG RUNTIME_IMAGE=kintsugi-patched-docker:big-rewrite
FROM ${RUNTIME_IMAGE} AS runtime
FROM oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18
COPY --from=runtime /usr/local/bin/docker /usr/local/bin/docker
ARG VERSION=v1
ARG MODE=healthy
ARG EAGERLY_PRELOAD=[]
LABEL eagerly-preload=${EAGERLY_PRELOAD}
WORKDIR /opt/kintsugi-system
COPY .build/test-app.js .build/client.js .build/design-system.css ./
RUN printf '%s' "${VERSION}" > version && printf '%s' "${MODE}" > mode
CMD ["bun", "/opt/kintsugi-system/test-app.js"]
