/**
 * tool-run-groups 渲染与聚合逻辑验证。
 *
 * 运行：npm test
 */
import assert from "node:assert";
import {
	AssistantMessageComponent,
	InteractiveMode,
	ToolExecutionComponent,
	UserMessageComponent,
	getMarkdownTheme,
	initTheme,
} from "@earendil-works/pi-coding-agent";
import { Container, Text, stripTerminalSequences } from "@earendil-works/pi-tui";
import extend, {
	ACTIVITY_DELAY_MS,
	TOOL_MARKER_COLOR,
	ToolRunGroup,
	ToolRunSummary,
	applyThoughtLabel,
	bashDescription,
	clearReplayedThoughtLabels,
	describeRun,
	finishMessage,
	formatToolName,
	groupSilentTurns,
	groupToolRuns,
	installToolRunGroups,
	isGroupable,
	isSilentTurn,
	markExecutionEnd,
	markExecutionStart,
	refreshToolRuns,
	summarize,
	thoughtLabel,
	trackThinking,
} from "../../extensions/render/tool-run-groups/index.ts";
import { SUCCESS_MARKER_COLOR } from "../../extensions/render/message-marks/index.ts";
import { formatToolName as minimalFormatToolName } from "../../extensions/render/minimal-tools/index.ts";
import { TOOL_NAME as SKILL_TOOL_NAME } from "../../extensions/agent/skill-tool/index.ts";
import { TOOL_NAME as SUBAGENT_TOOL_NAME } from "../../extensions/agent/subagent/index.ts";
import { check, finish as finishSuite } from "../harness.ts";

initTheme("dark", false);
extend({ on() {}, registerTool() {} } as any);

const WIDTH = 70;

/** 构造真实的工具行，渲染与折叠行为与 Pi 内部一致。 */
function toolRow(toolName: string, toolCallId: string, args: Record<string, unknown> = {}) {
	return new ToolExecutionComponent(
		toolName,
		toolCallId,
		args,
		{},
		{},
		{ requestRender() {} } as any,
		process.cwd(),
	);
}

function bashRow(id: string, command: string) {
	return toolRow("bash", id, { command });
}

/** 回填结果，让工具行进入结束态（默认构造出来的是执行中）。 */
function finish(row: ToolExecutionComponent, isError = false): ToolExecutionComponent {
	row.updateResult(
		{ content: [{ type: "text", text: isError ? "boom" : "ok" }], isError, details: {} } as any,
		false,
	);
	return row;
}

function finishedBash(id: string, command: string): ToolExecutionComponent {
	return finish(bashRow(id, command));
}

/** 真实组件上 `toolName` / `toolCallId` / `args` 是私有字段，运行时都在；测试从这里按字段读。 */
function asRow(row: ToolExecutionComponent): Parameters<typeof bashDescription>[0] {
	return row as unknown as Parameters<typeof bashDescription>[0];
}

function plain(lines: readonly string[]): string[] {
	return lines.map((line) => stripTerminalSequences(line));
}

function fakeMode(rows: unknown[], expanded = false) {
	const container = new Container();
	for (const row of rows) container.addChild(row as any);
	return { chatContainer: container, toolOutputExpanded: expanded, ui: { requestRender() {} } };
}

function groupOf(mode: { chatContainer: Container }): ToolRunGroup {
	const groups = mode.chatContainer.children.filter((child) => child instanceof ToolRunGroup);
	assert.equal(groups.length, 1, "应恰好生成一个聚合组件");
	return groups[0] as ToolRunGroup;
}

check("按首次出现顺序汇总，bash 用 command 作量词，工具名转为大驼峰", () => {
	assert.equal(summarize(["bash", "read", "bash"]), "2 Bash commands, 1 Read call");
	assert.equal(summarize(["bash"]), "1 Bash command");
	assert.equal(summarize(["read", "read"]), "2 Read calls");
	assert.equal(summarize(["grep", "find", "ls"]), "1 Grep call, 1 Find call, 1 LS call");
	assert.equal(
		summarize(["weird-tool", "source_check", "readFile", "weird-tool"]),
		"2 WeirdTool calls, 1 SourceCheck call, 1 ReadFile call",
	);
	assert.equal(
		summarize(["mcp__context7__query-docs", "fs.read_file", "查天气", "---"]),
		"1 McpContext7QueryDocs call, 1 FsReadFile call, 1 查天气 call, 1 --- call",
	);
});

check("formatToolName 与 minimal-tools 同口径", () => {
	// 两个扩展可单独安装，各自持有一份转换逻辑，改一处要同步另一处。
	const names = [
		"bash",
		"read",
		"write",
		"edit",
		"grep",
		"find",
		"ls",
		"LS",
		"codemode",
		"weird-tool",
		"source_check",
		"web_search",
		"readFile",
		"ReadFile",
		"getHTTPResponse",
		"mcp__context7__query-docs",
		"fs.read_file",
		"github:create_issue",
		"ns/sub_tool",
		"_leading__trailing-",
		"---",
		"",
		"查天气",
		"constructor",
		"__proto__",
		"toString",
	];
	for (const name of names) {
		assert.equal(formatToolName(name), minimalFormatToolName(name), name);
	}
});

check("逐条可见的工具与单条调用不聚合", () => {
	assert.equal(isGroupable(["bash", "edit"]), false);
	assert.equal(isGroupable(["write", "read"]), false);
	// 跨扩展契约：skill-tool 改名而这里没跟时，主动加载会静默被聚合回摘要行。
	assert.equal(isGroupable([SKILL_TOOL_NAME, "bash"]), false);
	// 子代理的 token 用量与输出只在它自己的结果行上，收进摘要就没了。
	assert.equal(isGroupable([SUBAGENT_TOOL_NAME, "bash"]), false);
	assert.equal(isGroupable(["codemode", "bash"]), false);
	assert.equal(isGroupable(["bash"]), false);
	assert.equal(isGroupable(["bash", "grep"]), true);
});

check("摘要带思考耗时时四舍五入到秒", () => {
	assert.equal(describeRun(["bash", "bash"], 2400), "Thought for 2s, ran 2 Bash commands");
	assert.equal(describeRun(["bash", "bash"], 40), "Thought for 1s, ran 2 Bash commands");
	assert.equal(describeRun(["bash", "bash"]), "ran 2 Bash commands");
});

check("执行中：bash 的 description 充当任务标题，结束后回到计数", () => {
	const running = toolRow("bash", "c2", {
		command: "rg -n TODO src",
		description: "搜索源码中的 TODO 标记",
	});
	markExecutionStart("c2", Date.now() - ACTIVITY_DELAY_MS - 1);
	const mode = fakeMode([finishedBash("c1", "ls"), running]);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	let lines = plain(summariesOf(mode)[0]!.render(WIDTH));
	assert.equal(lines[1]!.trimStart(), "running 搜索源码中的 TODO 标记", "有描述时用描述代替工具计数");
	assert.ok(
		lines[2]!.trimStart().startsWith('└ bash command="rg -n TODO src"'),
		`子行仍是那条调用：${lines[2]}`,
	);

	finish(running);
	groupToolRuns(mode);
	groupSilentTurns(mode);
	lines = plain(summariesOf(mode)[0]!.render(WIDTH));
	assert.equal(lines[1]!.trimStart(), "ran 2 Bash commands", "结束后回到计数文案");
});

check("执行中：没有可用的 description 时退回计数，多行只取第一行", () => {
	const cases: Array<[Record<string, unknown>, string]> = [
		[{ command: "ls" }, "running 1 Bash command"],
		[{ command: "ls", description: "   " }, "running 1 Bash command"],
		[{ command: "ls", description: 42 }, "running 1 Bash command"],
		[{ command: "ls", description: "看目录\n第二条" }, "running 看目录"],
	];
	for (const [args, expected] of cases) {
		const mode = fakeMode([toolRow("bash", "c1", args)]);
		markExecutionStart("c1", Date.now() - ACTIVITY_DELAY_MS - 1);
		groupToolRuns(mode);
		groupSilentTurns(mode);
		assert.equal(
			plain(summariesOf(mode)[0]!.render(WIDTH))[1]!.trimStart(),
			expected,
			`${JSON.stringify(args)} 应显示 ${expected}`,
		);
	}
});

check("执行中：只有正在跑的那条调用能提供标题", () => {
	const finished = toolRow("bash", "c1", { command: "ls", description: "看目录" });
	markExecutionStart("c1", Date.now() - ACTIVITY_DELAY_MS - 1);
	finish(finished);
	const mode = fakeMode([
		finished,
		toolRow("read", "c2", { path: "src/app.ts", description: "读入口文件" }),
	]);
	markExecutionStart("c2", Date.now() - ACTIVITY_DELAY_MS - 1);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	assert.equal(
		plain(summariesOf(mode)[0]!.render(WIDTH))[1]!.trimStart(),
		"running 1 Bash command, 1 Read call",
		"标题只来自正在执行的 bash",
	);
});

check("执行中：多条并发时摘要行回到聚合计数，与 └ 子行指向同一批调用", () => {
	const mode = fakeMode([
		toolRow("read", "c1", { path: "src/app.ts" }),
		toolRow("bash", "c2", { command: "rg -n TODO src", description: "搜索源码中的 TODO 标记" }),
	]);
	markExecutionStart("c1", Date.now() - ACTIVITY_DELAY_MS - 1);
	markExecutionStart("c2", Date.now() - ACTIVITY_DELAY_MS - 1);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	const lines = plain(summariesOf(mode)[0]!.render(WIDTH));
	assert.equal(
		lines[1]!.trimStart(),
		"running 1 Read call, 1 Bash command",
		"描述只能代表其中一条，多条并发时不给单条标题",
	);
	assert.ok(
		lines[2]!.trimStart().startsWith('└ read path="src/app.ts"'),
		`子行仍是先发起的那条，摘要行不另指一条：${lines[2]}`,
	);
});

check("执行中：两条 bash 同时跑也不给单条描述", () => {
	const mode = fakeMode([
		toolRow("bash", "c1", { command: "ls", description: "看目录" }),
		toolRow("bash", "c2", { command: "rg -n TODO src", description: "搜索源码中的 TODO 标记" }),
	]);
	markExecutionStart("c1", Date.now() - ACTIVITY_DELAY_MS - 1);
	markExecutionStart("c2", Date.now() - ACTIVITY_DELAY_MS - 1);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	assert.equal(plain(summariesOf(mode)[0]!.render(WIDTH))[1]!.trimStart(), "running 2 Bash commands");
});

check("执行中：edit 自己逐条渲染，不算并发，bash 仍用描述", () => {
	const mode = fakeMode([
		toolRow("edit", "c1", { path: "src/app.ts" }),
		toolRow("bash", "c2", { command: "npm test", description: "跑一遍测试" }),
	]);
	markExecutionStart("c2", Date.now() - ACTIVITY_DELAY_MS - 1);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	assert.equal(plain(summariesOf(mode)[0]!.render(WIDTH))[1]!.trimStart(), "running 跑一遍测试");
});

check("展示阈值：正好到 ACTIVITY_DELAY_MS 才启用描述", () => {
	const row = { toolName: "bash", toolCallId: "edge", args: { description: "看目录" } };
	markExecutionStart("edge", 10_000);

	assert.equal(bashDescription(row, 10_000 + ACTIVITY_DELAY_MS - 1), undefined, "差 1ms 不算慢");
	assert.equal(bashDescription(row, 10_000 + ACTIVITY_DELAY_MS), "看目录", "到点即显示");
	markExecutionEnd("edge");
	assert.equal(bashDescription(row, 10_000 + ACTIVITY_DELAY_MS), undefined, "结束后的记录已清掉");
});

check("执行中：未超过展示阈值的调用不用描述", () => {
	const quick = toolRow("bash", "c1", { command: "ls", description: "看目录" });
	markExecutionStart("c1", Date.now() - 100);
	const mode = fakeMode([quick]);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	assert.equal(
		plain(summariesOf(mode)[0]!.render(WIDTH))[1]!.trimStart(),
		"running 1 Bash command",
		"短命令只留计数，不换整句描述",
	);
});

check("执行结束后清掉开始时间，不把标题带进后续渲染", () => {
	const running = toolRow("bash", "c1", { command: "npm test", description: "跑测试" });
	markExecutionStart("c1", Date.now() - ACTIVITY_DELAY_MS - 1);
	const mode = fakeMode([running]);
	groupToolRuns(mode);
	groupSilentTurns(mode);
	assert.equal(plain(summariesOf(mode)[0]!.render(WIDTH))[1]!.trimStart(), "running 跑测试");

	finish(running);
	markExecutionEnd("c1");
	groupToolRuns(mode);
	groupSilentTurns(mode);
	assert.equal(plain(summariesOf(mode)[0]!.render(WIDTH))[1]!.trimStart(), "ran 1 Bash command");
});

check("相邻工具行合并为一个聚合组件", () => {
	const mode = fakeMode([
		finishedBash("c1", "ls"),
		finishedBash("c2", "pwd"),
		finishedBash("c3", "whoami"),
	]);
	groupToolRuns(mode);
	assert.equal(mode.chatContainer.children.length, 1);
	const group = groupOf(mode);
	assert.equal(group.children.length, 3);
});

check("单条调用与含 edit 的连续行保持原样", () => {
	const single = fakeMode([bashRow("c1", "ls")]);
	groupToolRuns(single);
	assert.equal(single.chatContainer.children.length, 1);
	assert.ok(single.chatContainer.children[0] instanceof ToolExecutionComponent);

	const mixed = fakeMode([bashRow("c1", "ls"), toolRow("edit", "c2", { path: "a.ts" })]);
	groupToolRuns(mixed);
	assert.equal(mixed.chatContainer.children.length, 2);
	assert.ok(mixed.chatContainer.children.every((child) => child instanceof ToolExecutionComponent));
});

check("被非工具行分隔的连续段各自聚合", () => {
	const mode = fakeMode([
		finishedBash("c1", "ls"),
		finishedBash("c2", "pwd"),
		new Container(),
		finishedBash("c3", "id"),
		finishedBash("c4", "date"),
	]);
	groupToolRuns(mode);
	assert.equal(mode.chatContainer.children.length, 3);
	const groups = mode.chatContainer.children.filter((child) => child instanceof ToolRunGroup);
	assert.equal(groups.length, 2);
});

check("执行中的工具行不聚合，保留带实时计时的原行", () => {
	const mode = fakeMode([bashRow("c1", "sleep 5"), finishedBash("c2", "pwd")]);
	groupToolRuns(mode);
	assert.equal(mode.chatContainer.children.length, 2);
	assert.equal(
		mode.chatContainer.children.filter((child) => child instanceof ToolRunGroup).length,
		0,
	);
});

check("收起态是空行 + 一行摘要，缩进到标记栏所在列", () => {
	const mode = fakeMode([finishedBash("c1", "ls"), finishedBash("c2", "pwd")]);
	groupToolRuns(mode);
	const lines = plain(groupOf(mode).render(WIDTH));
	assert.equal(lines.length, 2);
	assert.equal(lines[0], "");
	assert.equal(lines[1]!.trimStart(), "ran 2 Bash commands");
	assert.equal(lines[1]!.length - lines[1]!.trimStart().length, 2);
});

check("展开态先摘要行，再铺开每个工具行的完整内容", () => {
	const rows = [finishedBash("c1", "ls"), finishedBash("c2", "pwd")];
	const mode = fakeMode(rows);
	groupToolRuns(mode);
	const group = groupOf(mode);
	const expected = new Container();
	for (const row of rows) expected.addChild(row);

	group.setExpanded(true);
	const lines = plain(group.render(WIDTH));
	assert.equal(lines[0], "");
	assert.equal(lines[1]!.trimStart(), "ran 2 Bash commands");
	assert.equal(lines.length, 2 + expected.render(WIDTH).length);
	// 展开态下 Pi 把参数铺成 `command: ls` 这样的多行，这里只校验内容已铺开。
	assert.ok(lines.slice(2).some((line) => line.includes("command")), JSON.stringify(lines));
});

check("失败时标注数量", () => {
	const failed = fakeMode([finishedBash("c1", "ls"), finish(bashRow("c2", "pwd"), true)]);
	groupToolRuns(failed);
	const line = plain(groupOf(failed).render(WIDTH))[1]!;
	assert.ok(line.includes("ran 2 Bash commands"), line);
	assert.ok(line.includes("1 failed"), line);
});

check("失败只把计数片段标红，摘要正文用 muted", () => {
	const themed = () => ({ fg: (name: string, text: string) => `{${name}|${text}}` }) as any;
	const rows = [finishedBash("c1", "ls"), finish(bashRow("c2", "pwd"), true)];
	const group = new ToolRunGroup({
		rows: rows as any,
		toolNames: ["bash", "bash"],
		expanded: false,
		theme: themed,
		requestRender() {},
	});
	const groupLine = group.render(200)[1]!;
	assert.ok(groupLine.includes("{muted|ran 2 Bash commands}"), groupLine);
	assert.ok(groupLine.includes("{error| · 1 failed}"), groupLine);

	const summary = new ToolRunSummary({
		items: [group],
		expanded: false,
		theme: themed,
		requestRender() {},
	});
	const summaryLine = summary.render(200)[1]!;
	assert.ok(summaryLine.includes("{muted|ran 2 Bash commands}"), summaryLine);
	assert.ok(summaryLine.includes("{error| · 1 failed}"), summaryLine);
});

check("重复聚合不叠加", () => {
	const mode = fakeMode([finishedBash("c1", "ls"), finishedBash("c2", "pwd")]);
	groupToolRuns(mode);
	const group = groupOf(mode);
	groupToolRuns(mode);
	assert.equal(mode.chatContainer.children.length, 1);
	assert.equal(mode.chatContainer.children[0], group);
});

check("Ctrl+O 的展开态传递到组内工具行", () => {
	const mode = fakeMode([finishedBash("c1", "ls"), finishedBash("c2", "pwd")]);
	groupToolRuns(mode);
	const group = groupOf(mode);
	assert.equal(group.expanded, false);
	group.setExpanded(true);
	assert.ok((group.children as ToolExecutionComponent[]).every((row) => (row as any).expanded === true));
});

check("摘要行不超过渲染宽度", () => {
	const mode = fakeMode([finishedBash("c1", "ls"), finishedBash("c2", "pwd"), finishedBash("c3", "id")]);
	groupToolRuns(mode);
	const narrow = plain(groupOf(mode).render(12));
	assert.equal(narrow.length, 2);
	assert.ok(narrow[1]!.length <= 12, JSON.stringify(narrow[1]));
});

/** 助手消息：默认隐藏思考正文；`text` 才是可见文本。 */
function assistantRow(
	options: {
		text?: string;
		thinking?: string;
		stopReason?: string;
		hideThinkingBlock?: boolean;
	} = {},
) {
	const content: Array<Record<string, unknown>> = [];
	if (options.thinking !== undefined) content.push({ type: "thinking", thinking: options.thinking });
	if (options.text !== undefined) content.push({ type: "text", text: options.text });
	return new AssistantMessageComponent(
		{ content, stopReason: options.stopReason ?? "stop" } as never,
		options.hideThinkingBlock ?? true,
		getMarkdownTheme(),
		"Thinking...",
		1,
		[],
	);
}

/** 构造仍在流式的一条助手消息：正文与思考都还没写完。 */
function streamingRow(
	options: { text?: string; thinking?: string } = {},
	hideThinkingBlock = false,
) {
	const content: Array<Record<string, unknown>> = [];
	if (options.thinking !== undefined) content.push({ type: "thinking", thinking: options.thinking });
	if (options.text !== undefined) content.push({ type: "text", text: options.text });
	const row = new AssistantMessageComponent(
		undefined,
		hideThinkingBlock,
		getMarkdownTheme(),
		"Thinking...",
		1,
		[],
	);
	row.updateContent({ content, stopReason: undefined } as never, true);
	return row;
}

/** 读取折叠件可能会改写的内部字段。 */
function internalsOf(row: AssistantMessageComponent) {
	return row as unknown as { hiddenThinkingLabel?: string; hideThinkingBlock?: boolean };
}

function summariesOf(mode: { chatContainer: Container }): ToolRunSummary[] {
	return mode.chatContainer.children.filter(
		(child) => child instanceof ToolRunSummary,
	) as ToolRunSummary[];
}

check("静默轮次判定：隐藏思考或空内容算静默，可见文本与中断报错不算", () => {
	assert.equal(isSilentTurn(assistantRow({ thinking: "想一想" })), true);
	assert.equal(isSilentTurn(assistantRow({})), true);
	assert.equal(isSilentTurn(assistantRow({ text: "我发现了问题" })), false);
	assert.equal(isSilentTurn(assistantRow({ stopReason: "error" })), false);
	assert.equal(isSilentTurn(assistantRow({ stopReason: "aborted" })), false);
	assert.equal(isSilentTurn(assistantRow({ stopReason: "length" })), false);
	assert.equal(isSilentTurn(finishedBash("c1", "ls")), false);
});

check("显示思考时，收起态也不渲染静默轮次的思考正文", () => {
	const think = assistantRow({ thinking: "这是一段很长的思考正文", hideThinkingBlock: false });
	const mode = fakeMode([think, finishedBash("c1", "ls"), finishedBash("c2", "pwd")]);
	groupToolRuns(mode);
	groupSilentTurns(mode, { thoughtMsFor: () => 1500 });
	const summary = summariesOf(mode)[0]!;

	const collapsed = plain(summary.render(WIDTH));
	assert.equal(collapsed.length, 2, JSON.stringify(collapsed));
	assert.equal(collapsed[1]!.trimStart(), "Thought for 2s, ran 2 Bash commands");
	assert.equal(collapsed.join("\n").includes("这是一段很长的思考正文"), false, JSON.stringify(collapsed));

	summary.setExpanded(true);
	const expanded = plain(summary.render(WIDTH));
	assert.ok(expanded.join("\n").includes("这是一段很长的思考正文"), JSON.stringify(expanded));
});

check("带正文的回复把区间分成两行摘要，正文留在两行之间", () => {
	const answer = assistantRow({
		thinking: "思考正文",
		text: "我发现了问题",
		hideThinkingBlock: false,
	});
	const mode = fakeMode([
		assistantRow({ thinking: "先看看" }),
		finishedBash("c1", "ls"),
		finishedBash("c2", "pwd"),
		answer,
		finishedBash("c3", "cat a"),
		finishedBash("c4", "cat b"),
	]);
	groupToolRuns(mode);
	groupSilentTurns(mode);
	const [before, after] = summariesOf(mode);

	assert.equal(mode.chatContainer.children.indexOf(before!), 0);
	assert.equal(mode.chatContainer.children.indexOf(answer), 1, "正文紧跟在它上方那行摘要后");
	assert.equal(mode.chatContainer.children.indexOf(after!), 2, "正文之后的调用另起一行摘要");
	assert.equal(plain(before!.render(WIDTH))[1]!.trimStart(), "ran 2 Bash commands");
	assert.equal(plain(after!.render(WIDTH))[1]!.trimStart(), "ran 2 Bash commands");

	const rendered = () => plain(mode.chatContainer.render(WIDTH)).join("\n");
	assert.ok(rendered().includes("我发现了问题"), rendered());
	// 收起时由下面那行摘要代表思考：正文保留，思考正文不占行。
	assert.equal(rendered().includes("思考正文"), false, rendered());

	after!.setExpanded(true);
	assert.ok(rendered().includes("思考正文"), rendered());
});

check("区间前那条带正文的回复收起时同样隐去思考", () => {
	const first = assistantRow({ thinking: "区间外的思考", text: "先定位失败的用例", hideThinkingBlock: false });
	const mode = fakeMode([first, finishedBash("c1", "ls"), finishedBash("c2", "pwd")]);
	groupToolRuns(mode);
	groupSilentTurns(mode);
	const summary = summariesOf(mode)[0]!;
	const rendered = () => plain(mode.chatContainer.render(WIDTH)).join("\n");

	assert.ok(rendered().includes("先定位失败的用例"));
	assert.equal(rendered().includes("区间外的思考"), false);
	summary.setExpanded(true);
	assert.ok(rendered().includes("区间外的思考"));
});

check("收起时被隐去的思考不残留 Thinking... 占位", () => {
	const mode = fakeMode([
		assistantRow({ thinking: "思考正文", text: "正文", hideThinkingBlock: false }),
		finishedBash("c1", "ls"),
		finishedBash("c2", "pwd"),
	]);
	groupToolRuns(mode);
	groupSilentTurns(mode);
	const lines = plain(summariesOf(mode)[0]!.render(WIDTH)).join("\n");
	assert.equal(lines.includes("Thinking..."), false, lines);
});

check("历史回放收掉隐藏思考的占位标签", () => {
	const mode = fakeMode([
		assistantRow({ thinking: "先看看目录" }),
		finishedBash("c1", "ls"),
		finishedBash("c2", "pwd"),
		assistantRow({ thinking: "汇总一下", text: "审查完成，结论如下。" }),
	]);
	groupToolRuns(mode);
	groupSilentTurns(mode);
	// 回放没有事件：耗时没落盘，摘要行也拿不到，标签停在 Pi 的占位。
	clearReplayedThoughtLabels(mode.chatContainer);

	const lines = plain(mode.chatContainer.render(WIDTH)).map((line) => line.trim());
	assert.ok(lines.includes("ran 2 Bash commands"), JSON.stringify(lines));
	assert.ok(lines.includes("审查完成，结论如下。"), JSON.stringify(lines));
	assert.equal(lines.includes("Thinking..."), false, JSON.stringify(lines));
});

check("回放清理不动已记录耗时的标签", () => {
	const realNow = Date.now;
	let now = 1000;
	Date.now = () => now;
	try {
		const reply = assistantRow({ thinking: "想一想", text: "结论如下。" });
		const mode = fakeMode([reply]);
		trackThinking({ type: "message_start", message: { role: "assistant" } });
		now = 2400;
		trackThinking({
			type: "message_update",
			message: { role: "assistant", content: [{ type: "thinking", thinking: "想一想" }] },
		});
		finishMessage(mode, {
			type: "message_end",
			message: {
				role: "assistant",
				stopReason: "stop",
				content: [{ type: "thinking", thinking: "想一想" }, { type: "text", text: "结论如下。" }],
			},
		});

		clearReplayedThoughtLabels(mode.chatContainer);
		const rendered = plain(reply.render(WIDTH)).join("\n");
		assert.ok(rendered.includes("Thought for 1s"), rendered);
	} finally {
		Date.now = realNow;
	}
});

check("回放清理后 Pi 再设一次全局标签，占位不复活", () => {
	assert.equal(installToolRunGroups(), true);
	const reply = assistantRow({ thinking: "想一想", text: "结论如下。" });
	const chat = new Container();
	chat.addChild(reply);
	const mode = { chatContainer: chat, hideThinkingBlock: true, ui: { requestRender() {} } };
	clearReplayedThoughtLabels(chat);

	// `/reload` 后 minimal-tools 在 session_start 再设一次标签，Pi 写回每个顶层消息。
	const setLabel = (
		InteractiveMode.prototype as unknown as {
			setHiddenThinkingLabel: (this: typeof mode, label?: string) => void;
		}
	).setHiddenThinkingLabel;
	setLabel.call(mode, "\x1b[0mThinking...");

	const rendered = plain(reply.render(WIDTH)).join("\n");
	assert.equal(rendered.includes("Thinking..."), false, rendered);
	assert.ok(rendered.includes("结论如下。"), rendered);
});

check("流式中的占位标签不被清掉", () => {
	const streaming = new AssistantMessageComponent(undefined, true, getMarkdownTheme(), "Thinking...", 1, []);
	streaming.updateContent(
		{ content: [{ type: "thinking", thinking: "正在想" }], stopReason: undefined } as never,
		true,
	);
	const chat = new Container();
	chat.addChild(streaming);
	clearReplayedThoughtLabels(chat);

	const rendered = plain(streaming.render(WIDTH)).join("\n");
	assert.ok(rendered.includes("Thinking..."), rendered);
});

check("收尾回复的耗时并入上方摘要，收起态不再多一行标签", () => {
	const realNow = Date.now;
	let now = 1000;
	Date.now = () => now;
	try {
		const mode = fakeMode([assistantRow({ thinking: "先看看" }), finishedBash("c1", "ls"), finishedBash("c2", "pwd")]);
		groupToolRuns(mode);
		groupSilentTurns(mode);

		const final = assistantRow({ thinking: "补充说明", text: "已经修好了。" });
		mode.chatContainer.addChild(final);

		trackThinking({ type: "message_start", message: { role: "assistant" } });
		now = 1500;
		trackThinking({
			type: "message_update",
			message: { role: "assistant", content: [{ type: "thinking", thinking: "补充说明" }] },
		});
		now = 2400;
		finishMessage(mode, {
			type: "message_end",
			message: {
				role: "assistant",
				stopReason: "stop",
				content: [
					{ type: "thinking", thinking: "补充说明" },
					{ type: "text", text: "已经修好了。" },
				],
			},
		});

		const summaries = summariesOf(mode);
		assert.equal(summaries.length, 1);
		assert.equal(summaries[0]!.children.includes(final), false, "最终回复不并入摘要");
		assert.equal(mode.chatContainer.children.at(-1), final, "最终回复留在摘要下方");
		const lines = plain(summaries[0]!.render(WIDTH));
		assert.equal(lines[1]!.trimStart(), "Thought for 1s, ran 2 Bash commands");
		const reply = plain(final.render(WIDTH)).join("\n");
		assert.ok(reply.includes("已经修好了。"), reply);
		assert.equal(reply.includes("Thought for"), false, "耗时只在摘要行上，收起态只剩正文");
	} finally {
		Date.now = realNow;
	}
});

check("上方没有摘要时，收尾回复保留自己的耗时标签", () => {
	const realNow = Date.now;
	let now = 1000;
	Date.now = () => now;
	try {
		const mode = fakeMode([]);
		const final = assistantRow({ thinking: "想一想", text: "就是这些。" });
		mode.chatContainer.addChild(final);

		trackThinking({ type: "message_start", message: { role: "assistant" } });
		now = 1500;
		trackThinking({
			type: "message_update",
			message: { role: "assistant", content: [{ type: "thinking", thinking: "想一想" }] },
		});
		now = 2400;
		finishMessage(mode, {
			type: "message_end",
			message: {
				role: "assistant",
				stopReason: "stop",
				content: [
					{ type: "thinking", thinking: "想一想" },
					{ type: "text", text: "就是这些。" },
				],
			},
		});

		const reply = plain(final.render(WIDTH)).join("\n");
		assert.ok(reply.includes("Thought for 1s"), reply);
	} finally {
		Date.now = realNow;
	}
});

check("回复后面紧跟提示行时，耗时照样并进上方摘要", () => {
	const mode = fakeMode([assistantRow({}), finishedBash("c1", "ls"), finishedBash("c2", "pwd")]);
	groupToolRuns(mode);
	groupSilentTurns(mode, { thoughtMsFor: () => 2000 });

	const final = assistantRow({ thinking: "补充说明", text: "已经修好了。" });
	mode.chatContainer.addChild(final);
	// Pi 在 message_end 里追加的 cache miss 提示排在回复后面。
	mode.chatContainer.addChild(new Text("Cache miss after 5m idle", 1, 0));
	finishMessage(mode, {
		type: "message_end",
		message: {
			role: "assistant",
			stopReason: "stop",
			content: [
				{ type: "thinking", thinking: "补充说明" },
				{ type: "text", text: "已经修好了。" },
			],
		},
	});

	assert.equal(
		plain(summariesOf(mode)[0]!.render(WIDTH))[1]!.trimStart(),
		"Thought for 4s, ran 2 Bash commands",
	);
	assert.equal(plain(final.render(WIDTH)).join("\n").includes("Thought for"), false);
});

check("重扫后收尾回复的耗时仍只算一次", () => {
	const mode = fakeMode([assistantRow({}), finishedBash("c1", "ls"), finishedBash("c2", "pwd")]);
	groupToolRuns(mode);
	groupSilentTurns(mode, { thoughtMsFor: () => 2000 });

	const final = assistantRow({ thinking: "补充说明", text: "已经修好了。" });
	mode.chatContainer.addChild(final);
	finishMessage(mode, {
		type: "message_end",
		message: {
			role: "assistant",
			stopReason: "stop",
			content: [
				{ type: "thinking", thinking: "补充说明" },
				{ type: "text", text: "已经修好了。" },
			],
		},
	});

	const before = summariesOf(mode)[0]!;
	assert.equal(plain(before.render(WIDTH))[1]!.trimStart(), "Thought for 4s, ran 2 Bash commands");

	// 重扫复用同一实例，认领的耗时只算一次。
	groupSilentTurns(mode, { thoughtMsFor: () => 2000 });
	const after = summariesOf(mode)[0]!;
	assert.equal(after, before, "区间未变时复用同一实例");
	assert.equal(plain(after.render(WIDTH))[1]!.trimStart(), "Thought for 4s, ran 2 Bash commands");
	assert.equal(plain(final.render(WIDTH)).join("\n").includes("Thought for"), false);
});

check("收尾回复的思考正文随摘要收起隐去，展开后跟随 Pi 设置", () => {
	const realNow = Date.now;
	let now = 1000;
	Date.now = () => now;
	try {
		const mode = fakeMode([finishedBash("c1", "ls"), finishedBash("c2", "pwd")]);
		groupToolRuns(mode);
		groupSilentTurns(mode);

		const final = assistantRow({ thinking: "收尾的思考", text: "已经修好了。", hideThinkingBlock: false });
		mode.chatContainer.addChild(final);
		trackThinking({ type: "message_start", message: { role: "assistant" } });
		now = 2400;
		trackThinking({
			type: "message_update",
			message: { role: "assistant", content: [{ type: "thinking", thinking: "收尾的思考" }] },
		});
		finishMessage(mode, {
			type: "message_end",
			message: {
				role: "assistant",
				stopReason: "stop",
				content: [
					{ type: "thinking", thinking: "收尾的思考" },
					{ type: "text", text: "已经修好了。" },
				],
			},
		});

		const summary = summariesOf(mode)[0]!;
		const rendered = () => plain(mode.chatContainer.render(WIDTH)).join("\n");
		assert.equal(rendered().includes("收尾的思考"), false, "收起态思考正文不占行");
		summary.setExpanded(true);
		assert.ok(rendered().includes("收尾的思考"), "展开后显示思考正文");
		summary.setPiThinkingHidden(true);
		assert.equal(rendered().includes("收尾的思考"), false, "Pi 隐藏思考时展开态也不显示");
	} finally {
		Date.now = realNow;
	}
});

check("stop 但带工具调用的回复不交出耗时，标签留在自己身上", () => {
	const realNow = Date.now;
	let now = 1000;
	Date.now = () => now;
	try {
		const mode = fakeMode([finishedBash("c1", "ls"), finishedBash("c2", "pwd")]);
		groupToolRuns(mode);
		groupSilentTurns(mode);

		const reply = assistantRow({ thinking: "还要再查", text: "先跑一下。" });
		mode.chatContainer.addChild(reply);
		trackThinking({ type: "message_start", message: { role: "assistant" } });
		now = 2400;
		trackThinking({
			type: "message_update",
			message: { role: "assistant", content: [{ type: "thinking", thinking: "还要再查" }] },
		});
		// 部分 provider 归一化可能留下「stop 但带工具调用」的消息。
		finishMessage(mode, {
			type: "message_end",
			message: {
				role: "assistant",
				stopReason: "stop",
				content: [
					{ type: "thinking", thinking: "还要再查" },
					{ type: "text", text: "先跑一下。" },
					{ type: "toolCall", id: "c3" },
				],
			},
		});

		const summary = summariesOf(mode)[0]!;
		assert.equal(
			plain(summary.render(WIDTH))[1]!.trimStart(),
			"ran 2 Bash commands",
			"耗时不属于上方摘要",
		);
		assert.ok(
			plain(reply.render(WIDTH)).join("\n").includes("Thought for 1s"),
			"标签留在回复自己身上",
		);
	} finally {
		Date.now = realNow;
	}
});

check("连续静默轮次合并成一行摘要，耗时按轮累加", () => {
	const mode = fakeMode([
		assistantRow({ thinking: "看看目录" }),
		finishedBash("c1", "ls"),
		finishedBash("c2", "pwd"),
		assistantRow({ thinking: "再看看文件" }),
		finishedBash("c3", "cat a"),
		finishedBash("c4", "cat b"),
	]);
	groupToolRuns(mode);
	groupSilentTurns(mode, { thoughtMsFor: () => 1500 });

	assert.equal(mode.chatContainer.children.length, 1);
	const summary = summariesOf(mode)[0]!;
	const lines = plain(summary.render(WIDTH));
	assert.equal(lines.length, 2);
	assert.equal(lines[1]!.trimStart(), "Thought for 3s, ran 4 Bash commands");
});

check("多轮摘要展开后是完整时间线", () => {
	const mode = fakeMode([
		assistantRow({ thinking: "第一轮" }),
		finishedBash("c1", "ls"),
		finishedBash("c2", "pwd"),
		assistantRow({ thinking: "第二轮" }),
		finishedBash("c3", "cat a"),
		finishedBash("c4", "cat b"),
	]);
	groupToolRuns(mode);
	groupSilentTurns(mode);
	const summary = summariesOf(mode)[0]!;
	summary.setExpanded(true);

	const lines = plain(summary.render(WIDTH));
	assert.equal(lines[0], "");
	assert.equal(lines[1]!.trimStart(), "ran 4 Bash commands");
	// 耗时已在摘要行，展开的静默轮次不再重复显示占位标签。
	assert.equal(lines.filter((line) => line.includes("Thinking...")).length, 0, JSON.stringify(lines));
	// 折叠内仍有两组各自的摘要行。
	assert.equal(lines.filter((line) => line.trimStart().startsWith("ran 2 Bash commands")).length, 2);
	assert.ok(lines.length > 8, JSON.stringify(lines));
});

check("展开摘要不为已计入的静默轮次重复显示耗时标签", () => {
	const silent = assistantRow({ thinking: "想一想" });
	applyThoughtLabel(silent, 1500);
	const mode = fakeMode([
		silent,
		finishedBash("c1", "ls"),
		assistantRow({}),
		finishedBash("c2", "pwd"),
	]);
	groupToolRuns(mode);
	groupSilentTurns(mode, { thoughtMsFor: (item) => (item === silent ? 1500 : undefined) });

	const summary = summariesOf(mode)[0]!;
	summary.setExpanded(true);
	const lines = plain(summary.render(WIDTH));
	assert.equal(lines[1]!.trimStart(), "Thought for 2s, ran 2 Bash commands");
	assert.equal(lines.filter((line) => line.includes("Thought for 2s")).length, 1, JSON.stringify(lines));
});

check("请求开头带文本的回复留在摘要外，它引发的工具并入同一行", () => {
	const text = assistantRow({ text: "我先看看目录" });
	const mode = fakeMode([
		text,
		finishedBash("c1", "ls"),
		finishedBash("c2", "pwd"),
		assistantRow({}),
		finishedBash("c3", "cat a"),
		finishedBash("c4", "cat b"),
	]);
	groupToolRuns(mode);
	groupSilentTurns(mode, { thoughtMsFor: (item) => (item === text ? 2000 : 3000) });

	assert.equal(mode.chatContainer.children.length, 2);
	assert.equal(mode.chatContainer.children[0], text);
	const summary = summariesOf(mode)[0]!;
	assert.equal(summary.children.includes(text), false, "带文本的回复不进入折叠");
	assert.equal(plain(summary.render(WIDTH))[1]!.trimStart(), "Thought for 5s, ran 4 Bash commands");
});

check("带文本回复的耗时并入摘要后，不再单独显示耗时标签", () => {
	const text = assistantRow({ thinking: "想一想", text: "我先看看目录" });
	applyThoughtLabel(text, 2000);
	const mode = fakeMode([
		text,
		finishedBash("c1", "ls"),
		assistantRow({}),
		finishedBash("c2", "pwd"),
	]);
	groupToolRuns(mode);
	groupSilentTurns(mode, { thoughtMsFor: (item) => (item === text ? 2000 : undefined) });

	const summary = summariesOf(mode)[0]!;
	assert.equal(plain(summary.render(WIDTH))[1]!.trimStart(), "Thought for 2s, ran 2 Bash commands");
	assert.equal(plain(text.render(WIDTH)).join("\n").includes("Thought for 2s"), false, "标签不应与摘要行重复");
});

check("只有一条工具调用时也合成一行摘要", () => {
	const text = assistantRow({ thinking: "想一想", text: "我先看看目录" });
	applyThoughtLabel(text, 2000);
	const mode = fakeMode([text, finishedBash("c1", "ls")]);
	groupToolRuns(mode);
	groupSilentTurns(mode, { thoughtMsFor: (item) => (item === text ? 2000 : undefined) });

	assert.equal(summariesOf(mode).length, 1);
	assert.equal(
		plain(summariesOf(mode)[0]!.render(WIDTH))[1]!.trimStart(),
		"Thought for 2s, ran 1 Bash command",
	);
	assert.equal(plain(text.render(WIDTH)).join("\n").includes("Thought for 2s"), false);
});

check("单条工具调用与思考合成一行摘要，消息标记不再单独占行", () => {
	const think = assistantRow({ thinking: "看一眼图片" });
	applyThoughtLabel(think, 1000);
	const row = finish(toolRow("read", "r1", { path: "a.png" }));
	const mode = fakeMode([think, row]);
	groupToolRuns(mode);
	groupSilentTurns(mode, { thoughtMsFor: (item) => (item === think ? 1000 : undefined) });

	const summaries = summariesOf(mode);
	assert.equal(summaries.length, 1);
	const lines = plain(summaries[0]!.render(WIDTH));
	assert.equal(lines.length, 2, JSON.stringify(lines));
	assert.equal(lines[1]!.trimStart(), "Thought for 1s, ran 1 Read call");
});

check("同一请求的工具段随轮次增长合入同一行摘要", () => {
	const text = assistantRow({ text: "我先看看目录" });
	const elapsed = (item: unknown) => (item === text ? 1000 : undefined);
	const mode = fakeMode([text, finishedBash("c1", "ls"), finishedBash("c2", "pwd")]);
	groupToolRuns(mode);
	groupSilentTurns(mode, { thoughtMsFor: elapsed });
	assert.equal(summariesOf(mode).length, 1);
	assert.equal(
		plain(summariesOf(mode)[0]!.render(WIDTH))[1]!.trimStart(),
		"Thought for 1s, ran 2 Bash commands",
	);

	mode.chatContainer.addChild(assistantRow({}));
	mode.chatContainer.addChild(finishedBash("c3", "id"));
	mode.chatContainer.addChild(finishedBash("c4", "date"));
	groupToolRuns(mode);
	groupSilentTurns(mode, { thoughtMsFor: elapsed });

	assert.equal(summariesOf(mode).length, 1);
	assert.equal(mode.chatContainer.children[0], text);
	assert.equal(
		plain(summariesOf(mode)[0]!.render(WIDTH))[1]!.trimStart(),
		"Thought for 1s, ran 4 Bash commands",
	);
});

check("执行中：所有调用收成一行，文案用进行时", () => {
	const running = bashRow("c3", "sleep 5");
	const mode = fakeMode([
		assistantRow({ thinking: "先看目录" }),
		finishedBash("c1", "ls"),
		finishedBash("c2", "pwd"),
		assistantRow({}),
		running,
	]);
	groupToolRuns(mode);
	groupSilentTurns(mode, { thoughtMsFor: () => 1500 });

	const summaries = summariesOf(mode);
	assert.equal(summaries.length, 1);
	assert.equal(summaries[0]!.children.includes(running), true, "执行中的行也进入摘要");
	assert.equal(mode.chatContainer.children.length, 1, "执行中也只有一行摘要");
	const lines = plain(summaries[0]!.render(WIDTH));
	assert.equal(lines.length, 3, `收起态：空行 + 摘要 + 正在跑的那一条\n${JSON.stringify(lines)}`);
	assert.equal(lines[1]!.trimStart(), "Thought for 3s, running 3 Bash commands");
	assert.equal(lines[2]!.trimStart(), '└ bash command="sleep 5"', "子行显示正在跑的那条调用");
});

check("流式中的静默轮次不把区间切成两行", () => {
	const streaming = streamingRow({ thinking: "再看看测试" });
	const mode = fakeMode([
		assistantRow({ text: "先看目录" }),
		finishedBash("c1", "ls"),
		finishedBash("c2", "pwd"),
		streaming,
		bashRow("c3", "npm test"),
	]);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	assert.equal(isSilentTurn(streaming), true, "流式中的消息按当前内容判定");
	const summaries = summariesOf(mode);
	assert.equal(summaries.length, 1, "流式中的静默轮次不是硬边界");
	assert.equal(mode.chatContainer.children.length, 2, "正文 + 一行摘要");
	assert.equal(
		plain(summaries[0]!.render(WIDTH))[1]!.trimStart(),
		"running 3 Bash commands",
		"已完成的与还在跑的同在一句里",
	);
});

check("流式中不改流式消息的占位标签与思考开关", () => {
	const streaming = streamingRow({ thinking: "正在看目录" });
	const mode = fakeMode([streaming, bashRow("c1", "npm test")]);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	const internals = internalsOf(streaming);
	assert.equal(mode.chatContainer.children.length, 1, "消息收进摘要，行数不增");
	assert.equal(internals.hiddenThinkingLabel, "Thinking...", "占位标签留到消息结束");
	assert.equal(internals.hideThinkingBlock, false, "不改它自己的思考开关");
});

check("正文出现后把它拆到摘要之上", () => {
	const streaming = streamingRow({ thinking: "先看目录" });
	const mode = fakeMode([streaming, bashRow("c1", "ls")]);
	groupToolRuns(mode);
	groupSilentTurns(mode);
	assert.equal(mode.chatContainer.children.length, 1, "还没有正文时收在摘要里");

	streaming.updateContent(
		{
			content: [
				{ type: "thinking", thinking: "先看目录" },
				{ type: "text", text: "我看到了两个问题" },
			],
			stopReason: undefined,
		} as never,
		true,
	);
	groupSilentTurns(mode);

	const children = mode.chatContainer.children;
	assert.equal(children.length, 2, "正文把它从区间里拆出来");
	assert.equal(children[0], streaming, "正文渲染在摘要之前");
	assert.equal(
		plain(children[1]!.render(WIDTH))[1]!.trimStart(),
		"running 1 Bash command",
	);
	assert.equal(internalsOf(streaming).hiddenThinkingLabel, "Thinking...", "占位仍归 Pi");
});

check("收起态显示正在跑的那一条调用，结束后收起", () => {
	const running = bashRow("c1", "npm test");
	const mode = fakeMode([assistantRow({}), finishedBash("c2", "ls"), running]);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	const summary = summariesOf(mode)[0]!;
	const lines = plain(summary.render(WIDTH));
	assert.equal(lines.length, 3, JSON.stringify(lines));
	assert.equal(lines[2]!.trimStart(), '└ bash command="npm test"');

	finish(running);
	groupToolRuns(mode);
	groupSilentTurns(mode);
	const done = plain(summariesOf(mode)[0]!.render(WIDTH));
	assert.equal(done.length, 2, `全部结束后只剩摘要行\n${JSON.stringify(done)}`);
});

check("并行时子行取发起顺序里的第一条调用", () => {
	const first = bashRow("c1", "npm test");
	const second = toolRow("read", "c2", { path: "a.ts" });
	const mode = fakeMode([first, second]);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	const lines = plain(summariesOf(mode)[0]!.render(WIDTH));
	assert.equal(lines.length, 3, JSON.stringify(lines));
	assert.equal(lines[2]!.trimStart(), '└ bash command="npm test"');
});

check("子行圆点与 message-marks 的工具圆点同色", () => {
	// 两个扩展可单独安装，各自持有一份绿色；改一处必须同步另一处。
	assert.deepEqual(TOOL_MARKER_COLOR, SUCCESS_MARKER_COLOR);
});

check("收起态子行：行首圆点绿色，正文 dim", () => {
	const theme = {
		fg: (token: string, text: string) => `<${token}>${text}</>`,
		style: (text: string, options: { fg?: { r: number; g: number; b: number } }) =>
			options.fg ? `<rgb(${options.fg.r},${options.fg.g},${options.fg.b})>${text}</>` : text,
		getFgAnsi: () => "",
	};
	const install = (value: unknown) =>
		extend({
			on(_event: string, handler: (...args: any[]) => void) {
				handler({}, { hasUI: true, ui: { theme: value, setEditorComponent() {} } });
			},
		} as any);
	try {
		install(theme);
		const running = bashRow("c1", "npm test");
		// `message-marks` 在主行首插的圆点：直接用带圆点的一行模拟它的渲染结果。
		running.render = (() => ["● bash npm test"]) as never;
		const mode = fakeMode([assistantRow({}), running]);
		groupToolRuns(mode);
		groupSilentTurns(mode);

		assert.equal(
			summariesOf(mode)[0]!.render(WIDTH)[2],
			"<dim>  └ </><rgb(78,186,101)>●</><dim> bash npm test</>",
		);
	} finally {
		// 透传主题：后续断言看到的仍是纯文本。
		install({ fg: (_token: string, text: string) => text, style: (text: string) => text, getFgAnsi: () => "" });
	}
});

check("执行中重扫不拆散已有摘要，展开状态跟到新实例", () => {
	const mode = fakeMode([assistantRow({}), finishedBash("c1", "ls"), finishedBash("c2", "pwd")]);
	groupToolRuns(mode);
	groupSilentTurns(mode);
	summariesOf(mode)[0]!.setExpanded(true);

	const running = bashRow("c3", "npm test");
	mode.chatContainer.addChild(assistantRow({}));
	mode.chatContainer.addChild(running);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	const rebuilt = summariesOf(mode);
	assert.equal(rebuilt.length, 1, "摘要不应被拆回组与散行");
	assert.equal(rebuilt[0]!.expanded, true, "重建后保留展开状态");
	assert.equal(rebuilt[0]!.children.includes(running), true, "执行中的行同在一行摘要里");

	groupSilentTurns(mode);
	assert.equal(summariesOf(mode)[0], rebuilt[0], "区间未变化时复用实例");
});

check("第一个调用出现就收成一行，不先占一行再收起", () => {
	const running = bashRow("c1", "npm test");
	const mode = fakeMode([assistantRow({}), running]);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	const summaries = summariesOf(mode);
	assert.equal(summaries.length, 1);
	assert.equal(mode.chatContainer.children.length, 1, "执行中也只有一行摘要");
	assert.equal(plain(summaries[0]!.render(WIDTH))[1]!.trimStart(), "running 1 Bash command");
});

check("执行中的改动行收进摘要，收起态仍逐条渲染", () => {
	const edit = toolRow("edit", "e1", { path: "a.ts" });
	const mode = fakeMode([
		assistantRow({}),
		finishedBash("c1", "ls"),
		finishedBash("c2", "pwd"),
		assistantRow({}),
		edit,
	]);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	const summaries = summariesOf(mode);
	assert.equal(summaries.length, 1);
	assert.equal(mode.chatContainer.children.length, 1, "容器里只有摘要行");
	assert.equal(summaries[0]!.children.includes(edit), true, "改动行同在一行摘要里");
	const lines = plain(summaries[0]!.render(WIDTH));
	assert.equal(lines[1]!.trimStart(), "ran 2 Bash commands");
	assert.ok(lines.length > 2, "收起态下改动行仍逐条渲染");
});

check("并行调用中先结束的调用不改变行数", () => {
	const slow = bashRow("c3", "sleep 5");
	const fast = bashRow("c4", "ls");
	const mode = fakeMode([
		assistantRow({}),
		finishedBash("c1", "ls"),
		finishedBash("c2", "pwd"),
		assistantRow({}),
		slow,
		fast,
	]);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	const summaries = summariesOf(mode);
	assert.equal(summaries.length, 1);
	assert.equal(mode.chatContainer.children.length, 1, "四条调用也只占一行摘要");
	assert.equal(
		plain(summaries[0]!.render(WIDTH))[1]!.trimStart(),
		"running 4 Bash commands",
		"执行中统计全部调用",
	);

	finish(fast);
	groupToolRuns(mode);
	groupSilentTurns(mode);
	assert.equal(
		plain(summariesOf(mode)[0]!.render(WIDTH))[1]!.trimStart(),
		"running 4 Bash commands",
		"还有调用在跑，行数不变",
	);
	assert.equal(summaries[0]!.children.includes(fast), true);
	assert.equal(summaries[0]!.children.includes(slow), true);
	assert.equal(mode.chatContainer.children.length, 1, "先结束的调用也不另起一行");

	finish(slow);
	groupToolRuns(mode);
	groupSilentTurns(mode);
	assert.equal(mode.chatContainer.children.length, 1);
	assert.equal(plain(summariesOf(mode)[0]!.render(WIDTH))[1]!.trimStart(), "ran 4 Bash commands");
});

check("并行调用按发起顺序汇总，先结束的调用不改变顺序", () => {
	const read = toolRow("read", "r1", { path: "a.ts" });
	const bash = finish(bashRow("b1", "ls"));
	const mode = fakeMode([assistantRow({}), read, bash]);
	groupToolRuns(mode);
	groupSilentTurns(mode);
	assert.equal(
		plain(summariesOf(mode)[0]!.render(WIDTH))[1]!.trimStart(),
		"running 1 Read call, 1 Bash command",
		"执行中的调用也计入摘要",
	);

	finish(read);
	groupToolRuns(mode);
	groupSilentTurns(mode);
	const summary = summariesOf(mode)[0]!;
	assert.equal(
		plain(summary.render(WIDTH))[1]!.trimStart(),
		"ran 1 Read call, 1 Bash command",
		"摘要按发起顺序汇总",
	);
	assert.ok(
		summary.children.indexOf(read) < summary.children.indexOf(bash),
		"展开时间线保持发起顺序",
	);
});

check("三条并行调用逆序结束时，摘要仍按发起顺序汇总", () => {
	const read = toolRow("read", "r1", { path: "a.ts" });
	const grep = toolRow("grep", "g1", { pattern: "x" });
	const bash = finish(bashRow("b1", "ls"));
	const mode = fakeMode([assistantRow({}), read, grep, bash]);
	groupToolRuns(mode);
	groupSilentTurns(mode);
	assert.equal(
		plain(summariesOf(mode)[0]!.render(WIDTH))[1]!.trimStart(),
		"running 1 Read call, 1 Grep call, 1 Bash command",
		"执行中的调用也计入摘要",
	);

	// 结束顺序与发起顺序相反：bash 已结束，接着 grep，最后 read。
	for (const row of [grep, read]) {
		finish(row);
		groupToolRuns(mode);
		groupSilentTurns(mode);
	}
	const summary = summariesOf(mode)[0]!;
	assert.equal(
		plain(summary.render(WIDTH))[1]!.trimStart(),
		"ran 1 Read call, 1 Grep call, 1 Bash command",
	);
	assert.deepEqual(summary.children.slice(1), [read, grep, bash], "展开时间线保持发起顺序");
});

check("执行中的改动行与已完成的工具行并存", () => {
	const bash = finish(bashRow("b1", "ls"));
	const edit = toolRow("edit", "e1", { path: "a.ts" });
	const mode = fakeMode([assistantRow({}), bash, edit]);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	const summary = summariesOf(mode)[0]!;
	assert.equal(plain(summary.render(WIDTH))[1]!.trimStart(), "ran 1 Bash command");
	assert.equal(summary.children.includes(edit), true, "改动行同在一行摘要里");
	assert.equal(mode.chatContainer.children.length, 1, "容器里只有摘要行");

	finish(edit);
	groupToolRuns(mode);
	groupSilentTurns(mode);
	const rebuilt = summariesOf(mode)[0]!;
	assert.equal(rebuilt.children.includes(edit), true);
	assert.equal(mode.chatContainer.children.length, 1);
});

check("摘要之后追加的执行中行直接并入同一行摘要", () => {
	const bash = finish(bashRow("b1", "ls"));
	const mode = fakeMode([assistantRow({}), bash]);
	groupToolRuns(mode);
	groupSilentTurns(mode);
	assert.equal(plain(summariesOf(mode)[0]!.render(WIDTH))[1]!.trimStart(), "ran 1 Bash command");

	// 模拟 Pi 在 `tool_execution_start` 时把新工具行追加到容器末尾。
	const next = toolRow("read", "r1", { path: "a.ts" });
	mode.chatContainer.addChild(assistantRow({}));
	mode.chatContainer.addChild(next);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	const rebuilt = summariesOf(mode)[0]!;
	assert.equal(rebuilt.children.includes(next), true, "执行中的行直接并入摘要");
	assert.equal(mode.chatContainer.children.length, 1, "容器里仍然只有一行摘要");
	assert.equal(
		plain(rebuilt.render(WIDTH))[1]!.trimStart(),
		"running 1 Bash command, 1 Read call",
	);
});

check("执行中切到展开后，工具结束重建仍按发起顺序且保持展开", () => {
	const bash = finish(bashRow("b1", "ls"));
	const read = toolRow("read", "r1", { path: "a.ts" });
	const mode = fakeMode([assistantRow({}), bash, read]);
	groupToolRuns(mode);
	groupSilentTurns(mode);
	summariesOf(mode)[0]!.setExpanded(true);

	finish(read);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	const summary = summariesOf(mode)[0]!;
	assert.equal(summary.expanded, true);
	assert.deepEqual(summary.children.slice(1), [bash, read], "按发起顺序铺开");
});

check("多个摘要并存时，执行中行收进自己那一行摘要", () => {
	const firstRun = finish(bashRow("b1", "ls"));
	const running = bashRow("b2", "pwd");
	const user = () => new UserMessageComponent("继续", getMarkdownTheme(), 1);
	const mode = fakeMode([assistantRow({}), firstRun, user(), assistantRow({}), running]);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	const first = summariesOf(mode)[0]!;
	assert.equal(plain(first.render(WIDTH))[1]!.trimStart(), "ran 1 Bash command");
	assert.equal(mode.chatContainer.children.length, 3, "两个请求各一行摘要，用户消息在中间");
	assert.equal(
		plain(summariesOf(mode)[1]!.render(WIDTH))[1]!.trimStart(),
		"running 1 Bash command",
	);

	finish(running);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	const summaries = summariesOf(mode);
	assert.equal(summaries.length, 2, "两个请求各一行摘要");
	assert.equal(summaries[0], first, "前一个区间未变化，实例复用");
	assert.equal(plain(summaries[1]!.render(WIDTH))[1]!.trimStart(), "ran 1 Bash command");
	assert.equal(mode.chatContainer.children.at(-1), summaries[1], "后一个区间收成一行");
});

check("工具结束后并入同一行摘要", () => {
	const running = bashRow("c3", "npm test");
	const mode = fakeMode([
		assistantRow({}),
		finishedBash("c1", "ls"),
		finishedBash("c2", "pwd"),
		assistantRow({}),
		running,
	]);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	finish(running);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	const summaries = summariesOf(mode);
	assert.equal(summaries.length, 1);
	assert.equal(mode.chatContainer.children.length, 1);
	assert.equal(plain(summaries[0]!.render(WIDTH))[1]!.trimStart(), "ran 3 Bash commands");
});

check("请求中间的正文把区间分段，每段各一行摘要", () => {
	const answer = assistantRow({ text: "我发现了问题" });
	const mode = fakeMode([
		assistantRow({}),
		finishedBash("c1", "ls"),
		finishedBash("c2", "pwd"),
		assistantRow({}),
		finishedBash("c3", "id"),
		finishedBash("c4", "date"),
		answer,
		assistantRow({}),
		finishedBash("c5", "cat a"),
		finishedBash("c6", "cat b"),
		assistantRow({}),
		finishedBash("c7", "grep x"),
		finishedBash("c8", "grep y"),
	]);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	const summaries = summariesOf(mode);
	assert.equal(summaries.length, 2, "正文之后的调用另起一行摘要");
	assert.equal(plain(summaries[0]!.render(WIDTH))[1]!.trimStart(), "ran 4 Bash commands");
	assert.equal(
		plain(summaries[1]!.render(WIDTH))[1]!.trimStart(),
		"ran 4 Bash commands",
		"正文之后的两段静默轮次仍合入同一行",
	);
	assert.deepEqual(mode.chatContainer.children, [summaries[0], answer, summaries[1]], "正文留在两行摘要之间");
	assert.ok(
		plain(mode.chatContainer.render(WIDTH)).join("\n").includes("我发现了问题"),
		"正文在收起态可见",
	);
});

check("正文之后的调用另起摘要，正文的耗时只计入下面那一行", () => {
	const text = assistantRow({ thinking: "想一想", text: "我发现了问题" });
	applyThoughtLabel(text, 2000);
	const mode = fakeMode([
		assistantRow({}),
		finishedBash("c1", "ls"),
		finishedBash("c2", "pwd"),
		text,
		finishedBash("c3", "cat a"),
		finishedBash("c4", "cat b"),
	]);
	groupToolRuns(mode);
	groupSilentTurns(mode, { thoughtMsFor: (item) => (item === text ? 2000 : undefined) });

	const [before, after] = summariesOf(mode);
	assert.equal(plain(before!.render(WIDTH))[1]!.trimStart(), "ran 2 Bash commands");
	assert.equal(plain(after!.render(WIDTH))[1]!.trimStart(), "Thought for 2s, ran 2 Bash commands");
	assert.equal(plain(text.render(WIDTH)).join("\n").includes("Thought for"), false, "耗时只出现在下面那行摘要");
});

check("用户消息作为边界，两侧各自折叠", () => {
	const user = () => new UserMessageComponent("继续", getMarkdownTheme(), 1);
	const mode = fakeMode([
		assistantRow({}),
		finishedBash("c1", "ls"),
		finishedBash("c2", "pwd"),
		assistantRow({}),
		finishedBash("c3", "id"),
		finishedBash("c4", "date"),
		user(),
		assistantRow({}),
		finishedBash("c5", "ls"),
		finishedBash("c6", "pwd"),
		assistantRow({}),
		finishedBash("c7", "id"),
		finishedBash("c8", "date"),
	]);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	assert.equal(summariesOf(mode).length, 2);
	assert.equal(mode.chatContainer.children.length, 3);
});

check("报错与中断的轮次留在摘要外，工具段仍各自折叠", () => {
	const failed = assistantRow({ stopReason: "error" });
	const aborted = assistantRow({ stopReason: "aborted" });
	const mode = fakeMode([
		failed,
		finishedBash("c1", "ls"),
		finishedBash("c2", "pwd"),
		aborted,
		finishedBash("c3", "id"),
		finishedBash("c4", "date"),
	]);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	const summaries = summariesOf(mode);
	assert.equal(summaries.length, 2);
	assert.ok(summaries.every((summary) => !summary.children.includes(failed)));
	assert.ok(summaries.every((summary) => !summary.children.includes(aborted)));
	assert.equal(mode.chatContainer.children.includes(failed), true);
	assert.equal(mode.chatContainer.children.includes(aborted), true);
});

check("报错与中断的前置消息保留自己的耗时标签", () => {
	for (const stopReason of ["error", "aborted"]) {
		const failed = assistantRow({ stopReason, thinking: "出错了" });
		applyThoughtLabel(failed, 3000);
		const mode = fakeMode([failed, finishedBash("c1", "ls"), finishedBash("c2", "pwd")]);
		groupToolRuns(mode);
		groupSilentTurns(mode, { thoughtMsFor: (item) => (item === failed ? 3000 : undefined) });

		const summary = summariesOf(mode)[0]!;
		assert.equal(plain(summary.render(WIDTH))[1]!.trimStart(), "ran 2 Bash commands", stopReason);
		assert.ok(
			plain(failed.render(WIDTH)).join("\n").includes("Thought for 3s"),
			`${stopReason}: 标签应保留`,
		);
	}
});

check("单条工具行组成的静默轮次同样折叠", () => {
	const mode = fakeMode([
		assistantRow({}),
		finishedBash("c1", "ls"),
		assistantRow({}),
		finishedBash("c2", "pwd"),
	]);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	const summaries = summariesOf(mode);
	assert.equal(summaries.length, 1);
	assert.equal(plain(summaries[0]!.render(WIDTH))[1]!.trimStart(), "ran 2 Bash commands");
});

check("edit 不计入摘要行的工具段，仍逐条渲染", () => {
	const edit = finish(toolRow("edit", "e1", { path: "a.ts" }));
	const mode = fakeMode([
		assistantRow({}),
		edit,
		assistantRow({}),
		finishedBash("c1", "ls"),
		finishedBash("c2", "pwd"),
	]);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	const summaries = summariesOf(mode);
	assert.equal(summaries.length, 1);
	assert.equal(plain(summaries[0]!.render(WIDTH))[1]!.trimStart(), "ran 2 Bash commands");
	assert.equal(summaries[0]!.children.includes(edit), true);
});

check("edit / write 参与区间但不被摘要行代表，收起时逐条渲染", () => {
	const edit = finish(toolRow("edit", "e1", { path: "a.ts" }));
	const mode = fakeMode([
		assistantRow({}),
		finishedBash("c1", "ls"),
		finishedBash("c2", "pwd"),
		edit,
		assistantRow({}),
		finishedBash("c3", "id"),
		finishedBash("c4", "date"),
	]);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	const summaries = summariesOf(mode);
	assert.equal(summaries.length, 1);
	assert.equal(summaries[0]!.children.includes(edit), true);
	const lines = plain(summaries[0]!.render(WIDTH));
	// 摘要行只统计普通调用，改动内容在下面逐条显式。
	assert.equal(lines[1]!.trimStart(), "ran 4 Bash commands");
	assert.ok(
		lines.some((line) => line.includes("path=\"a.ts\"")),
		JSON.stringify(lines),
	);
});

check("skill 调用不并入摘要行，技能名始终可见", () => {
	const skill = finish(toolRow("skill", "s1", { name: "write" }));
	const mode = fakeMode([assistantRow({}), skill, finishedBash("c1", "ls"), finishedBash("c2", "pwd")]);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	const summaries = summariesOf(mode);
	assert.equal(summaries.length, 1);
	const lines = plain(summaries[0]!.render(WIDTH));
	// 摘要行只统计普通调用，技能加载在下面逐条显式。
	assert.equal(lines[1]!.trimStart(), "ran 2 Bash commands");
	assert.ok(
		lines.some((line) => line.includes('name="write"')),
		JSON.stringify(lines),
	);
});

check("只有一次 skill 调用时不生成摘要行", () => {
	const skill = finish(toolRow("skill", "s1", { name: "write" }));
	const mode = fakeMode([assistantRow({}), skill]);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	assert.equal(summariesOf(mode).length, 0);
	assert.equal(mode.chatContainer.children.includes(skill), true);
});

check("subagent 调用不并入摘要行，子代理行始终可见", () => {
	const subagent = finish(toolRow(SUBAGENT_TOOL_NAME, "a1", { agent: "scout" }));
	const mode = fakeMode([assistantRow({}), subagent, finishedBash("c1", "ls"), finishedBash("c2", "pwd")]);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	const summaries = summariesOf(mode);
	assert.equal(summaries.length, 1);
	const lines = plain(summaries[0]!.render(WIDTH));
	// 摘要行只统计普通调用，子代理的 token 与输出在下面逐条显示。
	assert.equal(lines[1]!.trimStart(), "ran 2 Bash commands");
	assert.ok(
		lines.some((line) => line.includes('agent="scout"')),
		JSON.stringify(lines),
	);
});

check("只有一次 subagent 调用时不生成摘要行", () => {
	const subagent = finish(toolRow(SUBAGENT_TOOL_NAME, "a1", { agent: "scout" }));
	const mode = fakeMode([assistantRow({}), subagent]);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	assert.equal(summariesOf(mode).length, 0);
	assert.equal(mode.chatContainer.children.includes(subagent), true);
});

check("codemode 调用不并入摘要行，调用行始终可见", () => {
	const code = finish(toolRow("codemode", "cm1", { code: "return 42" }));
	const mode = fakeMode([assistantRow({}), code, finishedBash("c1", "ls"), finishedBash("c2", "pwd")]);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	const summaries = summariesOf(mode);
	assert.equal(summaries.length, 1);
	const lines = plain(summaries[0]!.render(WIDTH));
	// 摘要行只统计普通调用，codemode 的脚本与嵌套调用在下面逐条显示。
	assert.equal(lines[1]!.trimStart(), "ran 2 Bash commands");
	assert.ok(
		lines.some((line) => line.includes('code="return 42"')),
		JSON.stringify(lines),
	);
});

check("只有 codemode 调用时不生成摘要行", () => {
	const first = finish(toolRow("codemode", "cm1", { code: "return 1" }));
	const second = finish(toolRow("codemode", "cm2", { code: "return 2" }));
	const mode = fakeMode([assistantRow({}), first, second]);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	assert.equal(summariesOf(mode).length, 0);
	assert.ok(mode.chatContainer.children.includes(first));
	assert.ok(mode.chatContainer.children.includes(second));
});

check("执行中的 codemode 不计入摘要行，也不出现在 └ 子行中", () => {
	const runningCode = toolRow("codemode", "cm1", { code: "await tools.bash({ command: 'ls' })" });
	const mode = fakeMode([assistantRow({}), runningCode, finishedBash("c1", "ls")]);
	groupToolRuns(mode);
	groupSilentTurns(mode);

	const summaries = summariesOf(mode);
	assert.equal(summaries.length, 1);
	const lines = plain(summaries[0]!.render(WIDTH));
	assert.equal(lines[1]!.trimStart(), "ran 1 Bash command");
	assert.ok(
		!lines.some((line) => line.includes("└")),
		JSON.stringify(lines),
	);
	assert.ok(
		lines.some((line) => line.includes("codemode")),
		JSON.stringify(lines),
	);
});

/** `pi-web-access` 默认注册的四个工具；上游改名后这里与 `SOLO_TOOLS` 同时失效。 */
const WEB_ACCESS_TOOLS = ["web_search", "source_check", "fetch_content", "get_search_content"];

check("pi-web-access 的四个工具不并入摘要行，调用行始终可见", () => {
	for (const name of WEB_ACCESS_TOOLS) {
		const web = finish(toolRow(name, "w1", { query: "rust async programming" }));
		const mode = fakeMode([assistantRow({}), web, finishedBash("c1", "ls"), finishedBash("c2", "pwd")]);
		groupToolRuns(mode);
		groupSilentTurns(mode);

		const summaries = summariesOf(mode);
		assert.equal(summaries.length, 1, name);
		const lines = plain(summaries[0]!.render(WIDTH));
		// 摘要行只统计普通调用，搜索、核查与抓取在下面逐条显示。
		assert.equal(lines[1]!.trimStart(), "ran 2 Bash commands", name);
		assert.ok(
			lines.some((line) => line.includes('query="rust async programming"')),
			`${name}: ${JSON.stringify(lines)}`,
		);
	}
});

check("只有 pi-web-access 调用时不生成摘要行", () => {
	for (const name of WEB_ACCESS_TOOLS) {
		// 连续两条同类调用：单轮聚合同样不收。
		const first = finish(toolRow(name, "w1", { query: "rust" }));
		const second = finish(toolRow(name, "w2", { query: "async" }));
		const mode = fakeMode([assistantRow({}), first, second]);
		groupToolRuns(mode);
		groupSilentTurns(mode);

		assert.equal(summariesOf(mode).length, 0, name);
		assert.ok(mode.chatContainer.children.includes(first), name);
		assert.ok(mode.chatContainer.children.includes(second), name);
	}
});

check("重复折叠复用实例并保留展开状态", () => {
	const mode = fakeMode([
		assistantRow({}),
		finishedBash("c1", "ls"),
		finishedBash("c2", "pwd"),
		assistantRow({}),
		finishedBash("c3", "id"),
		finishedBash("c4", "date"),
	]);
	groupToolRuns(mode);
	groupSilentTurns(mode);
	const first = summariesOf(mode)[0]!;
	first.setExpanded(true);

	groupSilentTurns(mode);
	assert.equal(summariesOf(mode)[0], first);
	assert.equal(first.expanded, true);

	mode.chatContainer.addChild(assistantRow({}));
	mode.chatContainer.addChild(finishedBash("c5", "ls"));
	mode.chatContainer.addChild(finishedBash("c6", "pwd"));
	groupSilentTurns(mode);

	const second = summariesOf(mode)[0]!;
	assert.notEqual(second, first);
	assert.equal(second.expanded, true);
	assert.ok(plain(second.render(WIDTH))[1]!.includes("6 Bash commands"));
});

check("Ctrl+O 的展开态传递到多轮摘要内的工具行", () => {
	const mode = fakeMode([
		assistantRow({}),
		finishedBash("c1", "ls"),
		finishedBash("c2", "pwd"),
		assistantRow({}),
		finishedBash("c3", "id"),
		finishedBash("c4", "date"),
	]);
	groupToolRuns(mode);
	groupSilentTurns(mode);
	const summary = summariesOf(mode)[0]!;
	summary.setExpanded(true);

	for (const child of summary.children) {
		if (child instanceof ToolRunGroup) assert.equal(child.expanded, true);
	}
});

check("思考结束后隐藏思考标签显示实际耗时", () => {
	// 与摘要行同一套秒数换算。
	assert.equal(thoughtLabel(1500).endsWith("Thought for 2s"), true, thoughtLabel(1500));
	assert.equal(thoughtLabel(200).endsWith("Thought for 1s"), true, thoughtLabel(200));
	assert.ok(thoughtLabel(1500).startsWith("\x1b[0m"), "需重置 pi 的斜体包裹");
	assert.equal(describeRun(["bash", "bash"], 1500), "Thought for 2s, ran 2 Bash commands");

	const assistant = assistantRow({ thinking: "想一想" });
	assert.ok(plain(assistant.render(WIDTH)).join("\n").includes("Thinking..."), "初始为占位标签");
	applyThoughtLabel(assistant, 1500);
	const lines = plain(assistant.render(WIDTH)).join("\n");
	assert.ok(lines.includes("Thought for 2s"), lines);
	assert.equal(lines.includes("Thinking..."), false, lines);
});

check("收起态点击改动行交给行自己处理", () => {
	const edit = finish(toolRow("edit", "e1", { path: "a.ts" }));
	let forwarded: number | undefined;
	(edit as any).handleMouse = (event: any) => {
		forwarded = event.y;
		return { handled: true };
	};
	const mode = fakeMode([
		assistantRow({}),
		finishedBash("c1", "ls"),
		finishedBash("c2", "pwd"),
		edit,
		assistantRow({}),
		finishedBash("c3", "id"),
		finishedBash("c4", "date"),
	]);
	groupToolRuns(mode);
	groupSilentTurns(mode);
	const summary = summariesOf(mode)[0]!;

	// 行内坐标：空行(0) + 摘要行(1) 之后是改动行。
	const lines = plain(summary.render(WIDTH));
	const editY = lines.findIndex((line) => line.includes("a.ts"));
	assert.ok(editY > 1, JSON.stringify(lines));
	summary.handleMouse({ type: "click", button: "left", x: 3, y: editY, height: 1 } as any);
	assert.equal(forwarded, editY - 2, "应转发到改动行自身坐标");
	assert.equal(summary.expanded, false, "摘要不应跟着折起");

	// 只有摘要行负责折起。
	summary.handleMouse({ type: "click", button: "left", x: 3, y: 1, height: 1 } as any);
	assert.equal(summary.expanded, true);
});

check("收起态点击空行不切换摘要，只有摘要行切换", () => {
	const mode = fakeMode([assistantRow({}), finishedBash("c1", "ls"), finishedBash("c2", "pwd")]);
	groupToolRuns(mode);
	groupSilentTurns(mode);
	const summary = summariesOf(mode)[0]!;

	const lines = plain(summary.render(WIDTH));
	assert.equal(lines.length, 2, JSON.stringify(lines));
	summary.handleMouse({ type: "click", button: "left", x: 3, y: 0, height: 1 } as any);
	assert.equal(summary.expanded, false, "点击空行不应展开摘要");

	summary.handleMouse({ type: "click", button: "left", x: 3, y: 1, height: 1 } as any);
	assert.equal(summary.expanded, true, "点击摘要行应展开");
});

check("单轮工具组同样只有摘要行负责切换", () => {
	let renders = 0;
	const group = new ToolRunGroup({
		rows: [finishedBash("c1", "ls"), finishedBash("c2", "pwd")] as any,
		toolNames: ["bash", "bash"],
		expanded: false,
		theme: () => undefined,
		requestRender: () => renders++,
	});

	group.render(WIDTH);
	group.handleMouse({ type: "click", button: "left", x: 3, y: 0, height: 2 } as any);
	assert.equal(group.expanded, false, "点击空行不应展开");

	group.handleMouse({ type: "click", button: "left", x: 3, y: 1, height: 2 } as any);
	assert.equal(group.expanded, true, "点击摘要行应展开");
	assert.equal(renders, 1);
});

check("展开态重建后新纳入的工具组也展开", () => {
	const group = (ids: [string, string], expanded: boolean) =>
		new ToolRunGroup({
			rows: [finishedBash(ids[0], ids[0]), finishedBash(ids[1], ids[1])] as any,
			toolNames: ["bash", "bash"],
			expanded,
			theme: () => undefined,
			requestRender() {},
		});

	const next = group(["y1", "y2"], false);
	const summary = new ToolRunSummary({
		items: [group(["x1", "x2"], true), next],
		expanded: true,
		theme: () => undefined,
		requestRender() {},
	});
	assert.equal(next.expanded, true, "新纳入的组应继承展开态");
	const lines = plain(summary.render(WIDTH));
	for (const id of ["x1", "y1"]) {
		assert.equal(lines.filter((line) => line.includes(`command: ${id}`)).length, 1, JSON.stringify(lines));
	}

	// 收起态的摘要不传播展开。
	const collapsed = group(["z1", "z2"], false);
	new ToolRunSummary({ items: [collapsed], expanded: false, theme: () => undefined, requestRender() {} });
	assert.equal(collapsed.expanded, false);
});

check("正文之后的调用另起一行摘要，耗时按段累加", () => {
	const first = assistantRow({ thinking: "先确认", text: "主人，先确认源目录和技能目录的现状。" });
	const silent = assistantRow({ thinking: "查一下" });
	const second = assistantRow({ thinking: "再看", text: "主人，创建符号链接需要管理员权限。" });
	applyThoughtLabel(first, 2000);
	applyThoughtLabel(silent, 900);
	applyThoughtLabel(second, 900);
	const mode = fakeMode([
		first,
		finishedBash("c1", "ls"),
		silent,
		finishedBash("c2", "mklink"),
		second,
	]);
	groupToolRuns(mode);
	const elapsed = new Map<unknown, number>([
		[first, 2000],
		[silent, 900],
		[second, 900],
	]);
	groupSilentTurns(mode, { thoughtMsFor: (item) => elapsed.get(item) });

	const summary = summariesOf(mode)[0]!;
	assert.deepEqual(mode.chatContainer.children, [first, summary, second], "正文把两行摘要分开");
	// 第一段摘要累加区间前那条回复与区间内静默轮次的耗时。
	assert.equal(plain(summary.render(WIDTH))[1]!.trimStart(), "Thought for 3s, ran 2 Bash commands");
	assert.equal(plain(first.render(WIDTH)).join("\n").includes("Thought for"), false, "耗时已在摘要行");
	// 收尾回复的耗时由 `finishMessage` 交给上方摘要；这里直接重扫，标签留在自己身上。
	assert.ok(plain(second.render(WIDTH)).join("\n").includes("Thought for 1s"));
});

check("收起时隐去思考正文，展开后按 Pi 设置显示", () => {
	const answer = assistantRow({ thinking: "折叠里的思考", text: "正文", hideThinkingBlock: false });
	const summary = new ToolRunSummary({
		items: [answer],
		expanded: false,
		theme: () => undefined,
		requestRender() {},
	});
	const shown = () => plain(summary.render(WIDTH)).join("\n").includes("折叠里的思考");

	assert.equal(shown(), false);
	assert.ok(plain(summary.render(WIDTH)).join("\n").includes("正文"));
	summary.setExpanded(true);
	assert.equal(shown(), true);
	summary.setExpanded(false);
	assert.equal(shown(), false);
});

check("Pi 切换隐藏思考时，展开态跟随实例开关、收起态始终隐去", () => {
	assert.equal(installToolRunGroups(), true);
	const answer = assistantRow({ thinking: "折叠里的思考", text: "正文", hideThinkingBlock: false });
	const chat = new Container();
	const summary = new ToolRunSummary({
		items: [answer],
		expanded: true,
		theme: () => undefined,
		requestRender() {},
	});
	chat.addChild(summary);

	// Pi 1.6.0 调 `updateThinkingBlockVisibility()` 时不传参数；开关在实例字段上。
	const mode = { hideThinkingBlock: true, chatContainer: chat, ui: { requestRender() {} } };
	const update = (
		InteractiveMode.prototype as unknown as { updateThinkingBlockVisibility: (this: typeof mode) => void }
	).updateThinkingBlockVisibility;
	const shown = () => plain(summary.render(WIDTH)).join("\n").includes("折叠里的思考");

	update.call(mode);
	assert.equal(
		(answer as unknown as { hideThinkingBlock: boolean }).hideThinkingBlock,
		true,
		"展开态应跟随 Pi 的隐藏设置",
	);
	assert.equal(shown(), false);

	mode.hideThinkingBlock = false;
	update.call(mode);
	assert.equal((answer as unknown as { hideThinkingBlock: boolean }).hideThinkingBlock, false);
	assert.equal(shown(), true);

	// 收起后与 Pi 的设置无关：摘要行代表思考。
	summary.setExpanded(false);
	assert.equal(shown(), false);
	mode.hideThinkingBlock = false;
	update.call(mode);
	assert.equal(shown(), false);
});

check("重复安装接管仍成功且不叠加处理", () => {
	assert.equal(installToolRunGroups(), true);
	assert.equal(installToolRunGroups(), true);
	const mode = fakeMode([finishedBash("r1", "ls"), finishedBash("r2", "pwd")]);
	refreshToolRuns(mode);

	assert.equal(mode.chatContainer.children.length, 1);
	assert.equal(plain(summariesOf(mode)[0]!.render(WIDTH))[1]!.trimStart(), "ran 2 Bash commands");
});

const ORIGINAL_HANDLE_EVENT_KEY = Symbol.for("pi-toolkit.tool-run-groups.handle-event");

/**
 * 按真实顺序驱动 `handleEvent`：把 Pi 侧的原始实现换成“往容器里追加工具行”，
 * wrapper 再走一遍自己的聚合逻辑。
 */
/** `dispatchEvents` 会临时换掉原型方法：并发跑会互相踩踏，统一排成一条队。 */
let dispatchQueue: Promise<unknown> = Promise.resolve();

async function dispatchEvents(
	mode: ReturnType<typeof fakeMode>,
	events: unknown[],
	createRow: (event: { type?: string; [key: string]: unknown }) => unknown,
	after?: (event: unknown) => void,
	gapMs = 0,
): Promise<void> {
	const run = dispatchQueue.then(() => runDispatch(mode, events, createRow, after, gapMs));
	dispatchQueue = run.catch(() => undefined);
	return run;
}

async function runDispatch(
	mode: ReturnType<typeof fakeMode>,
	events: unknown[],
	createRow: (event: { type?: string; [key: string]: unknown }) => unknown,
	after?: (event: unknown) => void,
	gapMs = 0,
): Promise<void> {
	const prototype = InteractiveMode.prototype as unknown as Record<PropertyKey, unknown> & {
		handleEvent: (event: unknown) => Promise<void>;
	};
	// wrapper 在安装时把原始方法绑进闭包，所以要先清掉已保存的版本再安装。
	const savedHandler = prototype.handleEvent;
	const savedOriginal = prototype[ORIGINAL_HANDLE_EVENT_KEY];
	delete prototype[ORIGINAL_HANDLE_EVENT_KEY];
	prototype.handleEvent = async function (this: typeof mode, event: unknown) {
		const row = createRow(event as { type?: string });
		if (row) this.chatContainer!.addChild(row as never);
	};
	try {
		assert.equal(installToolRunGroups(), true);
		for (const event of events) {
			await prototype.handleEvent.call(mode, event);
			after?.(event);
			// 思考耗时按真实时钟累计：需要拉开间隔的用例由调用方指定。
			if (gapMs > 0) await new Promise((resolve) => setTimeout(resolve, gapMs));
		}
	} finally {
		prototype.handleEvent = savedHandler;
		if (savedOriginal === undefined) delete prototype[ORIGINAL_HANDLE_EVENT_KEY];
		else prototype[ORIGINAL_HANDLE_EVENT_KEY] = savedOriginal;
	}
}

check("工具一出现就收成一行：流式与执行开始", async () => {
	const rows = new Map<string, ToolExecutionComponent>();
	const mode = fakeMode([assistantRow({})]);
	const rowsOf = (event: { type?: string; [key: string]: unknown }) => {
		const parts = (event.message as { content?: Array<{ type?: string; id?: string; name?: string }> } | undefined)
			?.content ?? [];
		for (const part of parts) {
			if (part.type !== "toolCall" || !part.id || rows.has(part.id)) continue;
			rows.set(part.id, toolRow(String(part.name), part.id));
			return rows.get(part.id);
		}
		if (event.type === "tool_execution_start") {
			const id = String(event.toolCallId);
			if (rows.has(id)) return undefined;
			rows.set(id, toolRow(String(event.toolName), id));
			return rows.get(id);
		}
		return undefined;
	};

	const call = (id: string, name: string, command: string) => ({ type: "toolCall", id, name, arguments: { command } });
	await dispatchEvents(
		mode,
		[
			{ type: "message_start", message: { role: "assistant", content: [] } },
			{ type: "message_update", message: { role: "assistant", content: [call("c1", "bash", "ls")] } },
			{
				type: "message_update",
				message: { role: "assistant", content: [call("c1", "bash", "ls"), call("c2", "bash", "pwd")] },
			},
			{ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "ls" } },
			{ type: "tool_execution_start", toolCallId: "c2", toolName: "bash", args: { command: "pwd" } },
		],
		rowsOf,
	);

	const summaries = summariesOf(mode);
	assert.equal(summaries.length, 1);
	assert.equal(mode.chatContainer.children.length, 1, "两个调用也只占一行摘要");
	assert.equal(
		plain(summaries[0]!.render(WIDTH))[1]!.trimStart(),
		"running 2 Bash commands",
	);

	// 场景 2：`tool_execution_start` 直接出现，同样立刻收成一行。
	const started = fakeMode([assistantRow({})]);
	await dispatchEvents(
		started,
		[{ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "npm test" } }],
		() => bashRow("c1", "npm test"),
	);

	const startedSummaries = summariesOf(started);
	assert.equal(startedSummaries.length, 1);
	assert.equal(started.chatContainer.children.length, 1, "执行中也只有一行摘要");
	assert.equal(plain(startedSummaries[0]!.render(WIDTH))[1]!.trimStart(), "running 1 Bash command");
});

check("事件流里正文一到就重扫，把消息从摘要里拆出来", async () => {
	const streaming = streamingRow({ thinking: "先看目录" });
	const mode = fakeMode([streaming]);
	const render = (event: { type?: string; [key: string]: unknown }) => {
		if (event.type === "message_update") streaming.updateContent(event.message as never, true);
		if (event.type !== "tool_execution_start") return undefined;
		return bashRow(String(event.toolCallId), "npm test");
	};
	const counts: number[] = [];
	await dispatchEvents(
		mode,
		[
			{ type: "message_start", message: { role: "assistant", content: [] } },
			{
				type: "message_update",
				message: { role: "assistant", content: [{ type: "thinking", thinking: "先看目录" }] },
			},
			{ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "npm test" } },
			{
				type: "message_update",
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "先看目录" },
						{ type: "text", text: "我看到了两个问题" },
					],
				},
			},
		],
		render,
		() => counts.push(mode.chatContainer.children.length),
	);

	assert.equal(counts[2], 1, "只有思考时收成一行摘要");
	assert.equal(counts.at(-1), 2, "正文出现后重扫，把它拆成两行");
	const children = mode.chatContainer.children;
	assert.equal(children[0], streaming, "正文渲染在摘要之前");
	assert.ok(children[1] instanceof ToolRunSummary);
});

check("流式期间就被收进摘要的静默轮次，耗时仍计入摘要行", async () => {
	// 复刻 Pi 的真实顺序：`message_start` 建组件，`message_update` 带 toolCall 时立刻挂工具行，
	// 静默轮次因此在 `message_end` 之前就已经在摘要里。
	let streaming: AssistantMessageComponent | undefined;
	const rows = new Map<string, ToolExecutionComponent>();
	const call = (id: string) => ({ type: "toolCall", id, name: "bash", arguments: { command: "npm test" } });
	const createRow = (event: { type?: string; [key: string]: unknown }) => {
		if (event.type === "message_start") {
			streaming = streamingRow();
			return streaming;
		}
		if (event.type === "message_update") {
			streaming!.updateContent(event.message as never, true);
			const content =
				(event.message as { content?: Array<{ type?: string; id?: string; name?: string }> }).content ?? [];
			for (const part of content) {
				if (part.type !== "toolCall" || !part.id || rows.has(part.id)) continue;
				const row = toolRow(String(part.name), part.id, { command: "npm test" });
				rows.set(part.id, row);
				return row;
			}
			return undefined;
		}
		if (event.type === "message_end") {
			streaming!.updateContent(event.message as never, false);
			return undefined;
		}
		if (event.type === "tool_execution_end") {
			finish(rows.get(String(event.toolCallId))!);
		}
		return undefined;
	};

	const mode = fakeMode([]);
	const thinking = { type: "thinking", thinking: "跑测试" };
	await dispatchEvents(
		mode,
		[
			{ type: "message_start", message: { role: "assistant", content: [] } },
			{ type: "message_update", message: { role: "assistant", content: [thinking] } },
			{ type: "message_update", message: { role: "assistant", content: [thinking, call("c1")] } },
			{
				type: "message_end",
				message: { role: "assistant", stopReason: "toolUse", content: [thinking, call("c1")] },
			},
			{ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", result: {} },
		],
		createRow,
		undefined,
		12,
	);

	assert.equal(mode.chatContainer.children.length, 1, "静默轮次与工具行收在一行摘要里");
	assert.ok(mode.chatContainer.children[0] instanceof ToolRunSummary);
	assert.equal(
		plain(mode.chatContainer.children[0]!.render(WIDTH))[1]!.trimStart(),
		"Thought for 1s, ran 1 Bash command",
		"耗时记在那条已经收进摘要的消息上，摘要行才拿得到",
	);
});

check("只含空白的首个正文片段不算正文出现，后到的正文仍被拆出去", async () => {
	let streaming: AssistantMessageComponent | undefined;
	const createRow = (event: { type?: string; [key: string]: unknown }) => {
		if (event.type === "message_start") {
			streaming = streamingRow();
			return streaming;
		}
		if (event.type === "message_update") {
			streaming!.updateContent(event.message as never, true);
			return undefined;
		}
		if (event.type === "tool_execution_start") return bashRow(String(event.toolCallId), "npm test");
		return undefined;
	};
	const mode = fakeMode([]);
	const thinking = { type: "thinking", thinking: "先看目录" };
	await dispatchEvents(
		mode,
		[
			{ type: "message_start", message: { role: "assistant", content: [] } },
			{ type: "message_update", message: { role: "assistant", content: [thinking] } },
			{ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "npm test" } },
			{
				type: "message_update",
				message: { role: "assistant", content: [thinking, { type: "text", text: "\n" }] },
			},
			{
				type: "message_update",
				message: { role: "assistant", content: [thinking, { type: "text", text: "我看到了两个问题" }] },
			},
		],
		createRow,
	);

	const children = mode.chatContainer.children;
	assert.equal(children.length, 2, "正文到达后把它从摘要里拆出来");
	assert.equal(children[0], streaming, "正文渲染在摘要之前");
});

check("执行中：开始时间由事件记录，结束事件清掉", async () => {
	let row: ToolExecutionComponent | undefined;
	const createRow = (event: { type?: string; [key: string]: unknown }) => {
		if (event.type !== "tool_execution_start") return undefined;
		row = toolRow("bash", String(event.toolCallId), { command: "rg -n TODO src", description: "搜索源码中的 TODO 标记" });
		return row;
	};
	const mode = fakeMode([]);
	await dispatchEvents(
		mode,
		[
			{
				type: "tool_execution_start",
				toolCallId: "e1",
				toolName: "bash",
				args: { command: "rg -n TODO src", description: "搜索源码中的 TODO 标记" },
			},
		],
		createRow,
	);
	assert.equal(
		bashDescription(asRow(row!), Date.now() + ACTIVITY_DELAY_MS),
		"搜索源码中的 TODO 标记",
		"wrapper 在 tool_execution_start 记下了开始时间",
	);

	// 摘要行读的是同一份记录：把开始时间提到阈值之前，验证渲染路径。
	markExecutionStart("e1", Date.now() - ACTIVITY_DELAY_MS - 1);
	assert.equal(plain(summariesOf(mode)[0]!.render(WIDTH))[1]!.trimStart(), "running 搜索源码中的 TODO 标记");

	await dispatchEvents(mode, [{ type: "tool_execution_end", toolCallId: "e1", toolName: "bash", result: {} }], createRow);
	assert.equal(
		bashDescription(asRow(row!), Date.now() + ACTIVITY_DELAY_MS),
		undefined,
		"tool_execution_end 清掉了开始时间",
	);
});

finishSuite();
