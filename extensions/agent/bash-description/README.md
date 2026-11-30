# bash-description

给 `bash` 加一个可选的 `description` 参数：模型在调用前用一句话写清这条命令要做什么。`tool-run-groups` 拿它当「当前正在进行的任务」显示，替代 `running 8 bash commands` 这类计数文案。

同名覆盖内置 `bash`，执行仍由 Pi 自己的 `createBashToolDefinition` 提供，这里只换参数表并补一条提示词。

## 效果

![执行中的摘要行用 description 顶替计数](../../../assets/bash-description-running.png)

```text
只有本扩展：界面上没有变化，bash 的参数里多了一条 description

与 tool-run-groups、minimal-tools 一起装：

  执行中
    Thought for 4s, running 搜索源码中的 TODO 标记
    └ bash command="rg -n TODO src"

  结束后（回到计数，失败照旧标红）
    Thought for 27s, ran 1 read call, 8 bash commands
```

描述由模型写在工具参数里，参数描述要求它跟随用户正在使用的语言：中文提问写中文，英文提问写英文。只有持续达到 1.5 秒、且是唯一一条正在执行的调用时才用描述。短命令会把摘要行逐句重写，多条并发时描述只能代表其中一条，这两种情况用计数文案更准。

## 特性

### 参数

| 参数 | 来源 | 说明 |
|---|---|---|
| `command` | 内置 | 原样保留 |
| `timeout` | 内置 | 原样保留 |
| `description` | 本扩展 | 可选；主动语态、5-10 个词，简单命令从简，管道与冷门参数写清意图 |

参数描述里给了示例（`git status → "Show working tree status"`、`find … -exec rm` 这类需要上下文的情况），并要求跟随用户使用的语言。

### 提示词

- `promptSnippet` 与内置一致：`Execute bash commands (ls, grep, find, etc.)`
- `promptGuidelines` 在内置那条（`PI_*` 环境变量）之后追加一句：每次 bash 调用都带上 `description`，写意图而不是复述命令本身
- 工具描述、`outputSchema`、`constrainedSampling` 都直接取内置定义，不重写

### 执行

`execute` 把参数原样交给 `createBashToolDefinition(cwd, options).execute`，多出来的 `description` 不被读取。`options` 里的 `shellPath` 与 `shellCommandPrefix` 按当前 settings 现取（`shellPath` 再走一遍 Pi 的路径规范化），`settings.json` 与 `/settings` 里的改动下一次调用就生效。截断、临时文件、超时、`PI_*` 环境变量、shell 初始化这些行为与内置工具一致。

## 安装

```bash
git clone https://github.com/DuskWander87/pi-toolkit
pi install ./pi-toolkit/extensions/agent/bash-description   # 安装
pi -e ./pi-toolkit/extensions/agent/bash-description        # 只试用一次，不写入配置
pi remove ./pi-toolkit/extensions/agent/bash-description    # 卸载
```

在 clone 的上级目录执行；已克隆过仓库时无需重复 `git clone`。更新时在 clone 目录执行 `git pull`，随后在 Pi 中执行 `/reload`。全部扩展的安装方式见[根 README](../../../README.md#快速开始)。

## 与其他扩展

- 单独安装不会有任何界面变化，它的产出只有 `tool-run-groups` 会读
- 与 `minimal-tools` 无交互：两边的调用行都只显示命令本身，不显示 `description`
- 覆盖的是全局 `bash`：装进配置后，codemode 里的 `tools.bash` 与子代理的 bash 都走这份定义，多一个可选字段，现有调用不受影响

## 限制

### 依赖

- `createBashToolDefinition` 是 Pi 的公开导出，`bashSchema` 不是。参数表在这里重写了一份，Pi 改动内置 `bash` 的参数时要跟着改；哪天 `createBashToolDefinition` 不再导出，这个扩展就得改成复制实现或者停用
- 覆盖版要自己接上 Pi 的 shell 设置：内置 bash 的 `shellPath` / `shellCommandPrefix` 由 Pi 通过 `createBashToolDefinition` 的 options 传入，这里按当前 settings 重新传一遍。Pi 新增别的 bash 选项时同样要接
- `shellPath` 在这里按 Pi 的 `normalizePath` 复刻处理：`~` 展开、`file://` 解包，Win32 下还有 Git Bash / MSYS / Cygwin / WSL 的盘符转换。这个函数没有公开导出，漏掉任何一步都会让内置 bash 能用的路径在这里报 `Custom shell path not found`
- 同名覆盖对模型是透明的：模型仍然只看到一个 `bash`，不会出现两个重名工具

### 已知问题

- **只有慢的、独占的调用会显示描述**：不足 1.5 秒（`ACTIVITY_DELAY_MS`）时不显示，同时有多条调用在跑时也不显示（摘要行仍给工具计数，那条 `└` 子行只代表其中一条）。摘要行跟随 Pi 的常规重绘（working 指示器动画、工具输出更新、`run-clock` 的 tick）换文案，本扩展自己不起定时器
- **`description` 是可选的**，模型可能不填，也可能写得和命令本身重复，或没跟随用户语言（提示词只是要求，不是机制保证）。不填时摘要行退回计数文案，不会显示空标题
- **工具描述不继承**：覆盖版是新建的对象，Pi 不会替你补 `promptSnippet` / `promptGuidelines`，这里从内置定义展开取回；Pi 改动内置提示词时同样要跟着改
- **每次调用新建一份内置定义**：只拼一个对象，shell 配置在执行时才解析；不缓存是为了让设置改动立刻生效

### 非目标

- 不给 `read` / `grep` / `find` 加描述：它们的参数（路径、pattern）已经说明了做什么，Claude Code 也只在 Bash 上保留这个字段
- 不给 `powershell` 加描述：Windows 上的可选工具与本扩展互不影响，它的参数表仍是内置那份
- 不让模型为整段运行写一个总标题：那需要额外一次调用或另一个工具，成本与收益不成比例

## 实现原理

1. 加载时用 `createBashToolDefinition(process.cwd())` 取一份模板，拿到 `description`、`promptSnippet`、`promptGuidelines`、`outputSchema` 等元数据
2. 用同名 `bash` 注册：参数表换成「内置两个参数 + 可选 `description`」，指南追加一条
3. `execute` 按 `ctx.cwd` 与当前 settings 新建内置定义（`shellPath` / `shellCommandPrefix` 随 settings 走），把参数原样转发

`tool-run-groups` 在渲染摘要行时读正在执行的那条工具行的 `args.description`，有则用 `running <描述>`，没有或同时有多条调用在跑则回到 `running <计数>`。

## 测试

`test/agent/bash-description.test.ts` 覆盖：同名覆盖后保留内置描述与提示片段、参数表新增可选字段且 `description` 不是必填、参数表盖住内置的每个参数（内置新增参数时该用例会失败）、参数描述里的措辞要求（主动语态、跟随用户语言、5-10 词）、指南追加且内置那条仍在、带与不带 `description` 的调用都能正常执行、settings 里的 `shellCommandPrefix` 随每次调用生效且不被缓存拦住、`shellPath` 真的交给内置定义且按 Pi 的规则规范化（`~`、`file://`、Win32 盘符）。摘要行侧的行为在 `test/render/tool-run-groups.test.ts` 里覆盖。运行方式见[根 README](../../../README.md#测试)。

---

返回 [pi-toolkit 根 README](../../../README.md)。
