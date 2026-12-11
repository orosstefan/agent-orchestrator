# Test sandbox for the runner's integration tests: the real image's tools and renderer, with fake
# `claude` and `codex` commands that follow a scenario in the checked-out repo's .fake/ folder,
# and a fake `or-viewer` without a browser. "GitHub" is the fake on the host, which only the Run
# object reaches.
# Build context: apps/runner.
FROM node:26-trixie-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends git python3 ca-certificates curl jq procps socat websockify \
  && rm -rf /var/lib/apt/lists/*
COPY sandbox/or-agent /usr/local/bin/or-agent
COPY sandbox/or-dev /usr/local/bin/or-dev
COPY sandbox/or-sandbox /usr/local/bin/or-sandbox
COPY sandbox/package.json /opt/or-sandbox/
COPY sandbox/src /opt/or-sandbox/src
COPY tests/integration/sandbox/fake-viewer /usr/local/bin/or-viewer
COPY tests/integration/sandbox/fake-agent /usr/local/bin/fake-agent
RUN ln -s fake-agent /usr/local/bin/claude && ln -s fake-agent /usr/local/bin/codex \
  && mkdir -p /workspace \
  && chown -R node:node /workspace
WORKDIR /workspace
CMD ["sleep", "infinity"]
