# Runner

The runner is a Workflow and a Run Durable Object on workerd, one workerd and one Docker sandbox per run.

- The Workflow replays from the top whenever a run resumes. Do side effects only inside `step.do`, give each step a name that is unique and the same on every replay, and retry an operation under a new step name.
- The sandbox's `/workspace` layout belongs to `or-sandbox`. The Worker calls its verbs and reads the one JSON object each prints, and names no sandbox path.
- A secret goes only to the sandbox command that needs it.
