# DSH-connector
DSH -connector 

[Schedule tools proposal · 调度工具适配方案](docs/SCHEDULE_TOOLS.md)

## Agent pools and account credit

On an unpinned Web installation that uses a DeepSeek platform account, set **Agent pool funding → Check DeepSeek platform credit** (`platform_wallet: "on"`). Leave it off for other providers. The default is off. CLI and pinned conversations never read the wallet for scheduling.

The connector uses the installation's existing Web authentication and the [DSH account Remote](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.5/packages/account/deepseek-account/src/index.ts). It reads `account/getBalance` without creating a session or reading a profile. A null response triggers `account/getState` to distinguish sign-out from a grant change. Failed or malformed reads remain unknown. The check is advisory when no denial is known. It does not reserve funds.

Purchased and bonus amounts retain the original decimal strings and currencies. A single scoped window reports how many wallets have positive credit. No currency conversion or request estimate is made. An empty window stops new pool assignments until a positive balance is observed. Core controls the recovery trial and keeps existing tasks bound.

A Web HTTP 429 carries a structured throttle signal and, when provided, the Retry-After delay (seconds or HTTP date). A throttled account read also reports the next allowed start time. No body text is interpreted. A provider error hidden behind a generic Remote failure cannot establish HTTP throttling.

## Agent 池与平台余额

使用 DeepSeek 平台账号的 Web 安装可在「Agent 池额度来源」中选择「检查 DeepSeek 平台钱包余额」。其他模型服务保持默认关闭。仅未固定会话的 Web 安装参与检查。连接器通过安装自己的凭证读取充值和赠送钱包，任一钱包有正余额即可解除额度限制。读取失败保留未知状态，不能据此确认余额已恢复。限流和恢复由 Core 的通用协议处理，连接器不重发任务。

## Local integration

Build against the connector contract from [Regenic #582](https://github.com/regenic-ai/regenic/pull/582) using `REGENIC_ROOT` set to the absolute checkout path. Run `npm test`. To exercise both repositories, link this build as `@regenic-ai/dsh-connector` in both `apps/api` and `packages/connector-host` of the built Core checkout and run `node --test apps/api/test/agent-pool.test.cjs` there.
