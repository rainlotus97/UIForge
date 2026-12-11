# 独立 MCP 交付工具

UI Forge 保持自己的服务和组件库。需求、开发、测试、评审、发布与执行面板各有独立的 MCP 入口，可用不同的配置文件和状态目录启动。业务项目的 JSON 或 YAML 清单选择平台、工具、Agent 和门禁。

## 先演练一个需求

在工作台根目录运行 `npm run delivery:demo`，打开终端打印的面板链接。演练准备的是 Web 告警设置项目，使用临时 Git 仓库、本地 Draft PR 和受控 Agent，无需模型额度或 GitHub 凭据。浏览器和接口验收会实际运行。

1. 草案打开在第 2 版。点击「查看上一版」，第 1 版只有保存流程，第 2 版新增双客户端冲突保护，要求旧客户端收到 `409`、保留当下选择，并在刷新后看到另一客户端已保存的模式。
2. 点击「校验并预览」，确认范围后点击「确认并执行」。首轮模拟开发只让页面发送版本，服务端仍允许覆盖。测试会通过真实浏览器和 HTTP 请求复现问题，并把失败回传给开发任务。
3. 在面板查看两次开发尝试、失败用例的截图及最终候选证据。修复后生成本地 Draft PR，点击链接可看到候选 SHA 和门禁结果。按 `Ctrl+C` 停止演练服务，终端打印的临时工作区保留。

`npm run delivery:demo -- --auto` 可以自动确认演练草案并直接跑完整流程。如端口占用，追加 `--port 0` 获取一个空闲端口。

## 启动

需要 Node.js 24、Git 和 `npm ci`。将 [装配清单](examples/project.example.yaml) 复制到业务项目或运行配置目录，填入业务 Git 仓库、检查命令和目标分支。清单中的 `repo`、`state`、`artifacts` 和视觉 verifier 路径相对于清单。设置 `state` 可给每次部署指定独立的 SQLite 状态目录。

各命令可以在不同的终端或服务进程执行。只启动要使用的角色即可。

```powershell
node delivery/server.cjs requirements --config project.yaml --port 4181
node delivery/server.cjs implement    --config project.yaml --port 4182
node delivery/server.cjs test         --config project.yaml --port 4183
node delivery/server.cjs review       --config project.yaml --port 4184
node delivery/server.cjs publish      --config project.yaml --port 4185
node delivery/server.cjs workflow     --config project.yaml --port 4180
```

在浏览器打开 `http://127.0.0.1:4180`。将 `http://127.0.0.1:4180/mcp` 配置到桌面 Agent 的本地 MCP 服务。仓库中的 `.agents/skills` 提供入口、需求、开发、测试和评审 Skills。工作台通过 `npm run dev` 提供它自己的 MCP 服务。已有组件可以用 `import_component` 导入到运行工件库，也可以直接用 UI Forge 的 `export_component_snapshot` 和 `read_component_artifact` 单独交付。

GitHub 发布进程使用 `DELIVERY_GITHUB_TOKEN` 调用 PR API，Git 推送使用配置好的 Git 远端凭据。为 workflow 和 publish 进程设置同一个随机 `DELIVERY_PUBLISH_SECRET`，用于签署已批准候选的发布授权。清单的目标分支与发布服务的 `github.target` 应一致。

## 草案和候选验收

草案版本为 `delivery/v1`。必需字段包括 `project`、`platform`、完整 `baseSha`、`behaviors`、`cases`、`tasks`。行为引用 case ID，case 指明 `check`、`expected` 和 `owner`，任务声明行为、文件或目录路径以及 `dependsOn`。接口使用 `api.decision` 和 `operations` 引用草案的 `openapi`。UI 使用 `ui.kind`、路由和可选的 `bindings` 引用已导入的组件实例与 IR 节点。面板草案文本支持与会话共同编辑，保存时用版本控制并发修改。

单独验收已有候选可选 `profile: candidate` 并在确认时提供完整候选提交。也可直接使用测试 MCP 的 `start`，传入版本、项目名、平台、固定修订哈希、`candidateSha`、`checks` 和已批准 `cases`。轮询 `status`，证据由执行器生成并与候选绑定。

- Web 功能检查使用 `mode: web`，配置环回 `origin` 与 `start` 命令。用例按需使用 `go / select / click / fill / reload / text / visible / value / response` 步骤，定位使用 `data-testid`。
- ArkUI 检查使用 `mode: arkui`，配置指定设备、构建命令、候选 HAP、bundle 和 ability。功能命令从被测设备取得结果，在 `{output}` 下写入 `report` 指定的 JSON，格式为 `{"cases":[{"id":"case-id","status":"PASS"}]}`。runner 对缺失、重复和失败项保留实际状态。SDK、签名和设备测试脚本由业务项目维护。
- 视觉检查使用 `mode: visual`。配置 `verifier` 的 CLI 入口与候选中的 `ir`、`truth`，Web 另配置 `html`，ArkUI 复用已部署的候选 HAP。报告和图片以哈希引用保留。
- 辅助的测试 Agent 用 `qaAgent` 配置，评审 Agent 用 `reviewAgent` 配置。把 `qa` 或 `review` 加入必跑项会检查相应证据。

## 验证

`npm test` 包含独立需求服务、候选证据门禁、浏览器断言、独立服务串接、额度接力、自动修复与幂等发布测试。自动化使用临时 Git 仓库、真实 Chromium、受控 Agent 适配器和环回 GitHub API 测试服务。 `examples/web-pilot.cjs` 是用于浏览器测试的实际 Web 宿主与接口示例。

`examples/arkui-pilot` 是可独立建 Git 仓库的 ArkUI 试点。将装配清单的 `repo` 指向试点，`project` 改为自己的项目 ID，`github` 按需配置。试点 bundle 为 `com.example.deliverypilot`，要执行的真机用例 ID 为 `save-mode`。

试点构建需要 `JAVA_HOME` 和 Java 可执行程序、适配 SDK 的 `DELIVERY_HVIGOR_JS`、`DELIVERY_OHOS_SDK`、`OHOS_BASE_SDK_HOME` 与 `DEVECO_SDK_HOME`。若启动 SDK 自带的示例签名，额外指定 `DELIVERY_PILOT_SIGN_STATE` 到仓库外的持久目录、`DELIVERY_PILOT_SDK_SIGN_TOOLS` 到 SDK 的签名工具和示例证书目录，并提供其公开的样例密码 `DELIVERY_PILOT_SDK_SAMPLE_PASSWORD`。此签名脚本的目标固定为试点 bundle，实际业务继续使用自己的签名产物。参考 [OpenHarmony HAP 签名工具](https://github.com/openharmony/developtools_hapsigner/blob/master/README.md)。

可用 `node delivery/call.cjs http://127.0.0.1:4183/mcp start request.json` 在终端独立执行验收，再用 `status` 和 `{"jobId":"…"}` 查询结果。

配置好试点构建与签名变量和 `DELIVERY_HDC_TARGET` 后，运行 `node delivery/examples/verify-arkui-pilot.cjs` 可独立验证正确保存、错误保存以及设备不可用三种结果。脚本重新部署通过的候选，并把结果写入 `reports/arkui-delivery-proof/results.json`。

使用 `node delivery/examples/verify-visual-fixture.cjs <visual-verifier/src/cli.js>` 校准独立视觉服务。脚本用已知像素和几何构造基准，核对正确样本通过及故意移位换色被拦截。
