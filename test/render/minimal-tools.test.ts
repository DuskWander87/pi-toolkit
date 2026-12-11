/**
 * minimal-tools 渲染逻辑验证：直接调用扩展注册的 renderCall / renderResult，断言渲染出的字符串。
 *
 * 运行：npm test
 */
import assert from "node:assert";
import { homedir } from "node:os";
import chalk from "chalk";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { backgroundAnsi, Box, stripTerminalSequences, Text, visibleWidth } from "@earendil-works/pi-tui";
import extend, { formatToolName } from "../../extensions/render/minimal-tools/index.ts";
import { check, finish } from "../harness.ts";

const usedColors = new Set<string>();
const theme = {
	appearance: "dark",
	fg(name: string, text: string) {
		usedColors.add(`fg:${name}`);
		return text;
	},
	bg(name: string, text: string) {
		usedColors.add(`bg:${name}`);
		return text;
	},
	bold(text: string) {
		return text;
	},
	style(text: string, opts: { fg?: string }) {
		usedColors.add(`style:${opts.fg}`);
		return text;
	},
};

type Resolver = (name: string, next: () => unknown) => any;
let resolver: Resolver | undefined;
let hiddenThinkingLabel: string | undefined;
const eventHandlers = new Map<string, (...args: any[]) => unknown>();

extend({
	registerToolRenderer(r: Resolver) {
		resolver = r;
	},
	on(event: string, handler: (...args: any[]) => void) {
		eventHandlers.set(event, handler);
		if (event === "session_start") {
			handler(
				{},
				{
					ui: {
						setHiddenThinkingLabel: (v: string) => (hiddenThinkingLabel = v),
						theme: { getFgAnsi: () => "\x1b[38;2;153;153;153m" },
					},
				},
			);
		}
	},
} as any);

function renderers(name: string, base?: unknown) {
	return resolver!(name, () => base);
}

/** outputPad 运行时默认值为 1（settings.outputPad 非 0）。 */
const PAD = 1;

function ctx(overrides: Record<string, unknown> = {}) {
	return {
		args: {},
		toolCallId: "call-1",
		invalidate() {},
		state: {},
		cwd: process.cwd(),
		executionStarted: true,
		argsComplete: true,
		isPartial: false,
		expanded: false,
		showImages: true,
		isError: false,
		durationMs: 163,
		outputPad: PAD,
		keyHint: (key: string, description: string) => `ctrl+o ${description}`,
		...overrides,
	};
}

/** 渲染并去掉行尾填充空格；保留行首缩进，用于校验对齐。 */
function text(component: any): string {
	return component
		.render(200)
		.map((line: string) => line.replace(/\s+$/, ""))
		.join("\n");
}

/** 去掉行首空白，便于断言内容。 */
function dedent(value: string): string {
	return value
		.split("\n")
		.map((line) => line.replace(/^\s+/, ""))
		.join("\n");
}

console.log("== 行首缩进（outputPad=1） ==");
{
	const r = renderers("bash");
	const done = ctx();
	console.log(
		JSON.stringify({
			summary: text(r.renderResult({ content: [] }, { expanded: false, isPartial: false }, theme, done)),
			running: text(r.renderResult({ content: [] }, { expanded: false, isPartial: true }, theme, ctx({ isPartial: true, durationMs: undefined }))),
			call: text(r.renderCall({ command: "echo hi" }, theme, ctx({ isPartial: true, durationMs: undefined }))),
		}),
	);
}

// ---------------------------------------------------------------- 0. 工具展示名（大驼峰）
check("formatToolName 把注册名转为大驼峰，ls / codemode 用惯例拼写", () => {
	const cases: Array<[string, string]> = [
		["bash", "Bash"],
		["read", "Read"],
		["write", "Write"],
		["edit", "Edit"],
		["grep", "Grep"],
		["find", "Find"],
		["ls", "LS"],
		["LS", "LS"],
		["codemode", "CodeMode"],
		["weird-tool", "WeirdTool"],
		["source_check", "SourceCheck"],
		["web_search", "WebSearch"],
		["readFile", "ReadFile"],
		["ReadFile", "ReadFile"],
		["getHTTPResponse", "GetHTTPResponse"],
		["mcp__context7__query-docs", "McpContext7QueryDocs"],
		["fs.read_file", "FsReadFile"],
		["github:create_issue", "GithubCreateIssue"],
		["ns/sub_tool", "NsSubTool"],
		["_leading__trailing-", "LeadingTrailing"],
		["---", "---"],
		["", ""],
		["查天气", "查天气"],
		["constructor", "Constructor"],
		["Constructor", "Constructor"],
		["__proto__", "Proto"],
		["toString", "ToString"],
	];
	for (const [input, expected] of cases) {
		assert.equal(formatToolName(input), expected, input);
	}
});

// ---------------------------------------------------------------- 1. 运行中
check("bash 执行中：只有调用行，结果行不占行", () => {
	const r = renderers("bash");
	const running = ctx({ isPartial: true, durationMs: undefined, args: { command: "sleep 5" } });
	assert.equal(dedent(text(r.renderCall({ command: "sleep 5" }, theme, running))), "Bash sleep 5");
	assert.equal(
		text(r.renderResult({ content: [] }, { expanded: false, isPartial: true }, theme, running)),
		"",
		"运行中不再另占一行",
	);
});


// ---------------------------------------------------------------- 2. 超长命令截断
check("bash 超长命令（150 字符）截断为 100 字符 + 省略号", () => {
	const r = renderers("bash");
	const call = dedent(text(r.renderCall({ command: "x".repeat(150) }, theme, ctx({ isPartial: true, durationMs: undefined }))));
	assert.ok(call.endsWith("…"), `未截断: ...${call.slice(-6)}`);
	assert.equal(call.slice("Bash ".length).length, 101, `正文长度 ${call.slice("Bash ".length).length}`);
});

// ---------------------------------------------------------------- 3. 多行命令单行化
check("bash 多行命令压成单行", () => {
	const r = renderers("bash");
	const call = dedent(
		text(r.renderCall({ command: "echo 1\necho 2\n\n  echo 3\t" }, theme, ctx({ isPartial: true, durationMs: undefined }))),
	);
	assert.equal(call, "Bash echo 1 echo 2 echo 3");
});

// ---------------------------------------------------------------- 4. 结束收起
check("bash 结束后收起：调用行让位，只留一行 `Bash <命令>`", () => {
	const r = renderers("bash");
	const done = ctx({ args: { command: "echo hi" } });
	assert.equal(text(r.renderCall({ command: "echo hi" }, theme, done)), "", "收起态调用行应让位给摘要行");
	assert.equal(
		dedent(text(r.renderResult({ content: [{ type: "text", text: "hi" }] }, { expanded: false, isPartial: false }, theme, done))),
		"Bash echo hi",
	);
});

// ---------------------------------------------------------------- 5. 出错
check("bash 出错：命令行保留 + 错误块 + 空行压缩", () => {
	usedColors.clear();
	const r = renderers("bash");
	const failed = ctx({ isError: true, durationMs: 12 });
	assert.equal(dedent(text(r.renderCall({ command: "false" }, theme, failed))), "Bash false");
	assert.ok(usedColors.has("fg:toolTitle"), "调用行未用 toolTitle 着色");

	usedColors.clear();
	const result = text(
		r.renderResult({ content: [{ type: "text", text: "boom\n\n\n\ntrailing" }] }, { expanded: false, isPartial: false }, theme, failed),
	);
	assert.ok(!/\n\s*\n\s*\n/.test(dedent(result)), `出现连续空行: ${JSON.stringify(result)}`);
	assert.equal(dedent(result).replace(/\n+/g, "\n"), "boom\ntrailing");
	assert.ok(usedColors.has("fg:error"), "错误输出未用 error 着色");
	assert.ok(usedColors.has("bg:toolPendingBg"), "错误块缺少背景色");
});

// ---------------------------------------------------------------- 6. 展开
check("bash 展开：标题行在外，正文独占块", () => {
	const r = renderers("bash");
	const expanded = ctx({ durationMs: 90, expanded: true, args: { command: "ls -la" } });
	assert.equal(dedent(text(r.renderCall({ command: "ls -la" }, theme, expanded))), "Bash ls -la");
	const result = text(r.renderResult({ content: [{ type: "text", text: "a\nb" }] }, { expanded: true, isPartial: false }, theme, expanded));
	assert.equal(dedent(result), "a\nb");
});

// ---------------------------------------------------------------- 7. 收起摘要
check("各工具收起：一行 `调用行 · 量化`，调用行让位", () => {
	const cases: Array<[string, any, Record<string, unknown>, string]> = [
		["read", { content: [{ type: "text", text: "l1\nl2\nl3" }] }, { args: { path: "src/a.ts" } }, "Read src/a.ts · 3 lines"],
		["read", { content: [{ type: "text", text: "only" }] }, { args: { path: "a.ts" } }, "Read a.ts · 1 line"],
		["grep", { content: [{ type: "text", text: "m1\nm2" }] }, { args: { pattern: "TODO" } }, "Grep /TODO/ · 2 matches"],
		["grep", { content: [{ type: "text", text: "m1" }] }, { args: { pattern: "TODO" } }, "Grep /TODO/ · 1 match"],
		["find", { content: [{ type: "text", text: "f1" }] }, { args: { pattern: "*.ts" } }, "Find *.ts · 1 file"],
		["ls", { content: [{ type: "text", text: "a\nb\nc" }] }, {}, "LS . · 3 entries"],
		["ls", { content: [{ type: "text", text: "a" }] }, { args: { path: "src" } }, "LS src · 1 entry"],
	];
	for (const [name, result, overrides, expected] of cases) {
		const r = renderers(name);
		const context = ctx(overrides);
		assert.equal(
			dedent(text(r.renderResult(result, { expanded: false, isPartial: false }, theme, context))),
			expected,
			name,
		);
		assert.equal(text(r.renderCall(context.args, theme, context)), "", `${name}: 收起态调用行应让位`);
	}
});

check("历史回放的收起态只留结果行", () => {
	// Pi 的回放路径只调 `setExpanded` 与 `updateResult`，不调 `markExecutionStarted` /
	// `setArgsComplete`，两个字段都是 `false`；渲染器不能把它当成「正在跑」。
	const cases: Array<[string, Record<string, unknown>, string]> = [
		["bash", { command: "npm test" }, "Bash npm test"],
		["read", { path: "src/a.ts" }, "Read src/a.ts · 3 lines"],
		["weird-tool", { script: "Get-Process" }, "WeirdTool Get-Process · 3 lines"],
	];
	for (const [name, args, summary] of cases) {
		const r = renderers(name);
		const context = ctx({ executionStarted: false, argsComplete: false, args });
		assert.equal(text(r.renderCall(args, theme, context)), "", `${name}: 回放态调用行应让位`);
		assert.equal(
			dedent(text(r.renderResult({ content: [{ type: "text", text: "a\nb\nc" }] }, { expanded: false, isPartial: false }, theme, context))),
			summary,
			name,
		);
	}
});

check("实时流程里参数已齐、工具尚未开始时调用行仍在", () => {
	const pending = ctx({ executionStarted: false, argsComplete: true });
	assert.equal(dedent(text(renderers("bash").renderCall({ command: "npm test" }, theme, pending))), "Bash npm test");
});

check("收起摘要的量化用 dim，标题沿用 toolTitle / accent", () => {
	const r = renderers("grep");
	const context = ctx({ args: { pattern: "TODO" } });
	usedColors.clear();
	text(r.renderResult({ content: [{ type: "text", text: "m1\nm2" }] }, { expanded: false, isPartial: false }, theme, context));
	assert.ok(usedColors.has("fg:toolTitle"), "摘要行的工具名未用 toolTitle");
	assert.ok(usedColors.has("fg:accent"), "摘要行的参数未用 accent");
	assert.ok(usedColors.has("fg:dim"), "摘要行的量化未用 dim");
});

check("read 截断与空行按数据行计数", () => {
	const r = renderers("read");
	const cases: Array<[string, string]> = [
		["l1\nl2\nl3\n\n[120 more lines...]", "3 lines"],
		["a\n\nb", "3 lines"],
		["l1\nl2", "2 lines"],
		["l1\nl2\n", "2 lines"],
	];
	for (const [output, expected] of cases) {
		const got = dedent(
			text(r.renderResult({ content: [{ type: "text", text: output }] }, { expanded: false, isPartial: false }, theme, ctx())),
		);
		assert.ok(got.endsWith(` · ${expected}`), JSON.stringify(output));
	}
});

// ---------------------------------------------------------------- 8. 尾部提示行
check("尾部上限/截断提示行不计入条目数", () => {
	const cases: Array<[string, string, string]> = [
		["ls", "a\nb\nc\n\n[500 entries limit reached. Use limit=1000 for more]", "3 entries"],
		["find", "a.ts\nb.ts\n\n[200 results limit reached. Use limit=400 for more, or refine pattern]", "2 files"],
		["grep", "a.ts:1:x\nb.ts:2:y\n\n[Some lines truncated to 1000 chars. Use read tool to see full lines]", "2 matches"],
	];
	for (const [name, output, expected] of cases) {
		const r = renderers(name);
		const got = dedent(
			text(r.renderResult({ content: [{ type: "text", text: output }] }, { expanded: false, isPartial: false }, theme, ctx())),
		);
		assert.ok(got.endsWith(` · ${expected}`), `${name}: ${got}`);
	}
});

// ---------------------------------------------------------------- 9. 表外工具
check("表外工具无上游渲染时套用折叠", () => {
	const generic = renderers("weird-tool");
	const running = ctx({ isPartial: true, durationMs: undefined, args: { script: "Get-Process" } });
	assert.equal(dedent(text(generic.renderCall({ script: "Get-Process" }, theme, running))), "WeirdTool Get-Process");
	assert.equal(text(generic.renderResult({ content: [] }, { expanded: false, isPartial: true }, theme, running)), "");
	const done = ctx({ args: { script: "Get-Process" } });
	assert.equal(
		dedent(text(generic.renderResult({ content: [{ type: "text", text: "p1\np2" }] }, { expanded: false, isPartial: false }, theme, done))),
		"WeirdTool Get-Process · 2 lines",
	);
});

check("表外工具名与 Object.prototype 属性同名时仍走通用折叠", () => {
	for (const [name, expected] of [
		["constructor", "Constructor · 1 line"],
		["toString", "ToString · 1 line"],
	] as const) {
		const generic = renderers(name);
		assert.equal(
			dedent(text(generic.renderResult({ content: [{ type: "text", text: "ok" }] }, { expanded: false, isPartial: false }, theme, ctx()))),
			expected,
			name,
		);
	}
});

// ---------------------------------------------------------------- 10. 上游让位
const UPSTREAM = {
	renderCall: () => ({ render: () => ["UPSTREAM_CALL"], invalidate() {} }),
	renderResult: () => ({ render: () => ["UPSTREAM_RESULT"], invalidate() {} }),
};

check("上游提供任一渲染槽时整体让位", () => {
	assert.equal(renderers("powershell", UPSTREAM), UPSTREAM);
	const onlyCall = { renderCall: UPSTREAM.renderCall };
	assert.equal(renderers("powershell", onlyCall), onlyCall);
	const onlyResult = { renderResult: UPSTREAM.renderResult };
	assert.equal(renderers("powershell", onlyResult), onlyResult);
	const image = renderers("powershell", onlyResult);
	assert.equal(
		text(image.renderResult({ content: [{ type: "image", data: "x", mimeType: "image/png" }] }, { expanded: false, isPartial: false }, theme, ctx())),
		"UPSTREAM_RESULT",
	);
});

check("上游没有渲染槽时仍用折叠", () => {
	const generic = renderers("weird-tool", {});
	assert.equal(
		dedent(text(generic.renderResult({ content: [{ type: "text", text: "a\nb" }] }, { expanded: false, isPartial: false }, theme, ctx()))),
		"WeirdTool · 2 lines",
	);
	// next() 返回 undefined 时同样退化到折叠。
	assert.equal(
		dedent(text(renderers("another-tool").renderResult({ content: [] }, { expanded: false, isPartial: false }, theme, ctx()))),
		"AnotherTool · 0 lines",
	);
});

check("定制表优先于上游渲染", () => {
	for (const name of ["bash", "read"]) {
		const custom = renderers(name, UPSTREAM);
		assert.notEqual(custom, UPSTREAM);
		assert.equal(typeof custom.renderResult, "function");
	}
});

check("无上游渲染槽的图片结果由 Pi 独立渲染", () => {
	const generic = renderers("image-tool");
	assert.equal(
		dedent(text(generic.renderResult({ content: [{ type: "image", data: "x", mimeType: "image/png" }] }, { expanded: false, isPartial: false }, theme, ctx()))),
		"ImageTool · 0 lines",
	);
});

// ---------------------------------------------------------------- 11. read 图片
check("read 读取图片时摘要显示 image", () => {
	const r = renderers("read");
	assert.equal(
		dedent(
			text(
				r.renderResult(
					{ content: [{ type: "text", text: "Read image file [image/png]" }, { type: "image", data: "x", mimeType: "image/png" }] },
					{ expanded: false, isPartial: false },
					theme,
					ctx({ args: { path: "a.png" } }),
				),
			),
		),
		"Read a.png · image",
	);
	// 图片块与多行文本共存时仍按图片处理。
	assert.equal(
		dedent(
			text(
				r.renderResult(
					{ content: [{ type: "text", text: "a\nb\nc" }, { type: "image", data: "x", mimeType: "image/png" }] },
					{ expanded: false, isPartial: false },
					theme,
					ctx({ args: { path: "a.png" } }),
				),
			),
		),
		"Read a.png · image",
	);
});

// ---------------------------------------------------------------- 12. Ctrl+O 一致性
check("Ctrl+O 展开：标题行 + 正文块", () => {
	const argsByName: Record<string, any> = {
		bash: { command: "cmd" },
		read: { path: "a.ts" },
		grep: { pattern: "p" },
		find: { pattern: "p" },
		ls: { path: "." },
	};
	for (const [name, args] of Object.entries(argsByName)) {
		const r = renderers(name);
		const expanded = ctx({ expanded: true, args });
		const header = dedent(text(r.renderCall(args, theme, expanded)));
		assert.ok(header.startsWith(formatToolName(name)), `${name} 标题行应以大驼峰工具名开头：${header}`);
		const rows = dedent(text(r.renderResult({ content: [{ type: "text", text: "x" }] }, { expanded: true, isPartial: false }, theme, expanded))).split("\n");
		assert.deepEqual(rows, ["x"], `${name} 展开块只应包含正文`);
	}
});

// ---------------------------------------------------------------- 13. edit / write
check("edit 展示 diff：块尾增删统计，超过 30 行截断", () => {
	const edit = renderers("edit");
	const diff = `-1 old\n+1 new\n${Array.from({ length: 40 }, (_, i) => `+${i + 2} line`).join("\n")}\n`;
	const context = ctx({ args: { path: "C:/tmp/a.ts" } });
	assert.equal(dedent(text(edit.renderCall(context.args, theme, context))), "Edit C:/tmp/a.ts");
	const out = dedent(
		text(edit.renderResult({ content: [{ type: "text", text: "ok" }], details: { diff } }, { expanded: false, isPartial: false }, theme, context)),
	);
	assert.ok(out.includes("+41 −1"), out);
	assert.ok(out.includes("more lines, ctrl+o to expand"), out);
});

check("展开提示使用 keybinding 配置", () => {
	const edit = renderers("edit");
	const diff = Array.from({ length: 35 }, (_, i) => `+${i + 1} line`).join("\n");
	const out = dedent(
		text(
			edit.renderResult(
				{ content: [{ type: "text", text: "ok" }], details: { diff } },
				{ expanded: false, isPartial: false },
				theme,
				ctx({ args: { path: "a.ts" }, keyHint: (_key: string, description: string) => `ctrl+shift+o ${description}` }),
			),
		),
	);
	assert.ok(out.includes("ctrl+shift+o to expand"), out);
});

check("diff 深色底色：删除行正红、新增行正绿（含词级高亮）", () => {
	const edit = renderers("edit");
	const paints: Array<{ fg?: string; bg?: { r: number; g: number; b: number } }> = [];
	const recording = {
		appearance: "dark",
		fg: (_name: string, text: string) => text,
		bg: (_name: string, text: string) => text,
		bold: (text: string) => text,
		style: (text: string, opts: { fg?: string; bg?: { r: number; g: number; b: number } }) => {
			paints.push(opts);
			return text;
		},
	};
	text(
		edit.renderResult(
			{ content: [{ type: "text", text: "ok" }], details: { diff: "-1 const v = old\n+1 const v = new" } },
			{ expanded: false, isPartial: false },
			recording,
			ctx({ args: { path: "a.ts" } }),
		),
	);
	const addStart = paints.findIndex((paint) => paint.fg === "toolDiffAdded");
	assert.ok(addStart > 0, JSON.stringify(paints));
	const removed = paints.slice(0, addStart).filter((paint) => paint.bg);
	const added = paints.slice(addStart).filter((paint) => paint.bg);
	const uniqueBgs = (list: typeof removed) => new Set(list.map(({ bg }) => `${bg!.r},${bg!.g},${bg!.b}`)).size;
	assert.ok(uniqueBgs(removed) >= 2 && uniqueBgs(added) >= 2, JSON.stringify(paints));
	// 删除行底色红占绝对主导，新增行绿占绝对主导（含词级高亮那一档）。
	for (const { bg } of removed) assert.ok(bg!.r > Math.max(bg!.g, bg!.b) * 10, JSON.stringify(bg));
	for (const { bg } of added) assert.ok(bg!.g > Math.max(bg!.r, bg!.b) * 10, JSON.stringify(bg));
});

check("diff 浅色底色：删除行偏粉、新增行偏绿，且都是浅底（含词级高亮）", () => {
	const edit = renderers("edit");
	const paints: Array<{ fg?: string; bg?: { r: number; g: number; b: number } }> = [];
	const recording = {
		appearance: "light",
		fg: (_name: string, text: string) => text,
		bg: (_name: string, text: string) => text,
		bold: (text: string) => text,
		style: (text: string, opts: { fg?: string; bg?: { r: number; g: number; b: number } }) => {
			paints.push(opts);
			return text;
		},
	};
	text(
		edit.renderResult(
			{ content: [{ type: "text", text: "ok" }], details: { diff: "-1 const v = old\n+1 const v = new" } },
			{ expanded: false, isPartial: false },
			recording,
			ctx({ args: { path: "a.ts" } }),
		),
	);
	const addStart = paints.findIndex((paint) => paint.fg === "toolDiffAdded");
	assert.ok(addStart > 0, JSON.stringify(paints));
	const removed = paints.slice(0, addStart).filter((paint) => paint.bg);
	const added = paints.slice(addStart).filter((paint) => paint.bg);
	const uniqueBgs = (list: typeof removed) => new Set(list.map(({ bg }) => `${bg!.r},${bg!.g},${bg!.b}`)).size;
	assert.ok(uniqueBgs(removed) >= 2 && uniqueBgs(added) >= 2, JSON.stringify(paints));
	// 浅色底：主通道与底色同色系，另两条通道至少 200（含词级高亮档），256 色下不退化为纯白。
	for (const { bg } of removed) {
		assert.ok(bg!.r > bg!.g && bg!.r > bg!.b && Math.min(bg!.g, bg!.b) >= 200, JSON.stringify(bg));
		assert.notEqual(backgroundAnsi({ kind: "rgb", ...bg! }, "256color"), "\x1b[48;5;231m", JSON.stringify(bg));
	}
	for (const { bg } of added) {
		assert.ok(bg!.g > bg!.r && bg!.g > bg!.b && Math.min(bg!.r, bg!.b) >= 200, JSON.stringify(bg));
		assert.notEqual(backgroundAnsi({ kind: "rgb", ...bg! }, "256color"), "\x1b[48;5;231m", JSON.stringify(bg));
	}
});

check("diff 组件同宽度重复渲染结果一致", () => {
	const edit = renderers("edit");
	const component = edit.renderResult(
		{ content: [{ type: "text", text: "ok" }], details: { diff: "-1 old\n+1 new" } },
		{ expanded: false, isPartial: false },
		theme,
		ctx({ args: { path: "a.ts" } }),
	);
	assert.deepEqual(component.render(40), component.render(40));
});

check("工具输出清洗 ANSI 与回车", () => {
	const r = renderers("bash");
	const out = text(
		r.renderResult(
			{ content: [{ type: "text", text: "\x1b[31mboom\x1b[0m\r\nnext" }] },
			{ expanded: true, isPartial: false },
			theme,
			ctx({ expanded: true, args: { command: "false" } }),
		),
	);
	assert.equal(out.includes("\x1b[31m"), false, JSON.stringify(out));
	assert.equal(out.includes("\r"), false, JSON.stringify(out));
	assert.ok(out.includes("boom"), JSON.stringify(out));
	assert.ok(out.includes("next"), JSON.stringify(out));
});

check("outputPad=0 时展开块不额外缩进", () => {
	const r = renderers("bash");
	const lines = r
		.renderResult(
			{ content: [{ type: "text", text: "x" }] },
			{ expanded: true, isPartial: false },
			theme,
			ctx({ expanded: true, outputPad: 0, durationMs: 90, args: { command: "ls" } }),
		)
		.render(40)
		.map(stripTerminalSequences);
	assert.ok(lines[0]!.startsWith("x"), JSON.stringify(lines[0]));
});

check("diff 长行折行后单行仍不超宽", () => {
	const edit = renderers("edit");
	const diff = `+1 ${"x".repeat(120)}`;
	const component = edit.renderResult(
		{ content: [{ type: "text", text: "ok" }], details: { diff } },
		{ expanded: false, isPartial: false },
		theme,
		ctx({ args: { path: "a.ts" } }),
	);
	for (const line of component.render(40)) {
		assert.ok(visibleWidth(line) <= 40, `${visibleWidth(line)}: ${JSON.stringify(stripTerminalSequences(line))}`);
	}
});

check("diff 超宽行折成多行，内容完整且续行对齐行号列", () => {
	const edit = renderers("edit");
	const diff = `+127 ${"x".repeat(120)}END`;
	const component = edit.renderResult(
		{ content: [{ type: "text", text: "ok" }], details: { diff } },
		{ expanded: false, isPartial: false },
		theme,
		ctx({ args: { path: "a.ts" } }),
	);
	const lines = component.render(40).map((line: string) => line.replace(/\s+$/, ""));
	const rows = lines.filter((line: string) => line.includes("x"));
	assert.ok(rows.length > 1, `长行应折成多行：${JSON.stringify(rows)}`);
	assert.ok(rows[0]!.trimStart().startsWith("127 + "), JSON.stringify(rows[0]));
	assert.equal(rows[1]!.indexOf("x"), rows[0]!.indexOf("x"), "续行应与首段内容列对齐");
	const body = lines.join("").replace(/\s+/g, "");
	assert.ok(body.includes(`${"x".repeat(120)}END`), "折行后不得丢字符");
});

check("diff 行号独立在左不铺底，上下文正文取 text，省略符取 toolDiffContext", () => {
	const edit = renderers("edit");
	const fgCalls: Array<{ name: string; text: string }> = [];
	const styleCalls: Array<{ text: string; fg?: string; bg?: unknown }> = [];
	const recording = {
		appearance: "dark",
		fg: (name: string, value: string) => {
			fgCalls.push({ name, text: value });
			return value;
		},
		bg: (_name: string, value: string) => value,
		bold: (value: string) => value,
		style: (value: string, opts: { fg?: string; bg?: unknown }) => {
			styleCalls.push({ text: value, ...opts });
			return value;
		},
	};
	const diff = ["    ...", "  7 */", "- 8 const a = old;", "+ 8 const a = new;", "  9 return a;"].join("\n");
	const lines = edit
		.renderResult({ content: [{ type: "text", text: "ok" }], details: { diff } }, { expanded: false, isPartial: false }, recording, ctx({ args: { path: "a.ts" } }))
		.render(40)
		.map((line: string) => line.replace(/\s+$/, ""));
	// 省略符、上下文、删除、新增四类行的正文都落在同一列。
	const colOf = (needle: string) => lines.find((line: string) => line.includes(needle))!.indexOf(needle);
	assert.equal(colOf("..."), colOf("*/"), JSON.stringify(lines));
	assert.equal(colOf("const a = old;"), colOf("*/"), JSON.stringify(lines));
	assert.equal(colOf("const a = new;"), colOf("*/"), JSON.stringify(lines));
	assert.equal(colOf("return a;"), colOf("*/"), JSON.stringify(lines));
	// 增删行的行号只走 toolDiffContext 前景，不进入带 bg 的 style 调用；底色从 `- ` / `+ ` 起头。
	assert.ok(fgCalls.some((c) => c.name === "toolDiffContext" && c.text === " 8 "), JSON.stringify(fgCalls));
	assert.ok(styleCalls.every((c) => !c.text.includes("8")), JSON.stringify(styleCalls));
	assert.ok(styleCalls.some((c) => c.fg === "toolDiffRemoved" && c.text.startsWith("- ") && c.bg), JSON.stringify(styleCalls));
	assert.ok(styleCalls.some((c) => c.fg === "toolDiffAdded" && c.text.startsWith("+ ") && c.bg), JSON.stringify(styleCalls));
	// 上下文行：行号用 toolDiffContext，代码正文用 text；省略符行整体用 toolDiffContext。
	assert.ok(fgCalls.some((c) => c.name === "toolDiffContext" && c.text === " 7 "), JSON.stringify(fgCalls));
	assert.ok(fgCalls.some((c) => c.name === "text" && c.text === "*/"), JSON.stringify(fgCalls));
	assert.ok(fgCalls.some((c) => c.name === "text" && c.text === "return a;"), JSON.stringify(fgCalls));
	assert.ok(fgCalls.some((c) => c.name === "toolDiffContext" && c.text.includes("...")), JSON.stringify(fgCalls));
	assert.ok(!fgCalls.some((c) => c.name === "text" && c.text.includes("...")), JSON.stringify(fgCalls));

	// 超宽新增行折行后：续行的行号栏留空且不铺底，底色仍从标记列对齐。
	fgCalls.length = 0;
	styleCalls.length = 0;
	edit.renderResult(
		{ content: [{ type: "text", text: "ok" }], details: { diff: `+ 8 ${"x".repeat(60)}` } },
		{ expanded: false, isPartial: false },
		recording,
		ctx({ args: { path: "a.ts" } }),
	).render(30);
	assert.ok(fgCalls.some((c) => c.name === "toolDiffContext" && c.text === " 8 "), JSON.stringify(fgCalls));
	assert.ok(fgCalls.some((c) => c.name === "toolDiffContext" && c.text === "   "), JSON.stringify(fgCalls));
	assert.ok(styleCalls.some((c) => c.fg === "toolDiffAdded" && c.text === "+ "), JSON.stringify(styleCalls));
	assert.ok(styleCalls.some((c) => c.fg === "toolDiffAdded" && c.text === "  "), JSON.stringify(styleCalls));
});

check("diff 折行不劈开宽字符", () => {
	const edit = renderers("edit");
	const content = "中".repeat(60);
	const component = edit.renderResult(
		{ content: [{ type: "text", text: "ok" }], details: { diff: `+1 ${content}` } },
		{ expanded: false, isPartial: false },
		theme,
		ctx({ args: { path: "a.ts" } }),
	);
	const lines = component.render(41).map((line: string) => line.replace(/\s+$/, ""));
	for (const line of lines) assert.ok(visibleWidth(line) <= 41, `${visibleWidth(line)}`);
	for (const row of lines.filter((line: string) => line.includes("中"))) {
		assert.match(row.trim().replace(/^1 \+ /, ""), /^中+$/, `每行只能是完整的宽字符：${JSON.stringify(row)}`);
	}
	assert.ok(lines.join("").replace(/\s+/g, "").includes(content), "宽字符不得被折行拆散");
});

check("折行宽度极窄时仍不越过渲染宽度", () => {
	const edit = renderers("edit");
	const component = edit.renderResult(
		{ content: [{ type: "text", text: "ok" }], details: { diff: `+1 ${"中".repeat(5)}` } },
		{ expanded: false, isPartial: false },
		theme,
		ctx({ args: { path: "a.ts" } }),
	);
	// component 宽 3 时 DiffLines 只剩 1 列，覆盖退化为截断的分支；组件宽 1 时 Pi 自己的盒内边距就放不下，不在本组断言内。
	for (const width of [2, 3, 4, 6]) {
		for (const line of component.render(width)) {
			assert.ok(visibleWidth(line) <= width, `width=${width} 渲染出 ${visibleWidth(line)} 列：${JSON.stringify(line)}`);
		}
	}
});

check("收起态单行折行有上限，末段以省略号收尾；展开后显示全文", () => {
	const edit = renderers("edit");
	const content = `${"w".repeat(60)} `.repeat(40);
	const rows = (expanded: boolean) => {
		const component = edit.renderResult(
			{ content: [{ type: "text", text: "ok" }], details: { diff: `+1 ${content}` } },
			{ expanded, isPartial: false },
			theme,
			ctx({ args: { path: "a.ts" } }),
		);
		return component.render(40).map((line: string) => line.replace(/\s+$/, ""));
	};
	const collapsed = rows(false).filter((line: string) => line.includes("wwww"));
	assert.equal(collapsed.length, 20, `收起态单行应限在 20 行：${collapsed.length}`);
	assert.ok(collapsed[19]!.endsWith("…"), JSON.stringify(collapsed[19]));
	for (const line of collapsed) assert.ok(visibleWidth(line) <= 40, `${visibleWidth(line)}`);
	const expandedRows = rows(true).filter((line: string) => line.includes("wwww"));
	assert.ok(expandedRows.length > 20, `展开后应显示全文：${expandedRows.length}`);
	assert.ok(!expandedRows.some((line: string) => line.endsWith("…")), "展开后不应再接截止标记");
	assert.ok(
		expandedRows.join("").replace(/\s+/g, "").includes(content.replace(/\s+/g, "")),
		"展开后不得丢字符",
	);
});

check("diff 折行时 context 行的续行对齐内容列", () => {
	const edit = renderers("edit");
	const content = "const value = someFunction(alpha, beta, gamma, delta, epsilon, zeta);";
	const component = edit.renderResult(
		{ content: [{ type: "text", text: "ok" }], details: { diff: ` 12 ${content}` } },
		{ expanded: false, isPartial: false },
		theme,
		ctx({ args: { path: "a.ts" } }),
	);
	const lines = component.render(40).map((line: string) => line.replace(/\s+$/, ""));
	const rows = lines.filter((line: string) => /const|someFunction|alpha|beta|gamma|delta|epsilon|zeta/.test(line));
	assert.ok(rows.length > 1, `context 长行应折成多行：${JSON.stringify(rows)}`);
	assert.ok(rows[0]!.includes(" 12 "), JSON.stringify(rows[0]));
	assert.equal(rows[1]!.search(/\S/), rows[0]!.indexOf("const"), "续行应与内容列对齐");
	const body = lines.join("").replace(/\s+/g, "");
	assert.ok(body.includes(content.replace(/\s+/g, "")), "折行后不得丢字符");
});

check("diff 折行后词级高亮仍落在变化片段上", () => {
	const edit = renderers("edit");
	const seen: Array<{ text: string; fg?: string; bg?: unknown }> = [];
	const markTheme = {
		appearance: "dark",
		fg: (_name: string, value: string) => value,
		bg: (_name: string, value: string) => value,
		bold: (value: string) => value,
		style(value: string, opts: { fg?: string; bg?: unknown }) {
			seen.push({ text: value, fg: opts.fg, bg: opts.bg });
			return value;
		},
	};
	const diff = `-1 ${"a".repeat(100)}OLD\n+1 ${"a".repeat(100)}NEW`;
	const component = edit.renderResult(
		{ content: [{ type: "text", text: "ok" }], details: { diff } },
		{ expanded: false, isPartial: false },
		markTheme,
		ctx({ args: { path: "a.ts" } }),
	);
	const lines = component.render(40).map((line: string) => line.replace(/\s+$/, ""));
	const body = lines.join("").replace(/\s+/g, "");
	assert.ok(body.includes(`${"a".repeat(100)}OLD`), body);
	assert.ok(body.includes(`${"a".repeat(100)}NEW`), body);
	// 变化后缀单独成段且用更亮的底色（即使跨折行）；其余片段用行级底色。
	const addStart = seen.findIndex((entry) => entry.fg === "toolDiffAdded");
	assert.ok(addStart > 0, JSON.stringify(seen));
	const addSpans = seen.slice(addStart);
	const plainAdd = addSpans.find((entry) => entry.text.includes("aaa"));
	assert.ok(plainAdd, "未变化片段应成段");
	const addedHighlight = addSpans
		.filter((entry) => entry.bg && entry.bg !== plainAdd!.bg)
		.map((entry) => entry.text)
		.join("");
	assert.equal(addedHighlight, "NEW", `变化片段应独立上色：${JSON.stringify(addSpans)}`);
});

check("diff 多行增删块保序配对并标出词级变化（含不等长与前置插入）", () => {
	const edit = renderers("edit");
	const collectHighlights = (diff: string) => {
		const seen: Array<{ text: string; fg?: string; bg?: { r: number; g: number; b: number } }> = [];
		const markTheme = {
			appearance: "dark",
			fg: (_name: string, value: string) => value,
			bg: (_name: string, value: string) => value,
			bold: (value: string) => value,
			style(value: string, opts: { fg?: string; bg?: { r: number; g: number; b: number } }) {
				seen.push({ text: value, fg: opts.fg, bg: opts.bg });
				return value;
			},
		};
		edit.renderResult(
			{ content: [{ type: "text", text: "ok" }], details: { diff } },
			{ expanded: false, isPartial: false },
			markTheme,
			ctx({ args: { path: "a.ts" } }),
		).render(120);
		const remHl = seen.filter((e) => e.bg?.r === 92).map((e) => e.text);
		const addHl = seen.filter((e) => e.bg?.g === 71).map((e) => e.text);
		return { remHl, addHl };
	};
	// 2 删 + 2 增：逐行配对高亮变化词。
	const twoByTwo = collectHighlights(
		[
			"-10 style(value: string, opts: { fg?: string; bg?: foo }) {",
			"-11   seen.push({ text: value, bg: opts.bg });",
			"+10 style(value: string, opts: { fg?: string; bg?: bar }) {",
			"+11   seen.push({ text: value, fg: opts.fg, bg: opts.bg });",
		].join("\n"),
	);
	assert.ok(twoByTwo.remHl.includes("foo"), JSON.stringify(twoByTwo));
	assert.ok(twoByTwo.addHl.includes("bar"), JSON.stringify(twoByTwo));
	assert.ok(twoByTwo.addHl.some((t) => t.includes("fg: opts.fg")), JSON.stringify(twoByTwo));

	// 1 删 + 2 增（首行插入新注释，次行修改原行）：仍跨位配对到真正被改的那一行。
	const insertedBefore = collectHighlights(
		[
			"- 5 export function run(mode: \"old\") {",
			"+ 5 // 新增说明注释",
			"+ 6 export function run(mode: \"new\") {",
		].join("\n"),
	);
	assert.ok(insertedBefore.remHl.includes("old"), JSON.stringify(insertedBefore));
	assert.ok(insertedBefore.addHl.includes("new"), JSON.stringify(insertedBefore));
});

check("diff 中的 tab 展开为 3 个空格", () => {
	const edit = renderers("edit");
	const diff = "-1 \told\n+1 \tnew";
	const out = dedent(
		text(edit.renderResult({ content: [{ type: "text", text: "ok" }], details: { diff } }, { expanded: false, isPartial: false }, theme, ctx({ args: { path: "a.ts" } }))),
	);
	assert.equal(out.includes("\t"), false, JSON.stringify(out));
	assert.match(out, /1 - {4}old/);
	assert.match(out, /1 \+ {4}new/);
});

check("diff 长行带词级高亮时不超宽", () => {
	const edit = renderers("edit");
	const diff = `-1 ${"a".repeat(100)}OLD\n+1 ${"a".repeat(100)}NEW`;
	const component = edit.renderResult(
		{ content: [{ type: "text", text: "ok" }], details: { diff } },
		{ expanded: false, isPartial: false },
		theme,
		ctx({ args: { path: "a.ts" } }),
	);
	for (const line of component.render(40)) {
		assert.ok(visibleWidth(line) <= 40, `${visibleWidth(line)}: ${JSON.stringify(stripTerminalSequences(line))}`);
	}
});

check("shortenPath 只缩写完整的 home 前缀", () => {
	const edit = renderers("edit");
	const home = homedir().replace(/\\/g, "/").replace(/\/+$/, "");
	const inside = `${home}/project/a.ts`;
	const sibling = `${home}by/a.ts`;
	const title = (path: string) => dedent(text(edit.renderCall({ path }, theme, ctx({ args: { path } }))));
	assert.ok(title(inside).includes("~/project/a.ts"), title(inside));
	assert.ok(title(sibling).includes(sibling), title(sibling));
});

check("write 展示写入预览：行数 + 超过 10 行截断提示", () => {
	const write = renderers("write");
	const content = Array.from({ length: 15 }, (_, i) => `line${i}`).join("\n");
	const context = ctx({ args: { path: "C:/tmp/b.ts", content } });
	assert.equal(dedent(text(write.renderCall(context.args, theme, context))), "Write C:/tmp/b.ts");
	const out = dedent(
		text(write.renderResult({ content: [{ type: "text", text: "ok" }] }, { expanded: false, isPartial: false }, theme, context)),
	);
	assert.ok(out.includes("15 lines"), out);
	assert.ok(out.includes("(5 more lines, ctrl+o to expand)"), out);
});

check("write 预览同样折行显示全文", () => {
	const write = renderers("write");
	const long = `const meta = { key: "value", another: "${"a".repeat(80)}" };`;
	const component = write.renderResult(
		{ content: [{ type: "text", text: "ok" }] },
		{ expanded: false, isPartial: false },
		theme,
		ctx({ args: { path: "b.ts", content: long } }),
	);
	const lines = component.render(40).map((line: string) => line.replace(/\s+$/, ""));
	for (const line of lines) assert.ok(visibleWidth(line) <= 40, `${visibleWidth(line)}`);
	const rows = lines.filter((line: string) => line.includes("aaa"));
	assert.ok(rows.length > 1, `预览长行应折成多行：${JSON.stringify(rows)}`);
	// 续行缩进 = 盒内边距 1 + `+ ` 前缀 2。
	assert.equal(rows[1]!.length - rows[1]!.trimStart().length, 3, "续行应与内容列对齐");
	const body = lines.join("").replace(/\s+/g, "");
	assert.ok(body.includes("a".repeat(80)), "折行后不得丢字符");
});

// ---------------------------------------------------------------- 14. 中断
check("执行中中断（Esc）：转为错误块，不残留 running", () => {
	const r = renderers("bash");
	const aborted = ctx({ isError: true, durationMs: 2500, args: { command: "sleep 30" } });
	const out = dedent(
		text(r.renderResult({ content: [{ type: "text", text: "Operation aborted" }] }, { expanded: false, isPartial: false }, theme, aborted)),
	);
	assert.ok(!out.includes("running"), `残留 running: ${out}`);
	assert.ok(out.includes("Operation aborted"), out);
});

// ---------------------------------------------------------------- 15. args 未就绪
check("args 缺失时不抛错（会话重建场景）", () => {
	for (const name of ["bash", "read", "write", "edit", "grep", "find", "ls", "powershell"]) {
		const r = renderers(name);
		const c = ctx({ args: undefined });
		r.renderCall(undefined, theme, c);
		r.renderResult({ content: [] }, { expanded: false, isPartial: false }, theme, c);
	}
});

// ---------------------------------------------------------------- 16. 思考块标签
check("session_start 设置正体的隐藏思考标签", () => {
	const label = hiddenThinkingLabel!;
	assert.ok(label.startsWith("\x1b[0m"), JSON.stringify(label));
	assert.ok(label.endsWith("\x1b[38;2;153;153;153mThinking..."), JSON.stringify(label));
	assert.ok(label.includes("\x1b[38;2;153;153;153m"), JSON.stringify(label));
});

check("隐藏思考标签在 pi 的斜体包裹下不再显示为斜体", () => {
	chalk.level = 3;
	// 复现 assistant-message 的 theme.italic(theme.fg("thinkingText", label))。
	const composed = chalk.italic(`\x1b[38;2;153;153;153m${hiddenThinkingLabel!}\x1b[39m`);
	const labelStart = composed.indexOf("Thinking...");
	assert.ok(labelStart >= 0, JSON.stringify(composed));
	let italic = false;
	for (const match of composed.slice(0, labelStart).matchAll(/\x1b\[([0-9;]*)m/g)) {
		const codes = match[1].split(";").map(Number);
		if (codes.includes(0)) italic = false;
		if (codes.includes(3)) italic = true;
		if (codes.includes(23)) italic = false;
	}
	assert.equal(italic, false, JSON.stringify(composed));
});

// ---------------------------------------------------------------- 17. 上游渲染器换壳
check("搜索类工具沿用上游渲染、换成 self 壳并补回缩进", () => {
	for (const name of ["web_search", "fetch_content", "get_search_content"]) {
		const r = renderers(name, UPSTREAM);
		assert.notEqual(r, UPSTREAM);
		assert.equal(r.renderShell, "self");
		// Pi 的默认壳会给行套 toolPendingBg/SuccessBg/ErrorBg 背景；self 壳不再设置。
		assert.equal(text(r.renderCall({}, theme, ctx())), " UPSTREAM_CALL");
		assert.equal(
			text(r.renderResult({ content: [] }, { expanded: false, isPartial: false }, theme, ctx())),
			" UPSTREAM_RESULT",
		);
	}
	// 表外但不在列表内的工具仍整体让位，保持原有底色与上游排版。
	assert.equal(renderers("mcp__sqlite__query", UPSTREAM), UPSTREAM);
});

check("搜索类工具上游缺一个渲染槽时不换壳", () => {
	// 单槽下 self 壳拿不到缩进，展开并块也没有调用行可以补回，因此整体让位给上游。
	const onlyResult = { renderResult: UPSTREAM.renderResult };
	assert.equal(renderers("web_search", onlyResult), onlyResult);
	const onlyCall = { renderCall: UPSTREAM.renderCall };
	assert.equal(renderers("fetch_content", onlyCall), onlyCall);
});

check("搜索类工具上游返回 Box 时缩进叠加且不超宽", () => {
	// pi-web-access 的错误分支返回自带内边距与背景的 Box。
	const upstream = {
		renderCall: () => new Text("search 1 query", 0, 0),
		renderResult: () => {
			const box = new Box(1, 0, (line: string) => theme.bg("toolErrorBg", line));
			box.addChild(new Text(theme.fg("error", "Error: boom"), 0, 0));
			return box;
		},
	};
	const r = renderers("web_search", upstream);
	const out = text(r.renderResult({ content: [] }, { expanded: false, isPartial: false }, theme, ctx()));
	// 外层补 outputPad(1)，上游 Box 自带 1 格内边距。
	assert.equal(out, "  Error: boom");
	for (const line of out.split("\n")) assert.ok(visibleWidth(line) <= 200, JSON.stringify(line));
});

check("fetch_content answer 模式的长文本折行后不超宽", () => {
	const answer = "长答案文本".repeat(60);
	const upstream = {
		renderCall: () => new Text("fetch 1 URL", 0, 0),
		renderResult: () => new Text(answer, 0, 0),
	};
	const r = renderers("fetch_content", upstream);
	const lines = r
		.renderResult({ content: [] }, { expanded: false, isPartial: false }, theme, ctx())
		.render(80);
	assert.ok(lines.length > 1, "长文本应折行");
	for (const line of lines) assert.ok(visibleWidth(line.replace(/\s+$/, "")) <= 80, JSON.stringify(line));
	assert.equal(lines.map((line: string) => line.trim()).join(""), answer);
});

check("outputPad=0 时换壳后仍齐左", () => {
	const upstream = {
		renderCall: () => new Text("search 1 query", 0, 0),
		renderResult: () => new Text("status", 0, 0),
	};
	const r = renderers("web_search", upstream);
	assert.notEqual(r, upstream);
	assert.equal(text(r.renderCall({}, theme, ctx({ outputPad: 0 }))), "search 1 query");
});

check("搜索类工具只在展开且已结束时铺 toolPendingBg 块", () => {
	const upstream = {
		renderCall: () => new Text("fetch 1 URL", 0, 0),
		renderResult: () => new Text("status\npreview", 0, 0),
	};
	const r = renderers("fetch_content", upstream);
	const cases: Array<{ options: { expanded: boolean; isPartial: boolean }; expectsBg: boolean }> = [
		{ options: { expanded: true, isPartial: false }, expectsBg: true },
		{ options: { expanded: false, isPartial: false }, expectsBg: false },
		{ options: { expanded: true, isPartial: true }, expectsBg: false },
	];
	for (const { options, expectsBg } of cases) {
		usedColors.clear();
		text(r.renderResult({ content: [] }, options, theme, ctx(options)));
		assert.equal(usedColors.has("bg:toolPendingBg"), expectsBg, JSON.stringify(options));
	}
});

check("展开且成功时调用行并进结果块，只剩一块背景区域", () => {
	const r = renderers("web_search", UPSTREAM);
	const expanded = { expanded: true, isPartial: false };
	const context = ctx(expanded);
	// 调用行不再单独占一行，其内容由结果块里的上游 renderCall 提供。
	assert.equal(text(r.renderCall({}, theme, context)), "");
	usedColors.clear();
	assert.equal(text(r.renderResult({ content: [] }, expanded, theme, context)), " UPSTREAM_CALL\n UPSTREAM_RESULT");
	assert.ok(usedColors.has("bg:toolPendingBg"), "展开块缺少背景色");
});

check("展开且出错时调用行仍单独渲染，结果块仍铺底", () => {
	const r = renderers("web_search", UPSTREAM);
	const expanded = { expanded: true, isPartial: false };
	const context = ctx({ ...expanded, isError: true });
	assert.equal(text(r.renderCall({}, theme, context)), " UPSTREAM_CALL");
	usedColors.clear();
	assert.equal(text(r.renderResult({ content: [] }, expanded, theme, context)), " UPSTREAM_RESULT");
	assert.ok(usedColors.has("bg:toolPendingBg"), "错误展开块缺少背景色");
});

check("运行中不并块且不铺底", () => {
	const r = renderers("fetch_content", UPSTREAM);
	const running = { expanded: true, isPartial: true };
	const context = ctx(running);
	assert.equal(text(r.renderCall({}, theme, context)), " UPSTREAM_CALL");
	usedColors.clear();
	assert.equal(text(r.renderResult({ content: [] }, running, theme, context)), " UPSTREAM_RESULT");
	assert.equal(usedColors.size, 0, [...usedColors].join(","));
});

// ---------------------------------------------------------------- 17b. codemode 紧凑渲染
check("codemode 定制渲染优先于上游，调用前与非法参数各按口径显示", () => {
	const r = renderers("codemode", UPSTREAM);
	assert.notEqual(r, UPSTREAM);
	assert.equal(r.renderShell, "self");

	const pending = ctx({ isPartial: true, durationMs: undefined, executionStarted: false });
	assert.equal(dedent(text(r.renderCall({ code: "return 42" }, theme, pending))), "CodeMode");

	const invalid = ctx({ isPartial: true, durationMs: undefined, executionStarted: false });
	assert.equal(dedent(text(r.renderCall({ code: 123 }, theme, invalid))), "CodeMode [invalid arg]");

	// 成功收起后调用行让位给结果行。
	assert.equal(text(r.renderCall({ code: "return 42" }, theme, ctx())), "");
});

check("codemode 执行中：顶部进度行 + └ 正在执行的嵌套调用，调用行自动让位不重复标题", () => {
	const r = renderers("codemode");
	const state: Record<string, unknown> = { startedAt: Date.now() - 800 };
	const runningCtx = ctx({
		isPartial: true,
		durationMs: undefined,
		state,
		args: { code: 'await tools.read({ path: "src/b.ts" })' },
	});
	const details = {
		calls: [
			{ id: "c/1", name: "find", args: '{"pattern":"*.ts"}', status: "ok", durationMs: 18 },
			{ id: "c/2", name: "read", args: '{"path":"src/b.ts"}', status: "running" },
		],
	};

	// 模拟 ToolExecutionComponent 同一轮 updateDisplay：先 renderCall，再 renderResult，然后渲染。
	const callComp = r.renderCall(runningCtx.args, theme, runningCtx);
	const resultComp = r.renderResult({ content: [], details }, { expanded: false, isPartial: true }, theme, runningCtx);
	assert.deepEqual(callComp.render(80), [], "结果行已接管标题，调用行不再重复渲染");
	const lines = resultComp.render(80).map((line: string) => line.trim());
	assert.equal(lines.length, 2, JSON.stringify(lines));
	assert.match(lines[0]!, /^CodeMode · 1\/2 calls · \d+\.\ds$/);
	assert.equal(lines[1], '└ … read {"path":"src/b.ts"}');

	// 没有运行中的嵌套调用时不显示 └ 子行。
	const noRunning = r
		.renderResult(
			{ content: [], details: { calls: [{ id: "c/1", name: "find", args: "", status: "ok", durationMs: 10 }] } },
			{ expanded: false, isPartial: true },
			theme,
			runningCtx,
		)
		.render(80);
	assert.equal(noRunning.length, 1, JSON.stringify(noRunning));

	// 窄宽度下超长参数子行截断为单行且不超宽。
	const narrow = r
		.renderResult(
			{
				content: [],
				details: {
					calls: [{ id: "c/1", name: "read", args: `{"path":"${"a/".repeat(40)}file.ts"}`, status: "running" }],
				},
			},
			{ expanded: false, isPartial: true },
			theme,
			runningCtx,
		)
		.render(36);
	assert.equal(narrow.length, 2, JSON.stringify(narrow));
	for (const line of narrow) assert.ok(visibleWidth(line) <= 36, `${visibleWidth(line)}: ${JSON.stringify(line)}`);
	assert.ok(stripTerminalSequences(narrow[1]!).endsWith("…"), JSON.stringify(narrow[1]));

	// 结束后清掉行内计时器，避免挂住事件循环。
	r.renderResult({ content: [], details: { calls: [] } }, { expanded: false, isPartial: false }, theme, {
		...runningCtx,
		isPartial: false,
	});
	assert.equal(state.interval, undefined);
});

check("codemode 收起态：合并嵌套调用、展示费用/失败/回放耗时与纯脚本行数", () => {
	const r = renderers("codemode");

	// 1. 按首次出现顺序合并，数量 > 1 写 × N，不铺背景色。
	usedColors.clear();
	const grouped = dedent(
		text(
			r.renderResult(
				{
					content: [{ type: "text", text: "Script completed\nWall time 0.2 seconds\nOutput:\n" }, { type: "text", text: "done" }],
					details: {
						calls: [
							{ id: "c/1", name: "find", args: "", status: "ok", durationMs: 10 },
							{ id: "c/2", name: "read", args: "", status: "ok", durationMs: 4 },
							{ id: "c/3", name: "read", args: "", status: "ok", durationMs: 5 },
							{ id: "c/4", name: "read", args: "", status: "ok", durationMs: 3 },
							{ id: "c/5", name: "read", args: "", status: "ok", durationMs: 4 },
						],
					},
				},
				{ expanded: false, isPartial: false },
				theme,
				ctx({ durationMs: 200 }),
			),
		),
	);
	assert.equal(grouped, "CodeMode find, read × 4 · 0.2s");
	assert.equal(usedColors.has("bg:toolPendingBg"), false);

	// 2. 含模型调用费用与部分失败（失败段用 error 色）。
	const taggedTheme = {
		...theme,
		fg: (name: string, value: string) => (name === "error" ? `<err>${value}</err>` : value),
	};
	const costAndFail = dedent(
		text(
			r.renderResult(
				{
					content: [{ type: "text", text: "Script completed\nWall time 0.5 seconds\nOutput:\n" }],
					details: {
						calls: [
							{ id: "c/1", name: "read", args: "", status: "error", error: "ENOENT" },
							{ id: "c/2", name: "models.classify", args: "", status: "ok", cost: 0.002 },
							{ id: "c/3", name: "models.classify", args: "", status: "ok", cost: 0.002 },
						],
					},
				},
				{ expanded: false, isPartial: false },
				taggedTheme,
				ctx({ durationMs: 500 }),
			),
		),
	);
	assert.equal(costAndFail, "CodeMode read, models.classify × 2<err> · 1 failed</err> · $0.0040 · 0.5s");

	// 3. 无嵌套调用的纯脚本：有输出计行数，无输出只留耗时；历史回放无 durationMs 时从 Wall time 回退。
	const pure = dedent(
		text(
			r.renderResult(
				{
					content: [
						{ type: "text", text: "Script completed\nWall time 0.3 seconds\nOutput:\n" },
						{ type: "text", text: "line 1\nline 2\nline 3\n" },
					],
					details: { calls: [] },
				},
				{ expanded: false, isPartial: false },
				theme,
				ctx({ durationMs: undefined, executionStarted: false, argsComplete: false }),
			),
		),
	);
	assert.equal(pure, "CodeMode · 3 lines · 0.3s");

	const emptyOut = dedent(
		text(
			r.renderResult(
				{
					content: [{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" }],
					details: { calls: [] },
				},
				{ expanded: false, isPartial: false },
				theme,
				ctx({ durationMs: 100 }),
			),
		),
	);
	assert.equal(emptyOut, "CodeMode · 0.1s");
});

check("codemode 失败时不折叠：标题 + 失败调用与错误输出进块", () => {
	const r = renderers("codemode");
	usedColors.clear();
	const out = dedent(
		text(
			r.renderResult(
				{
					content: [
						{ type: "text", text: "Script failed\nWall time 0.2 seconds\nOutput:\n" },
						{ type: "text", text: "Script error:\nENOENT: missing.ts" },
					],
					details: {
						calls: [
							{ id: "c/1", name: "find", args: '{"pattern":"*.ts"}', status: "ok", durationMs: 12 },
							{
								id: "c/2",
								name: "read",
								args: '{"path":"missing.ts"}',
								status: "error",
								durationMs: 4,
								error: "ENOENT: no such file",
							},
						],
					},
				},
				{ expanded: false, isPartial: false },
				theme,
				ctx({ isError: true, durationMs: 200 }),
			),
		),
	);
	assert.ok(usedColors.has("bg:toolPendingBg"));
	assert.ok(usedColors.has("fg:error"));
	const lines = out.split("\n");
	assert.equal(lines[0], "CodeMode find, read · 1 failed · 0.2s");
	assert.ok(out.includes('✗ read {"path":"missing.ts"}'), out);
	assert.ok(out.includes("ENOENT: no such file"), out);
	assert.ok(out.includes("Script error:"), out);
	assert.equal(out.includes("Script failed"), false, "应剥去内部 Script failed 头");
});

check("codemode 展开态：标题在块外，块内显示脚本、全部调用与输出；执行中展开不重复 └ 子行", () => {
	const r = renderers("codemode");
	usedColors.clear();
	const expanded = dedent(
		text(
			r.renderResult(
				{
					content: [
						{ type: "text", text: "Script completed\nWall time 0.4 seconds\nOutput:\n" },
						{ type: "text", text: "result body" },
					],
					details: {
						calls: [
							{ id: "c/1", name: "find", args: '{"pattern":"*.ts"}', status: "ok", durationMs: 18 },
							{ id: "c/2", name: "models.classify", args: "gpt-mini", status: "ok", durationMs: 120, cost: 0.002 },
							{ id: "c/3", name: "models.classify", args: "gpt-mini", status: "ok", durationMs: 110, cost: 0.003 },
						],
						fullOutputPath: "/tmp/full-output.txt",
					},
				},
				{ expanded: true, isPartial: false },
				theme,
				ctx({ expanded: true, durationMs: 400, args: { code: "const x = 1;\nreturn x;" } }),
			),
		),
	);
	assert.ok(usedColors.has("bg:toolPendingBg"));
	assert.equal(expanded.split("\n")[0], "CodeMode find, models.classify × 2 · $0.0050 · 0.4s");
	assert.ok(expanded.includes("const x = 1;"), expanded);
	assert.ok(expanded.includes('✓ find {"pattern":"*.ts"} 18ms'), expanded);
	assert.ok(expanded.includes("Model calls: $0.0050"), expanded);
	assert.ok(expanded.includes("result body"), expanded);
	assert.ok(expanded.includes("Full output: /tmp/full-output.txt"), expanded);
	assert.equal(expanded.includes("Script completed"), false, "应剥去内部 Script completed 头");

	// 执行中展开：脚本与实时调用进块，不再输出 └ 子行。
	const runExpState: Record<string, unknown> = { startedAt: Date.now() - 300 };
	const runExpCtx = ctx({
		expanded: true,
		isPartial: true,
		durationMs: undefined,
		args: { code: 'await tools.read({ path: "a.ts" })' },
		state: runExpState,
	});
	const runningExpanded = dedent(
		text(
			r.renderResult(
				{
					content: [],
					details: {
						calls: [{ id: "c/1", name: "read", args: '{"path":"a.ts"}', status: "running" }],
					},
				},
				{ expanded: true, isPartial: true },
				theme,
				runExpCtx,
			),
		),
	);
	assert.equal(runningExpanded.includes("└"), false, runningExpanded);
	assert.ok(runningExpanded.includes('await tools.read({ path: "a.ts" })'), runningExpanded);
	assert.ok(runningExpanded.includes('… read {"path":"a.ts"}'), runningExpanded);
	// 结束后清掉行内计时器。
	r.renderResult({ content: [], details: { calls: [] } }, { expanded: true, isPartial: false }, theme, {
		...runExpCtx,
		isPartial: false,
	});
	assert.equal(runExpState.interval, undefined);
});

check("codemode 展开截断输出正文已含路径时不重复追加 Full output", () => {
	const r = renderers("codemode");
	const fullPath = "/tmp/pi-codemode-full.txt";
	const expanded = dedent(
		text(
			r.renderResult(
				{
					content: [
						{ type: "text", text: "Script completed\nWall time 0.4 seconds\nOutput:\n" },
						{ type: "text", text: `partial...\n\n[Full output: ${fullPath} (read with offset/limit)]` },
					],
					details: { calls: [], fullOutputPath: fullPath },
				},
				{ expanded: true, isPartial: false },
				theme,
				ctx({ expanded: true, durationMs: 400 }),
			),
		),
	);
	const occurrences = expanded.split(fullPath).length - 1;
	assert.equal(occurrences, 1, expanded);
});

check("codemode 生命周期事件清理运行中的定时器（tool_execution_end / 会话切换）", () => {
	const r = renderers("codemode");
	const startTimer = (toolCallId: string) => {
		const state: Record<string, unknown> = { startedAt: Date.now() - 100 };
		const c = ctx({ isPartial: true, durationMs: undefined, toolCallId, state });
		r.renderResult({ content: [], details: { calls: [] } }, { expanded: false, isPartial: true }, theme, c);
		assert.notEqual(state.interval, undefined, "应启动运行中定时器");
		return state;
	};

	// tool_execution_end 只清理对应 toolCallId 的定时器（如被重建卸载的旧组件）。
	const s1 = startTimer("cm-end-1");
	const s2 = startTimer("cm-end-2");
	eventHandlers.get("tool_execution_end")?.({ toolCallId: "cm-end-1" });
	assert.equal(s1.interval, undefined, "对应 toolCallId 的定时器应被清理");
	assert.notEqual(s2.interval, undefined, "其他仍在跑的调用不受影响");

	// 会话切换 / 结束事件统一清理剩余定时器。
	eventHandlers.get("session_before_switch")?.({});
	assert.equal(s2.interval, undefined, "session_before_switch 应清理剩余定时器");

	const s3 = startTimer("cm-end-3");
	eventHandlers.get("agent_end")?.({});
	assert.equal(s3.interval, undefined, "agent_end 应清理剩余定时器");
});

check("codemode 边界输入：畸形 Wall time、NaN 费用与含换行的嵌套工具名不破坏渲染", () => {
	const r = renderers("codemode");

	// 1. 畸形 Wall time 与 NaN 费用：不产生 NaN，有效费用不丢失。
	const summary = dedent(
		text(
			r.renderResult(
				{
					content: [{ type: "text", text: "Script completed\nWall time ... seconds\nOutput:\n" }],
					details: {
						calls: [
							{ id: "c/1", name: "models.classify", args: "", status: "ok", durationMs: Number.NaN, cost: Number.NaN },
							{ id: "c/2", name: "models.classify", args: "", status: "ok", durationMs: 12, cost: 0.01 },
						],
					},
				},
				{ expanded: false, isPartial: false },
				theme,
				ctx({ durationMs: undefined, executionStarted: false, argsComplete: false }),
			),
		),
	);
	assert.equal(summary.includes("NaN"), false, summary);
	assert.ok(summary.includes("$0.01"), summary);

	// 2. 运行中子行工具名含换行时仍压成单行。
	const runningState: Record<string, unknown> = { startedAt: Date.now() - 100 };
	const runningCtx = ctx({ isPartial: true, durationMs: undefined, state: runningState });
	const lines = r
		.renderResult(
			{
				content: [],
				details: { calls: [{ id: "c/1", name: "bad\ntool", args: '{"a":1}', status: "running" }] },
			},
			{ expanded: false, isPartial: true },
			theme,
			runningCtx,
		)
		.render(80);
	assert.equal(lines.length, 2, JSON.stringify(lines));
	assert.equal(lines[1]!.includes("\n"), false, JSON.stringify(lines[1]));
	eventHandlers.get("agent_end")?.({});

	// 3. renderResult 抛异常时不提前隐藏调用行（yieldToResult 在成功构建后再置位）。
	const failState: Record<string, unknown> = {};
	const failCtx = ctx({ isPartial: true, durationMs: undefined, state: failState });
	const callComp = r.renderCall({ code: "return 1" }, theme, failCtx);
	assert.throws(() =>
		r.renderResult(
			{
				content: [],
				details: {
					get calls(): never {
						throw new Error("boom");
					},
				},
			} as any,
			{ expanded: false, isPartial: false },
			theme,
			failCtx,
		),
	);
	assert.equal(dedent(text(callComp)), "CodeMode", "renderResult 异常回退时调用行标题应保持可见");
});

// ---------------------------------------------------------------- 18. 语法高亮（依赖 Pi 真实主题，置于末尾以免影响上方 mock 用例）
check("edit 与 write 按文件后缀做语法高亮并叠加 diff 底色，未知后缀回退 text", () => {
	initTheme("dark");
	const ansiTheme = {
		appearance: "dark",
		fg: (name: string, value: string) => (name === "toolDiffAdded" ? `\x1b[38;2;104;183;141m${value}\x1b[39m` : value),
		bg: (_name: string, value: string) => value,
		bold: (value: string) => value,
		style: (value: string, opts: { fg?: string; bg?: { r: number; g: number; b: number } }) => {
			const bgAnsi = opts.bg ? `\x1b[48;2;${opts.bg.r};${opts.bg.g};${opts.bg.b}m` : "";
			const fgAnsi = opts.fg === "toolDiffAdded" ? "\x1b[38;2;104;183;141m" : "";
			return `${bgAnsi}${fgAnsi}${value}${fgAnsi ? "\x1b[39m" : ""}${bgAnsi ? "\x1b[49m" : ""}`;
		},
	};
	const edit = renderers("edit");
	const diff = [
		"  1 export function demo(x: string) {",
		"- 2   return \"old\";",
		"+ 2   return \"new\";",
		"  3 }",
	].join("\n");
	const editLines = edit
		.renderResult({ content: [{ type: "text", text: "ok" }], details: { diff } }, { expanded: false, isPartial: false }, ansiTheme, ctx({ args: { path: "demo.ts" } }))
		.render(60);
	const plainEdit = editLines.map((line: string) => stripTerminalSequences(line).replace(/\s+$/, ""));
	assert.ok(plainEdit.some((line: string) => line.includes('return "old";')), JSON.stringify(plainEdit));
	assert.ok(plainEdit.some((line: string) => line.includes('return "new";')), JSON.stringify(plainEdit));
	for (const line of editLines) assert.ok(visibleWidth(line) <= 60, `${visibleWidth(line)}`);
	// 上下文行与增删行均带语法前景色，且增删行同时带行级底色与词级高亮底色。
	const addRow = editLines.find((line: string) => stripTerminalSequences(line).includes('return "new";'))!;
	assert.ok(addRow.includes("\x1b[38;2;"), `新增行缺少语法前景色：${JSON.stringify(addRow)}`);
	assert.ok(addRow.includes("\x1b[48;2;2;40;0m"), `新增行缺少行级底色：${JSON.stringify(addRow)}`);
	assert.ok(addRow.includes("\x1b[48;2;4;71;0m"), `新增行缺少词级高亮底色：${JSON.stringify(addRow)}`);
	// 关键字与字符串着色不同（说明确实经过语法高亮，而非整行单一前景色）。
	const fgColors = new Set([...addRow.matchAll(/\x1b\[38;2;\d+;\d+;\d+m/g)].map((m) => m[0]));
	assert.ok(fgColors.size >= 3, `新增行应包含标记色 + 多种语法色：${JSON.stringify([...fgColors])}`);

	// write 预览同样带语法高亮与新增行底色。
	const write = renderers("write");
	const writeLines = write
		.renderResult(
			{ content: [{ type: "text", text: "ok" }] },
			{ expanded: false, isPartial: false },
			ansiTheme,
			ctx({ args: { path: "demo.ts", content: 'export const msg = "hi";' } }),
		)
		.render(60);
	const writeFg = new Set([...writeLines[0]!.matchAll(/\x1b\[38;2;\d+;\d+;\d+m/g)].map((m) => m[0]));
	assert.ok(writeFg.size >= 3, `write 预览应包含多种语法色：${JSON.stringify([...writeFg])}`);
	assert.ok(writeLines[0]!.includes("\x1b[48;2;2;40;0m"), JSON.stringify(writeLines[0]));

	// 未知后缀回退到 text 前景，不抛错也不误走 mdCodeBlock。
	const unknownLines = edit
		.renderResult({ content: [{ type: "text", text: "ok" }], details: { diff: "+ 1 plain line" } }, { expanded: false, isPartial: false }, ansiTheme, ctx({ args: { path: "notes.unknownext" } }))
		.render(40);
	assert.ok(stripTerminalSequences(unknownLines[0]!).includes("1 + plain line"), JSON.stringify(unknownLines[0]));
	assert.ok(unknownLines[0]!.includes("\x1b[48;2;2;40;0m"), JSON.stringify(unknownLines[0]));

	// getLanguageFromPath 有映射但 highlight.js 未内置的后缀（如 .tf / .graphql）同样回退 text，不落到 mdCodeBlock。
	for (const file of ["main.tf", "schema.graphql"]) {
		const unsupported = edit
			.renderResult({ content: [{ type: "text", text: "ok" }], details: { diff: "- 1 old\n+ 1 new" } }, { expanded: false, isPartial: false }, ansiTheme, ctx({ args: { path: file } }))
			.render(40);
		assert.equal(unsupported[0]!.includes("\x1b[38;2;104;183;141m"), false, `${file} 不应误染 mdCodeBlock 绿字：${JSON.stringify(unsupported[0])}`);
	}
});

check("语法高亮行与词级高亮行命中折行上限截断时不超宽且不劈断 ANSI", () => {
	initTheme("dark");
	const ansiTheme = {
		appearance: "dark",
		fg: (_name: string, value: string) => value,
		bg: (_name: string, value: string) => value,
		bold: (value: string) => value,
		style: (value: string, opts: { fg?: string; bg?: { r: number; g: number; b: number } }) => {
			const bgAnsi = opts.bg ? `\x1b[48;2;${opts.bg.r};${opts.bg.g};${opts.bg.b}m` : "";
			return `${bgAnsi}${value}${bgAnsi ? "\x1b[49m" : ""}`;
		},
	};
	const edit = renderers("edit");
	const write = renderers("write");

	// 高亮 edit 新增行（ASCII）触发 20 行折行上限。
	const asciiLines = edit
		.renderResult(
			{ content: [{ type: "text", text: "ok" }], details: { diff: `+ 1 const s = "${"x".repeat(900)}";` } },
			{ expanded: false, isPartial: false },
			ansiTheme,
			ctx({ args: { path: "a.ts" } }),
		)
		.render(40);
	for (const line of asciiLines) assert.ok(visibleWidth(line) <= 40, `ASCII 高亮截断超宽：${visibleWidth(line)}`);
	assert.ok(stripTerminalSequences(asciiLines[19]!).trimEnd().endsWith("…"), JSON.stringify(asciiLines[19]));

	// 高亮 edit 上下文行（CJK）触发 20 行折行上限。
	const cjkLines = edit
		.renderResult(
			{ content: [{ type: "text", text: "ok" }], details: { diff: `  1 // ${"中".repeat(500)}` } },
			{ expanded: false, isPartial: false },
			ansiTheme,
			ctx({ args: { path: "a.ts" } }),
		)
		.render(41);
	for (const line of cjkLines) assert.ok(visibleWidth(line) <= 41, `CJK 高亮截断超宽：${visibleWidth(line)}`);
	assert.ok(stripTerminalSequences(cjkLines[19]!).trimEnd().endsWith("…"), JSON.stringify(cjkLines[19]));

	// 高亮 write 预览长行触发 20 行折行上限。
	const writeLines = write
		.renderResult(
			{ content: [{ type: "text", text: "ok" }] },
			{ expanded: false, isPartial: false },
			ansiTheme,
			ctx({ args: { path: "a.json", content: `{"s":"${"a".repeat(900)}"}` } }),
		)
		.render(40);
	for (const line of writeLines) assert.ok(visibleWidth(line) <= 40, `write 高亮截断超宽：${visibleWidth(line)}`);

	// 无高亮词级 diff 跨越第 20 行截断边界：不超宽、不出现孤立 ESC 或字面量 [0m。
	const wordCutDiff = `- 1 ${"a".repeat(658)}OLD12345${"b".repeat(100)}\n+ 1 ${"a".repeat(658)}NEW67890${"b".repeat(100)}`;
	const wordCutLines = edit
		.renderResult(
			{ content: [{ type: "text", text: "ok" }], details: { diff: wordCutDiff } },
			{ expanded: false, isPartial: false },
			ansiTheme,
			ctx({ args: { path: "notes.txt" } }),
		)
		.render(40);
	for (const line of wordCutLines) {
		assert.ok(visibleWidth(line) <= 40, `词级 diff 截断超宽：${visibleWidth(line)}`);
		assert.equal(stripTerminalSequences(line).includes("[0m"), false, `不应泄漏字面 [0m：${JSON.stringify(line)}`);
	}
});

check("多 hunk diff 跨省略分隔符高亮时不串扰词法状态", () => {
	initTheme("dark");
	const edit = renderers("edit");
	const multiHunk = [
		"  1 /* unclosed block comment",
		"- 2 old",
		"+ 2 new",
		"    ...",
		" 50 export function ok(n: number) { return n + 1; }",
	].join("\n");
	const lines = edit
		.renderResult({ content: [{ type: "text", text: "ok" }], details: { diff: multiHunk } }, { expanded: false, isPartial: false }, theme, ctx({ args: { path: "a.ts" } }))
		.render(80);
	const hunk2 = lines.find((line: string) => stripTerminalSequences(line).includes("export function ok"))!;
	const fgColors = new Set([...hunk2.matchAll(/\x1b\[38;2;\d+;\d+;\d+m/g)].map((m) => m[0]));
	assert.ok(fgColors.size >= 3, `后一 hunk 应保持多种语法色而非整行注释灰：${JSON.stringify([...fgColors])}`);
});

check("codemode 展开脚本走 JavaScript 语法高亮，且同源码同主题下复用缓存", () => {
	initTheme("dark");
	const r = renderers("codemode");
	const state: Record<string, unknown> = {};
	const darkTheme = { ...theme, name: "dark", appearance: "dark", getFgAnsi: () => "\x1b[38;2;198;120;221m" };
	const lightTheme = { ...theme, name: "light", appearance: "light", getFgAnsi: () => "\x1b[38;2;166;38;164m" };
	const script = 'const answer = "ok"; return answer;';
	const renderOnce = (t: any, code = script) =>
		r
			.renderResult(
				{ content: [{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" }], details: { calls: [] } },
				{ expanded: true, isPartial: false },
				t,
				ctx({ expanded: true, state, args: { code } }),
			)
			.render(80);

	const lines = renderOnce(darkTheme);
	const codeLine = lines.find((line: string) => stripTerminalSequences(line).includes('const answer = "ok"'))!;
	assert.ok(codeLine, JSON.stringify(lines));
	const fgColors = new Set([...codeLine.matchAll(/\x1b\[38;2;\d+;\d+;\d+m/g)].map((m) => m[0]));
	assert.ok(fgColors.size >= 2, `展开脚本应包含多种语法色：${JSON.stringify([...fgColors])}`);

	// 同脚本、同主题第二次渲染应复用缓存对象；切换主题或脚本时缓存失效更新。
	const firstCache = state.scriptHighlight;
	assert.ok(firstCache, "应缓存脚本语法高亮结果");
	renderOnce(darkTheme);
	assert.equal(state.scriptHighlight, firstCache, "同脚本同主题下应复用同一缓存对象");

	renderOnce(lightTheme);
	assert.notEqual(state.scriptHighlight, firstCache, "切换主题后应刷新高亮缓存");
	const lightCache = state.scriptHighlight;
	renderOnce(lightTheme, "const other = 2;");
	assert.notEqual(state.scriptHighlight, lightCache, "脚本变更后应刷新高亮缓存");
});

check("system 主题下 dim 样式在行首与折行切片中正确保留并收口", () => {
	initTheme("system");
	const ansiTheme = {
		appearance: "dark",
		fg: (_name: string, value: string) => value,
		bg: (_name: string, value: string) => value,
		bold: (value: string) => value,
		style: (value: string, opts: { fg?: string; bg?: { r: number; g: number; b: number } }) => {
			const bgAnsi = opts.bg ? `\x1b[48;2;${opts.bg.r};${opts.bg.g};${opts.bg.b}m` : "";
			return `${bgAnsi}${value}${bgAnsi ? "\x1b[49m" : ""}`;
		},
	};
	const edit = renderers("edit");
	const diff = ["  1 // full comment", "+ 2 const a = 1; // comment wraps onto next line here"].join("\n");
	const lines = edit
		.renderResult({ content: [{ type: "text", text: "ok" }], details: { diff } }, { expanded: false, isPartial: false }, ansiTheme, ctx({ args: { path: "a.ts" } }))
		.render(30);
	// 行首注释保留开启 \x1b[2m 并以 \x1b[22m 收口。
	assert.ok(lines[0]!.includes("\x1b[2m// full comment\x1b[22m"), JSON.stringify(lines[0]));
	// 折行注释：首行带 \x1b[2m 的片段必须以 \x1b[22m 收口，续行同样重新开启 \x1b[2m 并收口。
	const wrappedCommentRows = lines.filter((line: string) => /\/\/|comment|wraps|next/.test(stripTerminalSequences(line)) && !stripTerminalSequences(line).includes("full comment"));
	assert.ok(wrappedCommentRows.length >= 2, JSON.stringify(wrappedCommentRows));
	for (const row of wrappedCommentRows) {
		assert.ok(row.includes("\x1b[2m"), `续行缺少 dim 开启：${JSON.stringify(row)}`);
		assert.ok(row.includes("\x1b[22m"), `折行缺少 dim 收口：${JSON.stringify(row)}`);
	}
});

finish();
