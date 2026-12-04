# Changelog

## 0.1.1 (2026-12-04)

- Security: `nocthost.apiUrl` is now read only from user settings. A value in a workspace or folder settings file is ignored, so a cloned project cannot send your API key to another server. Only `https://` addresses are accepted (plain `http://` only for localhost); anything else falls back to the default with a warning. In untrusted workspaces the setting is restricted.
- Default API address is `https://api.nocthost.com/v1`. A saved address without a path still works (`/v1` is added).
- Servers without their own public IPv4 (NoctHost Cloud): SSH uses the shared address and port (`ssh -p <port> root@<address>`), Copy Address copies `address:port`, and the list shows it. IPv6-only servers connect over IPv6.
- Requests time out after 20 s instead of hanging; clearer error messages; the extension identifies itself with its version.

## 0.1.0 (2026-11-18)

- Servers view with balance, SSH, copy IP, reboot, power off/on, destroy.
