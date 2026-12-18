# syntax=docker/dockerfile:1.7
#
# Build from the repository root:
#   docker build -f deploy/Dockerfile -t dsh-onebot:0.2.0 .
#
# The runtime image contains:
#   - the @deepseek-ai/dsh CLI at the version required by the plugin;
#   - /opt/dsh-onebot, the OneBot v11 Host bundle and its dependencies;
#   - a Web-profile entrypoint that keeps DSH on loopback and exposes it
#     through a raw TCP relay on the Pod network, because DSH rejects
#     wildcard Web listeners.
#
# The profile is persisted in $DSH_HOME (mounted at /home/node/.dsh). The
# workspace (mounted at /workspace) is independent and can use its own PVC.

ARG NODE_IMAGE=docker.io/library/node:24.22.3-trixie
ARG APP_VERSION=0.2.0
ARG DSH_VERSION=0.3.0-rc.2
ARG PNPM_VERSION=10.15.1

FROM ${NODE_IMAGE} AS dsh-installer

ARG DSH_VERSION
ARG PNPM_VERSION

RUN sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install --yes --no-install-recommends \
      build-essential \
      ca-certificates \
      python3 \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global --omit=dev --no-audit --no-fund \
      --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty,@google/genai,protobufjs \
      "@deepseek-ai/dsh@${DSH_VERSION}" \
      "pnpm@${PNPM_VERSION}" \
    && test "$(dsh --version)" = "${DSH_VERSION}" \
    && test "$(pnpm --version)" = "${PNPM_VERSION}" \
    && npm cache clean --force

FROM ${NODE_IMAGE} AS plugin-installer

WORKDIR /opt/dsh-onebot

COPY dsh-onebot/package.json dsh-onebot/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && npm cache clean --force

COPY dsh-onebot/ ./

FROM ${NODE_IMAGE}

ARG APP_VERSION=0.2.0
ARG DSH_VERSION
ARG IMAGE_REVISION=unknown

LABEL org.opencontainers.image.title="DSH OneBot bot" \
      org.opencontainers.image.description="DeepSeek Harness Web profile with the local OneBot v11 self-programming bot bundle" \
      org.opencontainers.image.source="https://github.com/BaiMeow/dsh-wishbot" \
      org.opencontainers.image.version="${APP_VERSION}" \
      org.opencontainers.image.revision="${IMAGE_REVISION}" \
      io.dsh.version="${DSH_VERSION}"

RUN sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install --yes --no-install-recommends \
      ca-certificates \
      curl \
      git \
      jq \
      less \
      procps \
      python3 \
      ripgrep \
      tini \
      tzdata \
    && rm -rf /var/lib/apt/lists/*

COPY --from=dsh-installer /usr/local/lib/node_modules/@deepseek-ai/dsh /usr/local/lib/node_modules/@deepseek-ai/dsh
COPY --from=dsh-installer /usr/local/lib/node_modules/pnpm /usr/local/lib/node_modules/pnpm
COPY --from=plugin-installer /opt/dsh-onebot /opt/dsh-onebot

COPY deploy/onebot.overlay.patch.yml /opt/dsh-onebot/overlay.patch.yml
COPY deploy/scripts/dsh-container /usr/local/bin/dsh-container
COPY deploy/scripts/dsh-entrypoint /usr/local/bin/dsh-entrypoint
COPY deploy/scripts/dsh-web-relay.cjs /usr/local/bin/dsh-web-relay.cjs
COPY deploy/scripts/dsh-probe.cjs /usr/local/bin/dsh-probe.cjs

RUN chmod 0755 \
      /usr/local/bin/dsh-container \
      /usr/local/bin/dsh-entrypoint \
      /usr/local/bin/dsh-web-relay.cjs \
      /usr/local/bin/dsh-probe.cjs \
    && ln -sf ../lib/node_modules/@deepseek-ai/dsh/lib/bin.js /usr/local/bin/dsh \
    && ln -sf ../lib/node_modules/pnpm/bin/pnpm.cjs /usr/local/bin/pnpm \
    && ln -sf ../lib/node_modules/pnpm/bin/pnpx.cjs /usr/local/bin/pnpx \
    && test "$(dsh --version)" = "${DSH_VERSION}" \
    && mkdir -p /home/node/.dsh /workspace \
    && chown -R node:node /home/node/.dsh /workspace

ENV DSH_HOME=/home/node/.dsh \
    HOME=/workspace \
    DSH_WEB_PORT=3080 \
    DSH_TELEMETRY_DISABLED=1 \
    NARB_DISABLE_NATIVE_CACHE=1

USER node
WORKDIR /workspace

EXPOSE 3080 8765

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/dsh-entrypoint"]
# The standalone image uses the env-driven overlay; Helm mounts its own
# ConfigMap-rendered overlay and replaces these arguments.
CMD ["--patch", "/opt/dsh-onebot/overlay.patch.yml"]
