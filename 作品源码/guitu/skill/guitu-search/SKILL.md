---
name: guitu-search
description: Use the Guitu Radar SPM search model and MCP tools for explainable missing-person search planning.
---

# Guitu Radar search planning

Use the local `/api/lab/*` interfaces or `/mcp` tools when a search plan is needed.

- Treat `SPM-1.1` as an explainable rules-and-probability model. Present `poa`, `poaInitial`, `pod`, and POS values as 0..1 decimals.
- The search map uses an 11 by 11 grid of 450 m squares. IDs run west to east by letter (`A` through `K`) and north to south by number (`1` through `11`), such as `A1` at the northwest and `K11` at the southeast.
- A recorded preset is zero external calls. A live run may call reverse geocoding, weather, nearby search, and walking or driving routes, with at most nine external calls.
- Send the complete current `searched` list on every update. Use `pod` as the cumulative discovery probability for that segment. Sending an empty list reverses earlier updates.
- For stateless MCP updates, carry `outsidePoaInitial` from `guitu_search_map` unchanged with the returned `segments`. Do not feed a posterior `outsidePoa` back as the initial outside probability.
- `headingDeg: null` means unknown. Omitting the field preserves the prior heading. `"live"` weather on update reuses the scene weather and never performs a new call.
- Read `coveredPoa`, `sweepMin`, `walkMin`, `reasons`, and `pipeline` together. Hazard points are reminders for safety and are excluded from probability.
- Combine with 高德 maps MCP tools for fresh routing only when the scene is live. Keep the SPM explanation and external source labels in the response.
- State the model limits. It is not a substitute for emergency services, and the current evidence includes synthetic simulations and recorded routes.

The local Guitu MCP endpoint is `/mcp`. Its tools are `guitu_assess_risk`, `guitu_search_map`, `guitu_update_search`, and `guitu_say_direction`. The search tool is local by default. Combine it with Amap MCP only when fresh Amap data is needed, and label the source of each result.

For direct JSON-RPC use, call `initialize`, `notifications/initialized`, `tools/list`, then `tools/call`. Missing `Origin` is accepted. A present origin must be same-origin.
