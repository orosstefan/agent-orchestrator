# One run's runner on standalone workerd, as `workerd serve --experimental` runs it in the run's
# workerd tab. `ctrl run serve` writes it into the run's folder with @RUN_DIR@ set to that folder
# and @DOCKER_SOCKET@ to the host's Docker socket, copies the Worker next to it, and points the
# disk services at the folder with --directory-path. The Workflows wiring mirrors what workerd's own
# wrangler.json translator generates (src/workerd/server/cli/wrangler.rs at v1.20261129.1).
using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "runner", worker = .app),
    (name = "runner-do-storage", disk = (path = "/nonexistent", writable = true)),
    (name = "runner-workflows", worker = .workflowsEngine),
    (name = "runner-workflows-storage", disk = (path = "/nonexistent", writable = true)),
  ],
  sockets = [
    # The API, for ctrl and the run's tabs on this host.
    (name = "http", address = "unix:@RUN_DIR@/api.sock", service = "runner",
      http = (injectRequestHeaders = [(name = "x-or-socket", value = "local")])),
    # The run's viewer only. The run tab bridges it to a loopback port, and the host's preview
    # gateway (ctrl preview serve) publishes it through Cloudflare Tunnel.
    (name = "public", address = "unix:@RUN_DIR@/viewer.sock", service = "runner",
      http = (injectRequestHeaders = [(name = "x-or-socket", value = "public")])),
    # A run with a device preview also serves the declared sandbox port on preview.sock (ctrl run
    # serve puts the socket here). The run tab bridges it to the host's Tailscale address.
    # @PREVIEW_SOCKET@
  ],
);

# The binding service for the Workflow "run": the Workflows API over the bundled engine.
const runWorkflow :Workerd.ServiceDesignator = (
  name = "runner-workflows",
  entrypoint = "WorkflowBinding",
  props = (json = "{\"workflow\":\"run\"}"),
);

const app :Workerd.Worker = (
  modules = [(name = "worker.js", esModule = embed "../dist/worker.js")],
  compatibilityDate = "2026-11-01",
  # Node's APIs, which isomorphic-git needs for the Run object's fetch and push, are on by default
  # from this compatibility date.
  compatibilityFlags = ["experimental"],
  bindings = [
    (name = "RUN", durableObjectNamespace = "Run"),
    # Agent logins and the GitHub token: workerd reads them from its environment at start
    # (sops exec-env). Each agent login goes only to the sandbox command that needs it; the
    # GitHub token never enters the sandbox: the Run object fetches, pushes, and calls GitHub's
    # API itself.
    (name = "CLAUDE_CODE_OAUTH_TOKEN", fromEnvironment = "CLAUDE_CODE_OAUTH_TOKEN"),
    (name = "CODEX_AUTH_JSON", fromEnvironment = "CODEX_AUTH_JSON"),
    (name = "GITHUB_TOKEN", fromEnvironment = "GITHUB_TOKEN"),
    # The project's development keys as JSON (ctrl run serve), set in the run's sandbox.
    (name = "PROJECT_ENV", fromEnvironment = "PROJECT_ENV"),
    # The project's dev container containerEnv as JSON (ctrl run serve), set in the run's sandbox.
    (name = "DEV_ENV", fromEnvironment = "DEV_ENV"),
    # The sandbox's CPU limit rounded down (ctrl run serve), for OR_CPUS in the sandbox.
    (name = "OR_CPUS", fromEnvironment = "OR_CPUS"),
    # The device preview's address on the host's Tailscale network (ctrl run serve), for
    # OR_PREVIEW_URL in the sandbox; empty without a preview or without Tailscale.
    (name = "PREVIEW_URL", fromEnvironment = "PREVIEW_URL"),
    (name = "GITHUB_GIT", text = "https://github.com"),
    (name = "GITHUB_API", text = "https://api.github.com"),
    (name = "RUN_WORKFLOW", wrapped = (
      moduleName = "cloudflare-internal:workflows-api",
      innerBindings = [(name = "fetcher", service = .runWorkflow)],
    )),
  ],
  workflowsEngine = (
    actorClass = (name = "runner-workflows", entrypoint = "Engine"),
    workflows = [(className = "RunWorkflow", name = "run", bindingService = .runWorkflow)],
  ),
  durableObjectNamespaces = [
    (className = "Run", uniqueKey = "runner-Run", enableSql = true,
      container = (images = [(name = "sandbox", image = "or-runner-sandbox:local")])),
  ],
  durableObjectStorage = (localDisk = "runner-do-storage"),
  containerEngine = (localDocker = (
    socketPath = "unix:@DOCKER_SOCKET@",
    # Sidecar that routes container egress through workerd; pinned to the Nov 18 build.
    containerEgressInterceptorImage = "docker.io/cloudflare/proxy-everything:a21df5b",
  )),
);

# workerd's bundled Workflows engine. Its instances live on their own disk.
const workflowsEngine :Workerd.Worker = (
  modules = [(name = "workflows.js", bundled = "/workerd/workflows.js")],
  compatibilityDate = "2026-01-01",
  compatibilityFlags = ["workflows_preserve_non_retryable_error_message"],
  bindings = [
    (name = "workflow:run", durableObjectNamespace = (
      className = "miniflare-workflows-run",
      serviceName = "runner",
    )),
    (name = "WORKFLOWS", json = "{\"run\":{}}"),
  ],
  durableObjectStorage = (localDisk = "runner-workflows-storage"),
);
