ARG SANDBOX_TOOLS_IMAGE=docker.io/cloudflare/sandbox:1.0.3@sha256:fc1740c3cba26461f0ab1771287c84018ab2cca43a70ebb823087c85d780aaec
FROM ${SANDBOX_TOOLS_IMAGE} AS sandbox-tools
FROM docker.io/oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS bun-binary

FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e
COPY --from=sandbox-tools /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim
COPY --from=bun-binary /usr/local/bin/bun /usr/local/bin/bun

# The v1 package launches this helper for every Files and DirectoryBackup
# operation. Keep its presence executable as a build-time image contract so a
# stale or incompatible tools image cannot reach production as a broken body.
RUN chmod 755 /usr/local/bin/sandbox-shim \
	&& test -x /usr/local/bin/sandbox-shim

RUN apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates curl git gnupg python3 ffmpeg build-essential util-linux ripgrep tini \
    && mkdir -p -m 755 /etc/apt/keyrings \
    && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
        -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
    && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
        > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends gh \
    && rm -rf /var/lib/apt/lists/* \
    && git --version \
    && gh --version \
    && node --version \
    && npm --version \
    && ln -s bun /usr/local/bin/bunx \
    && test "$(bun --version)" = "1.5.0"

ENV HOME=/home/tedi
ENV TEDIX_WORKSTATION_HOME=/home/tedi
ENV TEDIX_WORKSTATION_DIR=/home/tedi/workstation
ENV TEDIX_WORKSTATION_REPOS_DIR=/home/tedi/workstation/repos
ENV GH_PROMPT_DISABLED=1
ENV GCM_INTERACTIVE=Never
ENV GIT_ASKPASS=/bin/false
ENV GIT_TERMINAL_PROMPT=0
# The runtime adds the HTTPS interception CA to this bundle after start.
ENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt
ENV REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt
ENV BUN_INSTALL_CACHE_DIR=/home/tedi/workstation/cache/package-managers/bun

# Native exec inherits PATH only. Save the public workstation defaults for
# command launches without copying the container's runtime environment.
RUN node -p 'JSON.stringify(Object.fromEntries(process.argv.slice(1).map(key => [key, process.env[key]])))' \
    HOME TEDIX_WORKSTATION_HOME TEDIX_WORKSTATION_DIR TEDIX_WORKSTATION_REPOS_DIR \
    GH_PROMPT_DISABLED GCM_INTERACTIVE GIT_ASKPASS GIT_TERMINAL_PROMPT \
    NODE_EXTRA_CA_CERTS REQUESTS_CA_BUNDLE BUN_INSTALL_CACHE_DIR \
    > /usr/local/share/tedix-command-env.json

RUN mkdir -p /home/tedi/.config/gh \
    && mkdir -p /workspace/repos \
    && rm -rf /home/tedi/workstation \
    && ln -s /workspace /home/tedi/workstation \
    && chmod -R a+rX /home/tedi

WORKDIR /home/tedi/workstation

ENTRYPOINT ["/usr/bin/tini", "--", "sleep", "infinity"]
