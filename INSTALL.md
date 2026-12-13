# 「小凤」语音助手 —— 安装与使用说明

> 适用版本：**V2.0.0**（接入官方 SenseVoice 识别 + UI 自主选择识别方式/语言）
> 项目：`dsh-voice-assistant` —— 一个 DeepSeek Harness（DSH）bundle 插件。

它把 DSH 从「打字对话」变成「对着电脑说话」：**常驻待机 → 喊「小凤」唤醒 →
说话 → 润色 → 意图路由 → 派给后台专家 → 只播报专家回报的一句要点 → 静默休眠**。

---

## 0. 名词先分清（避免踩坑）

| 概念 | 是什么 | 不是什么 |
|---|---|---|
| **小凤 / router** | 语音入口 + 意图路由（根 agent），负责听、润色、派单、按时间播报要点 | 不是干活的执行者 |
| **专家 / worker** | 后台常驻的领域 agent（基因分析、病理、蛋白设计…），真正执行任务 | 与 DSH 原生「智能体团队」是**两套独立机制** |
| **会话 / session** | 运行时资源。每位专家可有多个会话（默认会话 + 按需新建），有跨会话记忆摘要 | V1.8 起不再与专家一对一硬绑定 |

V1.8 已把插件专家系统和 DSH 自带的团队功能彻底隔离：常驻助手在全新干净的
`session-voice-assistant-root-v2` 会话里启动，不带任何 team 事件。

---

## 1. 前置要求

| 项 | 要求 |
|---|---|
| DSH | 已安装并能以 web profile 启动；需 `@deepseek-ai/dsh-host-webserver >=0.2.2-rc.1 <0.3.0` |
| Node.js | 20+（推荐 22.x） |
| 浏览器 | Chrome / Edge 等支持 Web Speech API 的现代浏览器 |
| 麦克风 | 系统已授权浏览器使用（首次点击语音球后浏览器才申请权限） |
| 网络 | 浏览器 Web Speech 识别依赖境外云端；受限网络下用插件**内置**的识别后端（见第 8 节） |
| 模型（可选但推荐） | 内置识别需要约 700 MB 磁盘：Whisper small 465 MB + SenseVoice int8 228 MB，由 `npm run setup:asr` 安装；首次可离线从已装插件目录校验后复制 |

V2.1 起识别 runtime 是**随项目入库的 vendored 原生包**（`vendor/node_modules/`，约 23 MB），
不依赖 DSH profile 是否装了 `dsh-ears` / `voice-input-bundle`。`lib/client.js` 仍由
`build.mjs` 零依赖打成 classic script。

---

## 2. 安装

### 2.1 通用步骤（其他机器）

```sh
cd dsh-voice-assistant
node build.mjs                        # 生成 lib/client.js（首次必做）
npm run setup:asr                     # 安装内置识别模型（离线可加 --no-download）
dsh plugin --profile web add "$PWD"   # 把当前目录装进 web profile
```

`setup:asr` 把模型装进项目内 `.data/asr/`（可用 `DSH_VOICE_ASR_HOME` 改路径），
逐文件做字节数 + SHA256 校验；本机若已装 `dsh-ears` / `voice-input-bundle`，
会优先从它们的模型目录**校验后复制**（不联网）。模型二进制不入库。

`dsh plugin add` 会触发 pnpm 重装；如果用 `link:` 依赖，注意从
`profiles/web` 到项目根的相对路径层数（通常是 `../../../`）。

### 2.2 加入 bundle 列表

确认 `~/.dsh/profiles/web/package.json` 的 `dsh.profile.bundles` 里含
`dsh-voice-assistant`：

```json
"bundles": [ "...", "dsh-voice-assistant" ]
```

### 2.3 启动 / 重启 DSH

```sh
node <DSH_HOME>/profiles/node_modules/@deepseek-ai/dsh/lib/bin.js --profile web --no-open
```

> Windows + PowerShell 环境若因 `HTTP_PROXY` / `http_proxy` 冲突导致 `Start-Process`
> 报「已添加项」，用上面的 `node` 直调 + 日志重定向，绕开 `Start-Process`。

### 2.4 开发者本机安装（junction 方式）

若要把源码目录直接挂进 profile（改代码即时生效）：

```
源码：   <项目目录>/dsh-voice-assistant
已装为： <DSH_HOME>/profiles/web/node_modules/dsh-voice-assistant（junction 指向源码）
```

> 注意：**改 `src/client/**` 必须 `node build.mjs` 重建**；改宿主半（`lib/**`、
> `index.js`、`cordis.patch.yml`）必须**重启 DSH**。旧浏览器页需**硬刷新**才拿到新 bundle。

---

## 3. 配置

配置文件：`~/.dsh/profiles/web/cordis.patch.yml`（随插件模板，按 id `voice-assistant` 覆盖）。
V1.8 常用项：

```yaml
- id: voice-assistant
  name: 'dsh-voice-assistant'
  config:
    wake:
      word: '小凤'                      # 唤醒词
      aliases: ['小风', '晓凤', '小枫']  # 同音容错
      inlineCommand: true               # "小凤，帮我看下" 一句话唤醒+下指令
    language: 'zh-CN'
    sleep:
      idleTimeoutMs: 60000              # 静默多久休眠
      keepWakeWord: true                # true=休眠仍常听「小凤」（本地识别，默认）
                                        # false=休眠真关麦（需点球/快捷键）
      chime: true                       # 唤醒/休眠提示音
    asr:
      engine: 'auto'                    # auto | ears | sensevoice | webspeech | http
      local:
        enabled: true                   # 内置识别（V2.1+，无需外部插件）
        shortUtteranceSeconds: 3        # V2.4.3：短于此秒数整段直推 decode（唤醒词必须）
                                        # 调大可覆盖更长的短指令；调到 0.2 则几乎都走 VAD
    tts:
      engine: 'browser'                 # browser=系统语音零延迟 | http
    turn:
      silenceMs: 500                    # V2.6：声音停多久算"这轮说完"（0.5s–10min）
      maxTurnMs: 300000
      echoGuard: true
      steerWhileThinking: true          # V2.6：思考中也开麦，说话可打断
      barge: true                       # V2.6：播报中保持开麦、插话可打断并记话头
    confirm:                            # V2.4.8 工单确认闸（V2.4.9：只对真专家生效）
      enabled: true                     # 总开关。false = 一律直派（连专家也不再确认）
      timeoutMs: 20000                  # 念完工单等多久，夹取 5–60s
      template: ''                      # 工单念法模板，留空用内置（需含 {task} 与 {worker}）
      maxTaskChars: 60                  # 念出的任务描述最长多少字
    agent:
      enabled: true
      sessionId: 'session-voice-assistant-root-v2'   # 常驻助手会话 id（V1.8 换新）
      persist: true
      rootPreset: none             # V2.4.5：助手不挂文件/命令工具（专家仍用 preset: standard）
    memory:
      global: false                     # 全局记忆（对所有会话生效），默认关闭
      text: ''
    routing:
      expertDirs:                       # 专家定义唯一真相源（不配则用 ~/.dsh/voice-assistant/experts）
        - /path/to/your/experts
```

⚠️ **`turn.silenceMs` 是「四层一致」旋钮**：实机值在 `cordis.patch.yml`，代码默认在
`lib/config.js`，客户端兜底在 `src/client/core/constants.js` + `runtime.js`，还有测试哨兵。
只改一处会造成「代码默认 10s、实机跑 5s」的幽灵差异。改宿主半配置**必须重启 DSH**。

日常调整不必改文件：设置面板的「停止时长」可即时切 0.5 / 1 / 2 / 3 / 5 秒，选择存在浏览器
偏好里（刷新保留），选「跟随配置」则回到 `cordis.patch.yml` 的值。面板选项只作用于当前浏览器。

⚠️ **但「感知延迟」并不是 0.5 秒，而是约 1.2 秒**：识别引擎的 VAD 常规档还要静音 700ms
才切出片段，片段到达前这个计时**根本不会开始**。本次只调了提交阈值、没动 VAD。

---

## 4. 使用

| 操作 | 方式 |
|---|---|
| 启用语音 / 唤醒 / 打断播报 | 单击语音球 |
| **说完了，立即提交** | **正在听时单击语音球**（不必等满静音） |
| 打开状态面板 | 长按语音球 600ms，或右键 |
| 唤醒 / 休眠切换 | `Alt + Shift + V` |
| 喊「小凤」 | 待机态直接说；「小凤，帮我看看这个报错」一句话下发 |
| 试听 | 面板里的「试听」 |

**状态点颜色**：绿=待机、蓝=在听、橙=思考、紫=播报、灰=休眠。
气泡显示待提交内容 + 倒计时，或实时字幕。

### 4.0 专家桌宠（V1.9）

- **空闲看不到、工作才出现**：没有专家在干活时，页面上一张桌宠都没有；一旦派单给
  某位专家，它才从左侧滑入 + 轻微弹跳冒出来，任务结束自动收起。
- **透明底**：桌宠形象是透明背景的卡通图，没有白色卡片边框，直接浮在界面上。
- **单个控制**：每张桌宠右上角有自己的「−」按钮，可单独收起这位专家（不影响其它）；
  位置可各自拖拽，拖过的位置会记住。收起只在本任务内生效，任务结束自动恢复。
- hover 桌宠可看到它当前正在处理的任务。

### 4.1 专家管理（V2.2：唯一真相源 + 实时同步）

**专家定义只有一份**：`~/.dsh/voice-assistant/experts/*.json`（可用
`routing.expertDirs` 改路径，不配就用这个默认目录）。代码里不再内置任何
领域专家，只有 `general` 这一个系统兜底锚点（路由失败落点，不可删）。
目录里每个顶层 `*.json` 是一位专家，字段是**完整定义**、不跟任何模板合并：

```json
{
  "id": "chem",
  "label": "小化 · 化学",
  "description": "分子建模与性质预测。",
  "persona": "你是「小化」，专注化学分析……",
  "skills": []
}
```

四个入口都汇到同一份文件。**增删当场生效（约 250ms，无需重启）；改定义（同 id 换
persona / skills / label / description）需重启 DSH** —— 已建 agent 的人格与技能在
它的 `setup()` 里固定，`applyChanges` 只能更新花名册与 health 并告警，不会重建 agent。

| 入口 | 做法 |
|---|---|
| 语音 | 「列出专家」「新增专家 化学，负责化学分析」「删除专家 化学」 |
| HTTP（前缀 `/plugins/dsh-voice-assistant/api`） | `GET /experts` 列出；`POST /experts` 新增；`DELETE /experts/<id>` 删除 |
| 手工改目录 | 直接往目录丢/删/编辑 `*.json`，`fs.watch` 自动重扫 |
| 直接编辑 JSON | 同上，改完即时同步 |

每次变动都会调 `applyChanges()`：原地更新运行时花名册（路由 prompt、
客户端配置、桌宠头像映射都跟着变），新增的建常驻 agent、删除的从委托中枢
注销并清掉会话注册表里该专家的会话与跨会话摘要。

- 删除 = 直接删掉 `<id>.json`（旧版 `{"disabled":true}` 墓碑仍兼容）。
- `general` 不可删；目录里写 `general.json` 会被忽略。
- `id` 必须匹配 `[a-z0-9][a-z0-9_-]{0,63}`，`label` 与 `description` 必填。
- 目录不存在属正常初始态，不会报假红；`routing.workers` / `routing.experts`
  内联清单只在目录全部不可读时作兼容兜底，不再作为配置入口。

### 4.2 会话管理（V1.8；V2.4 加状态机）

每位专家有若干会话，可按需新建/切换/关闭；派单可指定投到哪个会话。

- 语音：「列出会话」「给小因开个会话」「切换到小因会话」「关闭小因会话 2」
- HTTP：`GET /sessions`、`POST /sessions/<id>`、`POST /sessions/<id>/switch`、
  `POST /sessions/<id>/status`、`POST /sessions/<id>/rename`、
  `DELETE /sessions/<id>/<sid>`；`POST /delegate` 可带 `sessionId` 指定会话。

专家记忆是**每专家一份跨会话摘要**：派单时注入、完成后回写要点，所以新会话也能
接上这位专家此前在别的会话做过的事。

#### 4.2.1 会话状态（V2.4 需求④）

每个会话有三个状态，**每位专家同时只有一个活跃会话**：

| 状态 | 含义 | 会接任务吗 |
|---|---|---|
| 活跃 | 当前接受语音派单的会话 | 会 |
| 挂起 | 保留上下文，暂不接任务 | 不会 |
| 完结 | 任务已交差，保留在列表备查 | 不会 |

两种改法（都要**你确认**才生效，系统不会自己改）：

- **面板**：长按语音球 → 「管理专家会话…」→ 每个会话右边三颗按钮
  「活跃 / 挂起 / 完结」，点一下即生效，当前状态那颗会高亮。
- **语音**：「挂起小因的会话」「把小因的会话2设为挂起」「完结基因会话」
  「激活小因的会话」。

几条行为约定：

- 切换活跃时，**原来那个活跃的自动变挂起**（不删，随时能切回来）。
- **「完结」和「关闭」是两件事**：完结只是标记（会话还在列表里），关闭是把它
  从列表移除。完结的会话**可以再改回活跃**。
- 挂起/完结掉最后一个活跃会话后，该专家就"没有活跃会话"了 —— 这时**下一个
  派给它的任务会自动新开一个会话**，并用任务名命名（比如「分析这批数据」）。
- 新建的会话如果还没派过活，名字显示为「待命」；派第一个任务时自动换成任务名。
  你自己改过的名字不会被任务名覆盖。

### 4.3 常见问题

- **说完不提交？** V2.6 默认静音满 **0.5 秒**才算一轮结束（面板「停止时长」可改），中途文字在涨但不发给模型是正常的；
  单击语音球可立即提交。注意**感知延迟约 1.2 秒**——引擎 VAD 还要静音 700ms 才切出片段。
- **为什么说了话助手没反应？** V2.6 起思考和播报期间都保持开麦（`turn.steerWhileThinking` /
  `turn.barge` 默认 true）。思考期被打断时，若 `agent.steer: true` 你这句话会被**注入**
  正在跑的 turn（纠偏）；若为 `false` 则**丢弃当前那轮思考**、把你这句话当新一轮重新提交。
  播报期被打断时会立刻停下并记住话头，之后说「继续」可以接上。环境回声明显时把这两个开关设 false 退回半双工。
- **助手还是被打断 / 喊停它不停？** V2.7 加了一道「打断资格」门槛（`turn.bargeMinChars`，默认 4）：
  一个片段去标点后**不足 4 字**不够格打断，专门挡环境里的旁人短促人声与识别噪声幻觉
  （实测是「嗯。」「我。」「对。」这类）。想更迟钝就调大（如 6–8，夹取上限 20）；
  调回 2 等于退回被环境打穿的状态。**「停」「等一下」「别说了」这类叫停词是豁免的**
  —— 它们短但意思明确，照旧能打断。⚠️ 这道判据是**纯文本**的，挡不住"旁人正在说一句
  完整的话"（那需要声学回声消除或说话人分离）；那种情况请把 `turn.barge` /
  `turn.steerWhileThinking` 设 false 退回半双工。
- **说「你好」为什么答得特别快？** V2.7 加了本地规则库（`smallTalk.enabled`，默认开）：
  问候/道谢/告别/身份/能力/在否/休眠/停止 这八类常用话在**本地**接住，**完全不走模型**，
  零等待。想让它一律走模型（比如想观察润色与路由效果）就把 `smallTalk.enabled` 设为 `false`。
  注意：「你好，帮我查一下任务 7」这种**带真指令**的话不会被规则库吞掉（判据是整串恰好命中，
  不做子串包含）。
- **什么时候会让我「确认」一下？** 只有**要派活给专家**时。助手会先念一张工单
  （"我理解的任务是：…，准备交给XX。确认吗？"），你说「确认」才派；说「算了」
  就作废；**20 秒**不答自动作废。问它自己就能答的问题、闲聊、管理系统指令
  （切会话、唤醒休眠等）**不念工单、直接执行**——那些没有"派错人"的风险。
  念工单的那两句话会**临时关麦**，念完约 0.7 秒自己恢复，不必管。
  想彻底关掉这个闸（连专家也直派）就把 `confirm.enabled` 设为 `false`。
- **喊「小凤」叫不醒？** V2.4.2 起休眠默认常听唤醒词（内置识别是本地推理，
  音频只走 127.0.0.1）。先确认：① 首次要点一次语音球（浏览器要求用户手势才
  给麦克风）；② 设置面板的「休眠常听唤醒词」没有被关掉；③ 识别方式不是
  「未检测到」。**V2.4.3 修了最关键的一处**：宿主识别端曾对客户端已切好的
  短片段再做一次 VAD 切句，把两三个字的唤醒词整段吞掉、静默返回空文本 ——
  现在短于 `asr.local.shortUtteranceSeconds`（默认 3 秒）的音频会整段直推
  识别，且 VAD 一个段都没切出来时还有兜底。升级后**需要重启 DSH**（这是
  宿主侧改动，光刷新浏览器不够）。想让休眠真关麦就把开关关掉。
- **「浏览器识别能唤醒、本地 SenseVoice 唤不醒」？** V2.4.4 修的就是这个。
  根因是**换引擎时没有重新下发唤醒短档**：新引擎用常规档（2000 字节下限）
  听「小凤」，0.4–0.6 秒的片段被静默丢掉。现在换引擎后会重新下发；同时
  唤醒片段钉成中文（0.5 秒不足以做语言自动检测）、起音降到 1 帧（少丢半个字）。
  若仍唤不醒，**用设置面板的「唤醒自检」**：点一下录 3 秒，它会显示模型
  实际听到的原文 —— 是「晓峰」这类同音（已容错）还是「（空）」/别的字，
  一眼就能分清是麦克风、VAD 还是识别的问题。
- **怎么确认短音频识别真的通了？** 跑 `npm run probe:wake-asr`（需要 DSH 在运行）：
  它喂一段 0.9 秒的类语音音频，断言后端返回 `mode=direct` 且文本非空。
  只想看 VAD 参数的影响可跑 `npm run diag:sensevoice-vad`。
- **首次无反应？** 浏览器要求用户手势后才给麦克风/音频权限，先点一次语音球。
- **识别报 `speech-network`？** 浏览器 Web Speech 连不上境外云端，见第 8 节换后端。
- **侧栏会话全消失 / 新建不出来？** 别慌，数据通常完好。先跑
  `npm run check:sessions`。根因几乎都是有人在 `~/.dsh/sessions/` 里**原地改了会话目录名**
  → 目录名与日志首帧 `header.id` 错配 → workspace 插件挂载失败。**绝不原地改名，坏会话只移出。**

---

## 5. 验证

改完代码先跑纯逻辑层（不需要 DSH 在跑）：

```sh
npm test                    # 20 个测试文件全绿
node build.mjs --check      # 只校验不写盘
npm run verify              # 会话完整性 + 宿主半冒烟 + agent 路由
```

需要 DSH 在跑的真机验收：

```sh
npm run probe:ledger        # 播报水位 / 去重
npm run probe:expert-http   # 专家管理 HTTP（GET/POST/DELETE）
npm run probe:sessions      # 会话管理 HTTP
npm run probe:visuals       # 真浏览器：素材/桌宠/拖拽/音球
npm run probe:wake          # 真浏览器：唤醒词写法 / 休眠唤醒 / 常听开关
npm run probe:wake-chain    # 真浏览器：webm → onFinal → 唤醒 全链路
npm run probe:engine-swap   # 真浏览器：待机中换引擎后仍是唤醒短档（V2.4.4）
npm run probe:stop-duration # 真浏览器：停止时长切档/刷新保留/跟随配置（V2.4.5）
npm run probe:silence       # 真浏览器：恒定底噪 18s 不产生任何 /asr/local 请求（V2.4.6）
npm run probe:noise-gate    # 真浏览器：起伏噪声打了请求也不出转录文本（V2.4.6）
npm run probe:wake-ack      # 真浏览器：喊唤醒词真的调了播报器、界面与语音同句、去重（V2.4.7）
npm run probe:work-order    # 真浏览器：工单确认闸（念工单/确认才派/取消/超时/通用路径不出单，V2.4.9 已扩）
npm run probe:wake-asr      # 真机：短音频后端真的出文本（mode=direct），噪声走 silence-gate
npm run probe:expert-cmd    # 语音专家命令
npm run probe:session-cmd -- "<带 token 的 URL>"   # 语音会话命令
```

健康自省（需认证）：

```sh
# 1) 取 token（按 mtime 取最新日志里的 token）
# 2) GET /?token=xxx → 303 + Set-Cookie
# 3) 带 cookie 访问：/plugins/dsh-voice-assistant/api/health
#    期望：HTTP 200、version=2.4.9、ok=true、problems=[]、asrLocal.native 两项为 true
```

---

## 6. 目录结构（V2.2）

```
index.js                     插件入口：装配宿主半
cordis.patch.yml             增量配置（唤醒/识别/播报/轮次/专家/会话…）
build.mjs                    零依赖 ESM → classic script 打包器
lib/
  config.js  client.js      配置归一化 / 客户端注入
  router.js  delegation.js  意图路由 / 派单中枢（slot 复合键）
  workers.js  agent.js      general 锚点 + 目录 JSON 扫描 / agent 定义
  expert-registry.js        目录 JSON 的 CRUD + 校验 + 原子写盘
  expert-manager.js         增删落盘 + 原地 splice 热生效 + fs.watch 目录监听
  expert-sessions.js        会话注册表 + 三态状态机 + 按任务名命名 + 跨会话记忆摘要（<expertDir>/_state/sessions.json）
  session-manager.js        会话管理中枢（状态写入口 + 派单落点判定；HTTP 与语音命令共用）
  routes.js                 HTTP 路由（health/experts/sessions/delegate…）
  report.js  interactions.js 要点汇报队列 / 统一互动流
  skills.js                 专家技能注册
  avatars.js  activities.js 素材白名单路由 / 专家忙闲投影
  asr/manifest.js            内置识别模型清单（URL/字节/SHA256）与校验
  asr/runtime.js             内置识别服务（可用性/子进程生命周期/转写）
  asr/worker.js              SenseVoice / Whisper 推理子进程
src/client/                  客户端半（状态机/唤醒/采集/TTS/浮层 UI）
skills/somatic-mutation-report/  内置基因分析技能
assets/characters/           专家卡通素材（Q 版透明底 PNG）
vendor/node_modules/         内置识别的 vendored 原生包（随源码入库）
.data/asr/                   内置识别模型（不入库，npm run setup:asr 安装）
tests/  tools/               单测 / 冒烟探针 / 会话自检工具
```

---

## 7. 卸载

从 `dsh.profile.bundles` 里删掉 `dsh-voice-assistant` 并重启 DSH 即可。
本插件**没有 disable 任何官方行**，删除不牵连其他插件。

---

## 8. 语音识别后端说明

默认基线是**浏览器 Web Speech**（零配置），但它依赖境外云端，国内受限网络下会报
`speech-network`。可选：

| 后端 | 说明 |
|---|---|
| 浏览器 Web Speech | 零配置，依赖境外云端 |
| **内置本地 Whisper（V2.1）** | 项目自带 `whisper.node` 原生包 + `ggml-small.bin`（465MB），语言钉死 `zh`；**不需要装 `dsh-ears`** |
| **内置本地 SenseVoice（V2.1）** | 项目自带 `sherpa-onnx-node` + SenseVoice Small INT8（228MB）+ Silero VAD；支持 auto/zh/en/粤/ja/ko；**不需要装 `voice-input-bundle`** |
| `http` 自建端点 | 任意 OpenAI 兼容 `/audio/transcriptions`，在 `asr.http` 配置 baseURL/apiKey/model |

### 8.1 在 UI 里选识别方式（V2.1）

**长按语音球（或右键）打开设置面板 → 「识别方式」下拉**，即可自主切换：
`自动` / `浏览器识别` / `本地 Whisper（内置）` / `本地 SenseVoice（内置）` / `上游转写`。
没探测到的引擎会标「（未检测到）」且不可选。选中 SenseVoice 后会多出「识别语言」下拉
（auto / zh / en / yue / ja / ko）。

- **即时生效**：选中即切引擎，不用改配置、不用重启。
- **刷新保留**：选择存在浏览器 `localStorage`（key `xfv:v1:asr-preference`），覆盖
  `cordis.patch.yml` 的 `asr.engine`。想回到配置文件的值，选「自动」即可。
- **仍有降级**：手动选的引擎运行时失败（如网络不通）照样自动回退到其它可用引擎。
- **两个外部语音插件都不是前置条件**：它们即使完全卸载，内置后端照常工作。

### 8.2 内置后端的配置与排障

档位写在**插件配置**（`cordis.patch.yml` 的 `voice-assistant.config`），不再写 dsh-ears 段：

```yaml
asr:
  engine: auto          # auto / webspeech / ears(内置Whisper) / sensevoice(内置) / http
  local:
    enabled: true
    whisperModel: small # tiny / base / small / medium / large / turbo
    sensevoicePrecision: fp32   # V2.7 默认档：fp32(全精度,894MB) / int8(量化,228MB)
    whisperLanguage: zh # 短片段自动语言检测必错，钉死中文
```

**V2.7 起 `sensevoicePrecision` 默认为 `fp32`**（更准，代价已实测）：
权重 894MB / int8 228MB = 3.9×；冷启动 1.4s→**2.8s**、单段推理 62ms→**135ms**、
识别子进程常驻内存 365MB→**1020MB**。因 ASR worker 是**长驻子进程**，冷启动只在
第一次识别时付一次，之后每段只多约 73ms；主要代价是常驻内存。
**内存紧张或发现识别变慢就把这一行改回 `int8`**，无需改代码。
模型需在 `node tools/setup-asr.mjs` 时一并下载（fp32 是清单里的独立资产）。
自己量一遍：`node tools/bench-sensevoice-precision.mjs`（两个都跑并对比；
**量内存务必**加 `--model=fp32` 分两次进程跑，同进程里先后建两个 recognizer 会互相污染 RSS）。

- 模型检查：`GET /plugins/dsh-voice-assistant/api/asr/status`——两项 `available` 都应为 true；
  `reason` 会明说 `missing` / `size:*` / `sha256-mismatch` / `native-runtime-missing`。
- 推理验证：`node tools/probe-local-asr.mjs`（不启 DSH）、
  `node tools/smoke-local-asr-http.mjs`（启 DSH 后）、
  `node tools/cdp-local-asr-probe.mjs`（真浏览器）。
- 换模型档位后重跑 `node tools/setup-asr.mjs --model <档位>`；下载器支持 `hf-mirror` 回退。
- 换平台时按 `vendor/README.md` 替换平台原生包；缺包时状态接口会明确报
  `native-runtime-missing`，不会静默不可用。

> **当前配置（2026-11-25，V2.1）**：识别基线仍是浏览器 Web Speech；受限网络下
> `asr-unreachable` → 死名单 → 自动切到内置 Whisper（本会话内不切回，避免抖动横跳）。
> 两条本地链都在本项目的子进程里跑，模型在 `.data/asr/`，与两个外部插件的安装状态无关。

---

## 9. 版本

`2.6.0` · MIT License · 详细变更与历史踩坑见 [README.md](./README.md)。

**V2.6（本版）双工重设计** —— 听与说并行：思考和播报期间都保持开麦，用户随时可
打断并重新回复。

1. **全双工**：`turn.steerWhileThinking` 与 `turn.barge` **都默认开**（旧的半双工默认
   已过时）。播报期说话 → 立刻停下播报并把**话头存下来**，之后说「继续」可以接上
   （由 LLM 重组续话，**不**自动重播剩余文本）。思考期说话 → 按 `agent.steer` 分两档：
   `true` 把这句话**注入**当前 turn（纠偏，不丢弃）；`false` **丢弃当前那轮思考**、
   把你这句话当**新一轮重新提交**。
2. **缩减延迟**：静音提交阈值 3s → **0.5s**（面板档位改 0.5/1/2/3/5 秒）；
   `polish.timeoutMs` 8000 → **5000**（上界 30000 → 15000）；`routing.timeoutMs`
   10000 → **8000**（**没有**降到 6s，路由冷启动实测约 6.0s，8s 留 33% 余量）。
3. **话头续接 / 思考丢弃**：新增**丢弃代数闸**。思考期被打断时，那一轮的
   `turn/end` 会在**所有副作用之前**被拦下 —— 不补 patch、不播报、不记回声、
   不推进状态机。旧实现只做到"停下播报"，做不到"丢掉这一轮"。

⚠️ **两个必须知道的口径**：

- **超时是"天花板"不是"耗时"。** 真机实测 `/polish` 往返 **0.3–0.9 秒**、
  `/route` **1.0–1.5 秒**。调小超时**只在模型挂住时**生效，不会让正常调用变快，
  只会把"慢但会成功"的一次变成降级（润色退回规则清理、路由落到 `general`）。
  所以"缩减思考时间"不能靠调小超时，本次真正的延迟收益来自静音阈值与双工打断。
- **感知延迟 ≈ 1.2 秒，不是 0.5 秒。** 识别引擎 VAD 常规档还要静音 700ms 才切出
  片段，片段到达前 `TurnGate` 的计时**根本不会开始**；网页识别另有 900ms 切段。
  本次**只改提交阈值、未动 VAD**（动 VAD 会牺牲识别精度，需单独评估）。

**升级后需要硬刷新浏览器 + 重启 DSH**（客户端与宿主侧都改了：`lib/config.js`、
`lib/router.js`、`cordis.patch.yml`）。环境回声明显、或不想被环境人声插话时，
把 `turn.steerWhileThinking` / `turn.barge` 设为 `false` 即可退回旧半双工。

V2.4.9 把 V2.4.8 工单确认闸的**确认范围收窄为仅真专家**：

1. **改的是什么**：V2.4.8 首版对**两条路径**都出工单——派给专家、以及落到通用
   `general` 由根助手处理。本版按用户裁定，**只对真专家确认**：通用 `general`
   与无路由（助手自己处理）这两条路径**直接执行、不出工单**。
2. **为什么**：`general` 是路由架构的兜底锚点，用户说什么它都接，本来就没有
   "派错人"这回事；真正的风险只在派专家——`/delegate` 会让后台专家**去动文件、
   跑命令**，一旦派错**不可挽回**。
3. **两个开关是正交的**：`confirm.enabled` 仍是**整闸总开关**（设 `false` = 连专家
   也不再确认，退回 V2.4.7 的直派行为）；"哪些目标需要确认"由判据函数
   `requiresWorkOrder(workerId, enabled)` 单独决定。想只给专家留确认就别动总开关。
4. **对使用者的影响**：跟小凤闲聊、问它自己就能答的问题（走通用路径）**不再被
   要求确认**，直接答；只有要派活给专家时才会念工单等你一句「确认」。

**升级后需要硬刷新浏览器**（客户端逻辑变了）；本次未改宿主侧识别链路，
但 `lib/config.js` 的配置注释有更新，**建议一并重启 DSH**。

V2.4.8 新增「**工单确认闸**」：识别出结果之后、任务分发之前，先把识别结果整理成
一张工单（"我理解的任务是：…，准备交给XX。确认吗？"）念回给用户，
**听到明确确认才真正派单**：

1. **为什么**：V2.4.7 之前的链路是「识别 → 润色 → 路由 → **直接派单**」，而语音
   识别必然有字错（同音字、断句、专业词），派单又有副作用（专家真的会去动文件、
   跑命令），派错**不可挽回**。工单同时念出"我理解的任务"与"准备交给谁"——
   这两处正是唯一能发现的错误。
2. **判据保守**：只有明确听到确认类词才派单；「算了」「不用了」这类取消词作废工单；
   「我不确认」必须落 `unclear`（靠**成分分解**而非子串包含守住）。
   **未明确时**按用户裁定**当作新指令**（作废旧工单、这句话继续走正常链路）。
3. **默认 20 秒**未答复即超时作废并出声交代（`confirm.timeoutMs`，夹取 5–60s）。
4. **念工单时会临时关麦**：工单里有「确认吗」这类短句，不关麦的话助手会听见自己
   的问句、把它当成你的回答，于是**用自己的问句确认了自己的工单**。念完 0.7 秒后
   自动恢复麦克风。

V2.4.7 修「**喊了唤醒词，只在语音球上打字「我在，请说」，不出声**」，
并顺手补掉 V2.4.6 文本闸的一处漏网：

1. **根因是能力缺失，不是回归**：`handleFinal()` 的唤醒分支（待机、休眠两条）
   从 V1.0 起只调 `notice()` 打一行界面文字 + `chime("wake")` 响一下提示音，
   整条链路从未调用 `speaker.speak()`。
2. **修法**：新增 `wakeAck()` 作为唤醒应答的唯一出口 —— 先 `notice()` 显示，
   再把应答文本登记进 `echoGuard`，最后 `speaker.speak(ack)` 念出来。文案取
   `wake.ackText`（默认「嗯，我在，您请说。」），开关 `wake.ackEnabled`
   （默认开）。
3. **三处配套**：① **去重** —— 同一句唤醒可能被切成两段或被流式引擎判两次，
   `WAKE_ACK_DEDUPE_MS`（3 秒）内只应答一次；② **抢话打断** —— 用户抢先开口时
   `pushFragment()` 立刻 `speaker.cancel()`，不把没念完的应答拖下去；
   ③ **回声登记** —— 应答文本进 `echoGuard`，避免下一段识别到的自回声被当成
   用户指令（`MIN_ECHO_LENGTH` 是 4，所以默认文案 6 字够用）。
4. **关键取舍：应答不进「播报中」状态**。进了会触发既有的「播报时关麦」，而
   唤醒短档只需 300ms 静音就收尾，`「小凤，帮我打开项目文件夹」`会被切成两段，
   后半句（真指令）正好落进应答期被吞掉。所以应答**保持开麦**，自回声交给
   文本级 `echoGuard` + 声学级 `echoCancellation: true` 两道既有防线。
5. **英文幻觉补堵**：真机探针喂 fake device 蜂鸣时 SenseVoice 幻觉出英文
   **「The.」** —— 归一化后 3 个字母，V2.4.6 的「实义字符 ≥ 2」判据直接放行。
   文本闸补一条「不含汉字时至少 4 个字符」，专挡 `The.` / `you` / `yes` / `OK`
   这类短功能词幻觉；带汉字的正常输入（含中英混说）不受影响。

**升级后需要硬刷新浏览器**；若从 V2.4.6 或更早升级，宿主侧也改了
（`lib/asr/speech-gate.js`、`lib/config.js`），**需一并重启 DSH**。

V2.4.6 修「**没有声音也一直在转录**」（噪音幻觉），两层堵：

1. **客户端出站闸**（`core/engines/http.js`）：一段录完先看段内能量统计，
   要求 `speechFrames ≥ 2` 且 `max/min ≥ 1.6`（有音节起伏）才发识别请求；
   恒定背景音（风扇/空调/正弦）只留一条 `dropped: true, reason: "no-speech"`
   记录，不再打 `/asr/local`。VAD 两档参数**未改动**（保 V2.4.2~V2.4.4 唤醒修复）。
2. **宿主侧纵深防御**（`lib/asr/speech-gate.js`）：信号闸（活跃帧 lag-1 自相关）
   + 文本闸（去标点后实义字符 < 2 视为幻觉）双层过滤，命中返回
   `mode: "silence-gate"`、空文本、不跑 decode。应急开关 `asr.local.speechGate.enabled`。

实测旧行为：纯静音→「没。」、440Hz 正弦→「我。」、白噪声→「嗯。」、调幅噪声→「嗯。」、
低通风声→「。」——这些现在全部被拦。**信号特征分不开纯音与真语音，文本闸才是兜底**。

**从 V2.4.5 升到 V2.4.6 需要重启 DSH + 硬刷新浏览器**（宿主与客户端都改了）。

V2.4.5 在 V2.4.4 基线上只做两件事：

1. **停止时长 5 秒 → 3 秒**：`turn.silenceMs` 默认值的四处
   （`cordis.patch.yml` / `constants.js` / `config.js` / `runtime.js`）一并收到
   3 秒，测试哨兵同步。设置面板新增「停止时长」下拉，可即时切 3 / 5 / 8 / 10
   秒或「跟随配置」，选择落浏览器偏好（刷新保留）；切档时若已有待提交内容，
   计时从切换那一刻重新起算，改设置本身不会触发提交。
2. **助手职责固定**：小凤只理解问题、语义识别、分配任务、了解进度、汇总结果。
   `DEFAULT_PERSONA` 明写「不操作文件/文件夹、不写代码、不生成报告、不调用
   工具、不执行命令」，路由 prompt 把动手活一律派给专家；更关键的是
   `agent.rootPreset=none` 让根 agent **真的没有**文件/命令工具，专家仍用
   `agent.preset: standard`（两个旋钮独立，派单架构不空转）。

V2.4.4 修「**浏览器识别能唤醒、本地 SenseVoice 唤不醒**」：唤醒短档只在状态
迁移时下发，`swapEngine()` 换引擎后没重下发，新引擎退回常规档把「小凤」短片段
静默丢掉；现在判据抽成 `core/listen-policy.js`，迁移与换引擎共用且幂等，并有
「唤醒自检」按钮与识别流水。

V2.4.3 修的是第四层：宿主 SenseVoice worker 曾对客户端**已经切好**的短片段
再做一次 Silero VAD 切句，0.5–0.9 秒的「小凤」被判成非语音段 → 一次
`decode()` 都没跑 → 返回空文本 → `onFinal` 从不触发。现在短于
`asr.local.shortUtteranceSeconds`（默认 3 秒）的音频整段直推识别。

V2.4 回到 V2.2 基线做了四件事：面板顶部防溢出、专家桌宠放大一倍、会话按任务名
命名、**会话状态机**（每专家唯一活跃会话 + 活跃/挂起/完结三态 + 只有活跃会话
收任务 + 全不活跃则派单时新开一个）。详见 README 的 V2.4 章节。
