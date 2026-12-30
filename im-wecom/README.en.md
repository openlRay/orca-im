# IM for Orca

[简体中文](README.md) · **English**

**Unofficial community plugin.** IM for Orca is independent and is not affiliated with or endorsed by WeCom, WeChat, Feishu, DingTalk, QQ, Slack, Telegram, Discord, WhatsApp, or Apple/iMessage.

Connect local Orca Bots to 11 messaging channels on macOS or 10 on Windows and Linux. Only macOS shows and restores iMessage. Each bot can use a different Codex Bot. Each direct conversation gets a separate session. Members of the same group share one conversation history.

## Install

Install Orca Desktop for macOS, Windows or Linux. Cross-platform support starts with v0.5.1. The GitHub package includes the panel and all required SDKs except the optional WhatsApp client. Feishu and DingTalk support progress cards starting with v0.4.3.

```sh
orca plugin install openlRay/orca-im --json
```

Review the source, version and permissions before approving. This community plugin runs as your current OS user. Its worker can access files, the network and the Orca CLI. It stores credentials and session mappings in Orca’s encrypted storage and refuses to connect without protection from the OS key store.

Open **IM for Orca** in the right sidebar. The panel is in Simplified Chinese. Choose a channel and select **扫码接入机器人** to scan a QR code or **手动接入** to enter credentials. Keep the panel open while scanning. Select a local Codex Bot and access policy, then choose **完成接入**. Manual setup asks for these before connecting. Use manual setup for token-based channels and iMessage. Initial setup requires no pairing code. Send `/status` from an account with command permission to verify the connection.

## CLI and system requirements

The plugin uses the CLI of the current Orca instance via `ORCA_CLI_COMMAND` and preserves the active profile. Without that setting, it checks the Orca bin directory and the system `PATH`. Custom install locations and paths containing spaces are supported. If the configured launcher is missing, restart Orca and check the command-line settings.

- **macOS** uses `orca`.
- **Windows** uses the native `orca.exe` without passing messages through a command shell. Run the examples in PowerShell. Local storage requires NTFS permissions and Windows PowerShell for ACL checks.
- **Linux** uses `orca-ide` outside Orca terminals to avoid the GNOME screen reader. Substitute it for `orca` in the examples. AppImage users can register the CLI in Orca settings. Enable and unlock GNOME Keyring or KWallet if the OS key store is unavailable, then restart Orca.

## Channels

| Channel | Setup | Messages |
| --- | --- | --- |
| WeCom | QR or Bot ID + Secret. Enable a persistent connection. | Direct and group messages, streaming, cards, images, files, transcripts and quotes. |
| WeChat | Scan the iLink QR code. Enter a verification code if WeChat requests it. | Direct text only. Replies split at 1,800 characters. |
| Feishu | QR or App ID + App Secret. For manual setup, enable the bot, subscribe to `im.message.receive_v1` over a persistent connection, grant messaging permissions and publish. | Direct text, group @mentions and live progress cards. |
| DingTalk | QR or Client ID + Client Secret. Enable Stream mode and publish the bot. | Direct text, group @mentions and streaming AI Cards. |
| QQ | QR or AppID + AppSecret. Enable direct and group @ events. Add test users and groups in the sandbox. | Direct text and group @mentions. |
| WeCom custom app | Corp ID, AgentId, Secret, Token and EncodingAESKey. | Encrypted callbacks and direct text. |
| Slack | Socket Mode with Bot Token and App Token. | Direct messages, channel @mentions and threaded replies. |
| Telegram | Bot Token from @BotFather and an optional numeric user ID. | Direct messages, group mentions and separate forum topics. |
| Discord | Bot Token from the Developer Portal. | Direct messages, server mentions and threads. |
| WhatsApp | Scan with Linked Devices. Requires a local SDK. | Self-chat by default, optional contacts and groups. |
| iMessage | Sign in to Messages on macOS and allow a phone number or Apple ID email. | Direct text from users on the allowlist. |

**Feishu and DingTalk** update one card per task by default. Enable permission to send and update cards in the app. Turn off **更多设置 → 通用 → 用卡片显示任务进度和结果** for text-only replies. The card shows queue status, elapsed time and verified tool counts. Progress is checked every 15 seconds. The full answer appears after verification. Commands and authorization requests use separate text messages.

If card creation fails or the platform explicitly rejects a final update, the plugin tries a text reply. It avoids duplicate replies when delivery times out with an unknown result. DingTalk direct messages use text when the staff ID is missing. Only WeCom supports attachments. Proactive messaging depends on platform permissions and quotas.

## Additional setup for v0.5.0

The six additions support text and session commands. Slack, Telegram and Discord edit the original message to show progress. You can turn this off in **更多设置 → 通用**. Limit access before testing with `/status` and a short message.

- **WeCom custom app**. Set your trusted outgoing IP. Expand the connected bot to see its loopback URL under `http://127.0.0.1:18799/im/wecom/`. Forward just that path through your own HTTPS reverse proxy. Preserve query parameters and the request body. In the WeCom console, verify the public URL with the same Token and EncodingAESKey. Keep the system clock accurate. The listener verifies encrypted XML and JSON callbacks and splits replies at 2,048 UTF-8 bytes. Check callback delivery separately from API connectivity.
- **Slack**. Give the app token (`xapp-`) `connections:write`. Give the bot token (`xoxb-`) `chat:write`, `im:history` and `app_mentions:read`. Subscribe to `message.im` and `app_mention`, install the app and invite it to the channel. Channel threads use separate sessions.
- **Telegram**. Disable any existing webhook yourself before using long polling. Only one polling client should use a token. Initial setup skips old updates. Send `/start` in a private chat to learn your numeric ID. Allow users separately for direct and group chats. Mention the bot, reply to it or use `/status@botname` in groups.
- **Discord**. Enable Message Content Intent and grant View Channels, Send Messages, Create Public Threads and Send Messages in Threads. Mention the bot in a text channel to start a thread for a question. You can continue without a mention in threads the bot created. If a thread cannot be created, replies stay in the original channel.
- **WhatsApp**. Use a dedicated account with this unofficial Web client. Only this channel loads `@whiskeysockets/baileys@7.0.0-rc14` from `~/orca-im/node_modules`. The source installation below includes it. For a GitHub-only installation run `npm install --prefix "$HOME/orca-im" --no-save --ignore-scripts @whiskeysockets/baileys@7.0.0-rc14`. Protect that folder from untrusted writes. Scan under Linked Devices and keep the panel open. Group messages must mention or reply to the linked account. Device state is encrypted under `~/orca-im/.local/wa-*` with a key held by Orca. Unlink the device on your phone after removal.
- **iMessage**. One local identity per macOS account. Grant Full Disk Access and Automation access to Messages only if you consent to reading new private messages and replying as yourself. The plugin reads `chat.db` in read-only mode from the latest row. Only allowlisted direct text reaches the Bot. Replies carry a bot marker. It skips old messages, groups and outgoing messages.

## Access and safety

**Starting with v0.5.2, all new connections default to allowlists for both direct and group chats.** A verified QR owner is added to the direct allowlist only. Group allowlists start empty. Under **更多设置 → 访问设置**, add the permitted users and commands. For groups, use member IDs.

Open access requires an explicit selection when connecting or a saved change in settings. iMessage always requires an allowlist. Upgrades preserve existing settings, so check the access chosen for older bots before giving them powerful tools.

WeChat, Feishu, QQ and WhatsApp identify the owner during QR authorization. WeCom, DingTalk and manual connections initially have no verified owner. The first sender never becomes the owner. An empty allowlist blocks everyone in that case. Use `userid` for WeCom, the iLink ID for WeChat, `open_id` for Feishu, `senderStaffId` or `senderId` for DingTalk, and `user_openid` or `member_openid` for QQ.

To bind the owner of an online WeCom smart bot, open **更多设置 → 访问设置 → 绑定本人身份**. Send the entire code alone in a direct message from your own account. Verify the returned `userid` locally and click **确认绑定为主人** within two minutes of generating the code. Cancel if the ID is wrong. This keeps existing conversations, enables task mode only in the owner's direct chat and leaves group permissions unchanged. It cannot replace an existing owner and does not apply to WeCom custom apps.

Session separation does not isolate files or tools. Orca cannot enforce read-only access per message. For a commit, deployment, deletion or external send, review the exact action and scope first. Only the verified owner can authorize it by sending the exact `授权执行 …` line alone in a direct message within five minutes. Never forward the code. Platform approvals still apply. Requests enter Orca history and may briefly appear in CLI arguments. Never send secrets.

## Work with a Bot

| Commands | Action |
| --- | --- |
| `/menu`, `/help`, `/status`, `/version` | Check the menu, commands, connection and version. |
| `/new`, `/reset`, `/sessions`, `/session 2`, `/prev`, `/next` | Create, list or switch dedicated sessions. The private Home chat stays separate. |
| `/title`, `/drop`, `/history 3` | Rename, remove from the list or read recent direct messages. Orca keeps its history. |
| `/models`, `/model`, `/reasonings`, `/reasoning` | Set the model and reasoning level for new sessions. |
| `/batch`, `/send`, `/cancel`, `/steer` | Collect up to 10 direct messages, submit, discard or add instructions to a running task. |
| `/file` | WeCom owner only. Check the return folder before requesting a file by name. |

WeCom accepts up to 20 attachments of 30 MB each by default. Returned files are limited to 20 MB. Context enrichment and direct-chat sync are off by default. Sync can send local prompts and answers to the chosen contact. Check the recipient first.

The bridge checks Bot ownership and the task receipt before replying. The reply window is 270 seconds including queue time. Orca may keep running for longer. Check the session before retrying. For `AUTH`, verify credentials. For `TAKEN`, disconnect the other client.

## Update or build from source

For GitHub installs, run `orca plugin update openlray.im-wecom --json`. To install from the [source repository](https://github.com/openlRay/orca-im) instead, use the following commands.

```sh
git clone https://github.com/openlRay/orca-im.git "$HOME/orca-im"
cd "$HOME/orca-im"
npm ci --ignore-scripts
npm run build
orca plugin install ./im-wecom --json
```

Local and GitHub installs store credentials separately. Never run two clients for one bot. Before updating a local copy, wait for tasks to finish, back up the original folder, replace it in place, rebuild source installs with `npm ci --ignore-scripts && npm run build` and run `orca plugin update local.im-wecom --environment local --json`. To roll back, restore the folder and update again. Do not uninstall to upgrade.

In the source repository, `src/channels/` contains the messaging integrations, `src/host/` runs the plugin, and `src/orca/` handles the CLI and session routing. The sidebar lives in `src/panel/` and modules adapted from dsh-im live in `src/dsh/`. The standalone WeCom entry point is `main.js`.

Use Node.js 22.18 or later in the repository root. The build script in `scripts/` generates the worker and panel in `im-wecom/` before the tests in `tests/` run. Keep `.local/`, QR codes, chat captures, attachments and private logs out of Git.

```sh
npm ci --ignore-scripts
npm test
orca plugin check ./im-wecom
orca plugin test ./im-wecom
```

## Standalone terminal bridge · WeCom only

Stop the plugin connection first. Use an isolated local account or VM, a private bot and a new idle Codex chat in Ask mode. Disable external tools that can write or send data, automatic approvals and remote approvals. Keep production credentials out of the workspace.

1. In the repository, run `npm run pair`. Enter the session ID, Bot ID, independently verified owner userid and Bot Secret. Send only the code in a direct message within two minutes. This step applies only to the standalone bridge.
2. `npm start` requires local confirmation for each message. `npm run readonly` forwards authenticated messages after a local check. The CLI cannot verify or lock Ask mode. Use this only in an isolated environment.
3. `npm run task` allows the session’s tools and delegation. Keep the terminal open. Wait for pending work before stopping with Ctrl+C. A timeout does not cancel work. The bridge waits up to 600 seconds in task mode and 120 seconds otherwise.

The secret stays in memory. The binding is in `.local/binding.json` (0600 with a 0700 directory on macOS and Linux, restricted NTFS ACLs on Windows). Input and output limits are 6,000 and 4,000 bytes. Message IDs are deduplicated across restarts. Check Orca before resending.

## Origins and license

The tagged release includes an unminified `worker.mjs` so reviewers can inspect the code directly.

IM for Orca grew out of xmanrui’s [dsh-im 5.16.2](https://github.com/xmanrui/dsh-im/tree/c3fda553ae6b561623ac7e0454d4cc6b14ee48dd). We reuse its access policies, batch input and context enrichment, and adapted channel integrations and panel interactions. This independent project routes messages through the local Orca CLI instead of DeepSeek Harness. Thank you to the upstream contributors. Retain their copyright and permission notice when redistributing.

Of the 12 channels listed upstream, this version supports 11 on macOS and 10 on Windows and Linux. It omits experimental Matrix. Feishu voice interaction is not included.

[IM for Orca · MIT](LICENSE) · [dsh-im · MIT](LICENSE-dsh-im.txt) · [THIRD-PARTY.txt](THIRD-PARTY.txt)
