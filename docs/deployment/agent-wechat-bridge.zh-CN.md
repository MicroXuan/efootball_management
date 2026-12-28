# 在 Linux 云服务器试用 Agent WeChat

现有 Windows 桥接程序继续服务原有微信群，原配置无需修改。群成员仍可直接发送 `120` 出价。试点使用另一个微信号、独立测试群、专用 EFM 设备和测试联赛。禁止用 Windows 机器人的微信号扫码，避免挤掉现有登录。不要把两个机器人接到同一个竞拍群。

[Agent WeChat v4.15.0](https://github.com/thisnick/agent-wechat/tree/v4.15.0) 属于非官方客户端，存在登录受限、封号和上游协议变化的风险。它在服务器保存登录状态和消息。只使用获得授权的测试账号，限制主机访问并保护磁盘和备份。桥接程序的白名单只约束 EFM 接入范围，客户端本身仍能看到该账号的其他会话。

## 同一个新微信号服务体验和正式环境

阿里云主机只运行一个 Agent WeChat 客户端。双环境服务用 `shared.conf` 覆盖单环境的启动命令。下文的单环境命令仅供单独试点参考，不要同时运行两套桥接程序。两个环境可以分阶段启用。共用账号掉线会影响两边，Windows 原账号独立运行。

- 以 `deploy/agent-wechat/shared.example.toml` 为模板，实际配置在 `/etc/efm-agent/shared.toml`。初次部署时两个 `enabled` 均为 `false`，群和私聊列表为空。保留 `/etc/efm-agent/activation-approved` 不存在的状态，服务保持禁用。
- 待获准扫码后，使用独立的新微信号登录一次。填入该账号的 `account_id` 与 `own_username`。为体验和正式分别建新群，使用稳定群 ID 分流。群名仅供核对，同名群也必须核对 ID。两个环境的群、设备、令牌和各自的 `private_ids` 保持独立。只接收列入本机名单并经对应后台授权的群消息。私聊默认关闭。
- 每个环境在其后台独立新建 Agent 设备。先只配置 `[staging]` 的 `device_id`、`group_ids` 和 `enabled = true`。先用帮助命令核实隔离，准备测试数字出价时设置 `bid_order = "event_cursor"`。正式环境发布专用心跳并通过验收前，保持 `[production].enabled = false`。API 地址与代码内的环境对应表必须一致，防止互换。
- `/etc/efm-agent/bridge.env` 仅限 root 读取。设置限定到新账号且仅有 read 和 send 权限的 `EFM_AGENT_WECHAT_TOKEN`，另设 `EFM_AGENT_STAGING_BRIDGE_TOKEN`，正式接入时再设置 `EFM_AGENT_PRODUCTION_BRIDGE_TOKEN`。不要填入 Windows 令牌或客户端所有者令牌。
- 两条线路分别维护心跳、事件游标、SQLite 队列和日志，状态位于 `/var/lib/efm-agent/{staging,production}/` 下。共用账号的发信请求串行提交，回执独立核验。修改路由前暂停相关拍卖，核对待发消息和未确认任务。不要在进行中的拍卖里换群或换设备。

### 待发消息长轮询

共用桥接仍每 0.5 秒检查微信来信，每 5 秒发送心跳。只有 Agent 的待发消息领取请求携带 `Prefer: wait=10`。队列有消息时立即领取，空闲时服务端最多等待 10 秒。同一实例上的普通回复、出价反馈和倒计时入队后会唤醒请求。其他实例写入、事务内直接写入、定时重试和过期租约由服务端每隔 400 毫秒检查一次。等待期间不持有数据库事务。发送间隔、优先级、倒计时有效性检查和回执规则保持不变。

先按原 Git 流程发布 API，再在没有进行中拍卖和待确认发送时更新桥接，无需数据库迁移。旧 API 会忽略请求头。体验环境已确认超时为 15 秒的 Windows 微信 4.1.15.56 由 API 兼容处理，详见 [Windows 部署说明](windows-wechat-bridge.zh-CN.md)。Agent 请求超时配置低于 13 秒时不启用长轮询。遇到网络错误、超时或服务端 5xx，桥接按原退避规则重试，暂停长轮询 60 秒。需要回退时可单独恢复原桥接版本。

验收时按环境分别查看 `outbox/claim` 的请求数、超时率和心跳。持续空闲时单设备每分钟约 6 次领取请求。日志里的 `claim_ms` 包含空闲等待，评估回复速度时应对照消息入队时间、微信回读时间和拍卖倒计时。资源点变化需按相同业务量对比 HTTP 请求、云托管和数据库用量。

### 同一个管理员微信管理两套环境

在 `shared.toml` 顶层的 `shared_admin_ids` 中填写已核对身份且两边都允许的微信稳定 ID。此模式下两个环境的 `private_ids` 都留空。空名单保持原来的独立私聊配置。每个环境分别开启 `WECHAT_BOT_PRIVATE_SCORE_ENABLED` 和 `WECHAT_BOT_PRIVATE_MANAGEMENT_ENABLED`，并由平台管理员把私聊候选关联到该环境的后台管理员。两边都开启下节的管理员申请功能后，首次私聊发送一次 `帮助` 即可在两边登记。仅使用静态名单时，分别发 `正式 帮助` 和 `体验 帮助`。白名单只允许收发，后台关联和联赛权限仍分别检查。

- 正式环境直接发送 `当前设置`、`赛程` 或 `拍卖列表`，也接受显式的 `正式 ` 前缀。
- 默认模式下，体验环境每条命令均须加 `体验 `，包括 `体验 确认 确认码`、`体验 取消 确认码` 和 `体验 操作 确认码`。确认码应使用本次预览给出的实际值。管理命令只在指定环境执行，不会自动切换环境。
- 回复标明环境。发出 `暂停拍卖` 前务必确认前缀，该操作立即生效。群内赛程、数字出价和拍卖公告继续按群 ID 分流。
- 切换私聊模式前确认收发队列为空、没有待确认的管理操作，避免历史消息与新规则混用。

#### 在后台管理私聊授权

共用桥接顶层的 `production_admin_requests` 和 `staging_admin_requests` 分别控制正式和体验申请，默认关闭。先在两边发布支持 `privateAdminContacts` 和 `supportsSilentAdminRequest` 的 API，再更新共用桥接。无需数据库迁移。双开时两个 `private_ids` 留空，保留 `shared_admin_ids` 和 `switching_admin_ids`。在两边无拍卖、无待确认操作且收发队列为空时更新桥接。检查两边心跳和 `production_admin_sync`、`staging_admin_sync` 的有效关联数量。原有切换名单保持原规则。

两个环境同时启用时，只有无前缀的私聊 `帮助` 会在两边登记。每条线路独立读取同一条消息，默认正式环境回复，已切换环境的管理员由当前环境回复。另一端在心跳声明支持后才接收 `ADMIN_REQUEST`，只登记候选和消息去重记录，不建立回复权限或生成出站任务。已有授权保持不变。旧版 API 或另一端离线时，不把静默登记改发成普通命令。收到一条回复仅表示回复方已处理，需分别刷新两边候选确认。缺少登记时可等该端恢复后再发对应前缀的申请。

1. 新好友私聊机器人发送 `帮助`。若只申请一个环境，发送 `正式 帮助` 或 `体验 帮助`。仅开启一条申请线路时，无前缀申请由该线路单独处理。对未授权联系人，普通申请和静默登记分别按同一联系人 30 秒内一次、90 秒内最多 100 个联系人限制。
2. 平台管理员进入对应环境后台「群机器人」，打开该环境 Agent 设备的「私聊管理员」，刷新候选后通过已知渠道核对微信标识。点「管理关联」，选择对应的有效后台管理员，确认关联。不要仅凭昵称授权。
3. 等待下一次心跳（通常 5 秒），发 `当前设置` 检查 🟢【正式】，发 `体验 当前设置` 检查 🟠【体验】。双开时体验命令必须带「体验」，包括确认和取消。两边独立授权，目标环境无权或不可用时不会转给另一边。权限以目标环境关联的后台账号为准。
4. 撤权时在「管理关联」清空选择并点击「确认解除关联」。API 实时核验账号权限，桥接下一次心跳更新名单。超过 15 秒未收到有效名单时暂停动态授权。日常增删无需改配置或重启，群 ID 绑定和数字出价独立处理。

#### 按管理员开启私聊环境切换

两个环境都在线并完成管理员关联后，在顶层 `switching_admin_ids` 里列出已获准切换的微信稳定 ID。它必须是 `shared_admin_ids` 的子集，默认空名单。选择按机器人账号和管理员分别保存在 `state_dir` 的 SQLite 文件里，重启后延续原来的选择和超时计时。不要在体验会话期间删除该文件或关闭切换功能，以免恢复默认正式路由。

- 初始无前缀命令走正式。私聊发 `切换体验环境`，等看到 🟠【体验】再发 `当前设置`、`赛程` 或 `拍卖列表`。发 `当前环境` 可查看当前选择。发 `切换正式环境` 后，等待 🟢【正式】再操作。
- `体验 赛程` 和 `正式 赛程` 只指定这一条命令的目标，不修改当前选择。群内数字出价和拍卖公告始终按群 ID 处理。
- 体验环境闲置 30 分钟后锁定无前缀命令，重新选择环境才能继续。带前缀的单次命令仍可使用。查询当前环境不会延长时限。
- 确认前核对预览的环境和联赛。每次明确切换都会清除先前的确认授权，切回也需重新预览。跨环境确认会被拦截。暂停拍卖会立即生效。
- 发布或回退共用桥接前，核对两边均无进行中拍卖、待发消息或待确认操作。回退旧版前先告知管理员要恢复逐条使用体验前缀。

以下命令只验证配置和待机状态，不登录、发信或访问业务 API。启用前需要另行批准。运行 `shared ... run` 会自动向已启用的环境发送心跳和真实业务请求。

```bash
sudo systemd-run --quiet --wait --pipe --collect -p User=efm-agent \
  -p EnvironmentFile=/etc/efm-agent/bridge.env \
  /opt/efm/apps/wechat-bridge/.venv/bin/python -m efm_wechat_bridge.shared \
  /etc/efm-agent/shared.toml check
systemctl show efm-agent-bridge -p ActiveState -p UnitFileState
```

获准启动后，确认配置检查只列出目标环境，再由管理员创建上述批准文件并启动服务。在该环境的后台绑定对应新群和测试联赛。用另一位成员测试帮助、开拍、直接数字出价和截止边界。确认另一环境没有收到群资料、报价或回复。若需回退，先停止并禁用桥接服务、移走批准文件，保留队列和日志。恢复之前的安装包与配置时依旧保持停机，避免误启旧单环境命令。

## 单环境试点的四种运行模式

| 命令 | Agent 单账号权限 | 对 EFM 的影响 | 发微信 |
| --- | --- | --- | --- |
| `observe` | read | 无请求，仅读取本机最近 100 条事件并输出计数 | 否 |
| `doctor` | read | 初始化本地游标，向 EFM 注册心跳、上报群并获取授权 | 否 |
| `run --dry-send` | read | **真实上传消息和成员，可触发业务写入并产生待发送回复** | 否 |
| `run --enable-send` | read 和 send | 真实处理命令并领取回复，另需 `send_enabled = true` | 是 |

只看收消息效果时用 `observe`。日常试点可从 `doctor` 直接进入受控收发。使用过 `--dry-send` 时，启用发送前先核对积压回复，防止旧通知被发出。

## 1. 启动微信客户端

以下命令使用 Linux、Bash、Docker Compose v2、系统 Python 3.12 和 uv。假设已将含本次变更的 Git 版本检出到 `/opt/efm`，部署账户能在项目目录安装依赖。主机开启时钟同步。使用专用主机，本机 6174 端口不得被其他服务占用，也不要通过反向代理或安全组向公网开放。配置固定了镜像版本和摘要。

```bash
cd /opt/efm/apps/wechat-bridge/deploy/agent-wechat
# 仅首次初始化执行。已有密钥时保留原文件。
sudo bash -euo pipefail <<'SHELL'
umask 077
mkdir -p secrets
chmod 700 secrets
set -C
head -c 32 /dev/urandom | base64 > secrets/api-token
chown 10001:10001 secrets/api-token
chmod 600 secrets/api-token
SHELL
sudo docker compose config --quiet
sudo docker compose up -d
curl --noproxy '*' --retry 5 --retry-connrefused -fsS http://127.0.0.1:6174/health
```

健康检查应返回 `{"status":"ok"}`。在受信终端创建账号并扫码，已有试点账号时跳过创建。以下函数在上述目录使用。

```bash
pilot_wechat_cli() {
  sudo docker compose exec agent-wechat-native wx --token-file /run/secrets/wechat-api-token "$@"
}
pilot_wechat_cli accounts create --alias efm-pilot
pilot_wechat_cli auth login
pilot_wechat_cli --json accounts list
pilot_wechat_cli --json groups list
read -rp '输入试点 account id ' PILOT_ACCOUNT
pilot_wechat_cli --json tokens create efm-read --accounts "$PILOT_ACCOUNT" --scopes read
```

记下账号的 `id`、`ownUsername` 和测试群的 `id`。妥善保存最后一条命令返回的只读密钥，不要录屏或粘贴到聊天。桥接程序拒绝所有者密钥、多账号密钥和额外权限。客户端须处于 `online` 且使用 `native_push`。

## 2. 验证只读收信

```bash
cd /opt/efm/apps/wechat-bridge
uv sync --frozen --no-dev --python /usr/bin/python3.12
umask 077
cp -n deploy/agent-wechat/agent.example.toml deploy/agent-wechat/agent.toml
vi deploy/agent-wechat/agent.toml
read -rsp '输入 Agent 单账号只读密钥 ' EFM_AGENT_WECHAT_TOKEN
echo
export EFM_AGENT_WECHAT_TOKEN
.venv/bin/efm-wechat-bridge --config deploy/agent-wechat/agent.toml observe
```

此时只需配置 `[agent_wechat]` 的 `account_id`、`own_username`、`group_ids`。群 ID 以 `@chatroom` 结尾。私聊默认关闭，需要测试时将授权联系人的稳定微信 ID 放入 `private_ids`。群名、昵称不能代替 ID。

让另一位测试成员发送 `赛程`、`120` 和普通聊天，30 秒内再次执行 `observe`。确认 `groups` 和 `numeric` 数量符合预期。计数是当前样本的快照，重复执行可能包含同一消息。默认 `bid_order = "disabled"` 时只统计数字，群数字不提交 EFM。历史同步、自己发出的消息、读取时已撤回的消息、超过 30 秒或超前 5 秒以上的消息会被过滤。

## 3. 绑定独立 EFM 设备

先通过项目既有 Git 流程发布含新路由的 API 和管理后台。体验环境 `efm-dev`、`efm-admin-dev` 保持从 `MicroXuan/efootball_management` 的 `dev` 分支构建。此次没有数据库迁移。Agent 使用签名接口 `POST /v1/wechat-bot/bridge/agent-wechat/heartbeat`，旧 API 会拒绝连接，不能改用 Windows 心跳地址。

在平台管理的「群机器人」中新建设备。填写配置文件的 `[bridge]`，其中 `api_url` 为 EFM 的 HTTPS 根地址，无需追加 `/v1`，`device_id` 是新设备 UUID，`state_dir` 改为 `"/var/lib/efm-agent"`。保留 `send_enabled = false`。实际运行使用同一个服务用户、状态目录及进程锁。

```bash
cd /opt/efm/apps/wechat-bridge
id efm-agent >/dev/null 2>&1 || sudo useradd --system --user-group --home-dir /var/lib/efm-agent --shell /usr/sbin/nologin efm-agent
sudo install -d -o root -g efm-agent -m 0750 /etc/efm-agent
sudo install -d -o efm-agent -g efm-agent -m 0700 /var/lib/efm-agent
sudo install -o root -g efm-agent -m 0640 deploy/agent-wechat/agent.toml /etc/efm-agent/agent.toml
sudo touch /etc/efm-agent/bridge.env
sudo chmod 0600 /etc/efm-agent/bridge.env
sudoedit /etc/efm-agent/bridge.env
sudo install -m 0644 deploy/agent-wechat/efm-agent-bridge.service /etc/systemd/system/
sudo systemctl daemon-reload
unset EFM_AGENT_WECHAT_TOKEN
```

在仅 root 可读的 `bridge.env` 写入两行。替换下方占位值，禁止复用 Windows 的设备令牌。确保服务用户可以读取项目源码、执行虚拟环境中的 Python。若项目安装时使用了严格的 umask，单独给服务用户授予源码及虚拟环境的读取和目录穿越权限，保留密钥目录的权限。

```dotenv
EFM_AGENT_WECHAT_TOKEN=刚才签发的只读密钥
EFM_AGENT_BRIDGE_TOKEN=新建EFM设备的一次性令牌
```

通过临时 systemd 服务运行预检，与正式试点共享同一份配置和本地队列。避免同时启动多个实例。

```bash
pilot_bridge_check() {
  sudo systemd-run --wait --pipe --collect --uid=efm-agent \
    -p EnvironmentFile=/etc/efm-agent/bridge.env -p UMask=0077 \
    --setenv=TMPDIR=/var/lib/efm-agent \
    /opt/efm/apps/wechat-bridge/.venv/bin/efm-wechat-bridge \
    --config /etc/efm-agent/agent.toml "$@"
}
pilot_bridge_check doctor
```

检查 `passed`、群数量和后台设备的接入方式、版本与心跳。在测试联赛里绑定该设备发现的独立测试群，按需启用查询或拍卖。群 ID、名称和成员资格均需匹配。后台拒绝跨接入方式复用已注册设备，也会拒绝与其他活跃设备已启用群重叠的 Agent 心跳。私信回复还需有近期命令或后台返回的近期联系人授权。已有身份、管理权限和操作确认规则继续生效。

首次初始化以当时的最新事件为起点。预检之后到正式启动之间收到的近期消息仍可能被处理，等后台显示接收健康再发测试命令。

## 4. 启用测试群收发和纯数字出价

在同一 Bash 会话中签发独立的收发密钥，保留原只读密钥供预检使用。

```bash
cd /opt/efm/apps/wechat-bridge/deploy/agent-wechat
pilot_wechat_cli --json tokens create efm-send --accounts "$PILOT_ACCOUNT" --scopes read --scopes send
sudoedit /etc/efm-agent/bridge.env
sudoedit /etc/efm-agent/agent.toml
```

把 `EFM_AGENT_WECHAT_TOKEN` 换成刚签发的收发密钥。在 `[bridge]` 设 `send_enabled = true`，在 `[agent_wechat]` 设 `bid_order = "event_cursor"` 才会提交数字报价。只想测试查询时保留 `disabled`。

```bash
sudo systemctl start efm-agent-bridge
sudo journalctl -u efm-agent-bridge -n 50 --no-pager
```

1. 测试群发送「赛程」，确认只有试点号回复。测试私聊时核对绑定、权限和二次确认。白名单外群及联系人不应触发命令。
2. 在测试联赛选择「微信群」出价渠道，完成竞拍人身份绑定，设置起拍价和加价幅度并开拍。两人依次直接发送 `120`、`130`，无需 @ 或命令前缀。核对审计明细、最高价、低价拒绝、倒计时、暂停恢复及人工审核。小程序大厅批次继续拒绝群数字。
3. 用测试账号对照同秒同价、截止前后、断线重连和进程重启。检查每条微信消息仅产生一次有效处理，已确认的回复没有重发。断线时检查后台设备状态与拍卖恢复流程。
4. 通过试点验收后可用 `sudo systemctl enable efm-agent-bridge` 设置开机启动。

**正式群继续用 Windows。** Agent 的消息时间可能只有秒级精度，同秒使用本地事件游标排序。该顺序不能保证与 Windows 的 `sort_seq` 一致。正式切换前须实测同秒竞争和截止边界，并明确排序规则。

## 停止与排障

```bash
sudo systemctl disable --now efm-agent-bridge
cd /opt/efm/apps/wechat-bridge/deploy/agent-wechat
sudo docker compose stop
```

只停试点。在 EFM 后台停用试点群和设备，核对未完成拍卖及待发任务。长期下线时撤销试点密钥。保留 Docker 卷、配置与 SQLite 以便核对，避免使用 `down -v`。Windows 端无需换号、改令牌或重启。

- `BRIDGE_CHANNEL_CONFLICT` 或 `AGENT_GROUP_IN_USE` 时核对独立设备、账号和群。保留原 Windows 绑定。
- `AGENT_TOKEN_SCOPE_INVALID` 时对照运行模式检查密钥。单独运行 `doctor` 需要只读密钥。
- 收到 HTTP 410、`AGENT_CURSOR_EXPIRED`、游标回退或数据目录身份变化时，先暂停测试批次并停服务。备份客户端卷和本地状态，按微信消息 ID、报价审计及待发记录人工核对缺口。优先恢复匹配的数据目录。只有确认没有待处理记录、完成对账后，才可使用新的空状态目录从最新事件重新开始。
- 发送结果未知时按 EFM 任务 ID 查询原发送记录。核对目标、正文和微信消息 ID 后再决定如何处理及复位熔断。不要直接重发。
