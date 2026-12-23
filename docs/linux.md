# Linux server quick start

[English](linux.md) · [繁體中文](linux.zh-TW.md)

Use a Linux host with Docker Engine and the Compose plugin, Bash, flock and access to a Penpot account with password login. No host Node.js, Git, display or browser is required for a packaged installation.

## First connection

1. Download the archive for your CPU architecture and its .sha256 file. Check it with `sha256sum -c filename.tar.gz.sha256`. Extract the archive and open its directory.
2. Run `./setup` in your terminal. Paste the editor link or site URL. Check the login domain before entering your email and hidden password. Register or accept your team invitation in Penpot first if needed. SSO-only sites require an administrator-provisioned login state.
3. Setup reads the file and page names when given an editor URL. Otherwise try `./setup test` later. New installations start read-only without creating shapes or enabling edits. The same command in a source checkout builds the gateway in Docker on first use.
4. For a local stdio client use the absolute path to `setup` as the command with arguments `["connect"]`. For example run `codex mcp add penpot -- "$PWD/setup" connect` from this directory. Choose another name if it already exists.
5. Paste a workspace URL in your AI client and ask it to list the file and pages. The setup probe checks the server. This last step verifies your own client.

Initially only the gateway runs. Official MCP can report unavailable while reads work. Editing runs a full Chromium instance per resident file. Start with `PENPOT_MAX_WORKERS=1` on a small host. The default listener is 127.0.0.1 port 4545. To choose another port on first installation use `GATEWAY_PORT=4546 ./setup`.

## Connect from another machine

- A trusted VM administrator can use stdio with `ssh -T <host> /path/to/setup connect`. Other users do not need Docker access.
- For a separate HTTP client use `./setup add design` and `./setup export design`. Transfer the private `.state/connections/design.json` securely. It contains a bearer credential. Keep it out of chat.
- Forward `ssh -N -L 4545:127.0.0.1:4545 <host>`. Import the settings in a client supporting Streamable HTTP and the Authorization header, or put the token in the client secret store. Adjust ports together. Keep the gateway and plugin off the public internet.

## Operations

| Task | Command |
|---|---|
| Check clients, login and reads | `./setup clients`, `./setup status` |
| Add another agent | `./setup add review`, then `./setup connect review` |
| Authorize a trusted editor | `./setup enable-edit review`, check the account, site and permissions, then type EDIT |
| Disable edits or remove access | `./setup read-only review` or `./setup revoke review` for subsequent requests |
| Renew expired login | `./setup login` with the same account. Reopen files after restart. |
| Stop or start while preserving state | `./setup stop`, `./setup start` |
| Update or revert the gateway image | Finish existing work, extract the new release in place, then run `./setup upgrade` or `./setup rollback` |

The default client name is default. Refresh client tools after permission changes. Editing enables official Plugin scripts that can manage and delete other teams, projects and files accessible to the account. Revoking a local client leaves Penpot's own MCP key intact. All clients share one account and scheduler. Use another installation directory and port for a different account.

To migrate a manual deployment, back up private settings, finish active work and run `./setup adopt`. This retains the existing token and editing privileges. Keep the legacy `PENPOT_MCP_IMAGE` pin for Penpot 2.18. Rerunning setup preserves `.env`, logins and credentials. Keep all of `.state` and `.env` private. Gateway updates leave Penpot and its database untouched.
