# Gemini compatibility: Phase 11

These results come from a separate Phase 11 qualification gateway. They extend the earlier [lab-only record](VERIFICATION.md#gemini-web-lab), but do not qualify a fresh deployment of this public revision or certify every tool in a discovered catalog.

| Surface | What the qualification established | Limit |
| --- | --- | --- |
| Gemini web, lab profile | The client linked using OAuth dynamic registration, authorization code with PKCE, and token refresh. It discovered four tools and called all four: `ping`, `echo`, `get_counter`, and `increment_counter`. | Refresh was observed on the lab profile. The counter was disposable. |
| Gemini web, workspace profile | Discovery returned 50 tools. The recorded run called `bridge_info`, `fs_read`, `inspect_batch`, `artifact_inspect`, `fs_write`, and `exec` on fixtures. The batch call exercised a `oneOf` schema; a read outside the workspace was rejected. | Discovery does not mean all 50 tools ran. Artifact inspection returned metadata, not an inline image. |
| Local workspace fixtures | Separate checks covered file editing and search, artifact registration and listing, duplicate job submission with the same idempotency key, job polling after a simulated reconnect, and permission and deletion-confirmation checks. | These were local protocol checks, not additional Gemini UI trials. |
| Gemini Android, workspace profile | The operator reported 9 of 9 workspace checks passed. | Not independently repeated here. Inline artifact image preview was not observed. |
| Owner profile | The qualification inspected the schemas of 73 tools offline. | No live Gemini owner-profile qualification. In particular, the owner-only PDF editing and native image tools were not tested through Gemini. |

## Client behavior that matters

- A chat error appeared after a counter write had already succeeded. Check the result before retrying a write; for jobs, reuse the original idempotency key and check job status.
- The client did not consistently prompt separately for each write. Keep permissions, workspace boundaries, and required confirmations on the server.
- Disconnecting the app did not produce a server revocation request in the observed run. Revoke access server-side when ending a grant.
- Reconnecting to a fresh server database reused a cached client registration in one trial. Removing and adding the connection again completed registration.

## Image preview boundary

`artifact_inspect` provides metadata and a bounded text preview for supported text files. It does not return native MCP image content for binary images. Source inspection showed that `visual_image_read` implements native MCP image output and is restricted to the owner profile. The separate ChatGPT preview adapter is not part of Gemini's direct MCP connection.

This documentation update does not add runtime code or qualification tests. The results above were recorded during Phase 11, not rerun against a live service for publication. [Phase 12](PHASE12_GEMINI_QUALIFICATION.md) adds a workspace image reader with a text fallback; it does not change these historical results.
