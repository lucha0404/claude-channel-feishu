# Claude Channel for Feishu

[![test](https://github.com/lucha0404/claude-channel-feishu/actions/workflows/test.yml/badge.svg)](https://github.com/lucha0404/claude-channel-feishu/actions/workflows/test.yml) [![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

**Connect a Feishu or Lark chat to a running Claude Code session, with durable redelivery.** If the session exits before acknowledging a task, the plugin delivers it again on restart; once acknowledged, the same message is ignored. Maintained by [Cha Lu](https://github.com/lucha0404) in Montreal.

飞书和 Lark 的 Claude Code 插件：把指定的飞书私聊或群聊接入正在运行的 Claude Code 会话，未确认的消息在重启后补送。

[试运行 · Demo](#demo) · [安装](#中文) · [English setup](#english) · [反馈 · Feedback](https://github.com/lucha0404/claude-channel-feishu/issues/new)

## Demo

只需 [Bun](https://bun.sh/) 和 Git。这个[本地演示](examples/restart.ts)使用模拟消息和临时数据库，无需飞书或 Claude 账号。第一次收到消息后退出，第二次启动时补送并确认，第三次再收到同一条消息时跳过。

Run the [local demo](examples/restart.ts) with Git and Bun. It uses a simulated message and a temporary database. No Feishu or Claude account is required.

```sh
git clone https://github.com/lucha0404/claude-channel-feishu.git
cd claude-channel-feishu
bun run examples/restart.ts
```

```text
First session: 1 notification(s), pending
Restart and acknowledge: 1 notification(s), delivered
Restart again: 0 notification(s), delivered
```

## 中文

### 1. 安装

准备 Git、[Bun](https://bun.sh/)、[Node.js](https://nodejs.org/) 和已登录的 [Claude Code](https://code.claude.com/docs/en/channels)。本项目使用 Claude Code 的实验性 Channels 功能，需要交互式终端。团队或企业账号需由管理员启用 Channels。

在上面下载的目录中安装依赖。安装会下载飞书官方命令行程序 `lark-cli`，无需全局安装。测试不需要飞书账号。

```sh
bun install --frozen-lockfile
bun test
claude plugin marketplace add ./
claude plugin install feishu@claude-channel-feishu --scope user
```

### 2. 配置机器人

在[飞书开放平台](https://open.feishu.cn/)或 [Lark 开放平台](https://open.larksuite.com/)创建自建应用，启用机器人。用长连接订阅 `im.message.receive_v1`，发布应用并确保你在可用范围内。私聊需要读取私聊消息、回复消息和下载附件的权限，分别为 `im:message.p2p_msg:readonly`、`im:message:send_as_bot` 和 `im:resource`。群聊还需接收群内 @ 机器人的消息并读取相应历史。建议先用只有你自己的私聊测试。

在仓库目录中设置下面的路径。Claude Code 安装插件时可能跳过可执行文件，指定原目录中的程序可以避免这个问题。

**Windows PowerShell**

```powershell
$env:FEISHU_LARK_BIN = (Resolve-Path .\node_modules\@larksuite\cli\bin\lark-cli.exe).Path
& $env:FEISHU_LARK_BIN config init --name feishu-channel
& $env:FEISHU_LARK_BIN event consume im.message.receive_v1 --as bot --profile feishu-channel --max-events 1 --timeout 60s
```

**macOS / Linux**

```sh
export FEISHU_LARK_BIN="$PWD/node_modules/@larksuite/cli/bin/lark-cli"
"$FEISHU_LARK_BIN" config init --name feishu-channel
"$FEISHU_LARK_BIN" event consume im.message.receive_v1 --as bot --profile feishu-channel --max-events 1 --timeout 60s
```

在配置向导里选择已有自建应用，填写应用 ID 和密钥。已有配置可以跳过初始化，后续命令统一使用自己的配置名。密钥只交给官方程序。启动监听后，在 60 秒内给机器人发一条私聊，记下输出的 `chat_id` 和 `sender_id`。超时就重新执行监听命令。

### 3. 启动并试用

将 `oc_EXAMPLE` 和 `ou_EXAMPLE` 换成上一条消息里的两个值。保持在同一终端，切到要操作的项目目录，再运行对应命令。

**Windows PowerShell**

```powershell
$env:FEISHU_LARK_PROFILE = 'feishu-channel'
$env:FEISHU_CHAT_ROUTES = 'p2p=oc_EXAMPLE'
$env:FEISHU_ALLOWED_SENDERS = 'ou_EXAMPLE'
$env:FEISHU_ENABLE_INBOUND = '1'
claude --dangerously-load-development-channels plugin:feishu@claude-channel-feishu
```

**macOS / Linux**

```sh
export FEISHU_LARK_PROFILE=feishu-channel
export FEISHU_CHAT_ROUTES='p2p=oc_EXAMPLE'
export FEISHU_ALLOWED_SENDERS='ou_EXAMPLE'
export FEISHU_ENABLE_INBOUND=1
claude --dangerously-load-development-channels plugin:feishu@claude-channel-feishu
```

这是 [Claude Code 为自建通道提供的本地测试方式](https://code.claude.com/docs/en/channels-reference)。确认加载本插件，看到通道已启用后，向机器人发「请只回复 pong」。终端应显示收到消息，随后调用 `reply` 发送回复，再调用 `ack` 确认完成。普通会话默认停用收发。停止使用时退出会话并关闭专用终端。

## English

1. Install Git, [Bun](https://bun.sh/), [Node.js](https://nodejs.org/) and sign in to [Claude Code](https://code.claude.com/docs/en/channels). Channels are in research preview. Use an interactive terminal. Team and Enterprise users need their administrator to enable Channels. Clone the repository as shown in the [demo](#demo), then run the commands in [step 1](#1-安装). The tests need no Feishu account.
2. Create a custom app in [Feishu](https://open.feishu.cn/) or [Lark](https://open.larksuite.com/). Enable its bot, subscribe to `im.message.receive_v1` over a long-lived connection, publish the app and grant yourself access. For direct messages, allow `im:message.p2p_msg:readonly`, `im:message:send_as_bot` and `im:resource`. For groups, enable bot mentions and access to the relevant chat history.
3. Run the commands for your shell in [step 2](#2-配置机器人). Use the native executable in the original checkout because the plugin installer can omit binaries. Choose your existing app in the configuration wizard. If you have a profile, skip initialization and use your profile name throughout. Send the bot a direct message during the 60-second listener and copy the `chat_id` and `sender_id`.
4. In the same terminal, change to the project you want to work on. Replace `oc_EXAMPLE` and `ou_EXAMPLE` with those IDs in [step 3](#3-启动并试用). Confirm the [development channel](https://code.claude.com/docs/en/channels-reference) prompt. Send “Reply only with pong” to the bot. You should see a message in Claude Code, a `reply` tool call and then an `ack` once the reply succeeds. Close the session and its dedicated terminal to stop.

## 使用边界 · Behavior

- 每条消息都要同时匹配聊天和发送者。多个会话用分号分隔，例如 `p2p=oc_DIRECT;group=oc_GROUP`。多个发送者用逗号分隔。群聊中只配置你信任的会话。历史补送会检查这些会话中的获准发送者，即使消息没有 @ 机器人。
- Both the chat and the sender must match. Separate chats with semicolons, for example `p2p=oc_DIRECT;group=oc_GROUP`. Separate senders with commas. History recovery can include messages from allowed senders without a bot mention. Use only trusted chats.
- 本地状态和附件保存在 `~/.claude/channels/claude-channel-feishu/`。不同机器人或项目请用 `FEISHU_STATE_DIR` 指定不同的绝对路径。同一目录只能运行一个实例。切勿把这个目录放进 Git 仓库。
- State and attachments are stored in `~/.claude/channels/claude-channel-feishu/`. Use a separate absolute `FEISHU_STATE_DIR` per bot or project. Run one instance per directory. Keep it outside Git.
- 首次运行从启用时开始。后续启动会尝试补读可访问的历史。未确认的任务可能重复执行，涉及外部操作时先核对结果。回复支持文本、Markdown 和附件，附件按本地绝对路径传入。
- Recovery starts from first activation and depends on the bot’s history access. A restart can repeat unacknowledged work. Check prior results before repeating an external action. Replies support text, Markdown and attachments via absolute paths.

[Apache-2.0](LICENSE) · [Attribution](NOTICE) · [Lark CLI](https://github.com/larksuite/cli)

[Contributing](CONTRIBUTING.md) · [Code of Conduct](CODE_OF_CONDUCT.md)
