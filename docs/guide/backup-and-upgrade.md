# Backup and upgrade

English | [简体中文](../zh-CN/guide/backup-and-upgrade.md)

The console keeps its settings and account in the data directory. There is no full backup or restore button in the console. With the supplied `compose.yaml`, back up `./data` on the host. Inside the container this is `<DATA_DIR>` (`/data`).

## Make a backup you can restore

Stop tgseek before copying the whole directory, including hidden files. On a Linux host, run these commands from the directory containing `compose.yaml`, with permission to read the service's files.

```bash
docker compose stop tgseek
cp -a ./data ./data.bak-$(date +%Y%m%d-%H%M%S)
docker compose start tgseek
```

Check that the copy contains both `tgseek.sqlite` (settings, accounts and chat records) and its matching `.secret_key`. The key is needed to decrypt stored credentials. Keep the copy private and save an encrypted copy off the host.

Copying the directory also keeps `memory/` (knowledge files), `skills/`, `plugins/`, `sandbox/` (workspaces and toolbox) and `mcp-work/` (stdio servers) when present. Save `.env`, `compose.yaml` and any external `/workspace` mount separately.

## Upgrade the container

1. Read **Configuration Changes** in the [changelog](../../CHANGELOG.md) for every release you are crossing. Compare your files with `.env.example` and `compose.yaml`. Keep the non-root user (`10001:10001`), read-only root, `cap_drop: ALL`, `no-new-privileges` and loopback port binding.
2. Set `TGSEEK_VERSION` in `.env` to a release tag such as `v0.6.13`. Compose pulls `ghcr.io/dejavumoe/tgseek` with that tag. Without a version it uses `latest`. Run `docker compose pull tgseek`, then stop and copy as above. **Leave it stopped** after the copy.
3. Run `docker compose up -d tgseek`. Check `docker compose logs tgseek` for database startup, then run:

   ```bash
   docker compose exec tgseek bun run /app/dist/index.js --healthcheck
   ```

   Exit code 0 means the console health endpoint answered. Sign in, check the channel status and try a message too.
4. Check official [plugins](plugins.md) separately under **Extensions → Installed**. Refresh **Marketplace** if needed. A plugin using newer SDK features can require a newer core. Its `minCoreVersion` is the oldest tgseek release it declares it can run on. Upgrade the core first if necessary. Review new permissions or a higher risk level before approving an update.

## Restore or go back

From v0.4 onward, SQLite migrations run at startup and are additive. An older release refuses a schema newer than it understands. Pre-v0.4 databases require a fresh installation in a separate empty directory.

Stop tgseek. Set aside the current data directory, restore the entire backup as `./data` and restore the matching Compose files and image tag. Preserve ownership (`10001:10001`) and mode `0600` on `.secret_key`. Start with `docker compose up -d tgseek` and repeat the checks above. Changes since the backup will be absent.

**Locked out of the console?** With the service running, use `docker compose exec tgseek bun run /app/dist/index.js --reset-admin`. It signs everyone out and prints a new one-time token for setup. Keep it private. Channels, credentials and chat records stay in place. This cannot recover a missing key file.
