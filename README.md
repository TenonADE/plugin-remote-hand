# Remote hand

会话和 Git 项目留在 A，B 用自己的账号运行 agent。每个会话在 B 的插件数据目录中有独立文本镜像，agent 用原生工具读写。`hand_exec` 命令通过 Tenon 的 MCP 门面回到 A 执行。

## 启用与创建

随 daemon 提供，默认关闭。在 A、B 上分别启用，跨机通道随之打开。已配对的用户也可以远程启用另一台电脑上的插件。已有独立安装的同名插件继续使用原安装。

```sh
tenon plugin enable remote-hand
```

A 主动连接已配对的 B，B 必须对 A 授予完全档。仅在相互信任的机器上使用。`hand_exec` 在 A 上以当前系统用户执行命令，cwd 限制只约束起始目录，shell 没有沙箱。账号和依赖无需复制到 B。

在 A 上用已登记的 Git 项目和 B 的 Runtime 创建会话。插件由工作区提供者隐式绑定。普通会话无注入。

```sh
tenon session create --project "$PROJECT_ID" --runtime "$B_RUNTIME" \
  --peer "$B_PEER" --workspace-provider remote-hand
```

交接时给 `tenon handoff "$SESSION_ID" --runtime "$B_RUNTIME"` 加同一对参数。启用委派的 agent 可调用 `delegate`，填写 `targetPeerId`、`targetRuntimeId`、`workspaceProvider: "remote-hand"`，省略 `baseRef`。`projectId` 是 A 的本机项目，默认为当前项目。Super Agent 可选负责的任一项目，其他会话只能用自己的项目。会话、同步和 `hand_exec` 都以所选项目为准。目标离线时返回 `TargetOffline`。子会话写回后才发完成回执。

agy 支持新建、续聊、交接和委派镜像会话。它的内置终端无法关闭，可能在 B 上直接操作镜像文件。Git、构建和测试应通过 `hand_exec` 在 A 上运行，可在工具记录里核对实际调用。

## 同步与命令

- A 按 `git ls-files -co --exclude-standard` 选文件。只同步不含 NUL、单文件不超过 384 KiB 的 UTF-8 文本。跳过符号链接、子模块、嵌套仓库、可执行的 harness 配置和常见密钥文件。密钥过滤按文件名匹配，不能识别源代码中的凭据。
- 每轮开始拉取 A 的改动，结束写回 B 的改动。同项目串行对账，基线在 A。轮间 B 侧未同步的改动会保留。双方改动不同的文件不写，冲突路径显示在插件活动中。写回失败时不要重跑任务，下一轮开始先补写。同步过的多个文件在镜像里一个都不剩时，当作镜像被清空，不删 A 的文件，下一次拉取会补回镜像。
- `hand_exec` 接受 `command`、相对项目根的 `cwd` 和等待秒数 `wait`（默认 10）。执行前不自动同步。超时返回 `jobId`。用 `hand_job` 的 `op=wait` 或 `cancel` 读取或取消，传上次返回的 `offset` 继续读。输出保留最近 262144 个 UTF-16 码元，已结束的任务保留 30 分钟。插件停止时终止在跑的任务，所以有任务在跑时用 `keepAlive` 告诉 daemon，退出或升级前会先问用户。
- `hand_sync` 的 `op=status` 查看待推、待拉和冲突，`push` 写回 A，`pull` 拉到 B。可用 `paths` 限定文件或目录。构建前先推所需改动。仅 `pull` 支持 `force=true`，用 A 版本覆盖选中范围内的冲突，包括 A 已删除的文件。

## 镜像管理

在 A 的右侧边栏打开“文件镜像”（Mirrors）面板，每项显示 sessionId、peer 和镜像 Key。开启 Share secret files 后，后续同步才会包含 Git 选中范围内的 `.env` 等密钥。关闭只停止传输，已传内容会留在 B。普通对话交接后在新对话里继续，原对话仍可使用它的镜像。镜像在原对话归档后可以清理，默认保留，取消归档后接着用。

标记为 Can clean up 的镜像可用 Delete inactive mirror 手动删除。删除会丢弃 B 上未写回的内容。操作时 A 会再次核对会话，通知 B 删除镜像，成功后移除 A 上的基线。状态未知时先恢复连接再检查。也可以在 A 用命令执行，`--item` 传镜像 Key。

```sh
tenon plugin view remote-hand mirrors
tenon plugin run remote-hand secrets --view mirrors --item "$KEY" --values '{"enabled":true}'
tenon plugin run remote-hand remove --view mirrors --item "$KEY"
```

## 验证

使用 Node 24 和 pnpm 12。按 `protocol/`、`daemon/`、`plugins/` 同级布局检出全部内置插件并安装依赖，先构建 protocol。

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm build
(cd ../../daemon && pnpm build:bundled)
node --test test/daemon.mjs
```

最后一项在临时目录启动两个 daemon，使用随包插件和测试驱动。macOS 上可指定较短的 TMPDIR 以满足 Unix socket 路径长度限制。
