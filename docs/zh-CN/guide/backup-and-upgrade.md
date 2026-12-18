# 备份与升级

[English](../../guide/backup-and-upgrade.md) | 简体中文

控制台的设置和账号保存在数据目录里。控制台没有整机备份或恢复按钮。使用随附的 `compose.yaml` 时，备份宿主机上的 `./data`。它在容器里对应 `<DATA_DIR>`（`/data`）。

## 做一份能恢复的备份

先停服，再复制整个目录，包括隐藏文件。在 Linux 宿主机上，进入 `compose.yaml` 所在目录，用有权读取服务文件的账号运行以下命令。

```bash
docker compose stop tgseek
cp -a ./data ./data.bak-$(date +%Y%m%d-%H%M%S)
docker compose start tgseek
```

确认副本里同时有 `tgseek.sqlite`（设置、账号和聊天记录）和配套的 `.secret_key`。解密已保存的凭据需要这份密钥。限制备份的访问权限，再加密保存一份到另一台机器上。

复制整个目录也会保留已有的 `memory/`（知识库文件）、`skills/`、`plugins/`、`sandbox/`（工作区和工具箱）和 `mcp-work/`（stdio 服务）。另行保存 `.env`、`compose.yaml` 和挂载到 `/workspace` 的外部目录。

## 升级容器

1. 逐个查看跨过的版本在[更新日志](../../../CHANGELOG.md)里的 **Configuration Changes**。对照 `.env.example` 和 `compose.yaml` 检查自己的文件。保留非 root 用户（`10001:10001`）、只读根文件系统、`cap_drop: ALL`、`no-new-privileges` 和只绑定本机回环地址的端口设置。
2. 在 `.env` 里把 `TGSEEK_VERSION` 设为发布标签，例如 `v0.6.13`。Compose 会拉取 `ghcr.io/dejavumoe/tgseek` 对应标签的镜像。没指定版本时使用 `latest`。运行 `docker compose pull tgseek`，再按上面的方法停服、复制。复制后**先不要启动**。
3. 运行 `docker compose up -d tgseek`。用 `docker compose logs tgseek` 查看数据库启动情况，再运行下面的命令。

   ```bash
   docker compose exec tgseek bun run /app/dist/index.js --healthcheck
   ```

   退出码为 0 表示控制台健康检查接口正常应答。再登录控制台，检查通道状态，试发一条消息。
4. 在**扩展 → 已安装**里单独检查官方[插件](plugins.md)，必要时刷新**插件市场**。使用较新 SDK 功能的插件可能需要新版核心。`minCoreVersion` 是插件声明支持的最低 tgseek 版本。版本不够时先升级核心。更新需要新增权限或提高风险等级时，审阅后再批准。

## 恢复备份或回退版本

从 v0.4 开始，SQLite 在启动时自动做增量迁移。旧版程序会拒绝打开比它支持的版本更新的数据库结构。v0.4 之前的数据库不能迁移，需要另建空目录重新安装。

先停服。把现有数据目录另存，再把整份备份恢复为 `./data`，还原配套的 Compose 配置和镜像标签。保留文件属主和属组（`10001:10001`），让 `.secret_key` 的权限保持为 `0600`。用 `docker compose up -d tgseek` 启动，再做一次上面的检查。恢复后不包含备份以来的改动。

**进不了控制台？** 服务运行时执行 `docker compose exec tgseek bun run /app/dist/index.js --reset-admin`。所有会话都会退出登录，终端会显示一个用于重新设置账号的一次性令牌。请妥善保管。通道、凭据和聊天记录都保留。这个命令无法找回丢失的密钥文件。
