# Keep the Linux gateway running at login

This is an optional **systemd user service**, not a system or root service. It keeps the local gateway available while your user manager is running. It does not expose a port on your network, install a tunnel, create a hosted connector, or configure a startup service for anyone else.

Use a Linux distribution with systemd 240 or later, a working user manager (`systemctl --user status`), and [Bun](https://bun.sh/docs/installation). Run the steps as your ordinary user, without `sudo`. If you only need a foreground gateway or your system has no user manager, follow the [Linux setup guide](LINUX_SETUP.md) instead.

## Prepare the files

The unit expects Bun at `$HOME/.bun/bin/bun`, your checkout at `${XDG_DATA_HOME:-$HOME/.local/share}/synapse`, and configuration at `${XDG_CONFIG_HOME:-$HOME/.config}/synapse/gateway.json`. The user manager must see the same XDG directories as your terminal. If you use a different Bun install or checkout, edit the **installed copy** so `ExecStart` and `WorkingDirectory` point to the right paths. Use absolute paths (or systemd specifiers), not shell variables or `~`.

Choose a new destination; if it already holds your checked-out SYNAPSE version, skip the clone. No command below overwrites an existing gateway config.

```sh
umask 077
synapse_dir="${XDG_DATA_HOME:-$HOME/.local/share}/synapse"
service_cfg="${XDG_CONFIG_HOME:-$HOME/.config}/synapse"
user_units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
bun_bin="$HOME/.bun/bin/bun"

git clone https://github.com/zakaria0zmn/SYNAPSE.git "$synapse_dir"
cd "$synapse_dir/gateway"
"$bun_bin" install --frozen-lockfile --ignore-scripts
"$bun_bin" run src/cli.ts selftest

install -d -m 700 "$service_cfg" "$user_units"
"$bun_bin" run src/cli.ts init --config "$service_cfg/gateway.json" --profile lab
```

The fresh lab binds `127.0.0.1` and does not allow shell commands. Keep the config and its adjacent data directory private. If the port is in use, leave `host` at `127.0.0.1` and set both `port` and `publicUrl` to the same available port (for example, `8788` and `http://127.0.0.1:8788`). The unit rejects any nonloopback bind and any mismatched HTTP origin. For a separately configured secure connector, `publicUrl` can instead be a bare HTTPS origin like `https://gateway.example.com` (no credentials, path, query or fragment); the actual listener still binds only to loopback. The unit does not provide that HTTPS transport. The service ignores the gateway’s `BRIDGE_*` configuration overrides. Stop any foreground gateway sharing this config **before** starting the service.

If you intend to use commands, start with a separate new `workspace` config instead of `lab` and follow [the workspace setup](LINUX_SETUP.md#enable-commands-in-one-disposable-workspace) before installing the unit. Give only a trusted local client scoped access. Command execution is not an OS sandbox; it runs with the service user's existing permissions. Do not add credentials to the unit, journal or command line.

## Start, check, and stop

Read the shipped unit and review the destination before copying it. If a unit named `synapse.service` already exists in your user manager, do not overwrite it.

```sh
install -m 644 contrib/systemd/synapse.service "$user_units/synapse.service"
systemd-analyze --user verify "$user_units/synapse.service"
systemctl --user daemon-reload
systemctl --user start synapse.service
systemctl --user status synapse.service
curl --fail --silent --show-error http://127.0.0.1:8787/health
```

Use your selected port in the health check. A healthy local listener is not evidence of a hosted connection or authenticated MCP access. For the latter, use a [local scoped token and MCP client](LINUX_SETUP.md#first-authenticated-command).

If you want it to start at subsequent logins, run `systemctl --user enable synapse.service`. Do not enable lingering for normal login-based use. Without a user manager active, the gateway is unavailable; sign-out behavior can vary by distribution and local policy.

- Logs: `journalctl --user -u synapse.service -n 50`. Do not paste unreviewed logs publicly.
- Restart after an authorized config change: `systemctl --user restart synapse.service`.
- If the port is occupied: stop this unit, confirm the conflicting listener yourself, choose an unused port as above, then `systemctl --user reset-failed synapse.service` and start again. Don't kill unrelated processes. For an [owner-stopped latch](GATEWAY_SETUP.md), explicitly resume the same config first with `"$bun_bin" run src/cli.ts owner-resume --config "$service_cfg/gateway.json"` from the gateway directory.
- Stop and disable: `systemctl --user disable --now synapse.service`. To uninstall, remove only the installed unit and run `systemctl --user daemon-reload`. Leave the config and database intact unless you have separately decided to remove them. Stopping or uninstalling does not revoke previously minted credentials.

The unit gives the gateway up to 15 seconds to stop, sends the initial termination signal to the gateway process only, and lets systemd kill remaining processes still in the unit's cgroup. It cannot roll back command effects or stop anything outside that cgroup.

### Qualification boundary

The unit passed offline validation with systemd 257. Debian 13 with Bun 1.4.0 ran the exact guarded foreground entry point, including loopback health, occupied-port safety, termination and restart. A live systemd user manager and sign-in start on an installed desktop were not available for this check.

[Foreground Linux setup](LINUX_SETUP.md) · [Tool catalog](TOOL_CATALOG.md)
