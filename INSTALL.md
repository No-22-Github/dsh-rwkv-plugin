# 安装

## 桌面版（推荐）

本次适配和验证使用 DeepSeek Harness 的 `dsh-v0.4.0-alpha.1` 发布标签。

1. 打开侧栏的**插件**，点**添加插件**，填入：

   ```
   dsh-rwkv-plugin
   ```

   如需跟踪 GitHub 最新提交，也可以填 `github:No-22-Github/dsh-rwkv-plugin` 或 `https://github.com/No-22-Github/dsh-rwkv-plugin.git`。点**安装**，装完后选**立即启用**。

2. 打开**设置 → RWKV Agent**，点**添加模型**，填入：
   - **后端**：`rwkv_lightning CUDA`、`iRWKV（vLLM）` 或 `OpenAI Chat`
   - **服务地址**：推理服务的地址，填到端口即可，例如 `http://host:8000`
   - **上游模型 ID**：服务端 `/v1/models` 里的 id
   - **Adapter**（仅 lightning，可选）：从列表里选服务器上已有的，或点**上传**传一个本地 `.pth`；不挂就用合并权重

   使用 OpenAI Chat 时，服务地址可填 `https://api.openai.com/v1` 或兼容服务的完整 `/v1/chat/completions` 地址。按需填写 API 密钥。模型列表不可用时可以手动输入上游模型 ID。如果上游 ID 含斜杠，请另填简短的本地模型 ID。

   保存后立即生效。

3. 开始使用：
   - **RWKV 当主 Agent**：新会话里模型选刚加的 RWKV 模型，Agent 预设选「RWKV Agent」。
   - **RWKV 当子 Agent**：在「子代理」中开启「允许其他模式调用 RWKV 子代理」并选择本地模型 ID。自动模式优先选 `default`，否则使用列表中第一个模型。关闭后其他模式不再获得本插件的 `rwkv_agent` 工具。

   编辑默认走容错 `edit`（`tolerant`），可在**设置 → RWKV Agent → 开发者选项**切换为精确编辑（`literal`）。

更新插件：在**添加插件**里重新填一次同样的包名或地址并安装。

## 从 DSH 源码运行

```bash
git clone --branch dsh-v0.4.0-alpha.1 --single-branch https://github.com/deepseek-ai/deepseek-harness.git
```

```bash
cd deepseek-harness && pnpm install && pnpm run build
```

```bash
cd deepseek-harness && pnpm dsh plugin --profile web add dsh-rwkv-plugin
```

```bash
cd deepseek-harness && pnpm dsh web
```

之后的配置和桌面版一样，在**设置 → RWKV Agent** 里完成。

## 开发插件

开发时也用插件包的方式加载，和桌面版走同一条路：[cordis.patch.yml](cordis.patch.yml) 负责预设。插件按 `exposeAsSubagent` 和 `subagentModelId` 注册 `rwkv_agent`，请删除旧配置中手动挂载的同名工具。

1. 克隆本仓库，放在 DSH 源码的同级目录，运行 `scripts/link-dsh.sh`（把 DSH 的包软链进来；DSH 不在同级目录时用 `DSH_ROOT=<路径>` 指定）。
2. 在 DSH 源码目录里，把本地仓库链接到要用的配置（这里是 web）：

   ```bash
   pnpm dsh plugin --profile web add link:/绝对路径/dsh-rwkv-plugin
   ```

   这一步会把插件加进该配置的 `package.json`（依赖和 bundles）。之后在**设置 → RWKV Agent** 里添加模型，保存会写进 `~/.dsh/profiles/web/cordis.patch.yml` 里 `name: dsh-rwkv-plugin` 的那一行。
3. 改了 `src/` 后运行 `npm run build`，重新生成 `lib/index.js`（宿主侧）和 `lib/client.js`（设置页和 RWKV 标签页），再重启 DSH。DSH 加载的是 `lib/`，不是 `src/`。

不经过 DSH 的检查：

```bash
npm test
```

```bash
node scripts/smoke.ts irwkv http://<host>:<port> <model-id>
```

```bash
node scripts/smoke.ts lightning http://<host>:<port> <model-id> --adapter <adapter-id>
```

`smoke.ts` 自己扮演 DSH 的外层循环，用临时目录里的假文件工具跑一道多步任务。

## 旧配置迁移

如果用过旧模式，升级前先把编辑模式切回「容错编辑」，把上下文模式切回「自动折叠」。使用自定义配置、补丁或启动脚本时还需同步修改。

- 将 `editMode` 的 `line-edit` 改为 `tolerant`，将 `historyMode` 的 `worklist` 或 `relay` 改为 `auto-fold`。也可以选用 `literal` 和 `full`。
- 删除手动挂载的 `dsh-rwkv-plugin/line-edit` 和 `dsh-rwkv-plugin/todo`，移除 headless 的 `--line-edit`、`--todo`、相应的否定参数和 `--worklist-min-fold`。
- 删除 `relayBudgetTokens`、`relayCardMaxTokens`、`worklistMinFoldTokens`、`worklistImmediatePriorFold`、`worklistInPlaceMask`。Auto-Fold V2 继续使用已有的 `worklistBudgetTokens` 等预算参数。

插件不再读取交接卡和清单状态。升级不会清理已有会话文件。

### Verify a local host checkout

Set `DSH_ROOT` to a prepared DSH checkout. Run `bash scripts/link-dsh.sh --missing` to create missing links without replacing existing packages. Run `bash scripts/link-dsh.sh --check` for a read-only check. Both commands report conflicting links. Run `npm run typecheck` and `npm test` after linking.
