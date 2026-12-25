# dsh-rwkv-plugin

[![npm version](https://img.shields.io/npm/v/dsh-rwkv-plugin?logo=npm)](https://www.npmjs.com/package/dsh-rwkv-plugin)
[![Plugin CI](https://github.com/No-22-Github/dsh-rwkv-plugin/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/No-22-Github/dsh-rwkv-plugin/actions/workflows/ci.yml)
[![Publish npm](https://github.com/No-22-Github/dsh-rwkv-plugin/actions/workflows/publish.yml/badge.svg)](https://github.com/No-22-Github/dsh-rwkv-plugin/actions/workflows/publish.yml)
[![DSH compatibility](https://github.com/No-22-Github/dsh-rwkv-plugin/actions/workflows/dsh-watch.yml/badge.svg?branch=main)](https://github.com/No-22-Github/dsh-rwkv-plugin/actions/workflows/dsh-watch.yml)

把 RWKV-7 G1 续写模型或兼容 OpenAI Chat Completions 的文本模型接入 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH），注册 `rwkv` 模型提供方（主 Agent 或 `rwkv_agent` 子 Agent）。会话、工具、沙箱与审批仍由 DSH 管理，插件负责请求转换、工具格式解析和兜底策略，不持久化业务状态。

## 快速安装与开发命令

> 验证版本为 **dsh-v0.4.0-alpha.1**。安装与升级步骤见 [INSTALL.md](INSTALL.md)。

- **DSH 桌面端安装（npm，推荐）**：侧栏**插件 → 添加插件**，填入 `dsh-rwkv-plugin`，安装后启用；在**设置 → RWKV Agent** 添加后端地址与模型即可。（如需跟踪最新提交，也可填 `github:No-22-Github/dsh-rwkv-plugin`。）
- **DSH CLI 安装**：`pnpm dsh plugin --profile web add dsh-rwkv-plugin`
- **本地开发与验证**：

```bash
npm run typecheck   # 类型检查（tsc --noEmit）
npm run build       # 构建 bundle 到 lib/
npm test            # 运行全部单元测试（node --test test/*.test.ts）
npm run headless    # headless 评测入口
npm run smoke       # 冒烟检查
```

## 核心配置简表

在「设置 → RWKV Agent」中添加模型，填写服务地址和需要的密码或 API 密钥。Lightning 的 State 与 Adapter 按需展开。模型的思考设置默认跟随全局运行参数。

- **OpenAI Chat** 使用 `/v1/chat/completions`。在「添加模型」中选择此后端，填写服务地址、API 密钥和上游模型 ID。插件继续使用提示词中的 `<tool_call>` 协议，便于在相同工具和上下文策略下评估其他模型。
- **子代理**开关默认开启。下拉框选择的是本页的本地模型 ID。`rwkv_agent` 自动优先选用 `default`，否则选第一个。指定的模型被删除或改名后，工具暂停提供，直到重新选择或恢复该 ID。关闭开关不影响主模型列表。
- **运行参数**默认显示思考模式和每轮工具步数。展开「历史思考与运行限制」或「自定义采样」可细调。恢复默认参数不会清除开发者补充规则。
- **本地数据**默认保存包含提示词与原始输出的轨迹。关闭后仅在内存中保留新轨迹，已有文件不会自动删除。
- **开发者选项**跟随 DSH「设置 → 通用 → 显示代码工作视图」，显示时默认收起，包含编辑与上下文策略、保护开关、压缩、实验用补充规则和轨迹管理。选择自动折叠后可展开折叠参数。打开「管理与导出轨迹」才加载会话列表。

旧配置升级请先看[迁移说明](INSTALL.md#旧配置迁移)。

本次验证基于 DSH [dsh-v0.4.0-alpha.1](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.4.0-alpha.1)，对应 `.github/ci/dsh-ref` 的提交。运行参数通过宿主 ConfigForm 一次提交，配置冲突时保留草稿。仅支持单字段写入的旧宿主会依次保存。

常用默认值见 `src/core/defaults.ts`。

| 配置项 | 默认值 | 说明 |
|---|---|---|
| **后端与权重** | `rwkv_lightning` / `iRWKV` / `OpenAI Chat` | 仅 Lightning 支持可选请求级 `adapterId` 与上传初始 `stateId`（服务重启需重传）。 |
| **采样预设** | `agent-fast` | `temperature=0.35`、`topP=0.85`、`topK=65536`、`presencePenalty=0.5`、`frequencyPenalty=0.2`、`penaltyDecay=0.996`；DSH 仅覆盖温度。 |
| **编辑模式** | `tolerant` | 容错编辑支持增量语法检查和折叠后重读保护。也可用 `literal` 交由 DSH 精确匹配。 |
| **上下文管理** | `auto-fold`（v2） | 历史轮立即压缩至 `≤3.5k`，当前轮 `22.5k→15k` 原地遮蔽（`<250` tok 免遮、保底留近 `3` 对、`23.5k` 阶段归档）；可选 `full` 保留完整历史。 |
| **步数 / 长度 / 重试** | `maxSteps=30` · `maxTokens=8192` | 单步决策与最终答复上限均为 `8192` tok；连续失败封禁 `2` 次、格式重问 `2` 次，超限后撤工具强制收尾。 |
| **兜底与可观测性** | `outputRepairs` / `guards` 全开 | 开发者区可关闭兜底测原样能力；支持右侧栏「RWKV 实时上下文」流式高亮面板、主对话流折叠分割条、Trace 精确 token 分色胶囊与 `rwkv-trace.jsonl` 统计。 |

## 已知边界

- Chat 后端通过 `messages` 发送角色消息，沿用插件的单工具文本协议。模型需支持标准采样参数和 `max_completion_tokens`。折叠预算以 RWKV 分词计，实际用量以服务端回传为准。
- 单步仅调一个工具，不支持并行工具调用。
- 不走 DSH 内置压缩；图片与附件转为 `[image]` / `[file]` 占位符。
- **改任何会影响模型所见提示词的代码，必须同步重新生成训练数据**（训练管线直接 import 本插件源码）。

## 文档导航

完整设计与排查文档已按 L1/L2 分层整理，请从 **[docs/INDEX.md](docs/INDEX.md)** 按需查阅：

- 架构总览与数据流：[docs/how-it-works.md](docs/how-it-works.md)
- 提示词格式与解析兜底：[docs/wire-and-prompt.md](docs/wire-and-prompt.md)
- 两种编辑模式与语法闸门：[docs/edit-modes.md](docs/edit-modes.md)
- 上下文管理与防盲改：[docs/context-modes.md](docs/context-modes.md)
- 完整提示词样例：[docs/examples/README.md](docs/examples/README.md)

## 致谢与许可

基于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（MIT）、[RWKV](https://github.com/BlinkDL/RWKV-LM)（Apache-2.0）、[rwkv-tokenizer](https://github.com/cahya-wirawan/rwkv-tokenizer)（MIT OR Apache-2.0）与 [rwkv-tokenizer-go](https://github.com/No-22-Github/rwkv-tokenizer-go)（Apache-2.0）。本项目以 [MIT](LICENSE) 发布。
