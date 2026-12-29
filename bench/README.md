# 测速和质量检查

一条命令，把「代理让人多等多久」和「有没有丢东西、缓存还能不能命中」都量出来，存成文件，以后能比。

```sh
npm run bench                                   # 日常用，几分钟
npm run bench -- --smoke                        # 只看跑不跑得通，数字没有意义；CI 跑的就是它
npm run bench -- --full                         # 再加三万条消息的会话和另外两种搭配，要跑很久
npm run bench -- --only cache.                  # 只跑、只看编号以 cache. 开头的
npm run bench -- --json 结果.json                # 另存一份 JSON
npm run bench -- --write-baseline               # 把这次的结果存成 bench/baseline.json
npm run bench -- --compare bench/baseline.json  # 跟基线比
```

跑之前先 `npm ci && npm run build`。

## 怎么比

1. 在一台安静的机器上，对着改之前的代码跑 `--write-baseline`。想以后 `--full` 也能比，就 `--full --write-baseline`，它包含日常那套的全部。
2. 改完在同一台机器上跑 `--compare bench/baseline.json`。

- **速度**：比基线慢 30% 以上、又超过这个用例自己的绝对差（写在 `cases.ts` 的 `noise`），才标「变慢」。只是提醒，不算失败；想让它算失败就加 `--strict-speed`。
- **质量**：比基线差、或者低于底线，就标出来，并以退出码 1 结束。没有基线时只看底线。
- 换了机器、系统或 Node 版本，会先提示环境不同，速度只能当参考。

## 量的是什么

假会话由固定种子生成，没有真聊天。假模型在本机上，收全请求就答；代理是正式入口 `src/index.ts` 单独起的一个进程。每组用例的家目录、配置、会话和临时文件都在一个新建的临时文件夹里，跑完就删；连不了外网。

小标题里的参数：

| 参数 | 意思 |
|---|---|
| `lane` | `dsh` 是装了插件的 DSH（用的就是正式插件）；`proxy` 是把模型地址指到代理的普通客户端 |
| `format` | 模型接口：`anthropic` 或 `openai`（chat completions） |
| `engine` | `search_context` 用哪种找法，就是配置里的 `compress.search.engine`。默认的 `substring` 只认原词，所以拿东西的名字去查；`cjk` 用整句问话去查 |
| `messages` / `folds` / `images` | 会话有多少条消息、折叠过几次、带几张图 |
| `stage` | `folded` 是折叠以后；`archived` 是 DSH 又把折叠过的开头归档以后 |

### 每轮要等多久

| 用例 | 变差了会看到什么 |
|---|---|
| `turn.steady` | 每说一句，都要多等一会儿才轮到模型。从客户端交出请求，量到模型收全 |
| `turn.archived` | 同上，会话归档以后的 |
| `turn.restart-first` | 重启代理后第一句特别慢。会话头一次从盘上读回来，要多做一次编号整理，单独量 |
| `turn.restart` | 以后每次重启后的第一句 |
| `stream.first` / `stream.chunk` | 模型已经吐字了，屏幕上晚一拍才出来 |
| `fold.run` | 折叠时卡住更久。沿途每次折叠都量，会话越长越慢 |
| `search.tool-first` / `search.tool` | 模型翻旧事更慢。头一次要建索引，和以后分开 |
| `search.api-first` / `search.api` | 别的程序经历史接口查旧事更慢 |
| `image.first` / `image.again` | 发一张新的大图更慢；`again` 变慢说明同一张图被反复重编码 |

### 占多少资源

| 用例 | 变差了会看到什么 |
|---|---|
| `turn.cpu` | 每轮风扇多转一会儿。含回答以后存盘和更新索引 |
| `turn.written` | 每轮往硬盘写得更多。只有 Linux 报得出字节数，别的系统没有这一条 |
| `memory.peak` | 代理占的内存更多 |
| `store.load` / `store.save` | 单独量存储层：读回一条会话、存一次会话 |
| `store.disk` | 会话在硬盘上占得更多 |
| `image.memory` | 存着的缩图占的内存更多 |

### 缓存和请求大小

模型服务商按「和上次请求开头相同的部分」收缓存价，开头变了就按全价重算。

| 用例 | 变差了会看到什么 |
|---|---|
| `cache.turn` | 平常每一轮都丢缓存，费用成倍涨。底线 100% |
| `cache.fold` | 折叠动到了折的那段前面的内容，多丢了缓存。底线 100% |
| `cache.archived` | 归档以后每一轮丢缓存。底线 100% |
| `cache.restart` | 每次重启都丢缓存。底线 100% |
| `cache.restart-first` | 会话头一次重启后能保留多少。现在 `dsh` 这条路上折叠过的会话会丢掉一大半（代理重排消息编号，每条会话一次），所以没有底线，只跟基线比 |
| `shrink.bytes` / `shrink.tokens` | 发给模型的请求变大。算法是和客户端交来的原样比少了多少 |

### 有没有丢东西

| 用例 | 变差了会看到什么 |
|---|---|
| `keep.live` | 没折叠的消息丢了、重复了或者被改了，图片和工具结果也核对 |
| `keep.folded` | 折叠过的原文又发出去了，等于白折 |
| `keep.expand` | 折叠过的消息展开时找不回来，或者字对不上。只核对文字，不核对图片 |
| `search.found` | 埋在折叠里、只说过一次的事，`search_context` 找不到 |
| `stream.text` | 转发的回答缺字或多字 |

### 折叠对账

客户端每轮都重发整段历史，代理要把它和折叠过的消息对上号。

| 用例 | 变差了会看到什么 |
|---|---|
| `reconcile.same` | 平常每轮都变慢 |
| `reconcile.respaced` / `reconcile.respaced-kept` | 客户端把旧消息重新排版（只变空白）以后的那一轮变慢；或者认不回来，折叠作废 |
| `reconcile.edited` | 一批旧消息同时改了字的那一轮，代理卡住更久。这是现在最慢的情况，时间随条数的平方涨，条数是有意取小的 |

### 检索题库

题库是仓库里原有的，都是虚构内容，每次结果一样。

| 用例 | 意思 |
|---|---|
| `recall.direct` | `tests/fixtures/history-corpus-v2` 里直接问的题，前 5 条要有答案。底线 100% |
| `recall.top5` / `recall.mrr` | 所有该找到的题：前 5 条里有没有、排得靠不靠前 |
| `recall.false` | 没发生过的事也给出高分结果的比例，越低越好。题目故意很像真的，所以本来就不低 |
| `recall.speed` | 问一题要多久 |
| `kernel.mrr` / `kernel.top1` / `kernel.top3` | `kernel/bench/search` 那套题，内核检索的默认算法 |

## 没量什么

- 真模型：回答得好不好、摘要写得好不好、要等多久。假模型的摘要是随机字，只看原文找不找得回来。
- 服务商实际算多少缓存命中：这里只比请求的开头是不是一样。
- 自动触发的折叠和紧急截断：上下文上限设得特别大，折叠都由脚本在固定位置发起。
- Responses、Gemini 接口和 DSH 以外的客户端插件。
- 多条会话同时进行，以及开着几天以后内存会不会一直涨。
- Windows 和 macOS：只在 Linux 上跑过，CI 在 Windows 上跳过这一项。
- 跨引擎的检索对比（LoCoMo 等公开题库）在 `fish-sessionless` 的 `evals/` 里。

## 加一个用例

在 `cases.ts` 里写一行（叫什么、单位、哪边算好、底线），在对应的脚本里 `emit` 同一个编号，再把它写进上面的表。`tests/bench-smoke.test.ts` 会核对三处对得上。
