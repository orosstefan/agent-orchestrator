// ctrl's usage text: printed for --help, and for arguments no command takes.
export const usage = `Usage:
  ctrl check [--all | --integration]
                            Check the orchestrator: formatting, lint, type checks, and tests, for what
                            changed since the merge base with main, and the runner's integration
                            suite (needs Docker) when the change reaches it. --all checks
                            everything. --integration runs only the integration suite, never from
                            the cache.
  ctrl test <file…> [--name <pattern>]
                            While editing: run a spec, or every spec that imports a source file,
                            in whichever project holds it. An integration spec of the runner
                            builds the Worker, then runs alone, never from the cache; it needs
                            Docker. --name runs only the tests whose name matches.
  ctrl projects             List the projects, their workspaces, and the project roots searched.
  ctrl projects add <folder> --prefix <PREFIX>
                            Create the Beads store of a git repository directly inside a project
                            root, with that issue prefix and no Dolt remote. Review its commit.
  ctrl draft <file.json|->  Save one draft in its project's Beads store. Use - for stdin.
  ctrl approve <project> <issue-id> [--yes]
                            Review and approve an issue, or an epic with its children. --yes
                            approves without asking, once the person approved the read-back.
  ctrl issues <project> [--watch]
                            List the project's issues with bd list --pretty.
  ctrl dispatch <project> <issue-id> [--host <host>] [--builder claude|codex] [--reviewer claude|codex]
                  [--resolver claude|codex] [--repairs <0-10>] [--base <commit>] [--no-publish]
                            Run an approved, ready issue from staging in its own Herdr workspace.
                            --base starts it from a commit of the project's own repository
                            instead, without fetching staging. --no-publish ends it as reviewed
                            once its review passes: nothing is pushed and no PR opens; ctrl close
                            removes it.
                            --repairs sets the repair turns for failed checks and, separately,
                            for blocking reviews, per round (default 3; 0 always stops at the gate).
                            A host keeps at most OR_MAX_RUNS runs active (default 3, from dispatch
                            until ctrl close): past it a single issue is refused, naming the active
                            runs, and an epic's remaining children are listed as waiting. Each
                            sandbox is limited to the Docker VM's CPUs and memory divided by
                            OR_MAX_RUNS, and OR_CPUS in it sizes Nx and vitest.
  ctrl trace <project> <issue-id>
                            Print the issue's spans as a timeline: draft, approve, dispatch,
                            close, and every error, from its telemetry folder.
  ctrl logs <project> <issue-id> [--run <n>] [--task <name>] [--follow]
                            Print a run's logs: workerd, the check and dev server logs, each
                            task's output, and the agents' session logs. The latest run's unless
                            --run names another; a live run's through its runner, a closed run's
                            from its telemetry folder. --task prints one task's output, as
                            check-1. --follow streams a live run's logs, and is refused for a
                            closed run.
  ctrl secrets set <NAME> [--project <project>] [--host <host>]
                            Store a runner secret on the host, from a hidden prompt or stdin.
                            With --project, one of the project's development keys, which its
                            runs on that host get in every sandbox command.
  ctrl secrets list [--project <project>] [--host <host>]
                            List the names of the host's runner secrets, or the project's keys.
  ctrl run follow <run-id> [--host <host>]
                            The run tab: print the run's steps, and answer it when it waits.
  ctrl run serve <run-id>   The workerd tab: build the runner and run the run's workerd in the
                            foreground, with the runner's secrets.
  ctrl run agent <run-id> builder|reviewer|resolver
                            An agent tab: run the builder's, reviewer's, or resolver's CLI in the
                            sandbox, and hand it each turn.
  ctrl run logs <run-id> checks|dev
                            A log tab: follow the sandbox's checks or dev server log.
  ctrl run shell <run-id>   The shell tab: a shell in the sandbox's checkout.
  ctrl run answer <run-id> <verb> [text] [--host <host>]
                            Answer the run's open prompt: approve, retry <guidance>, accept,
                            or abandon. finish prints the ctrl close command. Without --host,
                            a run not on this machine is found from its issue's run host.
  ctrl run ask <run-id> <text> [--host <host>]
                            Ask the builder for a change to the run's open PR, as if typed in
                            its tab: only at the PR prompt, while the builder is in no turn. A
                            turn that changes files goes through the check and review to the PR.
  ctrl preview serve        The host's preview gateway, for viewer links through Tailscale
                            (loopback behind tailscale serve; see the README).
  ctrl close <project> <issue-id> [--keep-open | --force]
                            After the PR merges: verify the merge, stop the run's runner, sandbox,
                            and workspace, and close the issue. --keep-open stops the run and
                            reopens the issue. --force closes without verifying, for a run whose
                            runner cannot start.

A project is a folder directly inside a project root that holds a Beads store, named by its
folder. OR_PROJECT_ROOTS lists the roots, separated by ':'; by default the one root is the
folder that holds the orchestrator checkout.
A host is a saved Herdr machine (herdr machine list); without --host, this machine. ctrl runs
there through SSH, with the ctrl of the run's runtime, as herdr --machine does: run follow, run answer,
and secrets whole, and for dispatch and close what the run needs on its host:
  ctrl host call <run-id> <METHOD> <path>   the run's runner API, the body on stdin
  ctrl host wait <run-id> <seconds>         until the run's runner answers
  ctrl host stop <run-id> [<container>]     the run's workerd, folder, and egress sidecar
  ctrl host spans <run-id>                  the spans recorded in the run's folder there
  ctrl host logs <run-id>                   the sandbox's logs, redacted with this host's secrets
  ctrl host workerd-log <run-id>            what the run's workerd printed there
  ctrl host check [<host>]                  whether a host can run a runner, with each failure's fix
  ctrl host docker                          whether Docker answers
  ctrl host preview                         whether the host's preview gateway runs
  ctrl host failure <run-id>                why the run's workerd tab failed to start, if it did
  ctrl host secrets set <NAME> --project <p>   store a project's key there (ctrl secrets --project)
  ctrl host secrets list --project <p>         the names of a project's keys there
The runner runs the project's package.json scripts: check to verify, dev for previews.`;
