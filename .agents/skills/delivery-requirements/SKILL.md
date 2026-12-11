---
name: delivery-requirements
description: Turn human decisions about requirements, flows, APIs, UI and acceptance into a versioned delivery draft and task graph.
---

Start with user-observable behaviors. For each, record the original requirement, state and error flows, an API decision, a UI decision and acceptance case IDs. Use OpenAPI for operation IDs and shared enumerations. Use pinned UI Forge component instances and IR node IDs for UI bindings. For an existing host, record the route and what must regress correctly. Use a pure component task and fixture data for Canvas rendering.

Ask the human to own the assertion for each case. Give each case a check, owner, expected result and executable steps or a matching trusted project test binding. Split implementation by owned paths and explicit dependencies. Update the existing draft revision with `update_draft`, and use `validate_draft` to surface missing data and ownership conflicts. Show draft changes and wait for approval before a delivery start.
