# Read an image on Linux

SYNAPSE can return a screenshot you already saved. The Linux gateway does **not** capture the desktop, operate native windows, or start a managed Firefox session.

| Direct MCP profile | What works |
| --- | --- |
| Workspace (recommended) | Put your chosen image in the named workspace. With `bridge.read`, call `fs_read_bytes` with e.g. `{"workspace":"scratch","path":"sample.png"}`. This returns base64, **not** a native image block. For a larger file, use its next offset and version token until EOF. |
| Existing owner profile | With `bridge.read`, call `visual_image_read` on the chosen file. The response includes a native MCP image block and a SHA-256 digest. Default limit 4 MiB; maximum 8 MiB. The client decides how to display it. |

Do not switch a workspace gateway to owner just to view a screenshot: owner reads run with the operating-system account's permissions. A hosted image card is a separate client/adapter feature, not part of this direct test.

## What was checked

At source revision `6e3a025` on Debian 13 x86-64 with Bun 1.4.0, a separate, disposable headless Firefox 153.0 instance rendered four solid quadrants on an offline 320 × 180 test page. All 57,600 decoded pixels matched. The PNG was 1,058 bytes (SHA-256 `46b4e13013c5c8d9ef7e248fea7fd883ef7bfaac44cf759123c4d2b265858af8`). This was a browser page screenshot, not a desktop capture.

The unmodified gateway returned those exact bytes through authenticated loopback MCP in both profiles, in the formats above. The owner reader refused a too-small byte limit and a non-image fixture. Both gateways refused unauthenticated and revoked grants. No installed service, real user window, or hosted client was involved.

## What native capture would need

- **Wayland:** An interactive desktop with the session bus and a compatible portal backend. The [Screenshot portal](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.Screenshot.html) v3 can request a user-selected window when its advertised targets include Window. On older backends, the interactive hint alone does not restrict capture to one window. An alternative is a single user-selected WINDOW via the [ScreenCast portal](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.ScreenCast.html), if supported, with no persistent grant. A future implementation would need to prove successful selection, cancellation without image data, and cleanup, with no silent whole-screen fallback.
- **X11:** Do not attach to a personal X display for an automated fixture. A separate virtual X server (e.g. Xvfb) containing only the test window, private display authorization and no network listener can test an isolated capture path. Normal trusted [X clients](https://www.x.org/guide/communication/) are not automatically limited to their own windows.

Neither path is implemented or qualified in this release. The test runner had no desktop session and no Xvfb on PATH. A headless page screenshot does not count as evidence for either path.
