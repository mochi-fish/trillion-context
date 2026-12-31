![trillion-context](docs/assets/banner.jpg)

<div align="center">

<sub>横幅立绘基于「大肥鱼」原始人设生成，随仓库以 MIT 授权。</sub>

<br>

**简体中文** ｜ <a href="./README_en.md">English</a> ｜ <a href="https://github.com/ranxianglei/billion-context">上游 billion-context 原版文档</a>

<br>

<div>
<a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT_%2B_Attribution-2A78D6?style=flat-square" alt="License"></a>
<a href="https://github.com/ranxianglei/billion-context"><img src="https://img.shields.io/badge/Upstream-ranxianglei%2Fbillion--context-1BAF7A?style=flat-square&logo=github" alt="Upstream"></a>
<a href="https://github.com/mochi-fish/fish-sessionless"><img src="https://img.shields.io/badge/Paired_With-fish--sessionless-3F4F59?style=flat-square" alt="fish-sessionless"></a>
<a href="https://baka.studio/p/sessionless-architecture/"><img src="https://img.shields.io/badge/Design_Spec-sessionless--architecture-EB6834?style=flat-square" alt="Design Spec"></a>
</div>

<br>

<a href="#-核心定位差异代码任务压缩-vs-长期陪伴上下文管理">定位差异：代码任务 vs 长期陪伴</a> ｜
<a href="#-五大陪伴向定制能力">五大定制能力</a> ｜
<a href="#-从-npm-安装">npm 安装</a> ｜
<a href="#-配置开关速览">配置开关速览</a> ｜
<a href="#-零侵入开关承诺">零侵入验证</a> ｜
<a href="https://baka.studio/p/sessionless-architecture/">最初完整设计稿</a> ｜
<a href="#-许可与上游署名">许可与署名</a>

</div>

---

**`trillion-context`** 是派生自 **[`ranxianglei/billion-context`](https://github.com/ranxianglei/billion-context)** 的**长期陪伴向上下文管理代理**，作为 **[`mochi-fish/fish-sessionless`](https://github.com/mochi-fish/fish-sessionless)** 架构中的四个单一负责人之一，与成长插件 **[`mochi-fish/dsh-fish`](https://github.com/mochi-fish/dsh-fish)** 配套运行。

📐 **[阅读最初完整设计稿与交互式架构图（baka.studio）](https://baka.studio/p/sessionless-architecture/)** —— 了解 `trillion-context` 在整套单会话陪伴体系中如何承担「原话账本 + 水位控制（`W`）+ 原话与日期召回（`G2`）+ 证据账出口对账（`P0`）」。

<p align="center">
  <img src="docs/assets/pipeline.svg" alt="trillion-context 从代码压缩走向长期陪伴上下文管理" width="100%">
</p>

## 🎯 核心定位差异：代码任务压缩 vs. 长期陪伴上下文管理

**原版的 `billion-context` 是针对写代码、排障等工程任务目标设计的；而我们的 `trillion-context` 目标是做长期陪伴类的上下文管理。**

当一条会话不再是「修完 Bug 就关掉的工单」，而是陪伴体（「大肥鱼」）连绵数月乃至数年的**唯一生活时间线**时，「什么该留、谁来压缩、怎么搜回来」的标准完全不同：

| 维度 | 原版 `billion-context`（面向代码与工程任务） | `trillion-context`（面向长期陪伴类上下文管理） |
|---|---|---|
| **会话的目标** | **围绕任务闭环**：阶段功能写完、测试跑通后，中间的试错过程即可大幅浓缩翻篇 | **一条会话就是整段生活史**：日常闲聊、情绪起伏、共同经历与跨月约定持续生长，没有「结项清空」的一天 |
| **摘要由谁动笔** | 可交给旁路/后台模型自动总结，或按估算 Token 激进截断大段工具输出，优先保推进速度 | **绝不代写（`noGhostwrite`）**：旁路模型代笔会立刻抹平她的口吻与立场，还可能把私聊原文发给外部小模型；越过水位只催她亲手折叠 |
| **折叠里留什么** | 偏重保留文件改动、报错结论与下一步待办，不要求写对话人、语气与承诺 | **配对中文 `fish` 规则包**：以日期打头，保留是谁说的、许下的承诺与尚未答复的问题，折叠只改发出去的视图、原话账本只读永存 |
| **旧话怎么找回** | 面向函数名、路径、报错栈等高区分度英文/符号子串查找 | **面向中文日常口语**：剥离信封抬头、消权高频双方称呼，改用**中文单字+双字 BM25（`cjk`）**、重叠滑窗摘录、`around` 前后文展开与「答应/说好」双向人称翻转 |
| **相对时间感** | 只关心代码库此刻状态，两周前说的「下周三发版」无需再换算 | **旧话相对日期内联换算（`dateNotes`）**：翻出旧话里的「下周三」「三天后」时自动附上当时的公历括号，跳过转述、假设与凌晨歧义 |
| **身份锚点与切模型** | 系统提示词基本静态，单条会话很少跨多厂商模型来回切换 | **保护请求末尾最新一份身份/醒来系统提示不被旧折叠块盖住**；提供按输入算窗、换模冷却期缓截保缓存前缀、思考签名剥离重试与本地推理字段保留 |
| **隐私与安全对账** | 个人本地开发 CLI 自用为主 | **联动模型外证据账（`fishLedger`）**：向 `fish-sessionless` 输出零原文的请求清单哈希与真实/估算用量对账，并为按受众分链（`P2`）与换册父链（`P5`）留口 |

## ✨ 五大陪伴向定制能力

### 1. 🌊 养成水位线与「只催不代写」（`W` 线）
- **按会话设水位与自写折叠（`noGhostwrite`）**：把主链从数十万 Token 平稳压回目标水位（如 `256k`），越线只用中文规则包催她自己整理合并折叠块，禁止外部摘要与预压代写。
- **紧急截断只认真用量（`requireUsageSampleForTruncate`）**：拒绝仅靠粗略估算就误剪并锁死旧消息，只认模型服务商返回的真实用量读数，采用分模型「加性基线 + 真用量优先」标定。
- **末尾系统提示保护与多数派漂移守卫（`epochMajorityGuard`）**：保护请求里排在最后的纯文字系统提示不被折叠块误盖；防止跨模型切换后因数千个历史思考块不再外发而被误判为全量漂移。
- **宿主机图片可折并留路径（`foldHostFileImages` / `foldHostFileImagePaths`）**：支持折叠带图的工具结果与早期文件图并保留路径占位（需时可再读回），解除多模态长会话的地板水位限制。

### 2. 🔍 中文日常口语原话检索（`G2` · CJK BM25 + `around`）
- **`engine: "cjk"`**：剥离渠道信封抬头、消权双方高频称呼，采用中文单字 + 双字 BM25 配合重叠滑窗生成紧凑干净的 1,000 字级原话摘录（无渠道前缀污染、无本机路径泄露）。
- **`around` 前后文展开与 `UTC+9` 日期抬头（`includeDateHeader`）**：命中头行与 `around` 头行前置 `UTC+9` 发生时刻（`YYYY-MM-DD HH:mm` / `YYYY-MM-DD`），支持传入 `m` 编号查看前后完整脉络。
- **近期未折尾巴检索与非主人轮 Fail-Closed（`includeUnfoldedTail` + `enforceAudience`）**：将尚未折叠的近期对话纳入统一 BM25 检索；全路径按信封头与账本内生执行 `turnReaders ⊆ rowReaders`（规范键 `"owner"` 并兼容旧 `"cat"` 别名）与 `tombstones` 撤回自过滤，非主人轮遇到缺少已匹配 `readers` 的尾巴行一律 Fail-Closed 拒显，杜绝正文伪造提权。
- **`builtinSynonyms` 与 `promiseFlip`**：内置高频中文同义词互通（如 `周易 ↔ 易经`、`我的世界 ↔ mc`、`杀戮尖塔 ↔ sts`），并在追问约定时支持 `你 ↔ 我` 人称翻转检索。
- **分层 `decompress` 与内联分页（`decompressHierarchy`）**：对 `T2`/`T3` 高阶块默认展示直接子块目录（块号、发生日期跨度、可见条数与脱敏首句），支持 `offset` / `limit` 直接在对话内分页读取底层原话（无需写 `toFile` 临时文件）；`acp_status` 支持按事件时间升序排列（`acpStatusChronological`）与 `[bN]` 摘要块锚点（`summaryAnchorBlockId`）。
- **内置中文规则包 `0.4.3`**：随包附带 [`packs/fish.json`](packs/fish.json)，和 [`fish-pack-zh`](https://github.com/mochi-fish/fish-sessionless/tree/main/packages/fish-pack-zh) 是同一版。缺省不用它；要用就在配置文件里写 `"compress": { "promptPack": "fish" }`，不用再拷文件（`<配置目录>/packs/fish.json` 有自己的一份时用那份）。只写这一项，换上的是读摘要的说明、催压的话和三件工具的说明；写摘要、并第二层、压第三层的四段规则还是默认的。那四段也想换，照 [fish-pack-zh 的步骤](https://github.com/mochi-fish/fish-sessionless/tree/main/packages/fish-pack-zh#启用中文压缩规则)再写 `compress.prompts` 和 `compress.acknowledgePromptsRisk`。

### 3. 📅 旧话相对日期内联括号注记（`fish.dateNotes` · `reldate v3`）
- 在 `search_context` 与 `decompress` 工具执行返回时，按单条事件真实时间将无歧义中文相对日期换算为内联括号（如 `下周三（=2026-11-25）`）。
- **`reldate v3` 叙事与复合词守卫**：严格跳过引号内文字、转述句、「如果」假设句、凌晨 0–5 点的「明天」，以及「三天后悔了」「结果一周后又坏了」这类过去叙述，同时保留「三天后生日 / 面试」等真实未来计划；**只在工具执行期染色，绝不改落盘原文，也不碰内核请求期消息渲染层（零缓存失效）**。

### 4. 🔄 多模型平滑切换与 L1 出站护栏
- **按输入预算独立判窗与软窗口防误判 `413`（`limitMode: "input"` + `#2490` / `#4079` 修复）**：按各模型物理窗口与质量上限独立算输入水位；预检与出站字节熔断上限统一按 `Math.max(limit, nativeWindow ?? 0, MIN_ASSUMED_WINDOW_TOKENS)` 对齐物理窗口，在 `limitMode: "input"` 或 DeepSeek 开启 `outboundSanitizePriorThinking` 时自动排除已完成历史轮的不计费 `reasoning` 字节，并防止软上限 `localRefusals` 锁死大原生窗口探针转发（同时保留显式小窗口与真实超大文本粘贴的 `413` 快速失败）。
- **换模冷却期缓截（`truncateHoldAfterSwitch`）**：切换模型、路线或判窗变化后的头 `1–8` 次请求内暂缓新增紧急截断，保住 98%+ 缓存公共前缀并留出自己压块的时间。
- **工具后纯思考收尾（`emptyTurnPolicy: "allow_after_tool"`）**：本轮已完成至少一次工具调用后若以纯思考 `STOP` / `end_turn` 收尾，直接正常结束而不再注入「接着说」重试或报 `#870` 空轮错误；零工具空轮最多重试 `1` 次。
- **L1 出站思考空转清洗、撤回遮罩与旧工具指针化**：仅在 `m` 号分配与折叠对账完成后的最终 L1 出站层执行——`outboundSanitizePriorThinking`（`"strip_loops"` / `"drop_completed"`）路由锁定仅对 DeepSeek 生效，Anthropic 与 Google/Gemini 硬性不动作以 100% 保留思考签名与当前轮工具循环；`tombstonesDir`（拒绝 `backups/` 路径）将已撤回消息遮罩为 `[已撤回或删除]`；`outboundCompactOldToolResults` 收起旧大工具输出（豁免陪伴核心工具与最近 `keepRecent` 条）；`foldHostFileImageHint` 为折叠附件图附注 `read_image` 指引。
- **思考块绑定 `400` 自愈与推理别名保留（`anthropicThinkingBinding: "strip_retry"` / `openaiReasoningAliases`）**：跨路由遇到历史思考块绑定报错时自动剥离重发一次，并在 OpenAI 兼容线上保留 `reasoning` / `reasoning_text`。

### 5. 📒 模型外证据账联动与离线切片导出（`fishLedger` / `trillion fish-export`）
- 与 [`fish-sessionless`](https://github.com/mochi-fish/fish-sessionless) 证据账对接，在出口写入请求清单哈希与真实/估算用量对账行，**全程零对话正文落入证据账**。
- **`trillion fish-export` 离线只读切片导出**：按 `m` 编号游标与 `03:00 UTC+9` 自然日界只读切片离线副本，自动剔除思考块、系统提示、`her_diary`、密钥与撤回墓碑；传入任何线上运行目录立即以 `REFUSE_LIVE_PATH`（退出码 `2`）硬性拒绝。

## 📦 从 npm 安装

```bash
npm install -g @mochi-fish/trillion-context
trillion --version
```

- **包名与命令**：npm 包是 `@mochi-fish/trillion-context`，命令是 `trillion`（同一个程序另有别名 `trillion-proxy`），不占用上游的 `bili`；程序自己的帮助、日志、提示和面板里也都写作 `trillion`。
- **作为 DSH 插件**：`dsh plugin --profile <名字> add @mochi-fish/trillion-context`，或装好命令行后运行 `trillion plugin install dsh`。包里的 [`dsh.bundle.patch.yml`](dsh.bundle.patch.yml) 按 npm 包名挂载条目 `trillion-context`（`@mochi-fish/trillion-context`）和 `trillion-context-compaction-gate`（`@mochi-fish/trillion-context/dsh-compaction-gate`），浏览器那一半的模块 id 和设置页的面板也按这个名字认。同一个文件还给 `llm-deepseek`、`llm-deepseek-account` 两行写了 `retryPolicy`（DSH 缺省的可重试错误码再加上 `MALFORMED_RESPONSE`），管的是这个 profile 里走这两个提供方的所有请求；想自己定重试，写在 profile 自己的 `cordis.patch.yml` 里，DSH 把它放在所有 bundle 层之后，以它为准。
- **缺省不连远端源**：自动更新（`autoUpdate`）、安全公告检查（`advisoryCheck`）、发布说明检查（`releaseNotesCheck`）缺省关闭。要开就在配置文件里写 `"autoUpdate": true` / `"advisoryCheck": true` / `"releaseNotesCheck": true`，或者设环境变量 `ACP_AUTO_UPDATE=1` / `TRILLION_ADVISORY_CHECK=1` / `TRILLION_RELEASE_NOTES_CHECK=1`。开了以后查的也只是本仓自己的东西：npm 上的 `@mochi-fish/trillion-context`（及 `@mochi-fish/trillion-context-advisories`、`@mochi-fish/trillion-context-release-notes` 两个源包）、本仓 `fish/main` 上的更新策略与公告、本仓的 Releases，**不会把你「更新」成上游的 `billion-context`**。那两个源包还没发布；发布之前打开 `advisoryCheck` / `releaseNotesCheck` 只会在日志里记一行「源取不到」（两者都是取不到就放行）。
- **版本号**：从 `1.0.0` 起是本仓自己的版本线；代码基于的上游版本（现在是 `0.1.213`）记在 `package.json` 的 `trillion.upstreamBase`，`/__trillion/health` 也以 `upstreamBase` 报出。更早的构建编号是 `0.1.213-fish.<月日>`。
- **怎么打出来的**：从 `1.0.0` 起，源码本身就是 `@mochi-fish/trillion-context` 这个包，`npm run build`、`npm pack` 打出来的就是发出去的 tgz，由 [`release-npm-trillion`](.github/workflows/release-npm-trillion.yml) 工作流经 npm 可信发布打出，带来源证明（provenance）。`0.1.213-fish.1129` 及以前的版本源码里还叫上游的 `billion-context`，只在发 npm 时改名；按原名装过那些 tgz 的 profile 要换一次依赖（去掉 `billion-context`、加上 `@mochi-fish/trillion-context`），配置和数据在原处接着用（见下文）。

### 和上游 `billion-context` 的关系

- **两个不同的包**：上游是 `billion-context`（命令 `bili`），本仓是 `@mochi-fish/trillion-context`（命令 `trillion`），代码派生自上游（MIT + 署名条款，见下文）。
- **目录**：新装用 `~/.config/trillion-context/trillion-context.json`、`~/.local/share/trillion-context`、`~/.local/state/trillion-context`（日志 `trillion.log`）、`~/.cache/trillion-context`（设了 `XDG_*` 变量时跟着变量走）。这四个目录每次启动各判一次：只有 `billion-context` 目录在的（上游或本仓早先的版本留下的），就原地接着用，配置文件仍是 `billion-context.json`、日志仍是 `bili.log`，日志里记一行；新目录在但是空的、旧目录里有东西，就用旧的，并在日志里大声报一次。从不拷贝、搬动、删除；想统一成新名字，就在都没跑的时候自己把内容挪过去。`TRILLION_CONFIG_FILE`（或沿用的 `BILI_CONFIG_FILE`）照旧可以直接指到任意文件。会话数据（压缩块、`decompress` 要的原文）在数据目录的 `sessions/` 下，跟着数据目录一起原地接着用，格式不转换；从上游换过来以后，在旧会话里调一次 `search_context` 就能确认旧块认出来了。上游 `0.1.213` 以后各版本写的数据没有逐版核过，换之前先备份数据目录。想先试、又不想碰正在用的数据，设 `TRILLION_HOME=<目录>`，四个根都进这个目录，不看 XDG、不沿用旧目录。
- **环境变量和路由**：变量名是 `TRILLION_<X>`、`TRILLION_CONTEXT_<X>`，沿用的 `BILI_<X>`、`BILLION_CONTEXT_<X>` 写法照样认；两个都设时以 `TRILLION_` 开头的为准，只设了旧名字时日志里记一行。`ACP_*` 变量不变。HTTP 路由 `/__trillion/…`、`/trillion/<上游>` 和 `/__bili/…`、`/bili/<上游>` 都认。
- **不要两个一起跑**：同一个 DSH profile 里上游 `billion-context` 也启用着时，`trillion-context` 这次不接管，压缩交给上游那一份，并在日志、`/acp` 和设置页说明「同一个 profile 里还装着上游 billion-context，两个压缩插件不能同时用」，卸掉其中一个再重启即可。上游只是还写在依赖里、没启用的，`trillion-context` 照常工作，只提醒你卸掉它。别的宿主里，冲突扫描会把上游列成相冲的压缩插件；自称是上游的代理一律不接管、不关停。有几个宿主槽位沿用上游的名字，好让装法对得上——OpenCode 的插件目录、Kimi 和 Hermes 的插件 id、Codex 的插件名都是 `billion-context`，MCP 服务名是 `bili`——所以在这些宿主里装本包会替换掉上游的条目。
- **按会话开关**。在支持识别主人身份的 DSH Web 里，主人可以在对话输入框下方、模型选择左侧点 **Trillion**，只切换当前会话。默认开启，关闭后保留已有历史和压缩记录，不展开先前归档的内容，后续请求不再由 Trillion 接管。切换前请等当前回复结束。重新打开这条会话仍沿用上次选择，用 `/acp` 可查看状态。
- **普通会话**。关闭 Trillion 后，由 DSH 在需要时自动压缩。只要 Trillion 或 DSH 已经压缩过这条会话，就会先弹窗，默认选中「取消」。点「切换到 DSH」后，已有的 Trillion 压缩记录会先保存为固定副本，保存失败就不切换。副本只覆盖 Trillion 的记录。DSH 写入摘要后，重新开启 Trillion 未必能恢复原来的消息引用。
- **长期陪伴会话**。dsh-fish 标记的陪伴会话、无法确认归属的会话和启用了 `noGhostwrite` 的会话都不会交给 DSH。确认「仅停用 Trillion」后，两边都不自动压缩，长对话可能超出模型窗口。老版本中已经停用的会话也保持暂停，需要接管时请重新开启再关闭。
- **禁止代写**。停用后换模型不再经过 Trillion。只要有服务或模型启用 `noGhostwrite`，没有单独设置该项的会话都按受保护处理。会话级设置不能解除 dsh-fish 的陪伴保护。
- **适用范围**。已在 DSH Web `0.4.0-rc.2` 的内置自动压缩引擎上验证。手动 `/compact` 仍停用。如果 dsh-fish 版本过旧，无法区分普通会话和陪伴会话，请先更新 dsh-fish。要用万卷等其他压缩插件，请分两个 profile 安装。
- 如果日志里出现 `dsh native compaction call identified` 和 `REFUSED`，表示代理在本地拒绝了 DSH 自带的摘要请求，以免同一段历史被压缩两次。透传（passthrough）也会检查。这项检查依赖已知的宿主指令和请求格式。Gemini 的 `countTokens` 只计数，照常放行。
- **源码里的名字**：代码里用的是 trillion 自己的名字（`TrillionMessage`、`TRILLION_*` 常量、`trillion_gate_*` 错误码）。继承来的 `bili` 写法只留在本进程以外有人读的地方：`x-bili-*` 请求头和 `/__bili/`、`/bili/<upstream>` 路由（接着答话的可能还是旧代理；trillion 的写法也收）、名为 `bili` 的 MCP 服务、写进对话的记号和编号（`<bili_output_steering>`、`[bili-compress-decision]`、`msg_bili_…`）、盘上的文件和数据、别的实例要读的 `bili_throttle_*`、网页面板的浏览器存储键（`bili-language` 这类；旧键没有时也读 `trillion-*` 的写法，但从不写），以及 DSH 设置页分区、上下文标签页和横幅的 id（`bili`、`bili-context`、`bili-upstreams`）。`scripts/upstream-port/` 能把上游的补丁先换成这些名字再套。
- **上游公开跟踪的三个安全问题，这里修了**：`decompress` 的 `toFile` 只写进代理自己的导出目录（`<状态目录>/decompress`），目录外的路径、指出去的链接一律拒，同名文件不覆盖、另起编号（上游 #6333）；`/bili/` 隧道里回环转回环管理面的豁免还要求入站 `Host` 是回环写法，DNS 重绑定的网页借不到另一份实例的管理面（上游 #6334）；代理自己的 `x-bili-*` / `x-trillion-*` 请求头不再转给模型端（只留 `x-bili-hop`、`x-bili-tunnel`、`x-bili-ws-lane` 三个链路记号），插件宿主的会话 id 也不再变成 `x-session-id` 发出去，要发就把 `promptCache.routing` 设成 `auto` / `enabled`（上游 #6335）。
- **换回上游**：先备份上面几个目录，卸掉本包、装回 `billion-context`。上游只认 `billion-context` 目录，本仓新增的配置项上游也不认。

### 和别的插件怎么搭

每一样都能不装。把 `<你的 profile>` 换成你自己的，装好后重启 DSH：

```bash
dsh plugin --profile <你的 profile> add @mochi-fish/trillion-context
```

| 装了 | 多出什么 | 要注意什么 |
|---|---|---|
| 只有它 | 这个 profile 里的会话快满时，旧话压成摘要。模型多出 `compress`、`decompress`、`search_context`、`acp_status` 四件工具，能自己压、自己翻原话。`/acp` 看情况，设置页有面板 | 不用写什么 |
| [dsh-fish](https://github.com/mochi-fish/dsh-fish) | 她那条会话也由它压，平时由她自己写摘要 | dsh-fish 只给她名单里的工具。1.4.6 以后的版本会自动放行 `compress` 和 `acp_status`；1.4.6 和更早的，要自己在「设置 → 大肥鱼 → 插件 → 她能用的工具」里加上这两件（配置里是 `tools.allow`）。没有 `compress` 她就压不了：平时由代理代写摘要，开了 `noGhostwrite` 会一直满着，最后报 413。`search_context` 和 `decompress` 能翻出所有旧话，装了 fish-bridge 才自动放行；没装桥又想要的自己加，加之前先想好，别人引起的那几轮她也拿得到 |
| [fish-ledger](https://github.com/mochi-fish/fish-sessionless/tree/main/packages/fish-ledger#readme) | 账里多出每次请求实际发出去的和提供方报的用量，不写对话正文 | 在账本目录里建 `proxy` 目录，里面放一个叫 `enabled` 的空文件。账本不在 `~/.dsh-fish-ledger`，或者设过 `DSH_HOME`、`DSH_FISH_HOME` 的，还要给启动 DSH 的进程设 `FISH_LEDGER_DIR`，写账本目录的完整路径 |
| [fish-bridge](https://github.com/mochi-fish/fish-sessionless/tree/main/packages/fish-bridge#readme) | QQ、Telegram 来的话进她的会话，一样由它压 | 群和来客那几轮，桥会挡住 `search_context` 和 `decompress`，免得把旧话翻给别人看。这是有意的，不用改 |
| 上游 `billion-context` | 没有好处，一个 profile 只留一个 | 先卸掉上游：`dsh plugin --profile <你的 profile> remove billion-context`，再重启 DSH。两个都启用着时，压缩交给上游那一份 |

- **哪些模型线不压缩**：DSH 里走 Bedrock 的请求接不到，不会压缩，长对话请换一家。Codex 平时走 WebSocket，代理在的时候会让它改走 HTTP，照常压缩，不用改设置；代理起来之前就连着的那条会接着用一阵，想马上换就新开一条会话，或者把那条线的 `transport` 设成 `sse`。有请求没经过代理的，日志、`/acp` 和设置页会点名是哪条线。
- **要走网络代理的**：DSH 启动时有 `HTTPS_PROXY` 这类变量的，压缩代理连模型时也照走，`NO_PROXY` 照认。想让它直连，写 `"upstreamProxyMode": "direct"`，见 [`CONFIGURATION.zh-CN.md`](CONFIGURATION.zh-CN.md#proxy)。
- **停用**：在 DSH 的插件页关掉整个 `@mochi-fish/trillion-context`，或者 `dsh plugin --profile <你的 profile> remove @mochi-fish/trillion-context`，再重启。别只关里面 `trillion-context` 那一行：不带网页的 profile 里，DSH 自带的自动压缩还关着，就谁都不压了。只想临时关一次，启动 DSH 时设 `TRILLION_CONTEXT_PLUGIN=0`，DSH 自带的压缩照常。
- **不支持 `sdk-minimal`**：那种 profile 没有命令服务，插件起不来，包里写给 `llm-deepseek` 的重试设置还会盖掉它原来的设置。

## ⚙️ 配置开关速览

全部陪伴向改动均收拢在显式配置开关下，**缺省全部关闭**：

| 配置路径 | 缺省值 | 启用效果 |
|---|---|---|
| `compress.sessions[<id>].noGhostwrite` | `false` | 越线只催陪伴体自写折叠，禁止旁路模型代写摘要 |
| `compress.sessions[<id>].preserveRecentWindow` | 关闭 | 如 `{"hours":6,"maxTokens":24000}`，尽量多留最近 6 小时的原文，近期保护目标最多约 24000 token |
| `compress.sessions[<id>].requireUsageSampleForTruncate` | `false` | 紧急截断仅认真实 provider 用量读数 |
| `compress.sessions[<id>].limitMode` + `compress.modelWindows` | `"window"` | `"input"` 按模型独立窗口扣除输出预算算输入水位 |
| `compress.sessions[<id>].truncateHoldAfterSwitch` | `0` | 换模型/判窗后 `1–8` 次请求内暂缓新增紧急截断 |
| `compress.sessions[<id>].anthropicThinkingBinding` | 关闭 | `"strip_retry"` 遇思考块绑定 `400` 自动剥离重发 |
| `compress.sessions[<id>].openaiReasoningAliases` | `false` | OpenAI 兼容线保留 `reasoning` / `reasoning_text` |
| `compress.search.engine` | `"substring"` | `"cjk"` 开启中文单双字 BM25 重叠滑窗原话检索 |
| `compress.emptyTurnPolicy`（全部会话）/ `compress.sessions[<id>].emptyTurnPolicy` | `"default"` | `"allow_after_tool"` 允许完成工具调用后的纯思考回合直接正常收尾；零工具空轮重试一次仍空时也不再报 `the turn degenerated again after the continuation nudge` |
| `compress.sessions[<id>].outboundSanitizePriorThinking` | `"off"` | `"strip_loops"` / `"drop_completed"` 在 DeepSeek 出站层剥除历史思考空转 |
| `compress.sessions[<id>].outboundCompactOldToolResults` | `false` | L1 出站层将超阈值旧工具大输出收起为带 `m` 号的单行指针 |
| `compress.sessions[<id>].foldHostFileImageHint` | `false` | L1 出站层为折叠附件图补充 `read_image` 调用提示 |
| `compress.sessions[<id>].decompressHierarchy` / `enforceAudience` | `false` | `T2`/`T3` 子块目录、`offset`/`limit` 内联分页与在场受众过滤 |
| `compress.sessions[<id>].acpStatusChronological` / `summaryAnchorBlockId` | `false` | `acp_status` 按事件时间升序排列 / 折叠锚点附带 `[bN]` |
| `compress.search.around` / `promiseFlip` / `builtinSynonyms` | `false` | 按消息号展开前后文 / 承诺双向翻转 / 内置高频中文同义词互通 |
| `compress.search.includeDateHeader` / `includeUnfoldedTail` | `false` | 命中结果前置发生日期抬头 / 纳入近期未折尾巴检索（非主人轮 Fail-Closed） |
| `fish.tombstonesDir` / `fish.readersLedgerDir` | 关闭 | 撤回消息墓碑遮罩与按在场读者权限自过滤 |
| `fish.dateNotes` | 关闭 | 在 `search_context` / `decompress` 返回结果中附注 `reldate v3` 相对日期 |
| `fish.dateNotes.tzOffsetMin` | `540` | 上面这些日期按哪个时区算，单位是分钟。缺省是 UTC+9，不跟本机时区走；在别的时区要自己改，比如北京时间写 `480`。开 `fish.dateNotes` 之前先定好 |
| `fishLedger` | 关闭 | 向 `fish-sessionless` 模型外证据账写请求清单哈希与用量 |
| `autoUpdate` / `advisoryCheck` / `releaseNotesCheck` | `false` | 打开 npm 更新检查 / 安全公告监视 / 发布说明源（只查本仓自己的源） |

`preserveRecentWindow` 依据代理首次看到消息的时间，在可保护的消息中从近期第一条往后保留。批量导入的时间可能偏晚，缺时间的消息不会单独延长保护。它不缩小原来的条数和 token 保护，也不展开已经折叠的历史。聊天密集时优先留最新的，完整消息和工具调用配对可能跨过预算。窗口溢出时仍可放宽软保护。调大预算会减少可折叠的内容。

## 🔒 零侵入开关承诺

- **缺省逐字节一致**：所有新增开关处于缺省关闭状态时，经 `E0-wire`（多协议真实链路回放）与 `E0-golden`（数千次中英检索对照）双重门禁核验，出站请求字节、证据账行、`search_context` 结果、`session_ext` 与会话统计均与对应上游基线 **`0` 处差异（逐字节一致）**。
- **只读历史接口不改任何东西**：`/__trillion/v1/history/*`（缺省开，`history.enabled` / `TRILLION_HISTORY=0` 关；发现活代理先认 `<stateDir>/instances/*.json` 中 `pid` 存活且同 `lane` 最新的实例，`proxy-origin` 仅作兼容回退，详见 [`PLUGIN.md`](PLUGIN.md) §9）只用普通查询读统一存储，不载入会话、不加锁、不标脏、不写库、不建临时文件；开和关，出站请求字节、证据账行、`search_context` 结果、`session_ext` 与会话统计都逐字节一致（`tests/history-endpoint.test.ts` 核存储各表与改动计数在调用前后不变、会话一个都没载入）。
- **坏配置自动回退**：扩展配置块若类型不符或正则编译失败，记一行 `warn` 后整块按关闭回退至上游旧路，绝不卡死正常会话。

## 🌿 分支约定与上游通用文档

- 若你的目标是 **Claude Code、Codex、OpenCode、Gemini CLI 等代码与工程任务的上下文压缩**，或需查阅通用 CLI 命令（`trillion sessions`、`trillion storage gc`，上游写作 `bili …`）与完整配置表，请参阅仓内 [`CLIENTS.zh-CN.md`](CLIENTS.zh-CN.md) 与 [`CONFIGURATION.zh-CN.md`](CONFIGURATION.zh-CN.md)（上游 [`ranxianglei/billion-context`](https://github.com/ranxianglei/billion-context) 自己的文档把同样的命令写作 `bili …`）；`trillion --help` 列出全部命令。
- **会话库备份与修复**：`trillion storage backup [--keep N]` 给 `index.db` 做一份校验过的快照，放在会话目录的 `backups/` 下，代理运行时也能做，缺省留 3 份；`trillion storage repair --from <备份.db>` 用备份换回，不带 `--from` 时从坏库里逐行抢救。修复前要先停掉代理，原来的坏文件会留在原处改名保存。
- **测速和质量检查**：`npm run bench` 用假会话跑真代理，量每轮多等多久、缓存前缀保不保得住、折叠后有没有丢东西，结果能存成基线以后比。每个用例的意思、怎么比、没量什么见 [`bench/README.md`](bench/README.md)。
- **分支与版本说明**：`fish/main` 是陪伴向的主线，从上游 `v0.1.213` 长出来。标签 `v0.1.213-fish.1120`（`c8142155`）对应首批公开的 41 提交合成基线；**`v0.1.213-fish.1129`** 带来 `reldate v3`、`emptyTurnPolicy`、L1 `outboundSanitizePriorThinking` 与墓碑遮罩、分层 `decompress`、增强版中文 `search_context`、中性化中文规则包 [`packs/fish.json`](packs/fish.json)（`0.4.0`）以及 `#2490` 软窗口与不计费历史思考防误判 `413` 修复；**`v1.0.0`** 把包名、命令、目录和人与模型看得到的字都改成 `trillion-context`，历史、正在运行的实例和宿主配置认的上游名字一个不动，并从这一版起用本仓自己的版本线；**`v1.0.1`** 修代理看门狗：宿主进程还在、只是心跳一时没跟上（Windows 桌面忙时常见，连续 20 秒上下）时，代理不再当宿主已经退出而自己关掉，免得正在进行的那一轮被本地拒绝（`the bili proxy died and no replacement came up`）；心跳宽限 15 秒 → 10 分钟，宿主真退出时照旧按进程存活检查几秒内走。`master` 跟进上游镜像；本仓不再向上游提交 issue 或 PR，上游的修复经 `scripts/upstream-port/` 搬进来。

## ⚖️ 许可与上游署名

本仓库遵循与上游一致的 **[MIT License（附带一项署名条款）](LICENSE)**：

> **上游出处与致谢（Attribution）**  
> 本项目派生并构建自 **[ranxianglei/billion-context](https://github.com/ranxianglei/billion-context)**（及其内核 **[ranxianglei/acp-kernel](https://github.com/ranxianglei/acp-kernel)**）。依据其 [`LICENSE`](LICENSE) 末尾的 **Additional Term（附加署名条款）**：任何面向用户可见或可交互的产品或服务在使用本软件时，必须在其主页、文档或「关于/致谢」页面中声明使用了 `billion-context` 并附带指向上游仓库 [`https://github.com/ranxianglei/billion-context`](https://github.com/ranxianglei/billion-context) 的链接。

本项目与 DeepSeek、DSH 官方没有关系。安全问题请通过 GitHub Security Advisories 私下提交。

<br>

<div align="center">

_代码任务做完就可以翻篇；但陪伴的生活史，得由她自己折好，原话也一直在原处等她翻回。_

<br>

<a href="https://github.com/mochi-fish">
  <img src="https://avatars.githubusercontent.com/u/359321332?v=4" width="56" alt="mochi-fish" />
</a>

</div>
