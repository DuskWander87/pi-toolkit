# tool-run-groups

把连续的工具调用折叠成一行摘要，展开后是完整时间线。只移动 Pi 自己创建的组件，不改工具执行与会话数据。

## 预览

![三次工具调用收起后只剩一行摘要](../../../assets/tool-run-groups.png)

<details>
<summary>展开后的时间线</summary>

![Ctrl+O 展开后逐条显示工具调用](../../../assets/tool-run-groups-expanded.png)

</details>

```text
收起
  Thought for 12s, ran 3 Bash commands
● Edit test/render/minimal-tools.test.ts
  ... (4 more lines, ctrl+o to expand)
  +2 −1

单条调用
  Thought for 1s, ran 1 Read call
  ... (read 的路径与内容在展开后可见)

执行中（一行摘要 + 一行执行中的调用）
  Thought for 6s, running 5 Bash commands
  └ bash command="npm test"

有失败时
  Thought for 12s, ran 3 Bash commands · 1 failed

逐条可见的工具（`edit` / `write` / `skill` / `subagent` / `codemode`，以及 `pi-web-access` 的四个工具）
  Thought for 2s, ran 1 Bash command
  ● [skill] write (ctrl+o to expand)
  ● ✓ scout 三条结论 ↑1.2k ↓300
```

摘要行缩进 2 列，与 `message-marks` 的标记栏对齐；摘要行本身不带圆点。执行中额外的那一行 `└ ...` 同样缩进 2 列，行首圆点为绿色，内容为执行中那条调用自身的调用行（`bash` 的命令、`read` 的路径），并行调用时取发起顺序中的第一条。`edit` / `write` / `skill` / `subagent` / `codemode` 始终逐条可见，不由摘要行代表；`skill` 的调用行由 `skill-tool` 渲染，`subagent` 的由 `subagent` 渲染（含每个子代理的 token 用量），`edit` / `write` / `codemode` 的由 `minimal-tools` 渲染（未装时 `codemode` 由 Pi 自带渲染）。`pi-web-access` 注册的 `web_search` / `source_check` / `fetch_content` / `get_search_content` 同样始终逐条可见。查询词、核查的论断与抓取的网址都只写在各自的调用行与结果里，收进摘要就看不到。其中 `web_search` / `fetch_content` / `get_search_content` 由 `pi-web-access` 自带渲染，`source_check` 没有自带渲染器，交给 `minimal-tools` 或 Pi 的默认渲染。

## 特性

### 两级聚合

| 级别 | 范围 | 结果 |
|---|---|---|
| 单轮 | 一条助手消息内连续的至少 2 个且都已执行结束的工具行 | 收成一行 `ran ...` |
| 区间 | 一段连续的工具调用：从工具调用开始，到下一次回复正文或用户消息之前 | 这一区间只留一行摘要，思考正文收进摘要行，思考耗时按轮累加 |

参与聚合的内容：

- 连续的工具调用行，包括还在执行的调用
- 「静默轮次」：没有可见文本、只思考和调工具的助手消息
- 已经被第一级聚合的工具行

回复正文与摘要行按发生顺序排列：正文先出现，它引发的思考与工具调用归入下方那一行摘要。模型输出正文后再次调用工具时，新的摘要行紧随该段正文之后，新调用不计入上一行摘要。

### 聚合边界

- 回复正文是硬边界：正文先于摘要行渲染，它之后的思考与工具调用另起一行摘要，分组不并入上面那一行；耗时算进哪一行见下面的「思考耗时」
- 单轮内只有一条工具调用时第一级不聚合，由区间摘要折叠成 `ran 1 Read call`
- 执行中也只有一行摘要：工具行一创建即并入摘要，行数不随调用数量增长；文案用进行时，工具结束后回到完成时。摘要下方另有一行 `└ ...` 显示执行中的那条调用，全部结束后收起
- 流式中的助手消息按当前内容判定：仅有思考时收在摘要里，正文一出现即拆到摘要行之上，不会落在摘要下方
- `edit` / `write` / `skill` / `subagent` / `codemode` 始终逐条渲染；它们可以出现在折叠区间内，但不计入摘要。`pi-web-access` 注册的四个工具同样如此；它的激活工具 `web_enable` 不在名单里，与其他调用一样聚合
- 被中断、报错或截断的轮次是硬边界
- 用户消息是硬边界；区间前那条回复与区间之后那条收尾回复都留在区间外，作为摘要行的耗时来源

### 摘要文案

| 状态 | 文案 |
|---|---|
| 收起，有思考耗时 | `Thought for 28s, ran 8 Bash commands` |
| 收起，无思考耗时 | `ran 8 Bash commands` |
| 还在执行 | `running 8 Bash commands`；装了 `bash-description`、只有这一条调用在跑、模型为它填了描述、且已跑满 1.5 秒时改用描述，如 `running 搜索源码中的 TODO 标记`。有思考耗时则在前面加 `Thought for 3s, `。下一行 `└ bash command="npm test"` |
| 有失败 | 在末尾追加 ` · 1 failed`，只有这一段标红，摘要正文用 `muted`，与 Pi 其它次级文字同一档 |

执行中的调用一并计入摘要：自第一个调用出现起就是一行，并行调用中先结束的一条不另起一行，也不提前转为完成时。

摘要中的工具名与 `minimal-tools` 同口径，按分隔符转为大驼峰展示名，其中 `ls` 显示为 `LS`。`bash` 执行的是命令，量词用 `commands`：

- `2 Bash commands`
- `1 Read call` / `3 Read calls`

### 思考耗时

- 从助手消息开始到最后一个思考片段的间隔，四舍五入到秒，最少显示 1 秒
- 摘要行累加区间内所有轮次的耗时，包括区间前那条回复、区间内静默轮次与区间之后那条收尾回复的耗时；收尾回复没有工具调用，耗时并入其上方那一行摘要，收起态因此不会在摘要下方多出一行 `Thought for Ns`。上方没有摘要时（本轮未产生摘要行：未调用工具，或只调用了逐条可见的工具），标签保留在该回复自身
- 收起时由摘要行代表思考：区间内的静默轮次、区间前那条回复与区间之后那条收尾回复都不显示思考正文，只留正文与摘要行；区间外的回复按 Pi 的设置显示
- 展开后显示思考正文；Pi 的 `hideThinkingBlock` 为 `true` 时，这些轮次连隐藏标签也不显示，耗时只在摘要行上。需要查看思考正文时须关闭该设置
- 耗时一旦计入摘要，就不再单独显示来源的 `Thought for Ns` 标签：区间内所有轮次、区间前那条回复与收尾回复的标签无条件清空，收起与展开都不重复；区间里一段工具调用都没有时没有摘要行，标签保留

## 安装

```bash
git clone https://github.com/DuskWander87/pi-toolkit
pi install ./pi-toolkit/extensions/render/tool-run-groups   # 安装
pi -e ./pi-toolkit/extensions/render/tool-run-groups        # 只试用一次，不写入配置
pi remove ./pi-toolkit/extensions/render/tool-run-groups    # 卸载
```

在 clone 的上级目录执行，已经有仓库时跳过 `git clone`。更新时在 clone 目录执行 `git pull`，然后在 Pi 中 `/reload`。全部扩展的安装方式见[根 README](../../../README.md#快速开始)。

## 用法

- `Ctrl+O`：切换 Pi 的全局工具展开状态，摘要与内部工具行一起展开
- 点击摘要行：收起 / 展开；两级摘要都只有这一行负责切换
- 收起时 `edit` / `write` / `skill` / `subagent` / `codemode` 行与 `pi-web-access` 的四个工具行逐条显示，点击由该行处理（`edit` / `write` 展开改动，`skill` 展开技能正文，`subagent` 展开子代理输出，`codemode` 展开脚本与输出），不切换摘要；正文位于摘要之外，按自身段落渲染
- 子代理不产生摘要行：并行任务由 `subagent` 自己的一次调用（`tasks` 数组）逐任务渲染，模型若在同一轮发起多次独立 `subagent` 调用，就按调用顺序各占一块
- 没有扩展自己的配置项
- 点击依赖终端支持鼠标事件；不支持时仍可用 `Ctrl+O`

## 与其他扩展

- 单独安装即可工作，Pi 内置工具行与 `minimal-tools` 渲染的工具行都能聚合
- 与 `message-marks` 共用 2 列标记栏：摘要行缩进 2 列，但不由 `message-marks` 加圆点；收起态 `└` 子行行首的圆点，以 `message-marks` 插入的 `●` 为识别标志单独上色；未安装该扩展，或该扩展不再将圆点置于行首时，整行按 dim 着色
- 与 `minimal-tools` 一起装时，展开后的每个工具行仍是完整的调用行 + 输出块；收起时执行中的调用由摘要行与那行 `└` 子行代表
- 与 `bash-description` 一起装时，正在跑的那条 bash 自带的 `description` 在它是唯一一条执行中的调用时顶替摘要行的计数文案；有多条调用同时在跑时不使用描述，摘要行仍给工具计数，`└` 子行与摘要行指向同一批调用。调用结束后文案回到计数，描述不留在摘要里
- 描述只在调用持续达到 1.5 秒（`ACTIVITY_DELAY_MS`）且没有别的调用同时在跑时启用：密集的短命令不改写摘要行，否则整句反复替换比数字变化更吵。开始时间取自 `tool_execution_start` 事件，没有记录时不显示描述

## 限制

### 依赖

- `InteractiveMode` 私有成员：`handleEvent`、`renderSessionItems`、`updateThinkingBlockVisibility`、`setHiddenThinkingLabel`、`chatContainer`、`toolOutputExpanded` 都不是公开 API。内部方法缺失时安装失败，并在 `session_start` 时提示
- 静默轮次判定依赖助手组件内部字段：`markdownSlots` 与 `lastMessage.stopReason`；结构变化时退化为不合并，不会误将内容隐藏
- `isStreaming` 只用于流式保护：折叠件不为仍在流式的那条消息清空标签，也不改写它的思考开关。字段缺失时行为退回到改动前——静默判定不变，流式消息的思考开关仍会被改写
- 子行取自工具行自身的渲染结果，因此自定义渲染器（`minimal-tools`、`subagent`）的调用行样式随之变化：只取文字，统一按 `dim` 重新上色，工具行自己的底色与配色不搬进来；行首圆点保持绿色（与展开后的工具圆点同色）

### 已知问题

- **执行中仅显示一条调用**：`└ ...` 子行只呈现一条执行中的调用（并行时取第一条），其流式输出与实时计时仍须 `Ctrl+O` 展开后查看；该行由摘要渲染生成，非独立组件，点击无响应
- **收尾回复的秒数在回复结束时更新**：收尾回复的耗时并入上方摘要行，该行的秒数在回复结束时增大；摘要行本身描述的是同一段请求的思考总量
- **历史回放没有逐轮思考耗时**：耗时在 `message_end` 时采集，只存在内存里；任何按 session entry 重建视图的路径（`-r` / `-c`、`/tree` 跳分支、`/reload`、切换 cache miss 提示）都会替换为新组件，摘要行与隐藏标签不带 `Thought for Ns`，收起态因此不保留那一轮思考的痕迹。Pi 不持久化思考耗时（`AssistantMessage` 里没有耗时字段）；重建后带的流式占位 `Thinking...` 一并清除，不写入记录，回放中的那一轮因此也无法展开思考正文；需要查看时只能切换全局的思考显示
- **思考可见性同步只覆盖摘要与工具组**：收起时由摘要行管理思考正文（含区间前那条回复与区间之后那条收尾回复），展开时按 Pi 的设置显示；摘要之外的回复与其他容器沿用 Pi 原本的处理
- **`pi-web-access` 的工具名是写死的**：逐条可见按它默认注册的 `web_search` / `source_check` / `fetch_content` / `get_search_content` 判定。该扩展允许通过 `toolNames` 改名，改名后对应的工具行会被静默聚合回摘要行，渲染内容本身不受影响

### 非目标

- 不把思考耗时写进会话数据：会话文件每轮多一条记录，还要多维护一份跨 Pi 版本的私有数据契约，仅为在历史回放时补一个数字

## 实现原理

接管 `InteractiveMode` 的私有方法，不注册任何新的渲染器：

- `handleEvent`：在 `message_end` 之后记录思考耗时、替换隐藏思考标签，并聚合当前工具行；正常结束且没有工具调用的收尾回复将耗时交给上方那一行摘要；工具调用出现在流式消息中、正文首次出现、以及 `tool_execution_start` 之后，均重新扫描一次——执行中也只有一行摘要，正文则立即拆到摘要之上；`tool_execution_end` 之后再次扫描，文案从进行时回到完成时、子行收起
- `renderSessionItems`：历史回放结束后同样聚合，并清除重建组件自带的 `Thinking...` 占位标签
- `updateThinkingBlockVisibility`：先交给 Pi 处理顶层消息，再把可见性同步到摘要与工具组内部；收起态一律隐去思考正文，展开态跟随 Pi 的设置。折叠件不改写仍在流式的那条消息：已改的开关会一直保留到消息结束
- `setHiddenThinkingLabel`：交给 Pi 写完全局标签后再清一遍回放消息的占位——`/reload` 在 `session_start` 之前就重建完 chat，随后 `minimal-tools` 会再设一次标签，若不清理，占位会被重新写入

聚合只是把 Pi 自己创建并持续更新的 `ToolExecutionComponent` 移入容器组件，工具执行、结果回填与会话数据都不受影响。重复聚合不会叠加；区间未变化时复用原实例，保留用户的折叠状态。

## 测试

`test/render/tool-run-groups.test.ts` 覆盖单轮与区间聚合、静默轮次判定与各类边界（文本回复、报错、中断、用户消息）。摘要文案、工具名大驼峰转换、失败标红与思考耗时单独覆盖，包括收尾回复的耗时并入上方摘要、上方没有摘要时保留标签、重扫后只算一次、思考正文随摘要收起、带工具调用的回复保留自己的标签、回放清除占位标签且不改动已记录的耗时、Pi 再次设置全局标签时不重新写入、流式中的占位保持不变。执行中的聚合覆盖首个调用即成一行、并行调用与逆序结束、事件流中 `message_update` 与 `tool_execution_start` 的即时吸收、流式中的静默轮次不切断区间、正文出现后被拆到摘要之上、流式期间就收进摘要的静默轮次仍保留自己的思考耗时、只含空白的正文片段不会吞并随后到达的正文、流式消息的占位标签与思考开关不被改写、`└` 子行在结束后收起，摘要按发起顺序汇总。带 `description` 的执行中标题覆盖：有描述时用描述、空白与多行取首行、只有正在执行的那条能提供标题、多条并发时回到工具计数且 `└` 子行与摘要行指向同一批调用、阈值边界与不足展示阈值时仍用计数、开始时间由 `tool_execution_start` 记录且 `tool_execution_end` 清掉。展开状态传递、点击行为与实例复用各有用例。逐条可见的工具有单独用例（`edit` / `write` / `skill` / `subagent` / `codemode` 与 `pi-web-access` 的四个工具）：不计入摘要行、收起时逐条可见、只调用它们时不生成摘要行。运行方式见[根 README](../../../README.md#测试)。

---

返回 [pi-toolkit 根 README](../../../README.md)。
