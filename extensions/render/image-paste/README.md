# image-paste

粘贴剪贴板图片时，输入框里插入 `[Image #1]` 而不是 `/var/folders/…/pi-clipboard-<uuid>.png`；提交时把标记对应的临时文件读成图片附件，标记文本原样保留，转录区显示的就是 `[Image #1]`。标记对不上文件时剥掉标记并提示，不会把上一张图挂到这一条消息上。

## 预览

```text
┌──────────────────────────────────────────┐
│ ❯ 这个报错是什么意思？[Image #1]         │
└──────────────────────────────────────────┘

❯ 这个报错是什么意思？[Image #1]
● 报错来自第 12 行的空指针，改成可选链即可。
```

输入框与转录区显示同一串标记，图片作为独立附件发给模型；模型读到的是图，不是文件路径。

## 特性

### 标记规则

| 粘贴内容 | 输入框里的结果 |
|---|---|
| 剪贴板图片（`os.tmpdir()` 下的 `pi-clipboard-<uuid>.<ext>`） | 光标处插入 `[Image #N]`，路径记进编号表 |
| 普通文本、文件路径 | 原样插入 |
| Finder 复制的文件路径 | 原样插入，由 Pi 按路径处理 |

提交时按标记出现的先后取图，同一编号出现多次只附一张。标记留在文本里，历史与会话数据里同样是 `[Image #N]`。

### 编号规则

- 下一个编号 = `max(文本里已有的编号, 编号表里已有的编号) + 1`
- 同一输入框里连续粘贴：`[Image #1]`、`[Image #2]`……
- 文本里手写过 `[Image #7]` 时，下一张是 `[Image #8]`
- 每次交互式提交后清空编号表（不带标记的提交也清），下一条消息从 `#1` 起
- 编号不跨消息累计，上一条消息的 `[Image #N]` 复制到新消息里按失配处理

### 处理提示过滤

Pi 发图前会自动缩放超大图或转换格式，并在用户消息末尾追加提示行。转录区显示用户消息时，只保留失败提示，隐藏缩放与格式转换提示：

| Pi 追加的提示 | 终端显示 | 发给模型 |
|---|---|---|
| `[Image: original … displayed at … Multiply coordinates by …]`（缩放） | 隐藏 | 保留 |
| `[Image converted from … to …]`（格式转换） | 隐藏 | 保留 |
| `[Image omitted: …]`（失败） | 保留 | 保留 |

过滤只影响终端显示，发给模型和写入会话的原文不变。只处理消息末尾 `\n\n` 后整段都是提示行的部分，正文里穿插引用的同类文本不受影响。

### 失效提示

标记找不到对应文件时，从文本里删掉该标记并提示：

| 失配数量 | 提示 |
|---|---|
| 1 个 | `⚠ Image #1 is no longer available` |
| 多个 | `⚠ Images #1, #3 are no longer available`（按编号升序） |

只提示、不阻断提交：其余标记照常附上图片，剩下的文本照常发送。

## 安装

```bash
git clone https://github.com/DuskWander87/pi-toolkit
pi install ./pi-toolkit/extensions/render/image-paste   # 安装
pi -e ./pi-toolkit/extensions/render/image-paste        # 只试用一次，不写入配置
pi remove ./pi-toolkit/extensions/render/image-paste    # 卸载
```

在 clone 的上级目录执行；已克隆过仓库时无需重复 `git clone`。更新时在 clone 目录执行 `git pull`，随后在 Pi 中执行 `/reload`。全部扩展的安装方式见[根 README](../../../README.md#快速开始)。

## 用法

- 没有配置项，装好即生效
- `Ctrl+V` 粘图：输入框出现 `[Image #N]`，光标停在标记后面
- 发送后模型直接收到图片；需要引用时就说「第 1 张图」，标记与附件一一对应
- 想撤回某张图：把它的 `[Image #N]` 从文本里删掉再发送
- 一次贴两张：`[Image #1][Image #2]`，按文本里的顺序附上两张图
- 图片缩放交给 Pi：发送前按当前模型的图片限制处理，本扩展不改尺寸

## 与其他扩展

- 单独安装即可工作
- 与 `message-marks` 一起装：输入框的 `❯ ` 前缀仍在，粘图仍是标记。两者都通过 `ui.setEditorComponent` 换编辑器，后注册的会覆盖前一个工厂；标记拦截挂在两边共用的 `Editor` 原型上，所以覆盖顺序不影响粘图
- 与 `run-clock` 一起装：本扩展换上的编辑器带 `embedWorkingStatus`，请求状态行仍画在输入框上边框里，不退回独立行。`message-marks` 换上的 `PromptPrefixEditor` 也带这个选项，谁最后注册都一样
- 与 `minimal-tools`、`tool-run-groups` 互不影响：它们只改工具行的渲染

## 限制

### 依赖

按 Pi 的内部行为实现，升级后可能失效：

- 剪贴板图片经 `Editor.insertTextAtCursor` 插入（`interactive-mode.js` 的粘图分支）；若改走别的路径，补丁不再触发，输入框退回显示临时路径，提交时找不到标记就不动消息，效果等于没装这个扩展
- 自定义编辑器的 `onPasteImage` 由 Pi 转发给默认编辑器；转发链路变了，粘图不再进入扩展编辑器
- `pi` 命令跑的是 `dist/bundle/cli.js`，默认编辑器是 `dist/bundle/chunks/` 里的内联副本，`Editor` 原型补丁对它无效，所以 `session_start` 里必须再调一次 `ui.setEditorComponent`；`embedWorkingStatus` 是鸭子类型判定，少了它状态行退回独立行
- 图片处理提示由 `agent-session.js` 拼在用户消息末尾 `\n\n` 之后，文案来自 `image-resize.js` 与 `image-process.js`；若 Pi 改了拼接方式或文案，正则不再命中，终端退回显示原提示行，不影响发给模型

### 失效场景

- 临时文件被系统清理、被其它进程删掉：提示 + 剥掉标记
- `/reload`：编号表存在 `globalThis` 上，输入框里留着的标记仍能提交出图片；扩展被重新打包或换进程时表不存在，按失配处理
- 流式期间把消息排进队列后按 `Escape` 收回：提交时已消费过编号表，收回的文本再发会出现 `⚠ … is no longer available`
- 同一条消息里删掉标记再粘新图：被删的编号不再复用，新图拿更大的编号
- 上一条消息没带标记就提交：编号表已清空，之后手写或从旧消息复制出来的 `[Image #N]` 按失配处理，剥掉并提示，不会挂上旧图
- 剪贴板里同时有图片与文本时粘到的是哪一份，由 Pi 决定，本扩展只在图片路径出现时接手

### 非目标

- 不给标记上色、不做缩略图、不在正文里内联渲染图片
- 不主动删除临时文件
- 不新增配置项，提示文案固定英文
- 不处理 Finder 复制的文件路径

## 实现原理

- **标记插入**：模块加载时给 `Editor.prototype.insertTextAtCursor` 打补丁，补丁位挂在原型上保证幂等。插入的文本满足「不含换行 + `dirname === os.tmpdir()` + 文件名匹配 `pi-clipboard-<uuid>.<ext>`」时，按编号规则算出 `N`、把路径记进编号表、以 `[Image #N]` 调原方法；其余文本一律原样交给原方法。编号表存在 `globalThis[Symbol.for("pi-toolkit.image-paste")]`，`/reload` 前后共用
- **提交转换**：`input` 事件只处理 `source === "interactive"` 的文本。不带标记时只清空编号表；带标记时按出现顺序去重取编号，逐个读文件并用 `detectSupportedImageMimeTypeFromFile` 判类型，成功则拼成 `{ type: "image", mimeType, data }`，接在调用方已带上的附件之后；缺表、读不到、类型不认识都算失配，统一从文本里删掉标记并汇总成一条 `warning`。收尾清空编号表并返回 `transform`，没有图片时也返回（只剥标记）
- **编辑器注册**：`session_start` 里仅对 `hasUI && mode === "tui"` 生效。先取当前工厂，若它带本扩展的标记就取内层（避免 `/reload` 层层套娃），再注册一个委托工厂：有内层就调内层，没有就 `new CustomEditor(..., { embedWorkingStatus: true })`；新工厂挂同一个标记
- **提示过滤**：用 `registerMarkdownTransformer` 注册仅对 `messageTypes: ["user"]` 生效的转换函数。渲染用户消息时检查最后一个 `\n\n` 后的段落，整段都是 Pi 图片提示行时去掉缩放与格式转换提示，保留 `[Image omitted: …]`；发给模型和写入会话的原文不变
- **顺序与去重**：图片附件按标记在文本里第一次出现的顺序排列，同一编号只取一次；提交时调用方已带上的附件排在标记图片之前，模型看到的顺序与两边的引用顺序一致

## 测试

`test/render/image-paste.test.ts` 覆盖标记插入（剪贴板路径换成 `#1` / `#2`、普通文本与 Finder 路径原样、非临时目录的同名文件原样、文本已有 `[Image #7]` 时下一个是 `#8`）、提交转换（读出真 PNG 的 base64、标记保留、编号表清空、同一标记只附一张、删掉标记后不附、已有附件排在标记图片之前）、编号表生命周期（不带标记的提交也清表、下一条消息从 `#1` 起、上一条消息的编号不在新消息里挂上旧图）、失配处理（剥标记 + 单条与多条提示文案、文本里不残留裸标记）、来源过滤（`extension` 与无标记不返回 `transform`）、原型补丁的幂等与「补丁之后才注册的编辑器仍然插入标记」、`session_start` 对已有编辑器工厂的包装（空位时换上有 `embedWorkingStatus` 的 `CustomEditor`、`/reload` 时不套娃），以及用户消息提示过滤（只对 `user` 消息生效、隐藏末尾缩放与格式转换提示且不留多余空行、混排时保留失败提示、不误伤正文引用与混有正文的末尾段落、`UserMessageComponent` 渲染结果）。运行方式见[根 README](../../../README.md#测试)。

---

返回 [pi-toolkit 根 README](../../../README.md)。
