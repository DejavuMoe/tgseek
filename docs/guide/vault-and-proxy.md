# Secrets vault and network egress

English | [简体中文](../zh-CN/guide/vault-and-proxy.md)

## Give one service a credential

1. Open **System & Security → Credential vault**. Give the credential a name, choose its kind and enter the value. Use a token with only the permissions the service needs.
2. Grant access to the consumer that will use it, for example `mcp:reports` for the [MCP server](mcp.md) named `reports`. With no grants, nobody can read it. If you see a kind mismatch, check what the channel driver or plugin declares. A grant alone cannot make it accept a different kind.
3. Save and test the service. The value is write-only in the console. Leave it blank when editing to keep it, or enter a replacement to rotate it. If access is refused, check the consumer ID and any destination bindings. Where bindings exist, the consumer and origin must match a binding, as must the header if specified.

After removing a service, review missing consumers and choose **Clean up**. This removes grants to consumers that no longer exist. The value, other grants and destination restrictions stay in place. If you recreate the service under the same ID, grant access again.

The vault encrypts values with AES-256-GCM. From `<DATA_DIR>/.secret_key`, HKDF-SHA256 derives separate keys for the vault, two-step verification and console sessions. [Back up the key with the database](backup-and-upgrade.md). tgseek registers secret values for redaction in logs and replies. Keep them out of chat and scripts. A service that receives a credential can use it.

## Choose which traffic uses a proxy

Open **System & Security → Network egress**. Enter a proxy address (`webProxy`) starting with `http://`, `https://`, `socks5://` or `socks5h://`. Then check the routes. Setting a proxy alone leaves model traffic direct by default.

| Traffic | Setting under `proxyRouting` | Default |
| --- | --- | --- |
| Web fetches and plugins | `webAndPlugins` | `inherit` |
| Model calls | `llm` | `direct` |
| Channel instances | `channelsDefault` | `inherit` |
| Assistant sandbox | `sandbox` | `inherit` |

`ProxyRouter` uses the proxy when configured for `inherit` and goes direct when none is configured. `direct` bypasses it. Choose `proxy` if traffic must stop when there is no usable proxy. A failed proxied request never retries directly. A provider or channel instance can override its route. Leaving that override at `inherit` follows its row in the table.

For page fetching over a direct route, **Who may fetch directly without a proxy** (`webDirectAccess`) allows owners only (`owner`, the default), everyone allowed to chat (`all`) or nobody (`none`). This setting does not route model calls or channel traffic.

## What the network checks cover

- To prevent requests to internal services (SSRF), the web fetcher checks each destination, including redirects. When it resolves a name locally, it connects to a public IP it checked. With `socks5h://` the proxy resolves hostnames, so tgseek cannot pin the resulting IP. Use a proxy you trust to block private destinations.
- On a proxied [sandbox](sandbox.md) route, commands that have network access get a forwarder on `127.0.0.1`. The service adds the upstream proxy credentials. Commands cannot see them or connect directly if the proxy fails. A stdio MCP server handles its own traffic separately.
