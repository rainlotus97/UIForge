---
name: delivery-review
description: Independently review a delivery candidate against approved behaviors and candidate-bound test evidence.
---

Use a fresh read-only session. Inspect the candidate diff, behavior IDs, API and UI constraints and evidence for the exact SHA. Start with changes that can violate an approved behavior or invalidate required coverage.

Return JSON with `status` and `findings`. Each finding carries `severity`, `summary`, and the affected `path`, `line` and behavior reference where known. Give blocking findings a concrete defect or missing gate. Keep informational notes distinct from blockers. Report gaps in evidence and retain the candidate ID for traceability.
