# Changelog

## [0.1.13] - 2026-12-31

Add opt-in DeepSeek platform wallet observations and structured HTTP 429 throttling for Agent pools.

## [0.1.12] - 2026-12-26

包名改为 `@regenic-ai/dsh-connector`，和助手同一发布账号。旧名 `@regenicapi/dsh-connector` 记在 `legacyIds` 里，已安装记录仍能对上。

## [0.1.11] - 2026-12-25

DSH 的各种提问形式都按统一的卡片格式交给内核。普通提问可以自己填写，也可以不答（DSH 把不答记为跳过）。每道题的补充说明单独带上，计划审阅的计划正文因此能显示出来。DSH 的权限确认按审批卡片显示，批准项标为建议。需要内核的 `PromptQuestion.detail` 和 `allow_skip` 字段；旧内核会忽略这两个字段。

## [0.1.10] - 2026-12-25

DSH 的提问卡片重新送到助手页。DSH 0.3.0 去掉了 Mux 上的 `question/requested` 和 `/api/respond`；连接器改按 DSH 0.3.0 的 Remote Events 接收和回答：以 `interactions=answer` 建立 Mux，订阅 `$events`，把 `user-questions/request` 和 `approval/request` 瀑布事件变成卡片，答案用同一个 Peer 的 cookie 提交到 `$events/result`。重连后 DSH 重放仍在等待的事件，卡片 id 不变；被别的客户端答掉或撤回的卡片随 `cancel` 消失。限时提问在前台等待结束后转为 `continued`，从 `session/control` 的 `userQuestions` 投影读出，用 `userQuestions/answer` 回答；收件箱里已排队回复的不再列出。

两路流都在线、重放窗口结束后，问题列表才算完整；重连期间卡片保留但不能提交，提交会提示稍后重试。

DSH 最低要求 0.3.0-rc.5，安装步骤装确切的 `@deepseek-ai/dsh@0.3.0-rc.5`；已装的 DSH 等于或高于这个版本（按 SemVer 预发布顺序比较）都算可用，低于它时提示更新。版本只在 `src/dsh-version.ts` 定义一次。`npm run check:dsh-version` 确认这个版本已在 npm 发布、deepseek-harness 有对应的 `dsh-v<版本>` 源码标签，并列出各 npm 标签是否满足最低版本。

## [0.1.9] - 2026-12-25

复用目录 cookie 前重新检查本机 DSH 监听进程。cookie 还在、端口已被别的程序占用时，不再当成原来的 DSH。

运行没有结果时保留 empty，不再丢掉 kind。

## [0.1.8] - 2026-12-25

DSH 可以调用客户端工具。工具立刻返回 waiting 后结束本轮，结果作为下一条消息回来。追问不再重复启动说明。

只有 DSH 能读取本地工作区时，才声明客户端工具和本地工作区能力。

## [0.1.7] - 2026-12-24

要求 `@regenic/connector-contract` 不低于 0.3.2。0.3.1 的 `channelRecord` 不保存 `request_id`，用它打包会把提示身份丢掉。

执行器声明 `output_proven: false`。请求 id 和回合号只是身份，不是已验证的完成水位。回合结果按原生提示、最后一步和回合边界核验；序列不连续、答案冲突或缺少正文时不接受为完成。

历史和实时事件按来源保留。工具调用、消息增量和未知类型记成 `activity`，带原生类型和有限载荷；它们不是聊天消息，也不证明输出完成。实时缓冲被清空后，同一条事实按历史游标以同一个外部 id 再读出来；历史里没有的实时帧不会被补造。

CLI 会话按独占串行日志认领请求并保存已完成结果。探测改看配置的 DSH web 端口，并区分转发端口和过期的本地凭据。

调度工具只读当前时间、任务引用和已有安排，不在本地另建计时器。取消运行绑定到执行器安装和对应会话；通过 base URL 访问时仍保留内核调度工具。

## [0.1.6] - 2026-12-17

补上内核里比独立包更新的 DSH 行为：同一会话可以继续和追问；问题快照重连后仍可对齐；已经不在待回答列表里的问题会标明未接受，而不是当成答过。

## [0.1.5] - 2026-12-17

`@regenic/connector-contract` 和 `@regenic/plugin-host` 改由内核提供。安装包不再自带这两份模块，驱动加载内核里的 `runUsage`。

## [0.1.4] - 2026-12-15

安装包带上 `@regenic/connector-contract` 和 `@regenic/plugin-host`。市场安装不再把它们留在 peer 里，驱动可以加载。

启动本机 dsh web 时直连 127.0.0.1，不经过终端里的代理。会话接口返回 200 或 401（包括还在等 token）才跳过启动。端口被别的程序占用，或探测失败时，说明原因并停下来。

## [0.1.3] - 2026-12-12

本机 3080 上已经有 dsh web 时跳过再次启动，避免端口占用导致安装失败。

## [0.1.2] - 2026-12-11

安装步骤指定 `@deepseek-ai/dsh@0.2.2-rc.5`。版本不对时重新安装；dsh web 要求 token 时先打开表单填写，不再直接建连接。

## [0.1.1] - 2026-12-11

本机还没有 `dsh` 时才显示安装步骤。

## [0.1.0] - 2026-12-10

首个独立发布版本：从 Regenic 内核拆出，通过应用市场按 npm 包安装。
