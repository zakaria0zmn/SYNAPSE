# SYNAPSE tool catalog

Generated from the real gateway MCP handlers and the generic hosted Worker in memory. Discovery registers descriptors; access profile, token scope, local host prerequisites, and client policy still decide whether an operation can run.

| Surface | Descriptors | What the list includes |
| :--- | ---: | :--- |
| Local gateway lab | 4 | Isolated ping, echo, and a synthetic test counter. |
| Direct MCP: workspace | 53 | Named workspace operations, subject to that workspace’s settings. |
| Direct MCP: owner | 75 | 52 shared descriptors and 23 owner-only descriptors. Owner runs under the account starting the gateway; this is not OS sandboxing. |
| Generic hosted adapter | 80 | 75 baked gateway descriptors plus five adapter-specific entries. |
| Generic hosted adapter (optional legacy exports flag) | 81 | Same catalog plus one additional file-saving descriptor. |

## Lab

`echo`, `get_counter`, `increment_counter`, `ping`. The repository’s separate stdio demo has the same four names and its own session-only counter.

## Direct workspace and owner tools

The two profiles share 52 descriptors. Workspace image reads use a separate bounded tool; the owner profile keeps its existing visual tool. Missing credentials, prerequisites, attached devices, or configured coding agents aren’t cured by a descriptor appearing in the list.

| Token scope / profile | Count | Tool names |
| :--- | ---: | :--- |
| Workspace only: `bridge.read` | 1 | `workspace_image_read` |
| Workspace + owner: `bridge.read` | 24 | `agent_list`, `artifact_get`, `artifact_inspect`, `artifact_list`, `bridge_info`, `fs_glob`, `fs_list`, `fs_read`, `fs_read_bytes`, `fs_read_many`, `fs_stat`, `fs_upload_status`, `grep`, `inspect_batch`, `patch_plan`, `project_discover`, `project_list`, `project_overview`, `project_search`, `search_cancel`, `search_list`, `search_next`, `search_start`, `symbol_lookup` |
| Owner only: `bridge.read` | 15 | `git_diff`, `git_log`, `git_repo_info`, `git_staged_summary`, `git_status`, `git_worktrees`, `pdf_read`, `visual_image_read`, `visual_session_events`, `visual_session_get`, `visual_session_list`, `workflow_events`, `workflow_get`, `workflow_list`, `workflow_validate` |
| Workspace + owner: `bridge.write` | 16 | `artifact_register`, `artifact_remove`, `artifact_verify`, `fs_delete`, `fs_edit`, `fs_edit_many`, `fs_mkdir`, `fs_move`, `fs_upload_abort`, `fs_upload_begin`, `fs_upload_chunk`, `fs_upload_commit`, `fs_write`, `project_index`, `project_register`, `project_remove` |
| Owner only: `bridge.write` | 6 | `pdf_edit_pages`, `visual_session_close`, `visual_session_open`, `workflow_cancel`, `workflow_resume`, `workflow_submit` |
| Workspace + owner: `bridge.exec` | 11 | `diagnostics_run`, `exec`, `exec_batch`, `job_cancel`, `job_get`, `job_get_many`, `job_list`, `proc_kill`, `proc_list`, `process_send`, `process_start` |
| Owner only: `bridge.exec` | 2 | `goal_exec`, `goal_stop` |
| Workspace + owner: `bridge.agent` | 1 | `agent_run` |
| Owner only: `bridge.agent` | 0 | None |

## Hosted adapter entries

Five additional descriptors: `import_chatgpt_file`, `open_android_upload_picker`, `prepare_private_download`, `upload_android_test_file`, `visual_image_preview`.

Optional legacy export descriptor: `prepare_chatgpt_download`.

The generic Worker must be installed in the operator’s own supported environment and configured with their own protected settings. Some hosted capabilities depend on feature flags or client support; the count is not a claim that every tool has been tested in a hosted conversation. Native Windows, installed-client, live ChatGPT and Gemini qualification are separate.

Recheck this file from the gateway directory: `bun scripts/report-tool-catalog.ts --check`.
