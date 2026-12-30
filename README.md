# NerveAgents

NerveAgents 是一个自己部署的网页控制台：在一个页面里，把任务派给多台开发机上的 coding agent（Codex CLI、Claude Code 等），集中查看进展和结论，并完成审批。它由你自己部署，不提供 SaaS 服务。

**当前源码为 0.1.1 候选，尚未发布。** 当前只接入 Codex，干活机器只支持 Linux。消息流按次保存工具概览，出现结论后可以展开查看。详情需要原机器在线，且原生记录仍可定位。已有 0.1.0 部署请先阅读[升级手册](docs/手册/升级.md)，保留原库和机器目录。

从源码试用请先看[部署中心](docs/手册/部署.md)和[安装边缘程序](docs/手册/安装边缘程序.md)。更新前请先[备份](docs/手册/备份与恢复.md)，再按[升级说明](docs/手册/升级.md)操作。

## 目录

| 目录        | 内容                                   |
| ----------- | -------------------------------------- |
| `server/`   | 中心（Go）                             |
| `edge/`     | 装在干活机器上的边缘程序（TypeScript） |
| `web/`      | 网页（React + TypeScript）             |
| `protocol/` | 边缘、中心、网页之间的消息定义         |

## 开发

需要先装好：

- Go 1.27 或更新
- Node `^22.22.2 || ^24.15.0 || >=26.0.0`
- pnpm 12.28.0
- Docker（带 compose）
- C 编译器，例如 gcc 或 clang（Go 的测试带 `-race`）

安装依赖，运行全部检查（集成测试要用 Docker）：

```sh
make setup
make check
```

浏览器演练单独执行 `make test-e2e`。跨版本演练按[旧版构建步骤](docs/v0.1.1/1230-工具调用概览与详情回看专项/plans/M1-关键验证.md#共同步骤)在独立目录构建旧版，保留原件和私有清单。将 `OLD_BUILD_DIR` 设为旧版 `e2e/dist/browser` 的绝对物理路径，再执行 `make test-upgrade OLD_BUILD_DIR="$OLD_BUILD_DIR"`。只核对当前版本时无需旧包。

消息的定义在 `protocol/schema/`，数据库的迁移和查询在 `server/internal/db/` 的 `migrations/` 和 `queries/`。改了其中任何一处之后运行 `make gen`，把重新生成的类型和代码一起提交；否则 `make check` 会失败。删掉查询文件或改它的名字时，`dbgen/` 里原来那个 `.sql.go` 要手工删掉，漏了 `make check` 会指出是哪一个。

启动开发用的数据库。PostgreSQL 在 `127.0.0.1:55432`，Redis 在 `127.0.0.1:56379`：

```sh
make dev-up
```

编译并启动中心。先把 `<换成你自己的密码>` 换掉：

```sh
(cd server && go build -o nerveagents-server ./cmd/nerveagents-server)
NA_PUBLIC_URL=http://localhost:18080 \
NA_LISTEN_ADDR=127.0.0.1:18080 \
NA_DATABASE_URL=postgres://na:na@127.0.0.1:55432/na \
NA_REDIS_URL=redis://127.0.0.1:56379/0 \
NA_INITIAL_PASSWORD='<换成你自己的密码>' \
server/nerveagents-server
```

在另一个终端做健康检查，正常时返回的 `status` 是 `ok`：

```sh
curl -fsS http://127.0.0.1:18080/healthz
```

`status` 是 `degraded` 时，`components` 里写着哪一项连不上：数据库连不上时答 503；只有 Redis 连不上时答 200，因为除了打字效果一切照常。

按 Ctrl+C 停止中心。停止数据库：

```sh
make dev-down
```

## 中心的环境变量

只有空格的值按没填处理。除初始密码外，值的首尾空格会被去掉。

| 变量                  | 含义                                                                                                                                                                                                                                                                | 必填 | 默认值  |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | ------- |
| `NA_PUBLIC_URL`       | 访问中心用的地址：`http://` 或 `https://`、主机名、可选的端口和路径，例如 `https://example.com/nerve`；路径各段只能用字母、数字和 `-._~`；不能带用户名、查询、片段。全部接口都在这个路径下，`/healthz` 在根路径下也有。浏览器里的地址必须和它一致，否则登录会被拒绝 | 是   | 无      |
| `NA_DATABASE_URL`     | PostgreSQL 的连接地址                                                                                                                                                                                                                                               | 是   | 无      |
| `NA_REDIS_URL`        | Redis 的连接地址。连不上时中心照常启动，只是没有打字效果，日志里有一条警告；Redis 来了之后自动恢复                                                                                                                                                                  | 是   | 无      |
| `NA_INITIAL_PASSWORD` | 账号的初始密码，只在第一次启动、建立账号时使用。至少 12 个字符，最多 1,024 字节，不能整个由同一个字符组成，首尾不能有空格                                                                                                                                           | 是   | 无      |
| `NA_LISTEN_ADDR`      | 中心监听 HTTP 请求的地址                                                                                                                                                                                                                                            | 否   | `:8080` |
| `NA_LOG_LEVEL`        | 日志级别：`debug`、`info`、`warn`、`error`                                                                                                                                                                                                                          | 否   | `info`  |

数据库和 Redis 地址里的密码如果含有特殊字符，要做百分号编码。

## 文档

见 [`docs/README.md`](docs/README.md)。
