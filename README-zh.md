# GitHub Auto Sync for Logseq

通过 GitHub 在多台设备之间加密双向同步 Logseq 图谱，并自动扫描敏感信息。

> 📖 **阅读**: [English](README.md) | [中文](README-zh.md)

## 功能特性

- 🔒 使用 **age** 加密标记文件后同步到 GitHub
- 🔄 每次推送前先拉取、解密并三方合并远端变化
- 🛑 双方修改同一内容时停止同步，不改图谱也不推送
- ↩️ 应用远端变化前创建本地回滚副本
- 🚫 Git 忽略的本地文件不进入基线、扫描或远端删除判断
- 🔍 推送前扫描敏感信息（API 密钥、令牌、密码）
- 📦 支持 Git LFS（大文件）
- ⏰ 可配置间隔的自动同步
- 🛡️ 无硬编码路径，适用于任意 Logseq 图库
- 🔕 默认静默处理可重试的自动同步网络失败

## 截图

工具栏菜单：

![GitHub Auto Sync 工具栏菜单](assets/screenshots/toolbar-menu.png)

状态面板：

![GitHub Auto Sync 状态面板](assets/screenshots/status-panel.png)

最近成功同步历史：

![GitHub Auto Sync 成功同步历史](assets/screenshots/sync-history.png)

## 快速开始

### 1. 安装依赖

```bash
# 安装 age 和 git-lfs
brew install age git-lfs  # macOS
# 或: sudo apt install age git-lfs  # Linux
```

### 2. 安装插件

从 [GitHub releases](https://github.com/kadaliao/logseq-github-auto-sync/releases) 下载 `logseq-github-auto-sync-<version>.zip`，解压后把 `logseq-github-auto-sync` 文件夹放到 `~/.logseq/plugins/`。

如果要从源码本地安装：

```bash
git clone git@github.com:kadaliao/logseq-github-auto-sync.git ~/logseq-github-auto-sync
npm --prefix ~/logseq-github-auto-sync run package
unzip ~/logseq-github-auto-sync/release/logseq-github-auto-sync-*.zip -d ~/.logseq/plugins
```

### 3. 生成加密密钥

```bash
# 创建密钥目录
mkdir -p ~/.config/logseq-github-auto-sync
chmod 700 ~/.config/logseq-github-auto-sync
umask 077

# 生成私钥（保存在 identity.txt）
age-keygen -o ~/.config/logseq-github-auto-sync/identity.txt

# 生成公钥（保存在 recipients.txt）
age-keygen -y ~/.config/logseq-github-auto-sync/identity.txt > ~/.config/logseq-github-auto-sync/recipients.txt

# 设置权限
chmod 600 ~/.config/logseq-github-auto-sync/identity.txt
chmod 644 ~/.config/logseq-github-auto-sync/recipients.txt
```

⚠️ **务必备份 `identity.txt`！切勿提交到 Git。**

### 4. 启动本地同步服务

```bash
node ~/.logseq/plugins/logseq-github-auto-sync/scripts/sync-server.js
```

同步时保持本地服务运行。重启 Logseq → 设置 → 插件 → 启用 **GitHub Auto Sync**。

### 5. 配置插件

- 设置 **GitHub 仓库 URL**（例如 `git@github.com:you/private-logseq.git`）
- 验证 **Age 路径**、**Recipients 路径** 和 **Identity 路径**

## 使用方法

### 标记文件进行加密

在笔记中添加标签：

```markdown
tags:: encrypted
```

或行内标签：`#encrypted`

### 同步

点击工具栏中的 GitHub Auto Sync 图标，或使用命令面板：

```
GitHub Auto Sync: encrypted sync now
```

加密后的笔记会保存为 ASCII armored age 文本，因此 GitHub 会把加密的 `.md` 当作文本密文展示，而不是二进制文件。

每次同步都会先快照本地图谱，再拉取并解密最新远端快照，然后与上次成功同步的基线进行比较。远端独有和本地独有的变化会合并，互不重叠的文本修改会自动三方合并；只有本地未修改时，远端删除才会应用到本地。如果双方修改了同一区域，整次同步会在改动图谱或推送提交前停止。

大规模删除熔断会把合并结果同时与上次成功基线、本地图谱和 GitHub 快照比较。高风险批量删除会在修改本地文件或 push 前停止；此时应检查异常设备和备份，不要反复重试同步。

从 `v0.2.x` 升级时，旧版本没有同步基线，首次同步可能要求初始化。下面的命令只把当前远端提交记录为比较基线，不修改图谱或 GitHub：

```bash
cd /你的/Logseq/图谱路径
node ~/.logseq/plugins/logseq-github-auto-sync/scripts/sync-helper.js adopt-remote-baseline \
  --repo-url git@github.com:you/private-logseq.git \
  --branch master \
  --age-path age \
  --identity-path ~/.config/logseq-github-auto-sync/identity.txt
```

执行迁移命令前，先确认当前图谱已经包含你准备保留的本地修改。

工具栏只保留一个 GitHub Auto Sync 入口。点击后会打开紧凑菜单，里面显示当前同步状态、最近历史、同步按钮和设置入口。

手动同步会显示开始提示，并在 helper 完成后显示同步摘要。定时、启动、关闭时触发的自动同步默认会静默处理可重试网络失败；这些失败会作为警告记录到最近历史中，短时间断网不会堆出一屏错误弹窗。排查问题时可以使用：

```
GitHub Auto Sync: show last sync log
GitHub Auto Sync: show recent sync history
GitHub Auto Sync: show encryption status
```

普通面板和历史会聚焦 **GitHub 双向同步**。拉取、删除、自动合并、加密和回滚数量可以通过 last sync log 命令查看。

## 插件设置

| 设置项 | 默认值 | 说明 |
| --------- | -------- | ------ |
| `repoUrl` | (必填) | GitHub 仓库 URL |
| `encryptedTags` | `encrypted, secret` | 触发加密的标签 |
| `agePath` | `age` | age 命令或可执行文件路径 |
| `recipientsPath` | `~/.config/logseq-github-auto-sync/recipients.txt` | 用于加密的公钥文件路径 |
| `identityPath` | `~/.config/logseq-github-auto-sync/identity.txt` | 仅在本机用于解密远端快照的私钥路径 |
| `autoSync` | `false` | 启用定时自动同步 |
| `syncIntervalMinutes` | `15` | 同步间隔（分钟，最小 1） |
| `syncOnShutdown` | `false` | 关闭 Logseq 时尽力同步；默认关闭以确保冲突提示可见 |
| `lfsThresholdMb` | `50` | 大于此大小的文件使用 Git LFS |
| `authorName` | 留空 | Git commit 作者名。留空时依次读取图库仓库的 `git config user.name`、全局 Git 配置 |
| `authorEmail` | 留空 | Git commit 作者邮箱。留空时依次读取图库仓库的 `git config user.email`、全局 Git 配置 |
| `showDetailedLogs` | `false` | 在同步弹窗中显示命令输出 |
| `quietAutoSyncFailures` | `true` | 将可重试的自动同步网络失败记录到历史中，而不是显示错误弹窗 |

提交作者设置是可选的。两项都留空时，helper 会优先使用 Logseq 图库目录的 Git 配置，其次使用全局 Git 配置，最后才回退到插件默认值。

## 敏感信息检测

如果未加密文件中发现高置信度敏感信息，将阻止同步：

- 私钥（RSA、SSH 等）
- AWS 访问密钥
- GitHub 令牌
- OpenAI API 密钥
- Slack 令牌
- 通用 `api_key`、`secret`、`password` 模式（16+ 字符）

## 系统要求

- **Logseq** 0.8.0+
- **Node.js** 18+（用于运行辅助脚本）
- **age** 1.0+（加密工具）
- **git** 2.30+
- **git-lfs**（可选，用于大文件）
- **rsync**（快速文件复制）

## 故障排查

### "同步服务器无法连接"

```bash
node ~/logseq-github-auto-sync/scripts/sync-server.js
```

### "sync conflicts detected"

图谱文件和 GitHub 提交都没有被修改。打开最近同步日志中显示的 `report.json`，处理其中列出的文件后再次同步。本地图谱、远端提交和旧基线仍然保留。

### "发现未加密的敏感信息"

使用 `tags:: encrypted` 标记文件，或手动加密该文件。

### 大文件无法上传

```bash
brew install git-lfs
git lfs install
```

## 相关文档

- [完整文档](QUICKSTART.md) / [完整文档 (EN)](QUICKSTART.md)
- [架构说明](ARCHITECTURE.md) / [架构说明 (EN)](ARCHITECTURE.md)
- [贡献指南](CONTRIBUTING.md) / [贡献指南 (EN)](CONTRIBUTING.md)
- [加密与密钥管理](ENCRYPTION-GUIDE.md) / [Encryption & Key Management](ENCRYPTION-GUIDE.md)

## 许可证

MIT
