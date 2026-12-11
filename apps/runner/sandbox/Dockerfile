# The runner's sandbox: project tools, pnpm, jq, the Claude Code and Codex CLIs with or-agent,
# which runs them interactively in the run's builder and reviewer tabs, and for UI
# runs a browser on a virtual display with a view-only viewer (or-viewer) and Playwright CLI.
# Built per host for its own architecture each time a run's runner starts. `ctrl run serve` passes the
# agents' and Playwright CLI's current release versions, so their layer rebuilds whenever one has a
# new release; a plain @latest would stay cached at the first build's versions.
FROM node:26-trixie-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends git python3 ca-certificates curl ripgrep jq procps \
  && rm -rf /var/lib/apt/lists/*
# The UI run's browser and viewer: Chromium on Xvfb, shown by x11vnc through noVNC and websockify.
RUN apt-get update \
  && apt-get install -y --no-install-recommends chromium xvfb x11vnc novnc websockify \
    fonts-liberation fonts-noto-color-emoji \
  && rm -rf /var/lib/apt/lists/*
# No GitHub CLI and no GitHub credential: the Run object pushes and opens the PR, outside the
# sandbox.
# The orchestrator's own tests call Beads, sops, and age, so a run on the orchestrator can run
# its check. Same versions as flake.nix, checked against their release checksums.
RUN arch="$(dpkg --print-architecture)" \
  && case "$arch" in \
    arm64) bd=f4ee6eb3ec79bb2d7eb9d717c73efbcb6fa763cc70f726b4d055b72afdd68ad5 \
      sops=53b0abacd38ef1b12a66d6c100956691b9cefce018d91f81e73ddf7438b94d77 \
      age=6b8dc4333c53a5a57c9e5834e3a48f92605d7154014cd07269ff3327db5d37f4 ;; \
    amd64) bd=175c26904bde3ff9168d2282ff6b56f17b17f60c22fa5acb3dacc9fb3465303a \
      sops=e5bec3346a873ae91d871550f3e698c1aad962aff462a080e40f25fde17fef6b \
      age=cbe24006683f8eb669266162894b9a522a1af52f2665fbc63a4bb032ed26ac10 ;; \
  esac \
  && cd /tmp \
  && curl -fsSLo bd.tgz "https://github.com/gastownhall/beads/releases/download/v1.3.4/beads_1.3.4_linux_$arch.tar.gz" \
  && curl -fsSLo sops "https://github.com/getsops/sops/releases/download/v3.13.3/sops-v3.13.3.linux.$arch" \
  && curl -fsSLo age.tgz "https://github.com/FiloSottile/age/releases/download/v1.3.2/age-v1.3.2-linux-$arch.tar.gz" \
  && printf '%s  bd.tgz\n%s  sops\n%s  age.tgz\n' "$bd" "$sops" "$age" | sha256sum -c - \
  && tar -xzf bd.tgz bd && tar -xzf age.tgz age/age age/age-keygen \
  && install -m755 bd sops age/age age/age-keygen /usr/local/bin/ \
  && rm -rf /tmp/*
# pnpm from its standalone release binary (Node 26 images ship no corepack).
RUN arch="$(dpkg --print-architecture | sed 's/amd64/x64/')" \
  && mkdir -p /usr/local/lib/pnpm \
  && curl -fsSL "https://github.com/pnpm/pnpm/releases/latest/download/pnpm-linux-$arch.tar.gz" \
    | tar -xz -C /usr/local/lib/pnpm \
  && ln -s /usr/local/lib/pnpm/pnpm /usr/local/bin/pnpm
ENV PNPM_HOME=/usr/local/share/pnpm
ENV PATH=$PNPM_HOME/bin:$PATH
# Playwright CLI attaches to the running Chromium over DevTools, so it downloads no browser.
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
ARG CLAUDE_CODE_VERSION=latest
ARG CODEX_VERSION=latest
ARG PLAYWRIGHT_CLI_VERSION=latest
RUN pnpm add -g --allow-build=@anthropic-ai/claude-code --allow-build=@openai/codex \
    "@anthropic-ai/claude-code@$CLAUDE_CODE_VERSION" "@openai/codex@$CODEX_VERSION" \
    "@playwright/cli@$PLAYWRIGHT_CLI_VERSION" \
  && pnpm store prune
COPY or-viewer or-dev or-agent or-sandbox /usr/local/bin/
# or-sandbox's source, which the image's Node runs as it is: the runner's tool inside the sandbox.
COPY package.json /opt/or-sandbox/
COPY src /opt/or-sandbox/src
# Agents run as the image's non-root `node` user (uid 1000); Claude Code refuses to bypass its
# permission prompts as root.
# pnpm installs the version a project's packageManager pins into its package-manager store, so
# that store belongs to the agents' user.
RUN mkdir -p /workspace "$PNPM_HOME/package-manager-store" \
  && chown -R node:node /workspace "$PNPM_HOME/package-manager-store"
WORKDIR /workspace
CMD ["sleep", "infinity"]
