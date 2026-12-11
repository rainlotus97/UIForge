---
name: delivery-test
description: Independently verify an approved candidate through the project test MCP, including real functional checks and evidence gaps.
---

Use a fresh session. Call the test MCP with the approved cases, full candidate SHA and fixed platform. Read each case's actual status and artifacts. Use the component fixture for isolated component behavior and the project host for integration behavior. Report an unavailable environment or unexecuted case with its actual status.

When reviewing machine evidence, report a reproducible defect with its case ID. Return the requested JSON status and summary. Preserve approved expectations and visual baselines. Review full logs and screenshots only when needed.
