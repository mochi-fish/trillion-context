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
- **内置中文规则包 `0.4.0`**：随包附带 [`packs/fish.json`](packs/fish.json)（`0.4.0`），并与 [`fish-sessionless/packages/fish-pack-zh`](https://github.com/mochi-fish/fish-sessionless/tree/main/packages/fish-pack-zh) 配套使用。

### 3. 📅 旧话相对日期内联括号注记（`fish.dateNotes` · `reldate v3`）
- 在 `search_context` 与 `decompress` 工具执行返回时，按单条事件真实时间将无歧义中文相对日期换算为内联括号（如 `下周三（=2026-11-25）`）。
- **`reldate v3` 叙事与复合词守卫**：严格跳过引号内文字、转述句、「如果」假设句、凌晨 0–5 点的「明天」，以及「三天后悔了」「结果一周后又坏了」这类过去叙述，同时保留「三天后生日 / 面试」等真实未来计划；**只在工具执行期染色，绝不改落盘原文，也不碰内核请求期消息渲染层（零缓存失效）**。

### 4. 🔄 多模型平滑切换与 L1 出站护栏
- **按输入预算独立判窗与软窗口防误判 `413`（`limitMode: "input"` + `#2490` / `#4079` 修复）**：按各模型物理窗口与质量上限独立算输入水位；预检与出站字节熔断上限统一按 `Math.max(limit, nativeWindow ?? 0, MIN_ASSUMED_WINDOW_TOKENS)` 对齐物理窗口，在 `limitMode: "input"` 或 DeepSeek 开启 `outboundSanitizePriorThinking` 时自动排除已完成历史轮的不计费 `reasoning` 字节，并防止软上限 `localRefusals` 锁死大原生窗口探针转发（同时保留显式小窗口与真实超大文本粘贴的 `413` 快速失败）。
- **换模冷却期缓截（`truncateHoldAfterSwitch`）**：切换模型、路线或判窗变化后的头 `1–8` 次请求内暂缓新增紧急截断，保住 98%+ 缓存公共前缀并留出自己压块的时间。
- **工具后纯思考收尾（`emptyTurnPolicy: "allow_after_tool"`）**：本轮已完成至少一次工具调用后若以纯思考 `STOP` / `end_turn` 收尾，直接正常结束而不再注入「接着说」重试或报 `#870` 空轮错误；零工具空轮最多重试 `1` 次。
- **L1 出站思考空转清洗、撤回遮罩与旧工具指针化**：仅在 `m` 号分配与折叠对账完成后的最终 L1 出站层执行——`outboundSanitizePriorThinking`（`"strip_loops"` / `"drop_completed"`）路由锁定仅对 DeepSeek 生效，Anthropic 与 Google/Gemini 硬性不动作以 100% 保留思考签名与当前轮工具循环；`tombstonesDir`（拒绝 `backups/` 路径）将已撤回消息遮罩为 `[已撤回或删除]`；`outboundCompactOldToolResults` 收起旧大工具输出（豁免陪伴核心工具与最近 `keepRecent` 条）；`foldHostFileImageHint` 为折叠附件图附注 `read_image` 指引。
- **思考块绑定 `400` 自愈与推理别名保留（`anthropicThinkingBinding: "strip_retry"` / `openaiReasoningAliases`）**：跨路由遇到历史思考块绑定报错时自动剥离重发一次，并在 OpenAI 兼容线上保留 `reasoning` / `reasoning_text`。

### 5. 📒 模型外证据账联动与离线切片导出（`fishLedger` / `bili fish-export`）
- 与 [`fish-sessionless`](https://github.com/mochi-fish/fish-sessionless) 证据账对接，在出口写入请求清单哈希与真实/估算用量对账行，**全程零对话正文落入证据账**。
- **`bili fish-export` 离线只读切片导出**：按 `m` 编号游标与 `03:00 UTC+9` 自然日界只读切片离线副本，自动剔除思考块、系统提示、`her_diary`、密钥与撤回墓碑；传入任何线上运行目录立即以 `REFUSE_LIVE_PATH`（退出码 `2`）硬性拒绝。

## ⚙️ 配置开关速览

全部陪伴向改动均收拢在显式配置开关下，**缺省全部关闭**：

| 配置路径 | 缺省值 | 启用效果 |
|---|---|---|
| `compress.sessions[<id>].noGhostwrite` | `false` | 越线只催陪伴体自写折叠，禁止旁路模型代写摘要 |
| `compress.sessions[<id>].requireUsageSampleForTruncate` | `false` | 紧急截断仅认真实 provider 用量读数 |
| `compress.sessions[<id>].limitMode` + `compress.modelWindows` | `"window"` | `"input"` 按模型独立窗口扣除输出预算算输入水位 |
| `compress.sessions[<id>].truncateHoldAfterSwitch` | `0` | 换模型/判窗后 `1–8` 次请求内暂缓新增紧急截断 |
| `compress.sessions[<id>].anthropicThinkingBinding` | 关闭 | `"strip_retry"` 遇思考块绑定 `400` 自动剥离重发 |
| `compress.sessions[<id>].openaiReasoningAliases` | `false` | OpenAI 兼容线保留 `reasoning` / `reasoning_text` |
| `compress.search.engine` | `"substring"` | `"cjk"` 开启中文单双字 BM25 重叠滑窗原话检索 |
| `compress.sessions[<id>].emptyTurnPolicy` | `"default"` | `"allow_after_tool"` 允许完成工具调用后的纯思考回合直接正常收尾 |
| `compress.sessions[<id>].outboundSanitizePriorThinking` | `"off"` | `"strip_loops"` / `"drop_completed"` 在 DeepSeek 出站层剥除历史思考空转 |
| `compress.sessions[<id>].outboundCompactOldToolResults` | `false` | L1 出站层将超阈值旧工具大输出收起为带 `m` 号的单行指针 |
| `compress.sessions[<id>].foldHostFileImageHint` | `false` | L1 出站层为折叠附件图补充 `read_image` 调用提示 |
| `compress.sessions[<id>].decompressHierarchy` / `enforceAudience` | `false` | `T2`/`T3` 子块目录、`offset`/`limit` 内联分页与在场受众过滤 |
| `compress.sessions[<id>].acpStatusChronological` / `summaryAnchorBlockId` | `false` | `acp_status` 按事件时间升序排列 / 折叠锚点附带 `[bN]` |
| `compress.search.around` / `promiseFlip` / `builtinSynonyms` | `false` | 按消息号展开前后文 / 承诺双向翻转 / 内置高频中文同义词互通 |
| `compress.search.includeDateHeader` / `includeUnfoldedTail` | `false` | 命中结果前置 `UTC+9` 日期抬头 / 纳入近期未折尾巴检索（非主人轮 Fail-Closed） |
| `fish.tombstonesDir` / `fish.readersLedgerDir` | 关闭 | 撤回消息墓碑遮罩与按在场读者权限自过滤 |
| `fish.dateNotes` | 关闭 | 在 `search_context` / `decompress` 返回结果中附注 `reldate v3` 相对日期 |
| `fishLedger` | 关闭 | 向 `fish-sessionless` 模型外证据账写请求清单哈希与用量 |

## 🔒 零侵入开关承诺

- **缺省逐字节一致**：所有新增开关处于缺省关闭状态时，经 `E0-wire`（多协议真实链路回放）与 `E0-golden`（数千次中英检索对照）双重门禁核验，出站请求字节、证据账行、`search_context` 结果、`session_ext` 与会话统计均与对应上游基线 **`0` 处差异（逐字节一致）**。
- **坏配置自动回退**：扩展配置块若类型不符或正则编译失败，记一行 `warn` 后整块按关闭回退至上游旧路，绝不卡死正常会话。

## 🌿 分支约定与上游通用文档

- 若你的目标是 **Claude Code、Codex、OpenCode、Gemini CLI 等代码与工程任务的上下文压缩**，或需查阅通用 CLI 命令（`bili sessions`、`bili storage gc`）与完整配置表，请直接参阅上游 **[`ranxianglei/billion-context`](https://github.com/ranxianglei/billion-context)** 与仓内 [`CONFIGURATION.md`](CONFIGURATION.md)。
- **分支与版本说明**：`fish/main` 是陪伴向的主线，从上游 `v0.1.213` 长出来。标签 `v0.1.213-fish.1120`（`c8142155`）对应首批公开的 41 提交合成基线；当前版本 **`v0.1.213-fish.1129`** 包含 `reldate v3`、`emptyTurnPolicy`、L1 `outboundSanitizePriorThinking` 与墓碑遮罩、分层 `decompress`、增强版中文 `search_context`、中性化中文规则包 [`packs/fish.json`](packs/fish.json)（`0.4.0`）以及 `#2490` 软窗口与不计费历史思考防误判 `413` 修复，并通过 GitHub Releases 提供构建产物（包内 `package.json` 的 `name` 保持 `"billion-context"` 以兼容宿主挂载）。`master` 跟进上游镜像，通用修复优先通过独立分支向上游提交 PR。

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
