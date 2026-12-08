# pi-toolkit

Pi coding agent 的扩展集合，按改动位置分两类：渲染类只改对话怎么显示，agent 类改 agent 的工具、提示词与行为。每个扩展占一个目录，彼此独立，可以只装其中一个。会话数据、配置与工具实现都不改。

渲染类扩展的目标是用更少的行数读完一轮对话，需要细节时再展开。

版本与依赖范围见[兼容性](#兼容性)。

中文 | [English](README.en.md)

## 效果

![工具调用收起后只剩一行摘要](assets/hero-collapsed.png)

上面这一屏是 `minimal-tools`、`message-marks`、`tool-run-groups` 三个渲染类扩展叠加的结果；`run-clock` 再把整段请求的耗时、生成 token 数与当前这块思考的用时显示在输入框上方，请求静默到 20 秒时补一格空转提示，同时关掉 working 行，不占对话行。

<details>
<summary>展开后的时间线</summary>

![Ctrl+O 展开后逐条显示工具调用](assets/hero-expanded.png)

</details>

## 扩展

### 渲染类

`extensions/render/`，只改对话怎么显示。

| 扩展 | 作用 |
|---|---|
| [minimal-tools](extensions/render/minimal-tools/README.md) | 工具行的显示：调用行带参数，结束后收成一行 |
| [message-marks](extensions/render/message-marks/README.md) | 用户、助手与工具共用的 2 列标记栏 |
| [tool-run-groups](extensions/render/tool-run-groups/README.md) | 工具调用折叠成一行摘要，回复正文之后另起一行摘要 |
| [run-clock](extensions/render/run-clock/README.md) | 整段请求的耗时、token 数与思考用时显示在输入框上方，静默到 20 秒补一格空转提示，请求期间关掉 Pi 的 working 行 |
| [image-paste](extensions/render/image-paste/README.md) | 粘贴图片时插入 [Image #1] 标记而不是临时路径，图片作为附件发送，文件失效时提示并从文本里删掉该标记 |

### agent 类

`extensions/agent/`，改 agent 的工具、提示词与行为。

| 扩展 | 作用 |
|---|---|
| [bash-description](extensions/agent/bash-description/README.md) | 给 `bash` 加一个描述参数，摘要行据此显示当前正在执行的任务 |
| [skill-tool](extensions/agent/skill-tool/README.md) | 技能的加载动作换成专用工具，清单随之挪进工具描述 |
| [subagent](extensions/agent/subagent/README.md) | 把调研任务交给独立上下文的子代理，主会话只收回结论 |

归类判据：只改显示就是渲染类；改 agent 的工具、提示词或行为就是 agent 类。

行为、快捷键、实现方式与限制都写在各自目录的 README 里，这里不重复。新分类目录需要在该目录下放 `package.json`，用 `pi.extensions` 列出入口，并写明 `"type": "module"`：Pi 的扩展发现只往下认一层，没有清单的分类目录会被整个跳过；缺 `type` 会让 `moduleResolution: NodeNext` 把该目录当 CommonJS 解析。

## 主题

`themes/` 下有两套配色，随包装好即可在 `/settings` → **Theme** 里选择：

| 主题 | 配色 |
|---|---|
| [dusk](themes/dusk.json) | 正文紫调，代码块沿用 Monokai |
| [dusk-one-dark](themes/dusk-one-dark.json) | Atom One Dark 调色板：紫关键字、蓝函数、绿字符串、橙数字 |

两套主题都按 `text` / `muted` / `dim` 三档摆灰阶，正文、摘要与次级说明、执行中的细节依次变淡。`dusk-one-dark` 的 `text` 固定为 `#abb2bf`，不跟随终端前景色，用户消息文字单独用 `#ffffff`，因此用户输入比模型回复更亮一档。

## 快速开始

### 安装

```bash
pi install git:github.com/DuskWander87/pi-toolkit
```

一条命令装好 `extensions/` 下的全部扩展，`pi list` 确认，然后在 Pi 中执行 `/reload` 或重启会话。

已经 clone 到本地时，装本地副本：

```bash
git clone https://github.com/DuskWander87/pi-toolkit
pi install ./pi-toolkit
```

第二条命令在 clone 的上级目录执行，路径也可以写成绝对路径。

### 只保留部分扩展

```bash
pi config
```

在列表里关掉不需要的扩展，下次启动生效。

### 试用后不留配置

```bash
pi -e ./pi-toolkit
```

`-e` 只对这一次启动生效，Pi 会把它缓存在 `~/.pi/agent/tmp/extensions/` 下。同样在 clone 的上级目录执行。

### 更新与卸载

```bash
pi update --extensions
pi remove git:github.com/DuskWander87/pi-toolkit
```

## 兼容性

- 已在 Pi 1.8.0 验证，不承诺其他版本
- 每个扩展都在不同位置依赖 Pi 的内部结构，Pi 升级后可能退化或失效。具体依赖点写在各自 README 的「边界」或「限制」章节

## 测试

```bash
npm test
npm run typecheck
```

`npm run typecheck` 用 npx 临时运行 TypeScript，首次需要联网，不写入 `node_modules`。

测试依赖 `jiti`、`chalk` 与两个 host 包；`typebox` 是 `package.json` 里的 devDependency，装 host 包时会一并落到 `node_modules` 顶层。类型检查另需 `@types/node`（它在 host 包的开发依赖里，不会随上面这些包一起装上）。新 clone 且没有 `node_modules` 时，先装一份不写入 `package.json` 的依赖：

```bash
npm install --no-save --no-package-lock @earendil-works/pi-coding-agent@1.8.0 @earendil-works/pi-tui@1.8.0 jiti chalk @types/node
```

本机已经把 `node_modules` 指向 Pi 安装目录时，跳过这一步。

测试放在 `test/` 下，按被检查的对象分组：`test/render/*.test.ts`、`test/agent/*.test.ts` 一个扩展一个测试文件，`test/theme/*.test.ts` 检查 `themes/` 下的配色文件，覆盖项写在用例名里。`test/integration.test.ts` 覆盖多个扩展同时安装。`test/agent/subagent.test.ts` 的进程用例启动假 `pi` 跑子进程，需要 PATH 上有 `bash`（Windows 下由 Git Bash 或 WSL 提供）。

## 许可

[MIT](LICENSE)
