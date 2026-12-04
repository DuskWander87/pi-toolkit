/**
 * subagent
 *
 * 把任务交给独立上下文里的子代理：每次调用起一个 `pi --mode json` 子进程，
 * 主会话只收回结论，子代理的调研过程不进主上下文。
 *
 * 两种模式 —— single（一个 agent + 一个任务）、parallel（多个任务，上限 8，并发 4）。
 */

import { type ExtensionAPI, DEFAULT_MAX_BYTES, getMarkdownTheme, truncateHead } from "@earendil-works/pi-coding-agent";
import { type Component, Container, Markdown, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { type AgentConfig, discoverAgents, formatAgentCatalog } from "./agents.ts";
import {
	type DispatchDefaults,
	type TaskResult,
	type TaskStatus,
	type Usage,
	emptyUsage,
	mapWithConcurrencyLimit,
	preview,
	runAgent,
} from "./run.ts";

/** 工具名。tool-run-groups 的 `SOLO_TOOLS` 按它决定这条调用是否逐条可见，改名要一起改。 */
export const TOOL_NAME = "subagent";

const MAX_PARALLEL_TASKS = 8;
const MAX_CONCURRENCY = 4;

/** 工具结果的 details：渲染与排查都读它。 */
interface SubagentDetails {
	mode: "single" | "parallel";
	results: TaskResult[];
}

// ============================================================================
// 文本
// ============================================================================

function formatTokens(count: number): string {
	if (count < 1000) return String(count);
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1000000).toFixed(1)}M`;
}

/**
 * 用量：`↑输入 ↓输出`。
 *
 * 不写 `ctx`：它和输入基本同量级，多一段就少一个任务摘要的宽度；展开态也看不到它。
 */
function formatUsage(usage: Usage): string {
	const parts: string[] = [];
	if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
	if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
	return parts.join(" ");
}

function isFailed(result: TaskResult): boolean {
	return result.status === "failed" || result.status === "aborted";
}

/**
 * braille 旋转帧，一帧 120ms。
 *
 * 每帧都是 Narrow 且宽度一致，逐帧切换不会让整行横向抖动；emoji 规则也不会接管它们。
 */
const SPIN_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
/** 一帧的时长，同时也是收起态的重绘间隔。 */
const SPIN_TICK_MS = 120;
/** 展开态的重绘间隔：每帧都要重排正文，按秒跑就够。 */
const EXPANDED_TICK_MS = 1000;

/**
 * 当前该显示哪一帧。
 *
 * 帧号由时间算而不是渲染次数：重绘次数取决于 invalidate 的调用节奏，不能拿来当计数器。
 */
export function spinGlyph(now: number): string {
	return SPIN_FRAMES[Math.floor(now / SPIN_TICK_MS) % SPIN_FRAMES.length]!;
}

/**
 * 状态标记，后面统一跟一列空格。
 *
 * 四个图标都只占一列：两列的 `⏳` 会让 `✓` 行与运行中行的正文起点差一格，
 * 补空格又会写出 `✓  43s` 这种双空格。排队用 `∙`，与分隔符 `·` 区分开。
 */
function statusMark(status: TaskStatus, theme: RenderTheme, now: number): string {
	const mark =
		status === "completed"
			? theme.fg("success", "✓")
			: status === "failed"
				? theme.fg("error", "✗")
				: status === "aborted"
					? theme.fg("warning", "⏹")
					: status === "running"
						? theme.fg("warning", spinGlyph(now))
						: theme.fg("muted", "∙");
	return `${mark} `;
}

interface RenderTheme {
	fg(token: string, text: string): string;
	bold(text: string): string;
}

/** 秒以下不带小数，其余 `1m 30s` / `1h 2m`。 */
function formatDuration(ms: number): string {
	const seconds = Math.max(0, ms) / 1000;
	if (seconds < 60) return `${Math.round(seconds)}s`;
	const total = Math.floor(seconds);
	const minutes = Math.floor(total / 60);
	const rest = total % 60;
	if (minutes < 60) return `${minutes}m ${rest}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** 行内时钟状态：挂在 render context 的 `state` 上，跨 call / result 两个槽共享。 */
interface ClockState {
	startedAt?: number;
	interval?: ReturnType<typeof setInterval>;
	/** 当前定时器的间隔。展开态与收起态节奏不同，切槽时要重建。 */
	intervalMs?: number;
}

interface ClockContext {
	state: ClockState;
	executionStarted: boolean;
	invalidate(): void;
	durationMs?: number;
	expanded?: boolean;
}

/**
 * 运行中按帧重绘，结束后停掉定时器。
 *
 * 收起态逐帧跑 spinner；展开态每次重绘都要重排正文，按秒重绘就够。
 */
function ensureClock(context: ClockContext, isPartial: boolean): void {
	const state = context.state;
	if (context.executionStarted && state.startedAt === undefined) state.startedAt = Date.now();
	const tick = context.expanded ? EXPANDED_TICK_MS : SPIN_TICK_MS;
	if (isPartial) {
		if (state.interval !== undefined && state.intervalMs !== tick) {
			clearInterval(state.interval);
			state.interval = undefined;
		}
		if (state.interval === undefined) {
			state.interval = setInterval(() => context.invalidate(), tick);
			state.intervalMs = tick;
			// 组件被丢弃后不会再有渲染来停表：没人看的定时器不该拖住进程退出。
			state.interval.unref?.();
		}
	}
	if (!isPartial && state.interval !== undefined) {
		clearInterval(state.interval);
		state.interval = undefined;
	}
}

/**
 * 单个任务的用时。
 *
 * 优先用任务自己的起止时间（存进 details，transcript 回放时还在）；没有起止时间的老记录
 * 就不显示用时，只留用量。
 */
function taskTimer(task: TaskResult, context: ClockContext, isPartial: boolean): string | undefined {
	// 排队中的任务还没有开始，不能借用整行时钟。
	if (task.status === "pending") return undefined;
	ensureClock(context, isPartial);
	const start = task.startedAt ?? context.state.startedAt;
	if (start === undefined) return undefined;
	if (task.finishedAt !== undefined) return formatDuration(task.finishedAt - start);
	return formatDuration(Date.now() - start);
}

interface Part {
	text: string;
	/** 越大越先被丢掉：步骤 3、用量 1；任务摘要与用时都是 0，不参与丢弃。 */
	priority: number;
	/** 与前一段的连接符。 */
	sep: string;
	/** 可缩小：整行仍放不下时先把它重排到剩余列宽，排在它后面的用时因此不会被截掉。 */
	shrink?(cols: number): string;
}

/**
 * 按优先级把一段行放到给定列宽里。
 *
 * 先丢步骤和用量；仍放不下就把可缩小的段（任务摘要）缩到剩余列宽，用时保留；
 * 再放不下才硬截断。
 */
function fitLine(mark: string, parts: Part[], width: number): string {
	const kept = [...parts];
	const build = () => kept.reduce((line, part) => line + part.sep + part.text, mark);
	let line = build();
	while (visibleWidth(line) > width) {
		let dropIndex = -1;
		let dropPriority = 0;
		for (let i = 0; i < kept.length; i++) {
			if (kept[i].priority > dropPriority) {
				dropPriority = kept[i].priority;
				dropIndex = i;
			}
		}
		if (dropIndex < 0) break;
		kept.splice(dropIndex, 1);
		line = build();
	}
	const shrinkIndex = kept.findIndex((part) => part.shrink !== undefined);
	if (visibleWidth(line) > width && shrinkIndex >= 0) {
		const part = kept[shrinkIndex];
		const shrink = part.shrink;
		if (shrink) {
			const others = kept.reduce(
				(sum, item, index) => (index === shrinkIndex ? sum : sum + visibleWidth(item.sep) + visibleWidth(item.text)),
				visibleWidth(mark),
			);
			kept[shrinkIndex] = { ...part, text: shrink(Math.max(0, width - others - visibleWidth(part.sep))) };
			line = build();
		}
	}
	return truncateToWidth(line, width, "…");
}

/** 宽度自适应的一行状态。 */
class AgentLine implements Component {
	constructor(
		private readonly mark: string,
		private readonly parts: Part[],
	) {}

	render(width: number): string[] {
		return [fitLine(this.mark, this.parts, width)];
	}

	/** 每次渲染现算，没有缓存要清。 */
	invalidate(): void {}
}

/** 宽度自适应的标题行：`Agent(agent: task…)`。 */
class AgentHeader implements Component {
	constructor(private readonly build: (width: number) => string) {}

	render(width: number): string[] {
		// 头部（`Agent(agent)` 与并行计数）不受任务摘要那套预算约束，窄窗口下要在这里兜住：
		// 超宽的行会让 pi-tui 的绘制循环报错并停掉整个界面。
		return [truncateToWidth(this.build(width), width, "…")];
	}

	/** 每次渲染现算，没有缓存要清。 */
	invalidate(): void {}
}

/** 并行任务的 agent 计数：`scout × 2 · planner × 1`。种类过多时只留总数。 */
function parallelLabel(agents: string[]): string {
	const counts = new Map<string, number>();
	for (const agent of agents) counts.set(agent, (counts.get(agent) ?? 0) + 1);
	if (counts.size > 2) return String(agents.length);
	return [...counts].map(([agent, count]) => `${agent} × ${count}`).join(" · ");
}

/** 标题行：`Agent(label: task)`，任务摘要按剩余列宽截断。 */
function headerText(label: string, task: string | undefined, width: number, theme: RenderTheme): string {
	const open = theme.fg("toolTitle", theme.bold("Agent")) + theme.fg("muted", "(");
	const close = theme.fg("muted", ")");
	const head = `${open}${theme.fg("accent", label)}`;
	if (!task) return `${head}${close}`;
	const budget = width - visibleWidth(head) - visibleWidth(close) - 2;
	if (budget < 4) return `${head}${close}`;
	return `${head}${theme.fg("muted", ":")} ${theme.fg("dim", preview(task, budget))}${close}`;
}

/** 所有任务的用量之和。 */
function totalUsage(results: TaskResult[]): Usage {
	return results.reduce(
		(total, result) => ({
			input: total.input + result.usage.input,
			output: total.output + result.usage.output,
			contextTokens: total.contextTokens + result.usage.contextTokens,
		}),
		emptyUsage(),
	);
}

/** 所有任务的结果正文加起来的可用字节数：并行跑满时也不会一次灌满主上下文。 */
const MAX_TOTAL_OUTPUT_BYTES = 100 * 1024;

/** 按字节上限切一段前缀。中文一个字符 3 字节，不能直接按字符数切。 */
function cutToBytes(text: string, maxBytes: number): string {
	const buffer = Buffer.from(text, "utf8");
	if (buffer.length <= maxBytes) return text;
	let end = maxBytes;
	// 回退到字符起始字节，否则末尾会多出一个 U+FFFD。
	while (end > 0 && (buffer[end] & 0xc0) === 0x80) end--;
	return buffer.subarray(0, end).toString("utf8");
}

/** 交给模型或展开视图的正文。超长时保留开头并计数，细节留在 details 里。 */
export function bodyText(result: TaskResult, maxBytes?: number): string {
	const budget = maxBytes ?? DEFAULT_MAX_BYTES;
	const output = result.output?.trim() ? result.output : "";
	const error = result.error?.trim() ? result.error : "";

	// 失败原因不参加截断。它在正文之后、又是最先被切掉的那一段，而它正是主模型
	// 分辨「没跑成」和「跑成了但结论是坏的」的依据。
	const truncated = truncateHead(output, { maxBytes: budget });
	let body = output;
	if (truncated.truncated) {
		// 首行就超过字节上限时 truncateHead 返回空正文；直接使用会让模型只收到一句
		// 「已截断」而看不到任何结论，所以退回按字节切一段前缀。
		const content = truncated.content || cutToBytes(output, budget);
		const omitted = truncated.totalBytes - Buffer.byteLength(content, "utf8");
		body = `${content}\n\n[输出被截断：省略 ${omitted} 字节]`;
	}

	return [body, error].filter(Boolean).join("\n\n") || "(无输出)";
}

/** `parallel` 的工具结果正文：成功计数 + 每条任务一小节。 */
export function parallelSummary(results: TaskResult[]): string {
	const succeeded = results.filter((result) => !isFailed(result)).length;
	// 每条任务分到均额：8 条并行各自 50KB 会把主上下文一次灌满，
	// 而「只收回结论」正是这个工具的意义。
	const perTaskBytes = Math.floor(MAX_TOTAL_OUTPUT_BYTES / results.length);
	const sections = results.map(
		(result) => `### [${result.agent}] ${result.status}\n\n${bodyText(result, perTaskBytes)}`,
	);
	return `并行：${succeeded}/${results.length} 成功\n\n${sections.join("\n\n---\n\n")}`;
}

/** 工具描述。模型靠这份清单决定什么时候派谁，所以清单必须随描述一起下发。 */
function buildDescription(agents: AgentConfig[]): string {
	const lines = [
		"Delegate a task to a subagent that runs in its own context window; only its final answer comes back.",
		// 何时该用的完整判断在 promptGuidelines（system prompt 的 rules 段）里，这里只留一句定位：
		// 同一句触发条件每轮读两遍不会让模型更听话。
		"Use it for research rather than action.",
		"",
		"Available agents:",
		formatAgentCatalog(agents),
	];
	lines.push("", "Modes: single (agent + task) or parallel (tasks array).");
	return lines.join("\n");
}

/**
 * 工具活跃时追加到 system prompt 的 `<rules>` 段。
 * 工具描述只在模型主动想到这个工具时才会被读到，调研类任务里模型往往一上来就直接 bash，
 * 所以判断条件要写进规则，并且每条都点名工具。
 */
const PROMPT_GUIDELINES = [
	"Use subagent for research that would otherwise flood the conversation: surveying an unfamiliar area, reading several files to answer one question, or searching repeatedly. Do that work yourself only when one or two targeted reads answer it.",
];

// ============================================================================
// 参数
// ============================================================================

const TaskItem = Type.Object({
	agent: Type.String({ description: "要调用的 agent 名" }),
	task: Type.String({ description: "交给该 agent 的任务" }),
});

const SubagentParams = Type.Object({
	agent: Type.Optional(Type.String({ description: "single 模式的 agent 名" })),
	task: Type.Optional(Type.String({ description: "single 模式的任务" })),
	tasks: Type.Optional(Type.Array(TaskItem, { description: "parallel 模式：{ agent, task } 数组，并发执行" })),
});

// ============================================================================
// 扩展入口
// ============================================================================

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: TOOL_NAME,
		label: "Subagent",
		description: buildDescription(discoverAgents(process.cwd()).agents),
		promptGuidelines: PROMPT_GUIDELINES,
		parameters: SubagentParams,

		// 工具描述是静态的，定义目录却会变；活跃工具集变化时把清单重写一遍，
		// 模型才能看到磁盘上新增的 agent。
		prepareLoadout(loadout) {
			if (!loadout.declared.some((tool) => tool.name === TOOL_NAME)) return undefined;
			return { descriptions: { [TOOL_NAME]: buildDescription(discoverAgents(process.cwd()).agents) } };
		},

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const discovery = discoverAgents(ctx.cwd);
			const defaults: DispatchDefaults = {
				model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
				thinkingLevel: ctx.thinkingLevel,
			};
			const catalog = formatAgentCatalog(discovery.agents);
			const build = (mode: "single" | "parallel", results: TaskResult[]): SubagentDetails => ({ mode, results });

			const single = Boolean(params.agent && params.task);
			const parallel = (params.tasks?.length ?? 0) > 0;

			if (Number(single) + Number(parallel) !== 1) {
				return {
					content: [{ type: "text" as const, text: `参数错误：agent+task 与 tasks 二选一。可用 agent：\n${catalog}` }],
					details: build("single", []),
					isError: true,
				};
			}

			if (parallel && params.tasks!.length > MAX_PARALLEL_TASKS) {
				return {
					content: [
						{
							type: "text" as const,
							text: `并行的任务过多（${params.tasks!.length}），上限 ${MAX_PARALLEL_TASKS}。`,
						},
					],
					details: build("parallel", []),
					isError: true,
				};
			}

			const requested = single ? [params.agent!] : params.tasks!.map((item) => item.agent);
			const missing = requested.filter((name) => !discovery.agents.some((agent) => agent.name === name));
			if (missing.length > 0) {
				return {
					content: [{ type: "text" as const, text: `找不到 agent：${missing.join("、")}。可用 agent：\n${catalog}` }],
					details: build(single ? "single" : "parallel", []),
					isError: true,
				};
			}

			const findAgent = (name: string) => discovery.agents.find((agent) => agent.name === name)!;

			if (single) {
				const agent = findAgent(params.agent!);
				const startedAt = Date.now();
				const live: TaskResult = {
					agent: agent.name,
					source: agent.source,
					task: params.task!,
					status: "running",
					output: "",
					usage: emptyUsage(),
					startedAt,
				};
				const result = await runAgent({
					agent,
					task: params.task!,
					defaults,
					cwd: ctx.cwd,
					signal,
					onProgress: ({ output, usage, step }) => {
						live.output = output;
						live.usage = usage;
						live.step = step;
						onUpdate?.({
							content: [{ type: "text" as const, text: output || "(运行中…)" }],
							details: build("single", [{ ...live }]),
						});
					},
				});
				return {
					content: [
						{
							type: "text" as const,
							text: isFailed(result) ? `[${result.status}] ${bodyText(result)}` : bodyText(result),
						},
					],
					details: build("single", [{ ...result, startedAt, finishedAt: Date.now() }]),
					isError: isFailed(result),
				};
			}

			const items = params.tasks!;
			const results: TaskResult[] = items.map((item) => ({
				agent: item.agent,
				source: "unknown" as const,
				task: item.task,
				status: "pending" as const,
				output: "",
				usage: emptyUsage(),
			}));

			const emitProgress = () => {
				const settled = results.filter((result) => result.status === "completed").length;
				onUpdate?.({
					content: [{ type: "text" as const, text: `并行：${settled}/${results.length} 完成` }],
					details: build("parallel", [...results]),
				});
			};

			await mapWithConcurrencyLimit(items, MAX_CONCURRENCY, async (item, index) => {
				const startedAt = Date.now();
				const result = await runAgent({
					agent: findAgent(item.agent),
					task: item.task,
					defaults,
					cwd: ctx.cwd,
					signal,
					onProgress: ({ output, usage, step }) => {
						results[index] = { ...results[index], status: "running", output, usage, step, startedAt };
						emitProgress();
					},
				});
				results[index] = { ...result, startedAt, finishedAt: Date.now() };
				emitProgress();
			});

			return {
				content: [{ type: "text" as const, text: parallelSummary(results) }],
				details: build("parallel", results),
				isError: results.some(isFailed),
			};
		},

		renderCall(args, theme) {
			if (args.tasks && args.tasks.length > 0) {
				const label = parallelLabel(args.tasks.map((item) => item.agent));
				return new AgentHeader((width) => headerText(label, undefined, width, theme));
			}
			return new AgentHeader((width) => headerText(args.agent ?? "…", args.task, width, theme));
		},

		renderResult(result, { expanded, isPartial }, theme, context) {
			const details = result.details as SubagentDetails | undefined;
			const fallback = result.content[0];
			const plain = fallback?.type === "text" ? fallback.text : "(无输出)";
			if (!details || details.results.length === 0) return new Text(plain, 0, 0);

			const clock = context as unknown as ClockContext;
			// 所有分支都要经过这里：完成态走汇总分支，不经过 taskTimer，定时器只能在这里停。
			ensureClock(clock, isPartial);
			// 一次渲染只取一次时间：同一帧里各行的旋转图标保持一致。
			const now = Date.now();
			const results = details.results;
			// 全部任务都有结论才收成一行；否则逐条显示谁在跑、谁在排队。
			const settled = results.every((task) => task.status !== "running" && task.status !== "pending");
			const mixedAgents = new Set(results.map((task) => task.agent)).size > 1;

			if (!expanded) {
				if (details.mode === "single") {
					const task = results[0];
					const parts = taskParts(results, clock, isPartial, theme)[0];
					return new AgentLine(rowMark(firstGutter(theme), task.status, theme, now), parts);
				}
				if (settled) {
					return new AgentLine(rowMark(firstGutter(theme), summaryStatus(results), theme, now), summaryParts(results, clock, theme));
				}

				const container = new Container();
				results.forEach((task, index) => {
					const gutter = index === 0 ? firstGutter(theme) : nextGutter();
					const parts = taskParts([task], clock, isPartial, theme, { withTask: true, withAgent: mixedAgents })[0];
					container.addChild(new AgentLine(rowMark(gutter, task.status, theme, now), parts));
				});
				return container;
			}

			const container = new Container();
			if (details.mode === "single") {
				const task = results[0];
				container.addChild(
					new AgentLine(rowMark(firstGutter(theme), task.status, theme, now), taskParts([task], clock, isPartial, theme)[0]),
				);
				container.addChild(new Markdown(bodyText(task), 2, 0, getMarkdownTheme()));
				return container;
			}

			container.addChild(
				new AgentLine(rowMark(firstGutter(theme), summaryStatus(results), theme, now), summaryParts(results, clock, theme)),
			);
			for (const task of results) {
				container.addChild(new Text("", 0, 0));
				const parts = taskParts([task], clock, isPartial, theme, { withTask: true, withAgent: true })[0];
				container.addChild(new AgentLine(rowMark(nextGutter(), task.status, theme, now), parts));
				container.addChild(new Markdown(bodyText(task), 2, 0, getMarkdownTheme()));
			}
			return container;
		},
	});
}

/** 状态行前缀：缩进 + 状态图标。同一次渲染共用一个 `now`，各行帧一致。 */
function rowMark(gutter: string, status: TaskStatus, theme: RenderTheme, now: number): string {
	return gutter + statusMark(status, theme, now);
}

/** 汇总行的状态：有失败就是失败；没有失败时，有中止就是中止。 */
function summaryStatus(results: TaskResult[]): TaskStatus {
	if (results.some((task) => task.status === "failed")) return "failed";
	if (results.some((task) => task.status === "aborted")) return "aborted";
	return "completed";
}

/** 第一条状态行的前缀：`⎿` 加一列空格。 */
function firstGutter(theme: RenderTheme): string {
	return `${theme.fg("muted", "⎿")} `;
}

/** `⎿` 加一列空格的宽度，后续状态行要按它缩进。 */
const GUTTER_WIDTH = 2;

/** 后续状态行的前缀：与 `⎿ ` 同宽的空格，保证列表左缘对齐。 */
function nextGutter(): string {
	return " ".repeat(GUTTER_WIDTH);
}

/**
 * 单条任务的状态段。
 *
 * 失败时只留原因：那一刻关心的是为什么没跑成，不是花了多少 token。
 */
function taskParts(
	tasks: TaskResult[],
	clock: ClockContext,
	isPartial: boolean,
	theme: RenderTheme,
	options: { withTask?: boolean; withAgent?: boolean } = {},
): Part[][] {
	return tasks.map((task) => {
		const parts: Part[] = [];
		const timer = taskTimer(task, clock, isPartial);

		const add = (text: string, priority: number, shrink?: (cols: number) => string) => {
			parts.push({ text, priority, sep: parts.length === 0 ? "" : " · ", shrink });
		};

		if (isFailed(task)) {
			if (timer) add(theme.fg("dim", timer), 0);
			add(theme.fg("error", preview(task.error?.trim() || "failed", 40)), 0);
			return parts;
		}

		// 并行模式下 header 只有计数，任务摘要回到各自的行里；单任务时 header 已经带了。
		// 摘要不参与丢弃，但可以缩：窄窗口下砍摘要，才不会连用时一起砍掉。
		if (options.withTask) {
			const label = options.withAgent ? `${theme.fg("accent", task.agent)} · ` : "";
			const labelWidth = visibleWidth(label);
			add(`${label}${theme.fg("toolOutput", preview(task.task, 28))}`, 0, (cols) => {
				const budget = cols - labelWidth;
				// 连 agent 名都放不下时先丢名字：header 的计数已经写了谁在跑。
				if (budget < 4) return theme.fg("toolOutput", preview(task.task, cols));
				return `${label}${theme.fg("toolOutput", preview(task.task, budget))}`;
			});
		}

		if (timer) add(theme.fg("dim", timer), 0);

		const usage = formatUsage(task.usage);
		if (usage) add(theme.fg("dim", usage), 1);

		if (isPartial && task.step) add(theme.fg("dim", task.step), 3);
		return parts;
	});
}

/** 并行任务全部结束时的一行汇总：`✓ 3/3 · 43s · ↑62k ↓6.1k`。 */
function summaryParts(results: TaskResult[], clock: ClockContext, theme: RenderTheme): Part[] {
	const failed = results.some(isFailed);
	const done = results.filter((task) => !isFailed(task)).length;
	const parts: Part[] = [{ text: theme.fg(failed ? "error" : "accent", `${done}/${results.length}`), priority: 0, sep: "" }];
	if (clock.durationMs !== undefined) {
		parts.push({ text: theme.fg("dim", formatDuration(clock.durationMs)), priority: 0, sep: " · " });
	}
	const usage = formatUsage(totalUsage(results));
	if (usage) parts.push({ text: theme.fg("dim", usage), priority: 1, sep: " · " });
	return parts;
}
