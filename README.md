# agent-orchestrator

Experimental, in active development.

You plan an issue with a coding agent and approve it. `ctrl` then dispatches it to a sandboxed run: a builder agent (Claude Code or Codex) works on it, the project's own checks run, a separate reviewer agent reviews the result, and it opens as a pull request into `staging`. Everything is driven from visible [Herdr](https://github.com/herdrdev/herdr) tabs, so you can watch and type to any agent at any time.

## How it's built

`ctrl` is the one CLI for the whole system: you and your planning agent plan, approve and dispatch through it, answer a run's prompts, and close runs, on this machine or on a remote host over SSH.

I built the runner on Cloudflare primitives, with the goal of evolving it into a software factory: a Worker, and per run a Durable Object and a Workflow, served by standalone [workerd](https://github.com/cloudflare/workerd), with the agent in a sandbox container. The split keeps concerns apart. The sandbox holds only the checkout and the agents, with no GitHub credentials. The Durable Object holds the run's state and credentials and does all GitHub work outside the sandbox. Your machine only plans and steers through `ctrl`.

I use it daily on three machines. Because these are the primitives Cloudflare's platform runs on, it can evolve into a software factory and run hosted coding workflows on Cloudflare.

## Architecture

![Architecture: the planning host with the ctrl CLI, the run host with workerd (Worker, Durable Object, Workflow) and the sandbox container, GitHub, and your devices over Tailscale](architecture.svg)

`ctrl` stays on the planning host, where the Beads stores live. For a remote host it reaches the run's runner and tabs over SSH. At dispatch, `ctrl` fetches the project's `staging` commit and picks the orchestrator's runtime commit from GitHub. During the run, only the run's Durable Object talks to GitHub, outside the sandbox: it fetches `staging`, pushes the run's branch and opens the pull request. The sandbox has no GitHub credentials. Previews reach your devices only through Tailscale.

## Quick start

You need:

- [Nix](https://nixos.org/download/) with flakes enabled
- Docker
- [Herdr](https://github.com/herdrdev/herdr), at the version pinned in `flake.nix`, with its server running
- a GitHub token for the runner (a classic token with `repo`, `workflow` and `read:org`)
- Claude Code and Codex logins: the runner stores both, though either can be the builder
- [Tailscale](https://tailscale.com), only to view previews on other devices

From a clean clone:

```sh
mkdir -p "${XDG_CONFIG_HOME:-$HOME/.config}/nix"
echo 'experimental-features = nix-command flakes' >> "${XDG_CONFIG_HOME:-$HOME/.config}/nix/nix.conf"
git clone https://github.com/orosstefan/agent-orchestrator.git
cd agent-orchestrator
nix develop --command ctrl check
```

That runs the checks and tests. Running agents also needs the runner's secrets, stored with `ctrl secrets set` (a GitHub token and the Claude Code and Codex logins), and a project registered with `ctrl projects add`. Then you draft, approve and dispatch issues through `ctrl`; `ctrl --help` lists the commands. `ctrl dispatch` opens a Herdr workspace with tabs for the run, the agents, the checks and the dev server, and the `run` tab asks you for each decision.

## License

MIT, see [LICENSE](LICENSE).
