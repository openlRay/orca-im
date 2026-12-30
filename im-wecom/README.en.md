# IM for Orca

[简体中文](README.md) · **English**

Connect WeCom, WeChat, Feishu, DingTalk and QQ to local Orca Bots on macOS. Each bot can use a different Codex Bot. Each direct conversation gets a separate session. Members of the same group share one conversation history.

## Install

Install Orca at `/Applications/Orca.app`. The GitHub package includes the SDKs and the panel. Feishu and DingTalk support progress cards starting with v0.4.3.

```sh
orca plugin install openlRay/orca-im --json
```

Review the source, version and permissions before approving. This community plugin runs as your macOS user. Its worker can access files, the network and the Orca CLI. It stores credentials and session mappings in Orca’s encrypted storage and refuses to connect without OS keychain protection.

Open **IM for Orca** in the right sidebar. The panel is in Simplified Chinese. Choose a channel and select **扫码接入机器人** to scan a QR code or **手动接入** to enter credentials. Keep the panel open while scanning. Select a local Codex Bot and access policy, then choose **完成接入**. Manual setup asks for these before connecting. The desktop plugin needs no pairing code. Send `/status` to verify the connection.

## Channels

| Channel | Setup | Messages |
| --- | --- | --- |
| WeCom | QR or Bot ID + Secret. Enable a persistent connection. | Direct and group messages, streaming, cards, images, files, transcripts and quotes. |
| WeChat | Scan the iLink QR code. Enter a verification code if WeChat requests it. | Direct text only. Replies split at 1,800 characters. |
| Feishu | QR or App ID + App Secret. For manual setup, enable the bot, subscribe to `im.message.receive_v1` over a persistent connection, grant messaging permissions and publish. | Direct text, group @mentions and live progress cards. |
| DingTalk | QR or Client ID + Client Secret. Enable Stream mode and publish the bot. | Direct text, group @mentions and streaming AI Cards. |
| QQ | QR or AppID + AppSecret. Enable direct and group @ events. Add test users and groups in the sandbox. | Direct text and group @mentions. |

**Feishu and DingTalk** update one card per task by default. Enable permission to send and update cards in the app. Turn off **更多设置 → 通用 → 用卡片显示任务进度和结果** for text-only replies. The card shows queue status, elapsed time and verified tool counts. Progress is checked every 15 seconds. The full answer appears after verification. Commands and authorization requests use separate text messages.

If card creation fails or the platform explicitly rejects a final update, the plugin tries a text reply. It avoids duplicate replies when delivery times out with an unknown result. DingTalk direct messages use text when the staff ID is missing. Only WeCom supports attachments. Proactive messaging depends on platform permissions and quotas.

## Access and safety

**New WeCom, Feishu, DingTalk and QQ connections allow direct messages, groups and commands by default.** WeChat defaults to the QR user alone. Upgrades preserve existing settings. Restrict access under **更多设置 → 访问设置** before exposing a powerful Bot. A group allowlist takes member IDs.

WeChat, Feishu and QQ identify the owner during QR authorization. WeCom, DingTalk and all manual connections have no verified owner. The first sender never becomes the owner. An empty allowlist blocks everyone in that case. Use `userid` for WeCom, the iLink ID for WeChat, `open_id` for Feishu, `senderStaffId` or `senderId` for DingTalk, and `user_openid` or `member_openid` for QQ.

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
git clone https://github.com/openlRay/orca-im.git ~/orca-im
cd ~/orca-im
npm ci --ignore-scripts
npm run build
orca plugin install ./im-wecom --json
```

Local and GitHub installs store credentials separately. Never run two clients for one bot. Before updating a local copy, wait for tasks to finish, back up the original folder, replace it in place, rebuild source installs with `npm ci --ignore-scripts && npm run build` and run `orca plugin update local.im-wecom --environment local --json`. To roll back, restore the folder and update again. Do not uninstall to upgrade.

Use Node.js 22 in the repository root after changing `plugin-src/` or `bridge.js`. Keep `.local/`, QR codes, chat captures, attachments and private logs out of Git.

```sh
npm ci --ignore-scripts
npm test
orca plugin check ./im-wecom
orca plugin test ./im-wecom
```

## Standalone terminal bridge · WeCom only

Stop the plugin connection first. Use an isolated Mac account or VM, a private bot and a new idle Codex chat in Ask mode. Disable external tools that can write or send data, automatic approvals and remote approvals. Keep production credentials out of the workspace.

1. In the repository, run `npm run pair`. Enter the session ID, Bot ID, independently verified owner userid and Bot Secret. Send only the code in a direct message within two minutes. This step applies only to the standalone bridge.
2. `npm start` requires local confirmation for each message. `npm run readonly` forwards authenticated messages after a local check. The CLI cannot verify or lock Ask mode. Use this only in an isolated environment.
3. `npm run task` allows the session’s tools and delegation. Keep the terminal open. Wait for pending work before stopping with Ctrl+C. A timeout does not cancel work. The bridge waits up to 600 seconds in task mode and 120 seconds otherwise.

The secret stays in memory. The binding is in `.local/binding.json` (0600, directory 0700). Input and output limits are 6,000 and 4,000 bytes. Message IDs are deduplicated across restarts. Check Orca before resending.

## Origins and license

IM for Orca grew out of xmanrui’s [dsh-im 5.16.2](https://github.com/xmanrui/dsh-im/tree/c3fda553ae6b561623ac7e0454d4cc6b14ee48dd). We reuse its access policies, batch input and context enrichment, and adapted channel integrations and panel interactions. This independent project routes messages through the local Orca CLI instead of DeepSeek Harness. Thank you to the upstream contributors. Retain their copyright and permission notice when redistributing.

The upstream README lists 12 channels. This version supports the five above. Feishu voice interaction is not included.

[IM for Orca · MIT](LICENSE) · [dsh-im · MIT](LICENSE-dsh-im.txt) · [THIRD-PARTY.txt](THIRD-PARTY.txt)
