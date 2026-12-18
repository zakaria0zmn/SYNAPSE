# Gemini workspace previews

In the direct MCP workspace profile, a client can request a text excerpt or read an image. Neither operation requires enabling commands, writing to the workspace, or granting owner access.

| Task | Tool | Result |
| --- | --- | --- |
| Read a text excerpt | `artifact_inspect` | Set `preview_bytes` explicitly. For supported text files the excerpt appears in the tool's text response, labeled as untrusted file content. The default is metadata only. |
| Inspect an image | `workspace_image_read` | Returns a native MCP image block followed by text identifying the file, media type, byte count, and SHA-256. Clients that show only text can still identify the file; the text is not a visual description. |

## Try it

After [connecting a workspace](HOSTED_CHAT_SETUP.md#first-workspace-file-check), put a short, non-sensitive `check.txt` and `sample.png` in its `scratch` directory. In the connected chat, ask:

> Call `artifact_inspect` in workspace `scratch` with `items: [{"path":"check.txt"}]` and `preview_bytes: 128`. Show the returned excerpt.

> Call `workspace_image_read` in workspace `scratch` for `sample.png`. Tell me whether you actually see the image or only its metadata.

Use workspace-relative paths. The image reader accepts PNG, JPEG, GIF, or still WebP; its default size limit is 2 MiB, with an explicit maximum of 4 MiB. Image data is returned to the connected client, so only select files you intend to share with it. The [owner and hosted catalogs](../gateway/docs/TOOL_CATALOG.md) are unchanged.

## What was checked

The [local regression suite](../gateway/tests/phase12-gemini.test.ts) exercises the gateway through MCP using disposable workspace files. To run it from `gateway/` after installing dependencies, use `bun test tests/phase12-gemini.test.ts`. These checks establish what the gateway returns; they do not test the Gemini interface.

In a separate earlier run, the operator reported that Gemini web and Android both showed the requested text excerpt and the image's metadata. Neither showed the test image inline. That observation does not establish where the image was lost or what other clients will render. The public revision was not deployed for this review.

Coding-agent checks use a local test process, not an external provider. A workspace limits paths accepted by the file tools; a shell or configured agent still runs with the gateway account's operating-system permissions. This change adds neither an OS sandbox nor a public image-hosting endpoint.
