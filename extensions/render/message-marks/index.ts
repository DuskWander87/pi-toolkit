/**
 * message-marks
 *
 * 2 列左侧标记栏：
 * - 用户消息首行前加 `❯ `，其余行缩进对齐；主题的 `userMessageBg` 底纹铺满整行，
 *   用户输入与模型输出一眼可分
 * - 助手消息首个文本块首行前加 `● `（深色底纯白、浅色底近黑），其余行（含思考块）
 *   对齐到第 2 列
 * - 工具调用首行前加 `● `（进行中与成功绿、失败红），整块对齐到第 2 列
 * - 技能调用与工具行同一套标记栏：去掉背景色，首行前加 `● `（绿）
 * - 块与块之间统一留 1 行空行，不叠加 Pi 的 `Spacer(1)` 与组件自身的首尾留白
 * - 输入框首行以 `❯ ` 起头，多行输入在等宽空白后对齐，行首的斜杠命令与下拉选中行同色
 *
 * Pi 未暴露普通消息的渲染钩子（`registerMessageRenderer` 只处理 custom 消息），
 * 这里接管导出的组件 `render`：在渲染完成后插入标记，
 * 因此不改变 Markdown 解析、消息内容与会话数据。
 * 输入框通过 `ctx.ui.setEditorComponent` 提供的 `CustomEditor` 子类实现，
 * 前缀占用左侧内边距，不改变文本换行宽度以外的任何编辑行为。
 */

import {
	AssistantMessageComponent,
	BashExecutionComponent,
	BranchSummaryMessageComponent,
	CompactionSummaryMessageComponent,
	CustomEditor,
	CustomMessageComponent,
	SkillInvocationMessageComponent,
	ToolExecutionComponent,
	UserMessageComponent,
	getSelectListTheme,
	type CustomEditorOptions,
	type ExtensionAPI,
	type KeybindingsManager,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	MouseRegion,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	type Color,
	type EditorTheme,
	type TUI,
} from "@earendil-works/pi-tui";

const PREFIX = "❯ ";
/** 助手与工具行首的圆点。 */
const MARKER = "●";
/** 标记栏宽度：圆点占第 1 列，第 2 列为空格。 */
const GUTTER = 2;
/** 助手文本块的圆点颜色：深色底上纯白，比正文的灰白更亮一档。 */
export const ASSISTANT_MARKER_COLOR: Color = { kind: "rgb", r: 255, g: 255, b: 255 };
/** 浅色底上的助手圆点：近黑。纯白画在浅底上会与背景融在一起。 */
export const ASSISTANT_MARKER_COLOR_LIGHT: Color = { kind: "rgb", r: 20, g: 22, b: 24 };
/** 工具行的圆点颜色：进行中与成功同色。主题的 `success` 偏淡，这里取固定绿。 */
export const SUCCESS_MARKER_COLOR: Color = { kind: "rgb", r: 78, g: 186, b: 101 };
/** 原型上保存的原始 `render`：`/reload` 重新安装时新 wrapper 仍调用它，不叠加。 */
const ORIGINAL_USER = Symbol.for("pi-toolkit.message-marks.user.original");
const ORIGINAL_ASSISTANT = Symbol.for("pi-toolkit.message-marks.assistant.original");
const ORIGINAL_TOOL = Symbol.for("pi-toolkit.message-marks.tool.original");
/** 系统类组件只缩进、不加圆点；这些符号同时保存各自的原始 `render`。 */
const GUTTER_BASH = Symbol.for("pi-toolkit.message-marks.bash");
const GUTTER_COMPACTION = Symbol.for("pi-toolkit.message-marks.compaction");
const GUTTER_BRANCH = Symbol.for("pi-toolkit.message-marks.branch");
const GUTTER_CUSTOM = Symbol.for("pi-toolkit.message-marks.custom");
/** 技能调用按工具行渲染：去背景、首行加圆点，需要自己的原始 `render` 存档。 */
const ORIGINAL_SKILL = Symbol.for("pi-toolkit.message-marks.skill");
/** `session_start` 取得的主题代理：切换主题后仍然跟随。 */
let activeTheme: Theme | undefined;

interface PatchedPrototype {
	render(width: number): readonly string[];
}

/** `AssistantMessageComponent` 中渲染时用到的内部结构。 */
interface AssistantInternals extends PatchedPrototype {
	contentContainer?: {
		childLines?: { width: number; children: unknown[]; parts: string[][] };
	};
	markdownSlots?: Array<{ kind: string; markdown: unknown }>;
}

/** `ToolExecutionComponent` 中判断状态用到的字段。 */
interface ToolInternals extends PatchedPrototype {
	result?: { isError?: boolean };
}

/** OSC（`ESC ] ... BEL/ST`）与 CSI（`ESC [ ... final`）序列，用于跳过行首控制码。 */
const OSC_SEQUENCE = /^\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/;
const CSI_SEQUENCE = /^\x1b\[[0-9;:?<=>]*[ -/]*[@-~]/;
/** 行尾控制码，调整宽度时需保留在末尾。 */
const TRAILING_SEQUENCE = /(?:\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;:?<=>]*[ -/]*[@-~])+$/;
/** 行内所有控制码（OSC / APC / CSI），删除空行时用来把终端标记挂到相邻行。 */
const ANY_SEQUENCE = /\x1b[\][_][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;:?<=>]*[ -/]*[@-~]/g;
/** 同一套控制码，只从 `lastIndex` 处匹配：逐段扫描原始行时用。 */
const SEQUENCE_AT = new RegExp(ANY_SEQUENCE.source, "y");
/** 背景色 SGR（`40`–`47`、`100`–`107`、`48;…`）与其复位 `49`。 */
const BACKGROUND_SEQUENCE = /\x1b\[(?:4[0-7]|10[0-7]|48;[0-9;]*|49)m/g;

/** 行首控制码的长度，第一个可见字符从此处开始。 */
function leadingSequenceLength(text: string): number {
	let index = 0;
	while (index < text.length) {
		const rest = text.slice(index);
		const match = OSC_SEQUENCE.exec(rest) ?? CSI_SEQUENCE.exec(rest);
		if (!match) break;
		index += match[0].length;
	}
	return index;
}

/** 从可见内容末尾移除指定数量的空格，保留行尾控制码。 */
function trimTrailingSpaces(line: string, count: number): string {
	const match = TRAILING_SEQUENCE.exec(line);
	const suffix = match?.[0] ?? "";
	let body = match ? line.slice(0, match.index) : line;
	let remaining = count;
	while (remaining > 0 && body.endsWith(" ")) {
		body = body.slice(0, -1);
		remaining--;
	}
	return body + suffix;
}

/** 在行尾控制码之前补齐空格，保留行尾控制码。 */
function padTrailingSpaces(line: string, count: number): string {
	const match = TRAILING_SEQUENCE.exec(line);
	const suffix = match?.[0] ?? "";
	const body = match ? line.slice(0, match.index) : line;
	return body + " ".repeat(count) + suffix;
}

/** 在行首控制码之后插入空格，并从行尾回收等量空格，保持整行宽度不变。 */
function indentLine(line: string, count: number): string {
	const start = leadingSequenceLength(line);
	return trimTrailingSpaces(line.slice(0, start) + " ".repeat(count) + line.slice(start), count);
}

/** 该行是否只有空白内容（含 Markdown 的空行填充）。 */
function isBlankLine(line: string): boolean {
	return stripTerminalSequences(line).trim() === "";
}

/** 终端图片行（Kitty / iTerm2 协议）：自带单元格定位，不参与缩进。 */
const IMAGE_LINE = /\x1b\][^\x07\x1b]*1337;|\x1b_G/;

/** 行首可见内容之前有多少个空格。 */
function leadingSpaces(line: string): number {
	const start = leadingSequenceLength(line);
	let spaces = 0;
	while (line[start + spaces] === " ") spaces++;
	return spaces;
}

/** 工具结果行前缀 `⎿`：缩进由渲染方自己排，标记栏不再补。 */
const RESULT_PREFIX = /^ *⎿/;

function hasResultPrefix(line: string): boolean {
	return RESULT_PREFIX.test(stripTerminalSequences(line));
}

/**
 * 行首内容不足 `GUTTER` 列时补齐，并从行尾回收等量空格，整行宽度不变。
 * 已缩进更深的行（代码块、续行）保持原样。
 */
export function gutterLine(line: string): string {
	if (isBlankLine(line) || IMAGE_LINE.test(line)) return line;
	const missing = GUTTER - leadingSpaces(line);
	if (missing <= 0) return line;
	const start = leadingSequenceLength(line);
	return trimTrailingSpaces(line.slice(0, start) + " ".repeat(missing) + line.slice(start), missing);
}

/**
 * 收敛一个块的首尾空行。
 *
 * 块间距 = 上一块的尾随空行 + Pi 的 `Spacer(1)` + 本块的首行留白，两者叠加会出现
 * 2–3 行空隙。这里去掉尾随空行；`leadingBlanks` 是本块应保留的首行空行数：
 * 跟在 `Spacer(1)` 后面的块（用户消息、技能调用、压缩/分支摘要）为 0，其余为 1，
 * 于是相邻块的间距统一为 1 行。终端图片行及其占位空行属于图片自身的高度，
 * 不算块留白（见 `contentStart`）。
 */
export function normalizeBlockSpacing(lines: string[], leadingBlanks: 0 | 1): string[] {
	if (lines.length === 0) return lines;
	const firstContent = contentStart(lines);
	const lastContent = contentEnd(lines);
	// 整块都是空行，或首/尾挨着终端图片：没有可收敛的块留白，原样返回。
	if (firstContent < 0 || lastContent < 0) return lines;
	const start = Math.max(0, firstContent - leadingBlanks);
	const end = lastContent + 1;
	if (start === 0 && end === lines.length) return lines;
	const kept = lines.slice(start, end);
	if (start > 0) kept[0] = carrySequences(lines.slice(0, start)) + kept[0];
	if (end < lines.length) kept[kept.length - 1] = kept[kept.length - 1]! + carrySequences(lines.slice(end));
	return kept;
}

/**
 * 首个内容行的行号；整块都是空行、或空行后面紧接终端图片时返回 -1。
 *
 * 图片（Kitty / iTerm2 协议）的行里没有可见字符，`isBlankLine` 认不出来；
 * 它的序列行与相邻空行又是一个整体（序列行之后或之前的空行就是图片高度），
 * 删任何一行都会让图片压到相邻内容上，所以这一侧不收敛。
 */
function contentStart(lines: readonly string[]): number {
	for (let i = 0; i < lines.length; i++) {
		if (IMAGE_LINE.test(lines[i]!)) return -1;
		if (!isBlankLine(lines[i]!)) return i;
	}
	return -1;
}

/** 最后一个内容行的行号；规则同 `contentStart`，从尾部往前扫。 */
function contentEnd(lines: readonly string[]): number {
	for (let i = lines.length - 1; i >= 0; i--) {
		if (IMAGE_LINE.test(lines[i]!)) return -1;
		if (!isBlankLine(lines[i]!)) return i;
	}
	return -1;
}

/** 被删掉空行上的控制码（如 OSC 133 分区标记），保持原有顺序拼回相邻行。 */
function carrySequences(lines: readonly string[]): string {
	return lines.map((line) => line.match(ANY_SEQUENCE)?.join("") ?? "").join("");
}

interface TransformCache {
	key: string;
	source: readonly string[];
	result: string[];
}

/** 每个组件上一次的渲染结果：内容未变时省去逐行正则与宽度计算。 */
const transformCache = new WeakMap<object, TransformCache>();

/**
 * 按 `key` 与原始行内容缓存转换结果。
 *
 * 命中条件是宽度 / 标记等 `key` 相同，且底层 `render` 返回的行内容逐项引用不变。
 * 窗口 resize、主题或状态切换都会让 `key` 变化并自然 miss。
 */
function cachedTransform(
	component: object,
	lines: readonly string[],
	key: string,
	transform: (lines: readonly string[]) => string[],
): string[] {
	const cached = transformCache.get(component);
	if (cached && cached.key === key && cached.source.length === lines.length) {
		let same = true;
		for (let index = 0; index < lines.length; index++) {
			if (cached.source[index] !== lines[index]) {
				same = false;
				break;
			}
		}
		if (same) return cached.result;
	}
	const result = transform(lines);
	transformCache.set(component, { key, source: lines.slice(), result });
	return result;
}

/**
 * 按标记栏宽度对齐一行。
 *
 * `narrowed` 为真表示内容已按 `width - GUTTER` 渲染：行首补到第 2 列，行尾补齐到
 * 渲染宽度，行宽与按全宽渲染时一致（背景色因此铺满整行）。
 *
 * `resultPrefix` 为真时，行首的 `⎿` 表示缩进已由渲染方排好，标记栏不再补位。
 * 助手正文与系统类组件的输出里出现同样的字符仍按普通正文补位。
 */
function alignLine(line: string, narrowed: boolean, width: number, resultPrefix = false): string {
	if (!narrowed) return resultPrefix && hasResultPrefix(line) ? line : gutterLine(line);
	// 空行（`Spacer` 的 `""`）与终端图片自带定位，不参与对齐。
	if (line === "" || IMAGE_LINE.test(line)) return line;
	const missing = resultPrefix && hasResultPrefix(line) ? 0 : GUTTER - leadingSpaces(line);
	const start = leadingSequenceLength(line);
	const shifted = missing > 0 ? line.slice(0, start) + " ".repeat(missing) + line.slice(start) : line;
	const shortage = width - visibleWidth(shifted);
	return shortage > 0 ? padTrailingSpaces(shifted, shortage) : shifted;
}

/**
 * 按标记栏宽度渲染一次内容：整块交给上游时就把标记栏的 2 列扣掉。
 *
 * 上游在自己的宽度里换行，缩进只在左侧补位把 2 列补回、行尾补齐到渲染宽度，
 * 因此不需要从行尾回收空格、也不会截掉正文。每次刷新只排版一遍，宽度恒定，
 * 上游按宽度做的排版缓存得以命中。
 *
 * 宽度不足以放下标记栏时（极窄终端）保持原宽度：上游组件拿到 0 或负宽度会在
 * `" ".repeat(width)` 上抛 `RangeError`，这里交给调用方截断。
 */
function renderForGutter(
	width: number,
	render: (width: number) => readonly string[],
	target: object,
): { lines: readonly string[]; renderedWidth: number; narrowed: boolean } {
	const narrowed = width - GUTTER >= 1;
	const renderedWidth = narrowed ? width - GUTTER : width;
	return { lines: render.call(target, renderedWidth), renderedWidth, narrowed };
}

/** 缓存键：宽度、是否按扣除标记栏后的宽度渲染、标记三者共同决定转换结果。 */
function transformKey(renderedWidth: number, narrowed: boolean, marker: string): string {
	return `${renderedWidth}\0${narrowed ? "n" : "w"}\0${marker}`;
}

/** 用标记替换行首的两格留白，行宽不变。 */
function markLine(line: string, marker: string): string {
	const start = leadingSequenceLength(line);
	const drop = Math.min(leadingSpaces(line), GUTTER);
	const marked = line.slice(0, start) + marker + " ".repeat(GUTTER - 1) + line.slice(start + drop);
	const overflow = visibleWidth(marked) - visibleWidth(line);
	return overflow > 0 ? trimTrailingSpaces(marked, overflow) : marked;
}

/**
 * 在首个非空可见行的行首插入前缀，其后各行缩进等量空格，使所有内容从同一列开始。
 * 前缀替换 Markdown 的左侧内边距，并从行尾等量回收空格，保持整行宽度不变。
 */
export function prefixFirstContentLine(lines: readonly string[], prefix: string): string[] {
	const index = lines.findIndex((line) => stripTerminalSequences(line).trim() !== "");
	if (index === -1) return [...lines];

	const line = lines[index];
	const start = leadingSequenceLength(line);
	const padding = line[start] === " " ? 1 : 0;
	const prefixed = line.slice(0, start) + prefix + line.slice(start + padding);
	const overflow = visibleWidth(prefixed) - visibleWidth(line);

	const result = [...lines];
	result[index] = trimTrailingSpaces(prefixed, overflow);
	for (let i = index + 1; overflow > 0 && i < result.length; i++) {
		result[i] = indentLine(result[i], overflow);
	}
	return result;
}

/**
 * 接管 UserMessageComponent 的渲染：保留主题底色，首行加前缀。
 *
 * 底色由 Markdown 按 `userMessageBg` 铺满每一行，前缀替换首个内边距空格，
 * 因此标记栏也落在底色内，整条消息是一条通栏底纹。
 *
 * 原始方法只在首次安装时保存；重复安装（含同进程 `/reload`）用新 wrapper
 * 覆盖旧 wrapper，总是调用同一份原始实现，因此不会叠加。
 */
export function installUserMessagePrefix(component: typeof UserMessageComponent = UserMessageComponent): void {
	const prototype = component.prototype as unknown as PatchedPrototype & Record<PropertyKey, unknown>;
	const render = (prototype[ORIGINAL_USER] ??= prototype.render) as PatchedPrototype["render"];
	prototype.render = function (width: number): readonly string[] {
		const lines = render.call(this, width);
		const prefix = getSelectListTheme().description(PREFIX);
		return cachedTransform(this, lines, `${width}\0${prefix}`, (source) =>
			normalizeBlockSpacing(prefixFirstContentLine(source, prefix), 0),
		);
	};
}

/**
 * 助手文本块的圆点：深色底纯白、浅色底近黑，两者都比正文字色更显眼一档。
 * 固定 RGB 在浅底上会消失，所以按主题的 `appearance` 分两档。
 */
function assistantMarker(): string {
	if (!activeTheme) return MARKER;
	const color = activeTheme.appearance === "light" ? ASSISTANT_MARKER_COLOR_LIGHT : ASSISTANT_MARKER_COLOR;
	return activeTheme.style(MARKER, { fg: color });
}

/** 工具行的圆点：进行中与成功同为绿色。 */
function successMarker(): string {
	return activeTheme ? activeTheme.style(MARKER, { fg: SUCCESS_MARKER_COLOR }) : MARKER;
}

/** 工具行首圆点，颜色随执行状态：进行中与成功绿，失败红。 */
function toolMarker(component: ToolInternals): string {
	if (component.result?.isError) return activeTheme?.fg("error", MARKER) ?? MARKER;
	return successMarker();
}

/**
 * 首个文本块第一行的行号。
 *
 * `Container.render` 会把每个子组件的行写进 `contentContainer.childLines`，
 * 再按 `markdownSlots` 的 kind 认出文本块；思考块与错误提示不算，因此圆点
 * 不会落在 `Thinking...` 上。
 */
function firstTextRow(component: AssistantInternals, lines: readonly string[]): number {
	const layout = component.contentContainer?.childLines;
	const slots = component.markdownSlots;
	if (!layout || !slots) return -1;
	let row = 0;
	for (let index = 0; index < layout.children.length; index++) {
		const child = layout.children[index];
		const inner = child instanceof MouseRegion ? (child as unknown as { child: unknown }).child : child;
		const height = layout.parts[index]?.length ?? 0;
		const slot = slots.find((entry) => entry.markdown === inner);
		if (slot?.kind === "text") {
			const end = Math.min(row + height, lines.length);
			for (let i = row; i < end; i++) {
				if (!isBlankLine(lines[i]!)) return i;
			}
			return -1;
		}
		row += height;
	}
	return -1;
}

/** 接管 AssistantMessageComponent 的渲染：整条消息对齐到标记栏，首个文本块行首加圆点。 */
export function installAssistantMarks(component: typeof AssistantMessageComponent = AssistantMessageComponent): void {
	const prototype = component.prototype as unknown as AssistantInternals & Record<PropertyKey, unknown>;
	const render = (prototype[ORIGINAL_ASSISTANT] ??= prototype.render) as PatchedPrototype["render"];
	prototype.render = function (this: AssistantInternals, width: number): readonly string[] {
		const lines = render.call(this, width);
		const marker = assistantMarker();
		const slots = this.markdownSlots?.length ?? -1;
		const rows = this.contentContainer?.childLines?.children.length ?? -1;
		const key = `${width}\0${marker}\0${slots}\0${rows}`;
		return cachedTransform(this, lines, key, (source) => {
			const guttered = source.map((line) => gutterLine(line));
			const row = firstTextRow(this, guttered);
			if (row !== -1) guttered[row] = markLine(guttered[row]!, marker);
			return normalizeBlockSpacing(guttered, 1);
		});
	};
}

interface MarkerGutterOptions {
	/** 保存原始 `render` 的键，同组件重复安装不会叠加。 */
	symbol: symbol;
	/** 首行圆点，可读取组件自身状态。 */
	marker: (component: PatchedPrototype) => string;
	/** 渲染前剥掉背景色（Box 自己铺满的背景）。 */
	stripBackground?: boolean;
	/** 本块保留的首行空行数，默认 1；跟在 Pi `Spacer(1)` 后面的块传 0。 */
	leadingBlanks?: 0 | 1;
	/** 工具结果行：`⎿` 开头的行由渲染方排缩进，不补标记栏。 */
	resultPrefix?: boolean;
}

/**
 * 接管组件的渲染：整块对齐到标记栏，首个内容行加圆点。
 *
 * 整块按扣除标记栏后的宽度渲染一遍，正文不会因为插入标记栏被截掉；
 * 忽略宽度参数的上游渲染器仍有截回渲染宽度的一道保护，以免 Pi 抛超宽错。
 */
function installMarkerGutter(component: { prototype: object }, options: MarkerGutterOptions): void {
	const { symbol, marker: resolveMarker, stripBackground, leadingBlanks = 1 } = options;
	const prototype = component.prototype as PatchedPrototype & Record<PropertyKey, unknown>;
	const render = (prototype[symbol] ??= prototype.render) as PatchedPrototype["render"];
	prototype.render = function (this: PatchedPrototype, width: number): readonly string[] {
		const marker = resolveMarker(this);
		const { lines, renderedWidth, narrowed } = renderForGutter(width, render, this);
		return cachedTransform(this, lines, transformKey(renderedWidth, narrowed, marker), (source) => {
			const guttered = source.map((line) => {
				const aligned = alignLine(
					stripBackground ? line.replace(BACKGROUND_SEQUENCE, "") : line,
					narrowed,
					width,
					options.resultPrefix,
				);
				return visibleWidth(aligned) > width ? truncateToWidth(aligned, width, "") : aligned;
			});
			const row = guttered.findIndex((line) => !isBlankLine(line) && !IMAGE_LINE.test(line));
			if (row !== -1) guttered[row] = markLine(guttered[row]!, marker);
			return normalizeBlockSpacing(guttered, leadingBlanks);
		});
	};
}

/** 接管 ToolExecutionComponent 的渲染：整块对齐到标记栏，首行加状态圆点。 */
export function installToolMarks(component: typeof ToolExecutionComponent = ToolExecutionComponent): void {
	installMarkerGutter(component, {
		symbol: ORIGINAL_TOOL,
		marker: (target) => toolMarker(target as unknown as ToolInternals),
		resultPrefix: true,
	});
}

/**
 * 系统类组件只对齐左缘：整块补到第 2 列，不加圆点、不剥离背景色。
 *
 * 整块按扣除标记栏后的宽度渲染一遍（满宽边框因此完整）；
 * 忽略宽度参数的上游渲染器仍截回渲染宽度，避免超宽。
 *
 * `leadingBlanks` 给 0 表示该组件紧跟在 Pi 的 `Spacer(1)` 后面（压缩/分支摘要）。
 */
export function installGutter(component: { prototype: object }, symbol: symbol, leadingBlanks: 0 | 1 = 1): void {
	const prototype = component.prototype as PatchedPrototype & Record<PropertyKey, unknown>;
	const render = (prototype[symbol] ??= prototype.render) as PatchedPrototype["render"];
	prototype.render = function (width: number): readonly string[] {
		const { lines, renderedWidth, narrowed } = renderForGutter(width, render, this);
		return cachedTransform(
			this,
			lines,
			transformKey(renderedWidth, narrowed, String(symbol.description)),
			(source) =>
				normalizeBlockSpacing(
					source.map((line) => {
						const guttered = alignLine(line, narrowed, width);
						return visibleWidth(guttered) > width ? truncateToWidth(guttered, width, "") : guttered;
					}),
					leadingBlanks,
				),
		);
	};
}

/**
 * 接管 SkillInvocationMessageComponent 的渲染：去掉 Box 的背景色，
 * 与工具行一样对齐标记栏、首行加绿色圆点。
 */
export function installSkillMark(
	component: typeof SkillInvocationMessageComponent = SkillInvocationMessageComponent,
): void {
	installMarkerGutter(component, {
		symbol: ORIGINAL_SKILL,
		marker: () => successMarker(),
		stripBackground: true,
		leadingBlanks: 0,
	});
}

/** 一次安装消息、工具与系统类组件的左缘对齐。 */
export function installMessageMarks(): void {
	installUserMessagePrefix();
	installAssistantMarks();
	installToolMarks();
	installSkillMark();
	installGutter(BashExecutionComponent, GUTTER_BASH);
	installGutter(CompactionSummaryMessageComponent, GUTTER_COMPACTION, 0);
	installGutter(BranchSummaryMessageComponent, GUTTER_BRANCH, 0);
	installGutter(CustomMessageComponent, GUTTER_CUSTOM);
}

/** 从 `index` 开始的控制码长度；这里不是控制码时返回 0。 */
function sequenceAt(text: string, index: number): number {
	SEQUENCE_AT.lastIndex = index;
	return SEQUENCE_AT.exec(text)?.[0].length ?? 0;
}

/**
 * 首行行首斜杠命令的原始下标区间：`/copy`、`/model`、`/skill:name`，参数不算命令本身。
 *
 * 行首不是命令（`hello`、`a/b`、只有斜杠）时返回 `undefined`。
 */
function slashCommandSpan(content: string): [number, number] | undefined {
	const length = content.length;
	let index = 0;
	while (index < length) {
		const skip = sequenceAt(content, index);
		if (skip > 0) {
			index += skip;
			continue;
		}
		if (content[index] !== " ") break;
		index += 1;
	}
	const start = index;
	if (content[start] !== "/") return undefined;
	index += 1;
	while (index < length) {
		const skip = sequenceAt(content, index);
		if (skip > 0) {
			index += skip;
			continue;
		}
		if (/\s/.test(content[index]!)) break;
		index += 1;
	}
	return index > start + 1 ? [start, index] : undefined;
}

/**
 * 首行的斜杠命令染成下拉选中行的颜色：内置命令、模板、扩展命令与技能命令同一套规则。
 *
 * 按原始行逐段扫描，不先剥离控制码再换算下标：光标停在命令中间时命令被光标标记切开，
 * 这样整段（连同其中的控制码）一起染色，不会把标记序列切成两半。
 */
function colorSlashCommand(content: string): string {
	const span = slashCommandSpan(content);
	if (!span) return content;
	const [start, end] = span;
	return content.slice(0, start) + getSelectListTheme().selectedText(content.slice(start, end)) + content.slice(end);
}

/**
 * 首行以 `❯ ` 起头的输入框。
 *
 * 前缀占用左侧内边距而不是叠加在文本上：换行宽度、鼠标定位、光标位置都按
 * 加宽后的内边距计算，文本在所有行上从同一列开始。
 */
export class PromptPrefixEditor extends CustomEditor {
	constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager, options?: CustomEditorOptions) {
		super(tui, theme, keybindings, { ...options, embedWorkingStatus: true });
	}

	/** 对外仍是调用方设置的宽度；内部保留 `❯ ` 的左侧留白。 */
	getPaddingX(): number {
		return Math.max(0, super.getPaddingX() - GUTTER);
	}

	setPaddingX(padding: number): void {
		super.setPaddingX(padding + GUTTER);
	}

	/** `Editor.render` 声明为可变数组，这里跟随父类签名；按 Component 约定（返回数组调用方不得修改）先复制再改。 */
	render(width: number): string[] {
		const source = super.render(width);
		if (source.length < 3) return source;
		// 窄终端下内边距会被压缩，前缀放不下时保持原样。
		const padding = Math.min(super.getPaddingX(), Math.max(0, Math.floor((width - 1) / 2)));
		if (padding < GUTTER) return source;
		// 索引 0 是上边框，首行内容固定在其后。
		const first = source[1]!;
		if (!first.startsWith(" ".repeat(GUTTER))) return source;
		// 先复制再改：父类的返回数组可能被它自己缓存，原地写会污染下一次渲染。
		const lines = [...source];
		lines[1] = getSelectListTheme().description(PREFIX) + colorSlashCommand(first.slice(GUTTER));
		return lines;
	}
}

export default function (pi: ExtensionAPI) {
	installMessageMarks();
	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI) return;
		// 主题代理跨主题切换有效，助手与工具圆点的颜色由它取。
		activeTheme = ctx.ui.theme;
		ctx.ui.setEditorComponent((tui, editorTheme, keybindings) => new PromptPrefixEditor(tui, editorTheme, keybindings));
	});
}
