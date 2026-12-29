ARG SANDBOX_TOOLS_IMAGE=docker.io/cloudflare/sandbox:1.0.3@sha256:fc1740c3cba26461f0ab1771287c84018ab2cca43a70ebb823087c85d780aaec
FROM ${SANDBOX_TOOLS_IMAGE} AS sandbox-tools
FROM docker.io/oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS bun-binary

FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214
COPY --from=sandbox-tools /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim
COPY --from=bun-binary /usr/local/bin/bun /usr/local/bin/bun
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git && rm -rf /var/lib/apt/lists/*
RUN ln -s bun /usr/local/bin/bunx && test "$(bun --version)" = "1.5.0" && node --version
# Dependencies first: the installed node_modules layer (about 1.2 GB) stays
# cached, and already in the registry, until the template's manifest, lockfile
# or patches change. Template source edits rebuild and push only the small
# layers below, instead of a fresh install on every CMS deploy.
WORKDIR /workspace
COPY templates/tedix/package.json templates/tedix/bun.lock* ./
COPY templates/tedix/patches/ ./patches/
RUN bun install
COPY templates/ /workspace-templates/
# Tenant workspaces are standalone copies: bake canonical shared source links as bytes.
RUN cp -aL /workspace-templates /workspace-templates-materialized && rm -rf /workspace-templates && mv /workspace-templates-materialized /workspace-templates
COPY templates/tedix/ ./
CMD ["sleep", "infinity"]
