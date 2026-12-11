---
name: delivery-start
description: Start or resume a traceable UI Forge delivery run from a desktop Agent conversation using the project's assembled MCP services.
---

Use the workflow MCP as the run record. Call `create_draft` or load the supplied draft or run ID. Use the requirements skill to capture decisions in the draft, then call `validate_draft`. Show the project platform, task order, mandatory checks, revision and GitHub target before asking the human to authorize execution.

After explicit approval, pass the saved draft ID, version and revision hash to `approve_and_start`. Return the run ID and the panel link with `?run=<runId>`. Use `run_status` to summarize changes or diagnose a hold. Pause protects future dispatches. Stop targets one current job. On quota or reassignment, use the human's selected profile and preserve the previous attempt.
