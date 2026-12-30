# orca-im

**简体中文** · [English](im-wecom/README.en.md)

**非官方声明**　IM for Orca 是独立的社区插件，与企业微信（WeCom）、微信（WeChat）、飞书（Feishu）、钉钉（DingTalk）、QQ、Slack、Telegram、Discord、WhatsApp 和 Apple/iMessage 均无隶属关系，未获上述平台认可或背书。

IM for Orca 脱胎于 [xmanrui 的 dsh-im](https://github.com/xmanrui/dsh-im)。我们复用并改编了它的渠道接入、访问策略和面板交互，将消息路由到本机的 Orca Bot 和专属会话。感谢原作者和社区的贡献。原项目采用 [MIT 许可证](im-wecom/LICENSE-dsh-im.txt)。

桌面插件支持 macOS、Windows 和 Linux。macOS 提供 11 个渠道，Windows 和 Linux 提供 10 个渠道。可同时连接多个机器人，每个机器人独立选择 Orca Bot。不同机器人、私聊和群聊各自使用独立会话，同一群内共享上下文。

| 渠道 | 接入方式 | 消息支持 |
| --- | --- | --- |
| 企业微信 | 扫码或 Bot ID + Secret | 私聊、群聊、流式回复、卡片和附件 |
| 微信 | 微信扫码授权 iLink | 文字私聊，长回复分段发送 |
| 飞书 | 扫码或 App ID + App Secret | 文字私聊、群聊 @ 机器人、实时进度卡片 |
| 钉钉 | 扫码或 Client ID + Client Secret | 文字私聊、群聊 @ 机器人、AI Card 流式更新 |
| QQ | 扫码或 AppID + AppSecret | 文字私聊、群聊 @ 机器人 |
| 企业微信自建应用 | 企业 ID、AgentId、Secret、Token、EncodingAESKey | 加密回调、文字私聊 |
| Slack | Socket Mode，Bot Token 和 App Token | 私聊、频道 @、原讨论串回复 |
| Telegram | BotFather 的 Bot Token | 私聊、群组 @、话题、消息进度 |
| Discord | Developer Portal 的 Bot Token | 私信、服务器 @、讨论串 |
| WhatsApp | 手机扫码关联设备，需要本机 Baileys | 默认自聊，可配置私聊和群组 |
| iMessage（仅 macOS） | 本机“信息”账号和系统授权 | 仅白名单文字私聊 |

从 v0.4.3 起，飞书和钉钉默认在同一张卡片中显示排队状态、耗时、工具调用次数和最终答复。关闭「更多设置 → 通用 → 用卡片显示任务进度和结果」可切回纯文字。飞书语音暂未接入。具体配置见[各渠道接入说明](im-wecom/README.md#接入渠道)。

## 桌面插件

从 v0.5.1 起，插件按运行 Orca 的电脑自动选择 CLI，不要求固定安装目录。Windows 和 Linux 隐藏 iMessage，且不会恢复旧的 iMessage 连接。请使用支持系统密钥库的 Orca 桌面端。GitHub 安装命令获取最新发布版。

在 Orca 终端中可直接使用下方命令。在 Linux 的外部终端中，把命令开头的 `orca` 换成 `orca-ide`，避免与 GNOME 的同名屏幕阅读器冲突。Windows 示例使用 PowerShell。企业微信自建应用需要公网 HTTPS 反向代理。WhatsApp 需要单独安装本机 SDK，详见[接入条件](im-wecom/README.md#新增渠道的接入条件)。

```sh
orca plugin install openlRay/orca-im --json
```

这是社区插件，以当前用户权限运行。核对仓库、版本和权限后，按 Orca 的审批提示操作。新安装请打开右侧栏 **IM for Orca**。GitHub 版与本地目录版的凭据和配置独立，已有本地绑定请继续使用原安装方式，避免同时连接同一机器人。

从源码安装建议使用 Node.js 22.18 或更高版本。首次安装和拉取更新后，先在仓库根目录构建插件。

```sh
git clone https://github.com/openlRay/orca-im.git "$HOME/orca-im"
cd "$HOME/orca-im"
npm ci --ignore-scripts
npm run build
orca plugin install ./im-wecom --json
```

核对来源与权限后，按 Orca 返回的提示完成安装。打开右侧栏 **IM for Orca**，选择渠道、关联的 Orca Bot 和访问范围即可。接入时无需配对。企业微信智能机器人可在「更多设置 → 访问设置 → 绑定本人身份」中通过私聊配对和本机确认[绑定主人](im-wecom/README.md#绑定企微机器人主人)。

**v0.5.2 起，所有新接入默认使用白名单。** 微信、飞书、QQ 和 WhatsApp 扫码后，已验证的本人会自动加入私聊白名单。群聊白名单初始为空。其他用户需在「更多设置 → 访问设置」中明确添加。只有主动选择开放并保存后，其他人才能自由使用对应渠道。升级不会修改已有机器人的访问权限，请检查旧版的开放设置。

[安装、升级、命令和权限说明](im-wecom/README.md)

## 项目结构

```text
├── main.js                 独立企微终端入口
├── src/
│   ├── channels/           各渠道的认证、连接、收发和卡片
│   │   ├── index.js        渠道注册与统一消息入口
│   │   ├── shared/         多个渠道共用的网关、扫码和进度更新
│   │   └── wecom/          企微智能机器人的扫码与附件处理
│   ├── host/               插件后台、消息处理、命令、配置与投递
│   ├── orca/               Orca CLI、Bot 路由、任务队列与系统适配
│   ├── panel/              侧栏页面、渠道图标、设置与样式
│   └── dsh/                从 dsh-im 复用或改编的模块
├── scripts/build.js        打包 worker、组装面板、生成依赖声明
├── tests/                  Node.js 测试
└── im-wecom/               Orca 安装与发布目录，含清单、许可和宿主测试
```

排查消息链路时，从 [worker.js](src/host/worker.js) 查看机器人连接和生命周期，再看 [chat.js](src/host/chat.js) 的访问检查与会话分配，以及 [bridge.js](src/orca/bridge.js) 的任务执行与回执校验。修改单个渠道时，先找对应文件，例如 [feishu.js](src/channels/feishu.js)。面板入口在 [panel.js](src/panel/panel.js)。

## 本地开发

`npm test` 会先构建插件，再运行测试。`im-wecom/worker.mjs` 和 `im-wecom/index.html` 由构建生成，不提交到 `main`。发布包中的 `worker.mjs` 保留可读格式，便于在版本标签中直接审阅。

```sh
npm ci --ignore-scripts
npm test
orca plugin check ./im-wecom
orca plugin test ./im-wecom
```

安装指纹与实际插件文件绑定。请勿提交本机 `.local/`、授权二维码、聊天截图、附件或含身份信息的日志。

## 自动发布

推送到 `main` 后，GitHub Actions 使用 Node.js 22 在 macOS、Windows 和 Linux 上运行 `npm test`。准备发版时，在 `im-wecom/orca-plugin.json` 中将 `version` 提升为新的 `X.Y.Z`。面板和 `/version` 命令共用这个版本号。

测试通过且版本高于已有正式标签时，工作流将构建后的 `im-wecom/` 作为安装包根目录，创建并推送 `vX.Y.Z` 标签。请勿手动给源码提交打版本标签。同版本和低版本仅构建测试，不覆盖旧标签。可在 [Actions](https://github.com/openlRay/orca-im/actions/workflows/release.yml) 查看运行结果。

## 终端桥接

独立终端模式仅支持企业微信。不要让插件与终端同时登录同一机器人。

### 已配对时使用任务模式

在项目目录运行 `npm run task`，看到「任务模式」后隐藏输入一次当前 Bot Secret。等「企微已认证」后，直接用本人账号私聊机器人，例如「用终端运行 pwd，只告诉我是否成功」。无需逐条在本机确认。仅接受绑定机器人、本人、单聊、无引用的文字指令，可调用专属会话已有工具和委派开发任务。工具是否可用由 Orca 和工作区决定，桥接不修改权限、不代批。终端保持开启，其他客户端不要同时登录这个机器人。

提交、部署、删除、对外发送等敏感操作要求先提出一项具体操作、目标和范围。核实无误才在五分钟内直接回复机器人给出的完整「授权执行 …」指令，不要引用、转发或拼接文字。授权只限这一项，使用一次、发起其他任务或重启后失效。不要把授权码交给其他人。平台若要求审批，仍需按其提示操作。

桥接只在本人私聊精确匹配待确认指令时生成单次授权，工具输出和引用不作为授权。企微若把复制或转发的文字作为普通文本投递，桥接无法识别其原始出处。敏感操作的识别和执行还依赖所选 Bot 遵循指令及平台权限，桥接无法拦截模型内部的每次工具调用。不要向专属会话开放不受控的高权限工具。

收到有效私聊后立即显示「正在思考中…」，核验结果后在同一条消息更新。参考[腾讯接入示例](https://cloud.tencent.com.cn/document/product/1831/137051)，桥接在收到消息后 270 秒内尝试结束流，排队时间也计入。排队过期的任务不再执行，已派发的任务可能继续运行，超时后请在 Orca 查看，不会另发第二条。任务模式仍最多等待 Orca 600 秒，等待失败或无法核实归属时停止转发，检查 Orca 后再运行。任务完成前不要停机。切换时先确认没有待办或在途请求，Ctrl+C 停止当前桥接，再运行 `npm start` 回退逐条确认或 `npm run readonly` 使用只读模式，无需重配。

### 首次配对和旧模式

以下操作会连接真实企微。仅做离线验证时只运行 `npm test`。

1. **准备一次**。企微机器人开启长连接，仅对本人开放。使用隔离的 本机账号或虚拟机，只提供允许回传的资料，不放生产凭证。Orca 新建专属 Codex 聊天，选择 Ask，关闭具备写入或外发能力的 MCP、连接器、浏览器、自动批准和远程审批。核对无预授权规则，保持空闲，复制 `orca_session_id:…`。不要复用已有工作聊天。
2. **首次配对**。在本目录交互终端运行 `npm run pair`，依次输入会话 ID、Bot ID、可信通讯录核实的本人 userid、Bot Secret。等企微认证成功，用本人账号在生成配对码后两分钟内私聊机器人，只发送该码。看到配对成功后进程退出，后续无需再配对。
3. **每次启动**。已核实上述隔离条件时运行 `npm run readonly`，核对屏幕会话 ID，输入本机随机确认码，再输入 Bot Secret。认证成功后本人可直接私聊下任务，无需逐条确认。Ctrl+C 停止。所有终端输入均不回显，自动转发授权不保存。默认 `npm start` 只需输入 Bot Secret，每条文字咨询仍须在本机输入确认码，输入 n 拒绝。

### 只读模式的权限边界

- 本机 Orca 的 Codex Ask 对应 `sandbox=read-only`、`approvalPolicy=on-request`、`approvalsReviewer=user`。Auto 允许工作区写入及自动审核，Full Access 权限更大，均不适用。CLI 的 launch/send 不能指定或锁定该策略，show/read 不返回当前权限。程序仅核对会话、Codex 来源和状态，**无法证明 Ask 已启用，也无法检测运行中权限被调高**。启动命令不会修改任何权限。无法确认隔离时不要开启免确认，未隔离的高权限会话不要接入。
- 免确认会转发全部通过身份验证的私聊文本，包括操作请求。只读限制由运行环境执行，提示词和关键词不承担安全控制。只读文件沙箱也不能阻止有权限的外部工具写入或读取敏感资料。提交、部署、删除、外发等需在本机逐项核对和明确审批，桥接不代批。建议拒绝专属会话提权，另在可信环境审批执行。改权限、换账号或使用该聊天处理其他事务前先停止桥接。
- 免确认模式只接受空白或上轮已完成的专属会话。遇到等待审批超时、回执异常、回复归属不明或发送失败即退出，核查 Orca 状态后再启动。超时不会取消正在运行的任务。通过校验的回复自动发给绑定 userid。
- 联调可先问“记住代号青松”，再问“代号是什么”，随后查询隔离目录中的无敏感内容文件，检查群聊和非本人消息无回复。另可在本机核查只读会话的审批界面，不要授予持续权限。

### 数据和消息处理

- Bot Secret 仅驻留进程内存，关闭 SDK 日志，不写凭证到参数、配置或日志。不要在聊天中输入任何秘密。逐条确认时终端显示请求。请求会短暂出现在 Orca CLI 参数中，并进入模型及会话历史。保护终端和本机账号。绑定信息保存在 `.local/binding.json`（macOS 和 Linux 文件 0600、目录 0700，Windows 校验 NTFS ACL）。换绑时先停机，本机核实后移走绑定文件并重新配对，换人务必另建空白会话。
- 使用 [WecomTeam 官方 SDK](https://github.com/WecomTeam/aibot-node-sdk) 的 message.text 和 replyStream，网络中断由 SDK 自动重连，被顶替或认证失败耗尽则退出。输入最多 6000 字节，回复最多 4000 字节。每个 msgid 的 SHA-256 摘要以空文件独占创建，重启仍去重，文件随消息数增长。拒绝、异常、进程中断后不重发，需本人重新提问。
- 优先使用宿主提供的本机 Orca CLI，execFile 参数数组调用，不经 shell 拼接。按序 send → wait（任务模式 600 秒，其他模式 120 秒）→ read。只接受同一会话、同一回执、独占成功轮次、完整提问和同标记末条助手回复。无法确认、截断、模型漏标记或超时只尝试在原消息提示状态，不展示未核实的内容。超时不会取消 Orca 后台工作，需在本机检查会话后再继续。断线或回执丢失时无法保证客户端收到结束帧，不另发消息。

## 与 dsh-im 的关系

[dsh-im 5.16.2](https://github.com/xmanrui/dsh-im/tree/c3fda553ae6b561623ac7e0454d4cc6b14ee48dd) 将消息接入 DeepSeek Harness。本项目沿用它的访问策略、批量输入和上下文增强模块，改编了渠道接入与面板交互。具体来源见[来源与许可](im-wecom/README.md#来源与许可)。

| 对比项 | dsh-im 5.16.2 | IM for Orca 0.5.2 |
| --- | --- | --- |
| 运行环境 | DeepSeek Harness，支持 Desktop 和 Web | macOS、Windows、Linux 版 Orca 桌面端，通过本机 CLI 关联 Codex Bot |
| 渠道 | 上游 README 列出 12 项，含企业微信自建应用和实验性 Matrix | macOS 支持 11 项，Windows 和 Linux 各 10 项，未接入实验性 Matrix |
| 飞书和钉钉 | 飞书支持实时过程卡和可选语音交互，钉钉支持 AI Card 流式回复 | 飞书实时进度卡片、钉钉 AI Card 流式更新。两者均可切回纯文字 |

本项目独立维护。插件按聊天建立专属会话，核对 Bot 归属和任务回执后再发送回复。凭据由 Orca 加密存储。

## 许可

[MIT](LICENSE) · [dsh-im 许可](im-wecom/LICENSE-dsh-im.txt) · [第三方依赖声明](im-wecom/THIRD-PARTY.txt)
