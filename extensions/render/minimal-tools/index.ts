/**
 * minimal-tools
 *
 * 工具调用的显示：
 * - 执行中：只有调用行（`Bash npm test`）
 * - 结束后：收成一行 `调用行 · 量化`；edit / write 直接展示改动内容
 *
 * 展开（Ctrl+O）或出错时显示完整内容。
 */

import type { CodemodeToolDetails, ExtensionAPI, ToolRenderers, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { formatReadLineRange, getLanguageFromPath, highlightCode } from "@earendil-works/pi-coding-agent";
import {
	Box,
	Container,
	Spacer,
	stripTerminalSequences,
	type Color,
	type Component,
	Text,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { homedir } from "node:os";

/** 从 `pi.registerTool` 的参数推断出的渲染函数类型。 */
type RenderArgs = Parameters<NonNullable<Parameters<ExtensionAPI["registerTool"]>[0]["renderCall"]>>;
type RenderTheme = RenderArgs[1];
type RenderContext = RenderArgs[2];
type RenderResultArgs = Parameters<NonNullable<ToolRenderers["renderResult"]>>;

const MAX_COMMAND_CHARS = 100;
/** 默认展示的 diff 行数上限，超出部分靠 Ctrl+O 展开。 */
const EDIT_DIFF_MAX_LINES = 30;
/** 默认展示的写入内容预览行数。 */
const WRITE_PREVIEW_MAX_LINES = 10;
/** 收起态单行折行的行数上限，避免超长单行把折叠区撑成上千行；展开后不设上限。 */
const WRAP_MAX_ROWS = 20;
/** 折行时留给内容的最小列宽，保证一个宽字符能完整落在行内。 */
const WRAP_MIN_CONTENT_WIDTH = 2;
/** diff 行与变化片段的底色，随主题明暗切换。 */
interface DiffPalette {
	removed: Color;
	removedHighlight: Color;
	added: Color;
	addedHighlight: Color;
}

/** 深色主题：正红 / 正绿深底，正文走语法高亮，只有 +/- 标记取主题增删色。 */
const DARK_DIFF_PALETTE: DiffPalette = {
	removed: { kind: "rgb", r: 61, g: 1, b: 1 },
	removedHighlight: { kind: "rgb", r: 92, g: 1, b: 0 },
	added: { kind: "rgb", r: 2, g: 40, b: 0 },
	addedHighlight: { kind: "rgb", r: 4, g: 71, b: 0 },
};

/** 浅色主题：浅底配语法高亮，按 Pi 内置 light 主题校准，行级底色与 +/- 标记对比度 ≥ 4.5，256 色下保留淡绿底。 */
const LIGHT_DIFF_PALETTE: DiffPalette = {
	removed: { kind: "rgb", r: 255, g: 235, b: 235 },
	removedHighlight: { kind: "rgb", r: 255, g: 222, b: 217 },
	added: { kind: "rgb", r: 234, g: 249, b: 234 },
	addedHighlight: { kind: "rgb", r: 216, g: 240, b: 224 },
};
/** 变化片段超过行内容的该比例时放弃词级高亮，避免整行发亮。 */
const MAX_INLINE_CHANGE_RATIO = 0.7;
/** 参与词级比对的字符数上限，超过则退化为公共前后缀定位。 */
const MAX_INLINE_CHARS = 300;
/** 多行增删块做最优配对的规模上限（删除行数 × 新增行数）。 */
const MAX_PAIR_MATRIX = 100;

// ============================================================================
// 工具函数
// ============================================================================

function shortenPath(path: string): string {
	const normalized = path.replace(/\\/g, "/");
	const home = homedir().replace(/\\/g, "/").replace(/\/+$/, "");
	if (home && (normalized === home || normalized.startsWith(`${home}/`))) {
		return `~${normalized.slice(home.length)}`;
	}
	return path;
}

/** 把多行命令压成单行并截断，避免占满屏幕。 */
function oneLine(text: string, max = MAX_COMMAND_CHARS): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** 读取工具参数中的字符串；缺失或类型不符时返回空串。 */
function stringArg(args: unknown, key: string): string {
	const value = (args as Record<string, unknown> | undefined)?.[key];
	return typeof value === "string" ? value : "";
}

/** 读取工具参数中的数字；缺失或类型不符时返回 undefined。 */
function numberArg(args: unknown, key: string): number | undefined {
	const value = (args as Record<string, unknown> | undefined)?.[key];
	return typeof value === "number" ? value : undefined;
}

/** 去掉终端控制序列与回车，统计与展示都基于清洗后的文本。 */
function cleanToolOutput(text: string): string {
	return stripTerminalSequences(text).replace(/\r/g, "");
}

function firstText(result: { content: Array<{ type: string; text?: string }> }): string {
	const block = result.content.find((c) => c.type === "text");
	return cleanToolOutput(block?.text ?? "");
}

function countLines(text: string): number {
	return text.trim().split("\n").filter(Boolean).length;
}

/** 结果末尾的 `[...]` 提示行（达到上限、被截断等）不是数据行，统计时剔除。 */
const TRAILING_NOTICE = /\n\n\[[^\]\n]*\]\s*$/;

/** 统计结果数据行数，忽略工具附加的尾部提示。 */
function countEntries(text: string): number {
	return countLines(text.replace(TRAILING_NOTICE, ""));
}

/** read 的行数：含空行，只剔除尾部提示与末尾换行造成的空段。 */
function countReadLines(text: string): number {
	const body = text.replace(TRAILING_NOTICE, "");
	if (body === "") return 0;
	const lines = body.split("\n");
	while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	return lines.length;
}

/** 把连续空行压成一个，避免展开区域出现大片留白。 */
function collapseBlankLines(lines: string[]): string[] {
	const result: string[] = [];
	for (const line of lines) {
		const blank = line.trim() === "";
		if (blank && result.length > 0 && result[result.length - 1].trim() === "") continue;
		result.push(line);
	}
	while (result.length > 0 && result[0].trim() === "") result.shift();
	while (result.length > 0 && result[result.length - 1].trim() === "") result.pop();
	return result;
}

/** 统计 diff 的增删行数：Pi 的 diff 以 `+` / `-` 作为行首标记。 */
function diffStats(diff: string): { added: number; removed: number } {
	let added = 0;
	let removed = 0;
	for (const line of diff.split("\n")) {
		if (line.startsWith("+")) added++;
		else if (line.startsWith("-")) removed++;
	}
	return { added, removed };
}

/** 英文单复数：`1 line` / `3 lines`。 */
function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
	return `${count} ${count === 1 ? singular : pluralForm}`;
}

/** 去掉结尾的空行，避免预览出现无意义的空白行。 */
function trimTrailingEmpty(lines: string[]): string[] {
	let end = lines.length;
	while (end > 0 && lines[end - 1] === "") end--;
	return lines.slice(0, end);
}

/** diff 正文的一行：行号栏在左侧不铺底，增删底色从标记起铺满行尾。 */
interface DiffLine {
	kind: "add" | "remove" | "context" | "separator";
	/** 行号栏（含末尾分隔空格），如 ` 8 `；无行号时为空。 */
	gutter: string;
	/** 增删标记与正文间隔（`+ ` / `- ` / `  `）；add / remove 归入行级底色。 */
	marker: string;
	content: string;
	/** 语法高亮后的正文，含前景与文字修饰 SGR，去控制序列后与 content 一致。 */
	highlighted?: string;
	/** 基于 content 的变化区间，仅配对修改行有值。 */
	changed?: Array<[number, number]>;
}

/** 解析 Pi 的 diff 行（`+ 8 code` / `  7 code` / `    ...`），把行号移到左侧独立成栏。 */
function parseDiffLine(line: string): DiffLine {
	const numbered = /^([+-])(\s*\d+) (.*)$/.exec(line);
	if (numbered) {
		return {
			kind: numbered[1] === "+" ? "add" : "remove",
			gutter: `${numbered[2]} `,
			marker: `${numbered[1]} `,
			content: numbered[3],
		};
	}
	const unnumbered = /^([+-]) (.*)$/.exec(line);
	if (unnumbered) {
		return {
			kind: unnumbered[1] === "+" ? "add" : "remove",
			gutter: "",
			marker: `${unnumbered[1]} `,
			content: unnumbered[2],
		};
	}
	// 上下文行带行号（` 12 code`）：行号留暗灰，正文用常规文字色。
	const context = /^ (\s*\d+) (.*)$/.exec(line);
	if (context) {
		return {
			kind: "context",
			gutter: `${context[1]} `,
			marker: "  ",
			content: context[2],
		};
	}
	// 省略分隔行（`    ...`）：按同等栏宽对齐到代码列，整体用暗灰。
	const separator = /^ (\s+) (\.\.\.)$/.exec(line);
	if (separator) {
		return {
			kind: "separator",
			gutter: `${separator[1]} `,
			marker: "  ",
			content: separator[2],
		};
	}
	return { kind: "separator", gutter: "", marker: "", content: line };
}

interface Token {
	text: string;
	start: number;
	end: number;
}

/** 逐字符切分（按码点），字符级比对对齐最精确；中文与标点同为单元。 */
function tokenize(text: string): Token[] {
	const tokens: Token[] = [];
	let start = 0;
	for (const char of text) {
		tokens.push({ text: char, start, end: start + char.length });
		start += char.length;
	}
	return tokens;
}

/** 合并相邻的未匹配 token，得到字符偏移区间。 */
function mergedRanges(tokens: Token[], matched: boolean[]): Array<[number, number]> {
	const ranges: Array<[number, number]> = [];
	let start: number | undefined;
	for (let i = 0; i < tokens.length; i++) {
		if (!matched[i]) {
			start ??= tokens[i].start;
			continue;
		}
		if (start !== undefined) {
			ranges.push([start, tokens[i].start]);
			start = undefined;
		}
	}
	if (start !== undefined) ranges.push([start, tokens[tokens.length - 1].end]);
	return ranges;
}

/** 两段 token 序列的最长公共子序列，返回各自被匹配到的下标。 */
function lcsMatches(
	oldTokens: Token[],
	newTokens: Token[],
): { oldMatched: boolean[]; newMatched: boolean[] } {
	const rows = oldTokens.length;
	const cols = newTokens.length;
	const dp: number[][] = Array.from({ length: rows + 1 }, () => new Array<number>(cols + 1).fill(0));
	for (let i = rows - 1; i >= 0; i--) {
		for (let j = cols - 1; j >= 0; j--) {
			dp[i][j] =
				oldTokens[i].text === newTokens[j].text
					? dp[i + 1][j + 1] + 1
					: Math.max(dp[i + 1][j], dp[i][j + 1]);
		}
	}
	const oldMatched = new Array<boolean>(rows).fill(false);
	const newMatched = new Array<boolean>(cols).fill(false);
	let i = 0;
	let j = 0;
	while (i < rows && j < cols) {
		if (oldTokens[i].text === newTokens[j].text) {
			oldMatched[i++] = true;
			newMatched[j++] = true;
		} else if (dp[i + 1][j] >= dp[i][j + 1]) {
			i++;
		} else {
			j++;
		}
	}
	return { oldMatched, newMatched };
}

/** 用公共前缀/后缀定位变化中段，用于 token 过多时的降级。 */
function edgeRanges(oldText: string, newText: string): { removed: Array<[number, number]>; added: Array<[number, number]> } {
	let prefix = 0;
	while (prefix < oldText.length && prefix < newText.length && oldText[prefix] === newText[prefix]) {
		prefix++;
	}
	let suffix = 0;
	while (
		suffix < oldText.length - prefix &&
		suffix < newText.length - prefix &&
		oldText[oldText.length - 1 - suffix] === newText[newText.length - 1 - suffix]
	) {
		suffix++;
	}
	const removed: [number, number] = [prefix, oldText.length - suffix];
	const added: [number, number] = [prefix, newText.length - suffix];
	return { removed: [removed], added: [added] };
}

interface PairCandidate {
	removed: Array<[number, number]>;
	added: Array<[number, number]>;
	/** 相似度（未变比例），用于多行块择优配对。 */
	score: number;
}

/** 定位两行真正变化的字符区间，变化过大时返回 undefined。 */
function changedRanges(oldText: string, newText: string): PairCandidate | undefined {
	const longest = Math.max(oldText.length, newText.length);
	if (longest === 0) return undefined;
	if (Math.abs(oldText.length - newText.length) > longest * MAX_INLINE_CHANGE_RATIO) return undefined;
	let ranges: { removed: Array<[number, number]>; added: Array<[number, number]> };
	// 超过 MAX_INLINE_CHARS * 2 个 UTF-16 码元时码点数必然超限，直接走首尾比对，跳过 tokenize。
	if (oldText.length > MAX_INLINE_CHARS * 2 || newText.length > MAX_INLINE_CHARS * 2) {
		ranges = edgeRanges(oldText, newText);
	} else {
		const oldTokens = tokenize(oldText);
		const newTokens = tokenize(newText);
		if (oldTokens.length > MAX_INLINE_CHARS || newTokens.length > MAX_INLINE_CHARS) {
			ranges = edgeRanges(oldText, newText);
		} else {
			const { oldMatched, newMatched } = lcsMatches(oldTokens, newTokens);
			ranges = { removed: mergedRanges(oldTokens, oldMatched), added: mergedRanges(newTokens, newMatched) };
		}
	}
	const changedLength = Math.max(
		ranges.removed.reduce((sum, [start, end]) => sum + (end - start), 0),
		ranges.added.reduce((sum, [start, end]) => sum + (end - start), 0),
	);
	if (changedLength === 0 || changedLength > longest * MAX_INLINE_CHANGE_RATIO) return undefined;
	return { ...ranges, score: 1 - changedLength / longest };
}

/** 对一个连续增删块做保序最优配对，为每对相似行补上词级变化区间。 */
function pairHunk(removed: DiffLine[], added: DiffLine[]): DiffLine[] {
	const rows = removed.length;
	const cols = added.length;
	if (rows === 0 || cols === 0) return [...removed, ...added];
	const remOut = removed.map((line) => ({ ...line }));
	const addOut = added.map((line) => ({ ...line }));
	if (rows * cols > MAX_PAIR_MATRIX) {
		if (rows === cols) {
			for (let i = 0; i < rows; i++) {
				const cand = changedRanges(removed[i].content, added[i].content);
				if (cand) {
					remOut[i].changed = cand.removed;
					addOut[i].changed = cand.added;
				}
			}
		}
		return [...remOut, ...addOut];
	}
	const candidates: Array<Array<PairCandidate | undefined>> = Array.from({ length: rows }, (_, i) =>
		Array.from({ length: cols }, (_, j) => changedRanges(removed[i].content, added[j].content)),
	);
	const dp: number[][] = Array.from({ length: rows + 1 }, () => new Array<number>(cols + 1).fill(0));
	const take: boolean[][] = Array.from({ length: rows }, () => new Array<boolean>(cols).fill(false));
	for (let i = rows - 1; i >= 0; i--) {
		for (let j = cols - 1; j >= 0; j--) {
			let best = Math.max(dp[i + 1][j], dp[i][j + 1]);
			const cand = candidates[i][j];
			if (cand && cand.score + dp[i + 1][j + 1] > best) {
				best = cand.score + dp[i + 1][j + 1];
				take[i][j] = true;
			}
			dp[i][j] = best;
		}
	}
	let i = 0;
	let j = 0;
	while (i < rows && j < cols) {
		if (take[i][j]) {
			const cand = candidates[i][j]!;
			remOut[i].changed = cand.removed;
			addOut[j].changed = cand.added;
			i++;
			j++;
		} else if (dp[i + 1][j] >= dp[i][j + 1]) {
			i++;
		} else {
			j++;
		}
	}
	return [...remOut, ...addOut];
}

/** 调用 Pi 内置语法高亮；未知或未加载语言、未初始化主题，或输出与原文不一致时返回 undefined。 */
function highlightLines(lines: string[], lang: string | undefined): string[] | undefined {
	if (!lang || lines.length === 0) return undefined;
	try {
		// `highlightCode` 对不支持或未加载的语言会回退为 `theme.fg("mdCodeBlock", line)`，空串同样带转义序列。
		if (highlightCode("", lang)[0] !== "") return undefined;
		const highlighted = highlightCode(lines.join("\n"), lang);
		if (highlighted.length !== lines.length) return undefined;
		for (let i = 0; i < lines.length; i++) {
			if (stripTerminalSequences(highlighted[i]) !== lines[i]) return undefined;
		}
		return highlighted;
	} catch {
		return undefined;
	}
}

/** 按 `...` 分段高亮，每段把旧版（context + remove）与新版（context + add）分开送入高亮器，避免跨块与增删行互相干扰词法状态。 */
function applySyntaxHighlight(lines: DiffLine[], lang: string | undefined): DiffLine[] {
	if (!lang || lines.length === 0) return lines;
	let result: DiffLine[] | undefined;
	let start = 0;
	while (start < lines.length) {
		if (lines[start].kind === "separator") {
			start++;
			continue;
		}
		let end = start;
		const oldIdx: number[] = [];
		const newIdx: number[] = [];
		while (end < lines.length && lines[end].kind !== "separator") {
			const kind = lines[end].kind;
			if (kind === "remove" || kind === "context") oldIdx.push(end);
			if (kind === "add" || kind === "context") newIdx.push(end);
			end++;
		}
		const oldHl = oldIdx.some((i) => lines[i].kind === "remove")
			? highlightLines(oldIdx.map((i) => lines[i].content), lang)
			: undefined;
		const newHl = highlightLines(newIdx.map((i) => lines[i].content), lang);
		if (oldHl || newHl) {
			result ??= lines.map((line) => ({ ...line }));
			if (oldHl) {
				for (let k = 0; k < oldIdx.length; k++) {
					const idx = oldIdx[k];
					if (result[idx].kind === "remove") result[idx].highlighted = oldHl[k];
				}
			}
			if (newHl) {
				for (let k = 0; k < newIdx.length; k++) {
					result[newIdx[k]].highlighted = newHl[k];
				}
			}
		}
		start = end;
	}
	return result ?? lines;
}

/**
 * 按纯文本 UTF-16 偏移切片带前景 SGR 的单行：补上起点前的活跃样式并在片尾单独收口，
 * 不用整行复位以免冲掉 diff 底色。顺序调用复用游标，长行折成多段时整体只扫一遍。
 */
function createStyledSlicer(styled: string): (start: number, end: number) => string {
	let fg = "";
	let bold = false;
	let dim = false;
	let italic = false;
	let underline = false;
	let plainIndex = 0;
	let i = 0;

	const resetState = () => {
		fg = "";
		bold = false;
		dim = false;
		italic = false;
		underline = false;
	};
	const openState = () =>
		fg +
		(bold ? "\x1b[1m" : "") +
		(dim ? "\x1b[2m" : "") +
		(italic ? "\x1b[3m" : "") +
		(underline ? "\x1b[4m" : "");
	const closeState = () =>
		(fg ? "\x1b[39m" : "") +
		(bold || dim ? "\x1b[22m" : "") +
		(italic ? "\x1b[23m" : "") +
		(underline ? "\x1b[24m" : "");

	const applySgr = (body: string, emit: boolean): string => {
		const params = body === "" ? ["0"] : body.split(";");
		let chunk = "";
		for (let p = 0; p < params.length; p++) {
			const code = params[p] || "0";
			if (code === "0") {
				if (emit) chunk += closeState();
				resetState();
			} else if (code === "39") {
				fg = "";
				if (emit) chunk += "\x1b[39m";
			} else if (code === "1") {
				bold = true;
				if (emit) chunk += "\x1b[1m";
			} else if (code === "2") {
				dim = true;
				if (emit) chunk += "\x1b[2m";
			} else if (code === "22") {
				bold = false;
				dim = false;
				if (emit) chunk += "\x1b[22m";
			} else if (code === "3") {
				italic = true;
				if (emit) chunk += "\x1b[3m";
			} else if (code === "23") {
				italic = false;
				if (emit) chunk += "\x1b[23m";
			} else if (code === "4") {
				underline = true;
				if (emit) chunk += "\x1b[4m";
			} else if (code === "24") {
				underline = false;
				if (emit) chunk += "\x1b[24m";
			} else if (code === "38") {
				const mode = params[p + 1];
				const span = mode === "5" ? 3 : mode === "2" ? 5 : 1;
				const seq = `\x1b[${params.slice(p, p + span).join(";")}m`;
				fg = seq;
				if (emit) chunk += seq;
				p += span - 1;
			} else if (/^(3[0-7]|9[0-7])$/.test(code)) {
				const seq = `\x1b[${code}m`;
				fg = seq;
				if (emit) chunk += seq;
			}
		}
		return chunk;
	};

	return (start: number, end: number): string => {
		if (start >= end) return "";
		if (start < plainIndex) {
			resetState();
			plainIndex = 0;
			i = 0;
		}
		let out = "";
		let started = false;
		while (i < styled.length) {
			if (plainIndex >= end) break;
			if (styled[i] === "\x1b" && styled[i + 1] === "[") {
				const m = styled.indexOf("m", i + 2);
				if (m !== -1) {
					const body = styled.slice(i + 2, m);
					if (/^[0-9;]*$/.test(body)) {
						out += applySgr(body, started);
						i = m + 1;
						continue;
					}
				}
			}
			if (plainIndex >= start) {
				if (!started) {
					out += openState();
					started = true;
				}
				out += styled[i];
			}
			plainIndex++;
			i++;
		}
		if (started) out += closeState();
		return out;
	};
}

/** 解析 diff 文本，为连续增删块配对词级变化区间，并按语言补充语法高亮。 */
function buildDiffLines(lines: string[], lang?: string): DiffLine[] {
	// 与 Pi 内置 diff 一致，tab 按 3 个空格展开，避免终端按 8 列渲染导致错位。
	const parsed = lines.map((line) => parseDiffLine(line.replace(/\t/g, "   ")));
	const result: DiffLine[] = [];
	let index = 0;
	while (index < parsed.length) {
		if (parsed[index].kind !== "remove") {
			result.push(parsed[index]);
			index++;
			continue;
		}
		const removed: DiffLine[] = [];
		while (index < parsed.length && parsed[index].kind === "remove") removed.push(parsed[index++]);
		const added: DiffLine[] = [];
		while (index < parsed.length && parsed[index].kind === "add") added.push(parsed[index++]);
		result.push(...pairHunk(removed, added));
	}
	return applySyntaxHighlight(result, lang);
}

/**
 * 按显示宽度切分内容，返回字符区间；宽字符不跨段。
 *
 * 优先在空白与中日韩字符处断行（代码与英文句子不被劈开）；一段里没有可断点时硬切。
 * 首段行首的缩进不当作断点，避免续行被顶到行首。
 * `maxSegments` 用尽即停，`truncated` 表示后面还有未切出的内容。
 */
function wrapSegments(
	content: string,
	width: number,
	maxSegments = Number.POSITIVE_INFINITY,
): { segments: Array<[number, number]>; truncated: boolean } {
	const segments: Array<[number, number]> = [];
	let start = 0;
	while (start < content.length) {
		if (segments.length >= maxSegments) return { segments, truncated: true };
		let used = 0;
		let cursor = start;
		let breakAt = -1;
		let sawText = false;
		for (const char of content.slice(start)) {
			const charWidth = visibleWidth(char);
			if (used + charWidth > width) break;
			used += charWidth;
			cursor += char.length;
			// 中日韩字符可在字符间断行；西文只在空白处断，避免劈开单词。
			if (/\s/.test(char) || charWidth >= 2) {
				if (sawText) breakAt = cursor;
			} else {
				sawText = true;
			}
		}
		if (cursor >= content.length) {
			segments.push([start, content.length]);
			break;
		}
		// 单个字符就超出宽度：独占一段，保证不丢字符也不死循环。
		if (cursor === start) cursor = start + (content.codePointAt(start)! > 0xffff ? 2 : 1);
		const end = breakAt > start ? breakAt : cursor;
		segments.push([start, end]);
		start = end;
	}
	return { segments: segments.length > 0 ? segments : [[0, 0]], truncated: false };
}

/** 把整行的词级变化区间裁到当前片段，并换算成片段内偏移。 */
function clipRanges(
	ranges: Array<[number, number]> | undefined,
	start: number,
	end: number,
): Array<[number, number]> {
	if (!ranges) return [];
	const clipped: Array<[number, number]> = [];
	for (const [from, to] of ranges) {
		const low = Math.max(from, start);
		const high = Math.min(to, end);
		if (high > low) clipped.push([low - start, high - start]);
	}
	return clipped;
}

/** 按显示宽度截断纯文本，并剥掉 `truncateToWidth` 尾部附加的 reset 序列。 */
function truncatePlain(text: string, width: number): string {
	return stripTerminalSequences(truncateToWidth(text, width, ""));
}

/** diff 正文：行号栏在左不铺底，增删底色从标记起铺满行尾，变化片段再叠一层更亮的底色。 */
class DiffLines implements Component {
	/** 同宽度重复渲染时直接复用，避免每帧重跑颜色与换行。 */
	private cache?: { width: number; lines: string[] };

	constructor(
		private readonly lines: DiffLine[],
		private readonly theme: RenderTheme,
		/** 单行折行上限；undefined 表示不限（展开态）。 */
		private readonly maxWrapRows?: number,
	) {}

	render(width: number): readonly string[] {
		if (this.cache?.width === width) return this.cache.lines;
		const lines: string[] = [];
		for (const line of this.lines) lines.push(...this.renderLine(line, width));
		this.cache = { width, lines };
		return lines;
	}

	invalidate(): void {
		this.cache = undefined;
	}

	/** 超宽行按显示宽度折成多段：行号与标记只在首段，续行留空对齐且底色不越入行号栏。 */
	private renderLine(line: DiffLine, width: number): string[] {
		// 一列行号栏加一个宽字符都放不下时，退回收起前的一行截断，保证不越过 width。
		if (width <= 0) return [""];
		if (width < WRAP_MIN_CONTENT_WIDTH) return [truncateToWidth(line.gutter + line.marker + line.content, width, "")];
		const prefixBudget = width - WRAP_MIN_CONTENT_WIDTH;
		const gutterWidth = Math.min(visibleWidth(line.gutter), prefixBudget);
		const headGutter = truncatePlain(line.gutter, gutterWidth);
		const markerWidth = Math.min(visibleWidth(line.marker), prefixBudget - gutterWidth);
		const headMarker = truncatePlain(line.marker, markerWidth);
		const contGutter = " ".repeat(gutterWidth);
		const contMarker = " ".repeat(markerWidth);
		const contentWidth = width - gutterWidth - markerWidth;
		const { segments, truncated } = wrapSegments(line.content, contentWidth, this.maxWrapRows ?? Number.POSITIVE_INFINITY);
		const slice = line.highlighted ? createStyledSlicer(line.highlighted) : undefined;
		return segments.map(([start, end], index) =>
			this.renderSegment(
				line,
				width,
				index === 0 ? headGutter : contGutter,
				index === 0 ? headMarker : contMarker,
				start,
				end,
				slice,
				truncated && index === segments.length - 1,
			),
		);
	}

	/** 一段 diff：行号无底色，增删行从标记起铺满行尾，正文保留语法高亮并叠加词级高亮底色。 */
	private renderSegment(
		line: DiffLine,
		width: number,
		gutter: string,
		marker: string,
		start: number,
		end: number,
		slice: ((start: number, end: number) => string) | undefined,
		/** 折行被上限截断的末段：留一列收口省略号。 */
		ellipsis = false,
	): string {
		const theme = this.theme;
		const raw = line.content.slice(start, end);
		const avail = Math.max(0, width - visibleWidth(gutter) - visibleWidth(marker));
		const bodyText = ellipsis ? truncatePlain(raw, Math.max(0, avail - 1)) : raw;
		const plainLen = bodyText.length;
		const text = ellipsis ? `${bodyText}…` : bodyText;
		const padding = " ".repeat(Math.max(0, avail - visibleWidth(text)));
		if (line.kind === "separator") {
			return theme.fg("toolDiffContext", gutter + marker + text + padding);
		}
		const gutterPart = gutter ? theme.fg("toolDiffContext", gutter) : "";
		if (line.kind === "context") {
			const body = slice
				? slice(start, start + plainLen) + (ellipsis ? theme.fg("text", "…") : "")
				: theme.fg("text", text);
			return gutterPart + marker + body + padding;
		}
		const markerFg = line.kind === "add" ? "toolDiffAdded" : "toolDiffRemoved";
		const palette = theme.appearance === "light" ? LIGHT_DIFF_PALETTE : DARK_DIFF_PALETTE;
		const bg = line.kind === "add" ? palette.added : palette.removed;
		const highlightBg = line.kind === "add" ? palette.addedHighlight : palette.removedHighlight;
		const renderSpan = (from: number, to: number, spanBg: Color): string => {
			if (from >= to) return "";
			if (slice) {
				return theme.style(slice(start + from, start + to), { bg: spanBg });
			}
			return theme.style(bodyText.slice(from, to), { fg: "text", bg: spanBg });
		};
		const parts: string[] = [];
		if (gutterPart) parts.push(gutterPart);
		if (marker) parts.push(theme.style(marker, { fg: markerFg, bg }));
		const changed = clipRanges(line.changed, start, end);
		let cursor = 0;
		for (const [from, to] of changed) {
			if (from >= plainLen) break;
			const clampedTo = Math.min(to, plainLen);
			if (from > cursor) parts.push(renderSpan(cursor, from, bg));
			parts.push(renderSpan(from, clampedTo, highlightBg));
			cursor = clampedTo;
		}
		if (cursor < plainLen) parts.push(renderSpan(cursor, plainLen, bg));
		const tail = (ellipsis ? "…" : "") + padding;
		if (tail) parts.push(theme.style(tail, { fg: "text", bg }));
		return parts.join("");
	}
}

/** 无分隔符工具名的惯例拼写：缩写与复合词单独映射。 */
const TOOL_DISPLAY_NAMES = new Map<string, string>([
	["ls", "LS"],
	["codemode", "CodeMode"],
]);

/** 工具注册名转为大驼峰展示名：`weird-tool` → `WeirdTool`、`source_check` → `SourceCheck`、`readFile` → `ReadFile`。 */
export function formatToolName(name: string): string {
	const special = TOOL_DISPLAY_NAMES.get(name.toLowerCase());
	if (special) return special;
	const parts = name.split(/[-_.:/\s]+/).filter(Boolean);
	if (parts.length === 0) return name;
	return parts.map((part) => part.replace(/^./u, (ch) => ch.toUpperCase())).join("");
}

/** 标题行：大驼峰工具名 + 参数。 */
function toolHeader(theme: RenderTheme, name: string, detail: string, suffix = ""): string {
	const head = theme.fg("toolTitle", theme.bold(formatToolName(name)));
	const body = detail ? ` ${theme.fg("accent", detail)}` : "";
	return `${head}${body}${suffix}`;
}

/** 收起态的那一行：`标题 · 量化`，没有量化时只留标题。 */
function summaryLine(theme: RenderTheme, header: string, extra: string, pad: number): Text {
	const tail = extra ? theme.fg("dim", ` · ${extra}`) : "";
	return new Text(`${header}${tail}`, pad, 0);
}

/** 块尾统计行：`+2 −1` / `12 lines`，用 dim 与正文区分。 */
function statLine(theme: RenderTheme, text: string): Text {
	return new Text(theme.fg("dim", text), 0, 0);
}

/** 截断提示行，展开快捷键跟随 Pi 的 keybinding 配置。 */
function moreLinesLine(theme: RenderTheme, remaining: number, context: RenderContext): Text {
	const hint = context.keyHint("app.tools.expand", "to expand");
	return new Text(theme.fg("muted", `... (${remaining} more lines, ${hint})`), 0, 0);
}

/**
 * 调用行是否显示：运行中、出错、展开时显示，成功收起后由结果行代替标题。
 *
 * 「参数已齐、还没开始执行」是实时流程的过渡帧（`message_end` 调用 `setArgsComplete`，
 * `tool_execution_start` 才 `markExecutionStarted`），此时调用行必须在。Pi 的历史回放路径
 * 两个标记都不设，`executionStarted` 与 `argsComplete` 同为 `false`；回放行已有结果，
 * 标题由结果行给出，不能再显示调用行。
 */
function callVisible(context: RenderContext): boolean {
	if (context.isPartial) return true;
	if (!context.executionStarted && context.argsComplete) return true;
	return context.isError || context.expanded === true;
}

/** 标题行文案：工具名 + 参数。`renderCall` 与收起态的摘要行共用。 */
function headerOf(name: string, args: unknown, theme: RenderTheme): string {
	switch (name) {
		case "bash":
			return toolHeader(theme, "bash", oneLine(stringArg(args, "command")) || "...");
		case "read": {
			const range = formatReadLineRange(numberArg(args, "offset"), numberArg(args, "limit"));
			return toolHeader(theme, "read", shortenPath(stringArg(args, "path")) || "...", range ? theme.fg("warning", range) : "");
		}
		case "grep":
			return toolHeader(theme, "grep", `/${oneLine(stringArg(args, "pattern"), 40)}/`);
		case "find":
			return toolHeader(theme, "find", oneLine(stringArg(args, "pattern"), 40));
		case "ls":
			return toolHeader(theme, "ls", shortenPath(stringArg(args, "path") || "."));
		case "write":
		case "edit":
			return toolHeader(theme, name, shortenPath(stringArg(args, "path")) || "...");
		default:
			return toolHeader(theme, name, argsSummary(args));
	}
}

/** 文本类工具的调用行：成功收起后让位给结果行。 */
function callLine(name: string, args: unknown, theme: RenderTheme, context: RenderContext): Text {
	if (!callVisible(context)) return new Text("", context.outputPad, 0);
	return new Text(headerOf(name, args, theme), context.outputPad, 0);
}

/**
 * 展开态内容：命令与输出包在同一块背景区域内，无图标。
 */
function blockBox(theme: RenderTheme, pad: number): Box {
	return new Box(pad, 0, (text) => theme.bg("toolPendingBg", text));
}

function expandedBlock(
	body: string,
	theme: RenderTheme,
	isError: boolean,
	pad: number,
): Box {
	const box = blockBox(theme, pad);
	const lines = collapseBlankLines(body.split("\n"));
	if (lines.length > 0) {
		const style = isError
			? (line: string) => theme.fg("error", line)
			: (line: string) => theme.fg("toolOutput", line);
		box.addChild(new Text(lines.map(style).join("\n"), 0, 0));
	}
	return box;
}

/**
 * 文本类工具（bash / read / grep / find / ls）的结果渲染。
 *
 * 收起且成功：一行 `调用行 · 量化`，标题在这一行里补回（`renderCall` 已让位）。
 * 运行中：不占行——“还在跑”由调用行与 `run-clock` 的计时行表达。
 * 展开或出错：正文进背景块，调用行留在块外。
 */
function renderToolResult(
	result: { content: Array<{ type: string; text?: string }> },
	options: ToolRenderResultOptions,
	theme: RenderTheme,
	context: RenderContext,
	header: string,
	describe: (output: string) => string,
): Text | Box {
	const output = firstText(result);
	if (context.isError) return expandedBlock(output, theme, true, context.outputPad);
	if (options.expanded) return expandedBlock(output, theme, false, context.outputPad);
	if (options.isPartial) return new Text("", context.outputPad, 0);
	return summaryLine(theme, header, describe(output), context.outputPad);
}

/**
 * edit 结果渲染：diff 正文 + 块尾增删统计。
 * diff 已在 Pi 的工具结果中算好，这里只负责配色与换行。
 */
function renderEditResult(
	result: { content: Array<{ type: string; text?: string }>; details?: { diff?: string } },
	options: ToolRenderResultOptions,
	theme: RenderTheme,
	context: RenderContext,
): Text | Box {
	if (options.isPartial) return new Text("", context.outputPad, 0);
	if (context.isError) return expandedBlock(firstText(result), theme, true, context.outputPad);

	const diff = result.details?.diff ?? "";
	const box = blockBox(theme, context.outputPad);
	if (diff.trim() === "") {
		box.addChild(statLine(theme, "no changes"));
		return box;
	}

	const stats = diffStats(diff);
	const lines = trimTrailingEmpty(diff.split("\n"));
	const limit = options.expanded ? lines.length : EDIT_DIFF_MAX_LINES;
	const shown = lines.slice(0, limit);
	const lang = getLanguageFromPath(stringArg(context.args, "path"));
	box.addChild(new DiffLines(buildDiffLines(shown, lang), theme, options.expanded ? undefined : WRAP_MAX_ROWS));
	if (shown.length < lines.length) {
		box.addChild(moreLinesLine(theme, lines.length - shown.length, context));
	}
	box.addChild(statLine(theme, `+${stats.added} −${stats.removed}`));
	return box;
}

/**
 * write 结果渲染：写入内容预览 + 块尾行数。
 * write 无 diff 详情，行数与预览均从 args.content 推导。
 */
function renderWriteResult(
	result: { content: Array<{ type: string; text?: string }> },
	options: ToolRenderResultOptions,
	theme: RenderTheme,
	context: RenderContext,
): Text | Box {
	if (options.isPartial) return new Text("", context.outputPad, 0);
	if (context.isError) return expandedBlock(firstText(result), theme, true, context.outputPad);

	const lines = trimTrailingEmpty(stringArg(context.args, "content").split("\n"));
	const box = blockBox(theme, context.outputPad);
	const limit = options.expanded ? lines.length : WRITE_PREVIEW_MAX_LINES;
	const lang = getLanguageFromPath(stringArg(context.args, "path"));
	const shown = applySyntaxHighlight(
		lines.slice(0, limit).map((text): DiffLine => ({ kind: "add", gutter: "", marker: "+ ", content: text })),
		lang,
	);
	if (shown.length > 0) {
		box.addChild(new DiffLines(shown, theme, options.expanded ? undefined : WRAP_MAX_ROWS));
	}
	if (shown.length < lines.length) {
		box.addChild(moreLinesLine(theme, lines.length - shown.length, context));
	}
	box.addChild(statLine(theme, plural(lines.length, "line")));
	return box;
}

// ============================================================================
// codemode 紧凑渲染
// ============================================================================

type CodemodeNestedCall = CodemodeToolDetails["calls"][number];

interface CodemodeRenderState {
	startedAt?: number;
	endedAt?: number;
	interval?: ReturnType<typeof setInterval>;
	toolCallId?: string;
	/** 本轮 `updateDisplay` 中结果行已接管标题时为 true，调用行据此让位避免双标题。 */
	yieldToResult?: boolean;
	/** 展开态脚本语法高亮缓存：源码与主题未变时复用，避免每秒计时与进度更新重复高亮。 */
	scriptHighlight?: { code: string; themeKey: string; text: string };
}

/** 运行中的 codemode 定时器：正常结束后移除，组件卸载或会话结束时由事件统一清理。 */
const activeCodemodeTimers = new Set<CodemodeRenderState>();

function stopCodemodeTimer(state: CodemodeRenderState): void {
	if (state.interval !== undefined) {
		clearInterval(state.interval);
		state.interval = undefined;
	}
	activeCodemodeTimers.delete(state);
}

function stopCodemodeTimersFor(toolCallId: unknown): void {
	if (typeof toolCallId !== "string") return;
	for (const state of activeCodemodeTimers) {
		if (state.toolCallId === toolCallId) stopCodemodeTimer(state);
	}
}

function clearCodemodeTimers(): void {
	for (const state of activeCodemodeTimers) stopCodemodeTimer(state);
}

/** Pi 的 codemode 结果首块固定带该头部，展示前剥离，历史回放也从中取回耗时。 */
const CODEMODE_SCRIPT_HEADER = /^Script (?:completed|failed)\nWall time (\d+(?:\.\d+)?) seconds\nOutput:\n$/;

/** 单行截断组件：运行中的 `└` 子行始终占 1 行，窄终端下截断而不折行。 */
class SingleLine implements Component {
	constructor(
		private readonly content: string,
		private readonly pad: number,
	) {}

	render(width: number): readonly string[] {
		return [truncateToWidth(" ".repeat(this.pad) + this.content, width, "…")];
	}

	invalidate(): void {}
}

/** codemode 调用行：结果尚未到达时显示 `CodeMode`，结果行接管后在同一帧让位。 */
class CodemodeCallLine implements Component {
	private readonly inner: Text;

	constructor(
		private readonly state: CodemodeRenderState,
		text: string,
		pad: number,
	) {
		this.inner = new Text(text, pad, 0);
	}

	render(width: number): readonly string[] {
		if (this.state.yieldToResult) return [];
		return this.inner.render(width);
	}

	invalidate(): void {
		this.inner.invalidate();
	}
}

function formatDuration(ms: number): string {
	const seconds = ms / 1000;
	if (seconds < 60) return `${seconds.toFixed(1)}s`;
	const total = Math.floor(seconds);
	const minutes = Math.floor(total / 60);
	const remainder = total % 60;
	if (minutes < 60) return `${minutes}m ${remainder}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${remainder}s`;
}

function formatCallDuration(ms: number): string {
	return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function formatCost(cost: number): string {
	return `$${cost >= 0.01 ? cost.toFixed(2) : cost.toPrecision(2)}`;
}

/** 按首次出现顺序合并嵌套调用，重复项记为 `name × N`（如 `find, read × 4`）。 */
function summarizeCodemodeCalls(calls: readonly CodemodeNestedCall[]): string {
	const counts = new Map<string, number>();
	for (const call of calls) counts.set(call.name, (counts.get(call.name) ?? 0) + 1);
	return [...counts].map(([name, count]) => (count > 1 ? `${name} × ${count}` : name)).join(", ");
}

/** 剥离 Pi 的 `Script completed / Wall time` 头部并清洗正文，同时返回头部记录的耗时（毫秒）。 */
function extractCodemodeOutput(result: { content: Array<{ type: string; text?: string }> }): {
	output: string;
	wallTimeMs?: number;
} {
	const content = Array.isArray(result.content) ? result.content : [];
	const [first, ...rest] = content;
	const match = first?.type === "text" && typeof first.text === "string" ? CODEMODE_SCRIPT_HEADER.exec(first.text) : null;
	const blocks = match ? rest : content;
	const output = blocks
		.filter((part) => part.type === "text" && typeof part.text === "string")
		.map((part) => cleanToolOutput(part.text!))
		.join("\n")
		.trim();
	const seconds = match ? Number(match[1]) : Number.NaN;
	return {
		output,
		wallTimeMs: Number.isFinite(seconds) ? Math.round(seconds * 1000) : undefined,
	};
}

/** 运行中每秒触发重绘，结束或出错时清掉定时器；最终耗时优先用 Pi 记录的 durationMs。 */
function codemodeTimerMs(
	context: RenderContext,
	isPartial: boolean,
	wallTimeMs: number | undefined,
): number | undefined {
	const state = context.state as CodemodeRenderState;
	if (isPartial && !context.isError) {
		if (state.startedAt !== undefined && !state.interval) {
			state.toolCallId = context.toolCallId;
			state.interval = setInterval(() => context.invalidate(), 1000);
			state.interval.unref?.();
			activeCodemodeTimers.add(state);
		}
		return state.startedAt !== undefined ? Math.max(0, Date.now() - state.startedAt) : undefined;
	}
	if (state.startedAt !== undefined) state.endedAt ??= Date.now();
	stopCodemodeTimer(state);
	if (typeof context.durationMs === "number" && Number.isFinite(context.durationMs)) return context.durationMs;
	if (wallTimeMs !== undefined && Number.isFinite(wallTimeMs)) return wallTimeMs;
	return state.startedAt !== undefined ? Math.max(0, (state.endedAt ?? Date.now()) - state.startedAt) : undefined;
}

function codemodeStatusIcon(status: CodemodeNestedCall["status"], theme: RenderTheme): string {
	switch (status) {
		case "running":
			return theme.fg("warning", "…");
		case "ok":
			return theme.fg("success", "✓");
		case "error":
			return theme.fg("error", "✗");
		case "cancelled":
			return theme.fg("muted", "⊘");
	}
}

function formatCodemodeCall(call: CodemodeNestedCall, theme: RenderTheme, showError: boolean): string {
	const parts = [`${codemodeStatusIcon(call.status, theme)} ${theme.fg("toolTitle", call.name)}`];
	if (call.args) parts.push(theme.fg("muted", call.args));
	if (typeof call.durationMs === "number" && Number.isFinite(call.durationMs)) {
		parts.push(theme.fg("dim", formatCallDuration(Math.max(0, call.durationMs))));
	}
	if (typeof call.cost === "number" && Number.isFinite(call.cost) && call.cost > 0) {
		parts.push(theme.fg("dim", formatCost(call.cost)));
	}
	let line = parts.join(" ");
	if (showError && call.error) {
		for (const errLine of cleanToolOutput(call.error).split("\n")) {
			line += `\n${theme.fg("error", `    ${errLine}`)}`;
		}
	}
	return line;
}

function codemodeHeaderText(
	theme: RenderTheme,
	calls: readonly CodemodeNestedCall[],
	options: { isPartial: boolean; isError: boolean; outputLines: number; durationMs?: number },
): string {
	if (options.isPartial) {
		const head = toolHeader(theme, "codemode", "");
		const parts: string[] = [];
		if (calls.length > 0) {
			const done = calls.filter((call) => call.status !== "running").length;
			parts.push(`${done}/${calls.length} ${calls.length === 1 ? "call" : "calls"}`);
		}
		if (options.durationMs !== undefined && Number.isFinite(options.durationMs)) {
			parts.push(formatDuration(Math.max(0, options.durationMs)));
		}
		return parts.length > 0 ? `${head}${theme.fg("dim", ` · ${parts.join(" · ")}`)}` : head;
	}

	const head = toolHeader(theme, "codemode", summarizeCodemodeCalls(calls));
	const segments: string[] = [];
	if (calls.length === 0 && !options.isError && options.outputLines > 0) {
		segments.push(theme.fg("dim", ` · ${plural(options.outputLines, "line")}`));
	}
	const failed = calls.filter((call) => call.status === "error").length;
	if (failed > 0) segments.push(theme.fg("error", ` · ${failed} failed`));
	const totalCost = calls.reduce(
		(sum, call) => sum + (typeof call.cost === "number" && Number.isFinite(call.cost) && call.cost > 0 ? call.cost : 0),
		0,
	);
	if (totalCost > 0) segments.push(theme.fg("dim", ` · ${formatCost(totalCost)}`));
	if (options.durationMs !== undefined && Number.isFinite(options.durationMs)) {
		segments.push(theme.fg("dim", ` · ${formatDuration(Math.max(0, options.durationMs))}`));
	}
	return `${head}${segments.join("")}`;
}

function highlightCodemodeScript(state: CodemodeRenderState, code: string, theme: RenderTheme): string {
	const themeKey = `${theme.name ?? ""}\0${theme.appearance}\0${theme.getFgAnsi?.("syntaxKeyword") ?? ""}`;
	if (state.scriptHighlight?.code === code && state.scriptHighlight.themeKey === themeKey) {
		return state.scriptHighlight.text;
	}
	const highlighted = highlightLines(code.split("\n"), "javascript");
	if (!highlighted) return code;
	const text = highlighted.join("\n");
	state.scriptHighlight = { code, themeKey, text };
	return text;
}

function appendSection(box: Box, component: Component): void {
	if (box.children.length > 0) box.addChild(new Spacer(1));
	box.addChild(component);
}

function renderCodemodeCall(args: unknown, theme: RenderTheme, context: RenderContext): Component {
	const state = context.state as CodemodeRenderState;
	state.yieldToResult = false;
	if (context.executionStarted && state.startedAt === undefined) {
		state.startedAt = Date.now();
		state.endedAt = undefined;
	}
	if (!callVisible(context)) return new Text("", context.outputPad, 0);
	const rawCode = (args as Record<string, unknown> | undefined)?.code;
	const invalid = rawCode !== undefined && rawCode !== null && typeof rawCode !== "string";
	const head = toolHeader(theme, "codemode", "");
	const line = invalid ? `${head} ${theme.fg("error", "[invalid arg]")}` : head;
	return new CodemodeCallLine(state, line, context.outputPad);
}

/**
 * codemode 结果渲染：
 * - 执行中（收起）：一行进度标题 + 一行 `└` 显示第一个正在跑的嵌套调用
 * - 成功后收起：一行摘要 `CodeMode <调用汇总> [· N failed] [· $费用] [· 耗时]`，无整块底色
 * - 失败（收起）：标题行 + 错误块（失败嵌套调用 + 错误输出）
 * - 展开：标题行在块外，块内铺开高亮脚本、全部嵌套调用与完整输出
 */
function renderCodemodeResult(
	result: { content: Array<{ type: string; text?: string }>; details?: CodemodeToolDetails },
	options: ToolRenderResultOptions,
	theme: RenderTheme,
	context: RenderContext,
): Component {
	const state = context.state as CodemodeRenderState;
	const calls = Array.isArray(result.details?.calls) ? result.details.calls : [];
	const { output, wallTimeMs } = extractCodemodeOutput(result);
	const durationMs = codemodeTimerMs(context, options.isPartial, wallTimeMs);
	const header = codemodeHeaderText(theme, calls, {
		isPartial: options.isPartial,
		isError: context.isError,
		outputLines: output ? countLines(output) : 0,
		durationMs,
	});
	const headerLine = new Text(header, context.outputPad, 0);

	const yieldAndReturn = (component: Component): Component => {
		state.yieldToResult = true;
		return component;
	};

	// 运行中且收起：标题 + 首条运行中的嵌套调用子行。
	if (options.isPartial && !options.expanded) {
		const running = calls.find((call) => call.status === "running");
		if (!running) return yieldAndReturn(headerLine);
		const sub =
			theme.fg("dim", "└ ") +
			theme.fg("warning", "… ") +
			theme.fg("toolTitle", oneLine(running.name, 80)) +
			(running.args ? theme.fg("dim", ` ${oneLine(running.args, 80)}`) : "");
		const container = new Container();
		container.addChild(headerLine);
		container.addChild(new SingleLine(sub, context.outputPad));
		return yieldAndReturn(container);
	}

	// 成功结束且收起：只留一行摘要。
	if (!options.expanded && !context.isError) return yieldAndReturn(headerLine);

	// 展开或出错：标题在块外，详情进 toolPendingBg 块。
	const container = new Container();
	container.addChild(headerLine);
	const box = blockBox(theme, context.outputPad);

	if (options.expanded) {
		const code = stringArg(context.args, "code").replace(/\r/g, "").replace(/\t/g, "   ").trimEnd();
		if (code) {
			appendSection(box, new Text(highlightCodemodeScript(state, code, theme), 0, 0));
		}
		if (calls.length > 0) {
			const lines = calls.map((call) => formatCodemodeCall(call, theme, true));
			const priced = calls.filter((call) => typeof call.cost === "number" && Number.isFinite(call.cost) && call.cost > 0);
			if (priced.length > 1) {
				const total = priced.reduce((sum, call) => sum + call.cost!, 0);
				lines.push(theme.fg("muted", `Model calls: ${formatCost(total)}`));
			}
			appendSection(box, new Text(lines.join("\n"), 0, 0));
		}
		if (!options.isPartial && output) {
			const lines = collapseBlankLines(output.replace(/\t/g, "   ").split("\n"));
			if (lines.length > 0) {
				const style = context.isError
					? (line: string) => theme.fg("error", line)
					: (line: string) => theme.fg("toolOutput", line);
				appendSection(box, new Text(lines.map(style).join("\n"), 0, 0));
			}
		}
		if (!options.isPartial && result.details?.fullOutputPath && !output.includes(result.details.fullOutputPath)) {
			appendSection(box, new Text(theme.fg("muted", `Full output: ${result.details.fullOutputPath}`), 0, 0));
		}
	} else {
		// 收起态出错：只显示失败的嵌套调用与错误正文。
		const failedCalls = calls.filter((call) => call.status === "error");
		if (failedCalls.length > 0) {
			appendSection(
				box,
				new Text(failedCalls.map((call) => formatCodemodeCall(call, theme, true)).join("\n"), 0, 0),
			);
		}
		if (output) {
			const lines = collapseBlankLines(output.replace(/\t/g, "   ").split("\n"));
			if (lines.length > 0) {
				appendSection(box, new Text(lines.map((line) => theme.fg("error", line)).join("\n"), 0, 0));
			}
		}
	}

	if (box.children.length > 0) container.addChild(box);
	return yieldAndReturn(container);
}

// ============================================================================
// 表外工具的通用折叠
// ============================================================================

/** 调用摘要：取第一个非空字符串参数，退化为 JSON 单行。 */
function argsSummary(args: unknown): string {
	if (args && typeof args === "object") {
		for (const value of Object.values(args as Record<string, unknown>)) {
			if (typeof value === "string" && value.trim() !== "") return oneLine(value, 40);
		}
		const json = JSON.stringify(args);
		if (json && json !== "{}") return oneLine(json, 40);
	}
	return "";
}

/**
 * 表外工具的兜底渲染：与内置工具同一套渲染策略。
 * 新增工具无需改动本扩展即可获得调用行、收起态摘要行与展开块。
 */
function genericRenderers(toolName: string): ToolRenderers {
	return {
		renderShell: "self",
		renderCall(args, theme, context) {
			return callLine(toolName, args, theme, context);
		},
		renderResult(result, options, theme, context) {
			return renderToolResult(result, options, theme, context, headerOf(toolName, context.args, theme), (output) =>
				plural(countEntries(output), "line"),
			);
		},
	};
}

// ============================================================================
// 定制渲染表
// ============================================================================

// 只覆盖渲染槽：执行仍走 Pi 内置定义，shellPath 与 PI_* 变量照常生效。
const CUSTOM_RENDERERS: Record<string, ToolRenderers> = {
	// ---------------------------------------------------------------- bash
	bash: {
		renderShell: "self",
		renderCall(args, theme, context) {
			return callLine("bash", args, theme, context);
		},
		renderResult(result, options, theme, context) {
			// bash 没有比命令本身更有用的量化字段，收起态只留调用行。
			return renderToolResult(result, options, theme, context, headerOf("bash", context.args, theme), () => "");
		},
	},

	// ---------------------------------------------------------------- read
	read: {
		renderShell: "self",
		renderCall(args, theme, context) {
			return callLine("read", args, theme, context);
		},
		renderResult(result, options, theme, context) {
			const hasImage = result.content.some((part) => part.type === "image");
			return renderToolResult(result, options, theme, context, headerOf("read", context.args, theme), (output) =>
				hasImage ? "image" : plural(countReadLines(output), "line"),
			);
		},
	},

	// ---------------------------------------------------------------- write
	write: {
		renderShell: "self",
		// 写入内容逐条可见，不受聚合影响：标题行始终留在块外。
		renderCall(args, theme, context) {
			return new Text(headerOf("write", args, theme), context.outputPad, 0);
		},
		renderResult(result, options, theme, context) {
			return renderWriteResult(result, options, theme, context);
		},
	},

	// ---------------------------------------------------------------- edit
	edit: {
		renderShell: "self",
		// 改动永远看得到：标题行始终留在 diff 块外。
		renderCall(args, theme, context) {
			return new Text(headerOf("edit", args, theme), context.outputPad, 0);
		},
		renderResult(result, options, theme, context) {
			return renderEditResult(result, options, theme, context);
		},
	},

	// ---------------------------------------------------------------- grep
	grep: {
		renderShell: "self",
		renderCall(args, theme, context) {
			return callLine("grep", args, theme, context);
		},
		renderResult(result, options, theme, context) {
			return renderToolResult(result, options, theme, context, headerOf("grep", context.args, theme), (output) =>
				plural(countEntries(output), "match", "matches"),
			);
		},
	},

	// ---------------------------------------------------------------- find
	find: {
		renderShell: "self",
		renderCall(args, theme, context) {
			return callLine("find", args, theme, context);
		},
		renderResult(result, options, theme, context) {
			return renderToolResult(result, options, theme, context, headerOf("find", context.args, theme), (output) =>
				plural(countEntries(output), "file"),
			);
		},
	},

	// ---------------------------------------------------------------- ls
	ls: {
		renderShell: "self",
		renderCall(args, theme, context) {
			return callLine("ls", args, theme, context);
		},
		renderResult(result, options, theme, context) {
			return renderToolResult(result, options, theme, context, headerOf("ls", context.args, theme), (output) =>
				plural(countEntries(output), "entry", "entries"),
			);
		},
	},

	// ---------------------------------------------------------------- codemode
	codemode: {
		renderShell: "self",
		renderCall(args, theme, context) {
			return renderCodemodeCall(args, theme, context);
		},
		renderResult(result, options, theme, context) {
			return renderCodemodeResult(
				result as { content: Array<{ type: string; text?: string }>; details?: CodemodeToolDetails },
				options,
				theme,
				context,
			);
		},
	},
};

/**
 * 保留上游渲染器、只替换外层壳的工具名。
 *
 * Pi 给走默认壳的工具行套一个带 `toolPendingBg` / `toolSuccessBg` / `toolErrorBg`
 * 背景的 Box，收起态也是整块底色；本扩展其余工具都是行级无底色。这几个工具由
 * `npm:pi-web-access` 注册，自带 renderCall / renderResult（查询列表、进度条、来源
 * 分组），内容需要保留，因此不改写渲染器，只换成 self 壳并补回缩进。展开后的成功结果
 * 把上游调用行与结果装进同一块 `toolPendingBg` 区域，与本扩展其它工具的展开块一致。
 *
 * 换壳要求两个渲染槽都在：只保留一个槽的工具沿用上游外壳与排版（单槽路径下 Pi 的
 * fallback 行不带 `outputPad` 缩进，展开并块也补不回被隐藏的调用行）。
 *
 * 依赖上游工具名（`pi-web-access` 也允许通过 `toolNames` 配置改名）：上游改名后这里
 * 会静默失效——表现是这些工具行重新出现整块底色，渲染内容本身不受影响。排查时先
 * 核对该包实际注册的工具名。
 */
const UPSTREAM_RENDERER_TOOLS = new Set(["web_search", "fetch_content", "get_search_content"]);

/** self 壳不再设置 paddingX：只补缩进，不铺底色。 */
function withPad(component: Component, pad: number): Box {
	const box = new Box(pad, 0);
	box.addChild(component);
	return box;
}

/**
 * 搜索类工具展开且成功时：上游调用行并进结果块，避免与块内内容重复。
 * 运行中与出错时保留分开的两段，调用行仍由上游渲染。
 */
function mergesIntoResultBlock(expanded: boolean, isPartial: boolean, isError: boolean): boolean {
	return expanded && !isPartial && !isError;
}

// ============================================================================
// 扩展入口
// ============================================================================

export default function (pi: ExtensionAPI) {
	// 标记栏的缩进由 message-marks 统一处理，标签本身不再留前导空格。
	// pi 固定用 chalk.italic() 包裹该标签，而 chalk 会在 \x1b[23m 之后重开斜体；
	// 因此用 \x1b[0m 重置样式，再补回主题色，得到正体标签。
	// 主题色在会话启动时取值，切换主题后需 /reload 才会跟随。
	pi.on("session_start", async (_event, ctx) => {
		const thinkingFg = ctx.ui.theme.getFgAnsi("thinkingText");
		ctx.ui.setHiddenThinkingLabel(`\x1b[0m${thinkingFg}Thinking...`);
	});
	// 组件因会话切换、树跳转或聊天区重建被卸载时收不到最终结果帧，由生命周期事件补清定时器。
	pi.on("tool_execution_end", (event) => {
		stopCodemodeTimersFor(event.toolCallId);
	});
	pi.on("agent_end", clearCodemodeTimers);
	pi.on("session_before_switch", clearCodemodeTimers);
	pi.on("session_before_tree", clearCodemodeTimers);
	pi.on("session_shutdown", clearCodemodeTimers);

	// 先看定制表；表外工具里，`UPSTREAM_RENDERER_TOOLS` 换壳沿用上游渲染，其余尊重
	// 上游：任一渲染槽存在时整体让位，两者都没有才折叠。
	pi.registerToolRenderer((toolName, next) => {
		const custom = Object.hasOwn(CUSTOM_RENDERERS, toolName) ? CUSTOM_RENDERERS[toolName] : undefined;
		if (custom) return custom;
		const upstream = next();
		if (!upstream?.renderCall && !upstream?.renderResult) return genericRenderers(toolName);
		if (!UPSTREAM_RENDERER_TOOLS.has(toolName)) return upstream;
		const { renderCall, renderResult } = upstream;
		// 两个槽都在才换壳：self 壳要自己补缩进，缺槽时 Pi 的 fallback 行不带缩进；
		// 展开并块也依赖调用行槽把被隐藏的调用行补回结果块内。
		if (!renderCall || !renderResult) return upstream;
		return {
			...upstream,
			renderShell: "self",
			renderCall: (...args: RenderArgs) => {
				const context = args[2];
				// 调用行已并进结果块，这里不再重复渲染。
				if (mergesIntoResultBlock(context.expanded, context.isPartial, context.isError)) {
					return new Text("", context.outputPad, 0);
				}
				return withPad(renderCall(...args), context.outputPad);
			},
			renderResult: (...args: RenderResultArgs) => {
				const options = args[1];
				const theme = args[2];
				const context = args[3];
				// 展开且已结束才铺底色，与 `expandedBlock` 一致；收起态和运行中保持行级无底色。
				if (!options.expanded || options.isPartial) {
					return withPad(renderResult(...args), context.outputPad);
				}
				const box = blockBox(theme, context.outputPad);
				if (mergesIntoResultBlock(options.expanded, options.isPartial, context.isError)) {
					box.addChild(renderCall(context.args, theme, context));
				}
				box.addChild(renderResult(...args));
				return box;
			},
		};
	});
}
