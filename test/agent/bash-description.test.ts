/**
 * bash-description：同名覆盖 `bash` 的参数表与提示词，执行仍交给内置实现。
 *
 * 运行：npm test
 */
import assert from "node:assert";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";
import install, {
	DESCRIPTION_GUIDELINE,
	normalizeShellPath,
	normalizeWindowsShellPath,
} from "../../extensions/agent/bash-description/index.ts";
import { check, finish } from "../harness.ts";

interface RegisteredTool {
	name: string;
	label: string;
	description: string;
	promptSnippet?: string;
	promptGuidelines?: string[];
	parameters: { properties: Record<string, unknown>; required?: string[] };
	execute: (...args: any[]) => Promise<{ content: Array<{ type: string; text?: string }> }>;
}

/** Pi 的 settings：`execute` 从这里取 shell 配置，用例可改。 */
const settings: { shellPath?: string; shellCommandPrefix?: string } = {};

let registered: RegisteredTool | undefined;
install({
	registerTool(definition: RegisteredTool) {
		registered = definition;
	},
	on() {},
	getSettings: () => settings,
} as any);

/** 内置 bash 只读 cwd、model、thinkingLevel 与 sessionManager。 */
const ctx = {
	cwd: process.cwd(),
	model: undefined,
	thinkingLevel: undefined,
	sessionManager: { getSessionId: () => "test-session", getSessionFile: () => undefined },
} as any;

check("覆盖同名 bash，保留内置的描述与提示片段", () => {
	assert.ok(registered, "加载时注册工具");
	assert.equal(registered!.name, "bash");
	assert.match(registered!.description, /Execute a bash command/);
	assert.equal(registered!.promptSnippet, "Execute bash commands (ls, grep, find, etc.)");
});

check("参数表在 command / timeout 之外多了可选 description", () => {
	const parameters = registered!.parameters;
	assert.deepEqual(Object.keys(parameters.properties).sort(), ["command", "description", "timeout"]);
	assert.deepEqual(parameters.required, ["command"], "description 不是必填");
});

check("参数表盖住内置 bash 的每个参数，新增项只有 description", () => {
	const builtin = createBashToolDefinition(process.cwd()).parameters as {
		properties: Record<string, unknown>;
	};
	const overrideKeys = Object.keys(registered!.parameters.properties);
	const builtinKeys = Object.keys(builtin.properties);

	for (const key of builtinKeys) {
		assert.ok(overrideKeys.includes(key), `内置参数 ${key} 不能在覆盖版里丢掉`);
	}
	assert.deepEqual(
		overrideKeys.filter((key) => !builtinKeys.includes(key)),
		["description"],
		"除 description 外不应自创参数",
	);
});

check("description 的提示词要求主动语态并跟随用户语言", () => {
	const description = (registered!.parameters.properties as any).description;
	const text: string = description.description;
	assert.match(text, /active voice/);
	assert.match(text, /language the user is writing in/);
	assert.match(text, /5-10 words/);
});

check("补上用法要求，内置的近身环境变量提示仍在", () => {
	const guidelines = registered!.promptGuidelines ?? [];
	assert.ok(guidelines.includes(DESCRIPTION_GUIDELINE), "新增的指南在列表里");
	assert.ok(
		guidelines.some((line) => line.includes("PI_* environment variables")),
		"内置指南没有被覆盖掉",
	);
});

check("execute 转发给内置 bash：带 description 与不带都能跑", async () => {
	const withDescription = await registered!.execute(
		"call-1",
		{ command: "echo hi", description: "打个招呼" },
		undefined,
		undefined,
		ctx,
	);
	assert.equal(withDescription.content[0]?.type, "text");
	assert.match(withDescription.content[0]?.text ?? "", /hi/);

	const withoutDescription = await registered!.execute(
		"call-2",
		{ command: "echo plain" },
		undefined,
		undefined,
		ctx,
	);
	assert.match(withoutDescription.content[0]?.text ?? "", /plain/);
});

check("execute 用当前 settings 的 shell 设置，改动后下一次调用就生效", async () => {
	const run = async (id: string) => {
		const result = await registered!.execute(
			id,
			{ command: 'echo "prefix=${PI_PREFIX_CHECK:-none}"', description: "看 shell 配置" },
			undefined,
			undefined,
			ctx,
		);
		return result.content[0]?.text ?? "";
	};

	settings.shellCommandPrefix = "export PI_PREFIX_CHECK=first";
	assert.match(await run("call-3"), /prefix=first/, "shellCommandPrefix 要传给内置定义");

	settings.shellCommandPrefix = "export PI_PREFIX_CHECK=second";
	assert.match(await run("call-4"), /prefix=second/, "设置改动不能被缓存挡住");

	delete settings.shellCommandPrefix;
	assert.match(await run("call-5"), /prefix=none/, "没有设置时与内置行为一致");
});

check("settings 里的 shellPath 支持 ~ 前缀，展开后再交给内置定义", async () => {
	settings.shellPath = "~/does-not-exist-bash";
	const failure = await registered!
		.execute("call-6", { command: "echo hi" }, undefined, undefined, ctx)
		.then(() => undefined, (error: Error) => error);
	delete settings.shellPath;

	assert.ok(failure, "不存在的 shell 应该报错");
	assert.ok(
		failure.message.includes(`Custom shell path not found: ${homedir()}`),
		`~ 展开成家目录后再校验：${failure.message}`,
	);
});

check("normalizeShellPath：~ 与 file:// 按 Pi 的规则处理", () => {
	assert.equal(normalizeShellPath("/bin/bash"), "/bin/bash");
	assert.equal(normalizeShellPath("~"), homedir());
	assert.equal(normalizeShellPath("~/bin/bash"), join(homedir(), "bin/bash"));
	assert.equal(normalizeShellPath("/opt/~/bash"), "/opt/~/bash");
	// file:// 交给 Node 解包，而 fileURLToPath 按宿主平台解析：Windows 上必须带盘符。
	const fileUrl = process.platform === "win32" ? "file:///C:/opt/bash" : "file:///opt/bash";
	assert.equal(normalizeShellPath(fileUrl), fileURLToPath(fileUrl));
});

check("normalizeWindowsShellPath：Git Bash / MSYS / Cygwin / WSL 盘符换成原生写法", () => {
	assert.equal(normalizeWindowsShellPath("/c/Program Files/Git/bin/bash.exe"), "C:\\Program Files\\Git\\bin\\bash.exe");
	assert.equal(normalizeWindowsShellPath("/mnt/d/tools/bash.exe"), "D:\\tools\\bash.exe");
	assert.equal(normalizeWindowsShellPath("/cygdrive/e/bash.exe"), "E:\\bash.exe");
	assert.equal(normalizeWindowsShellPath("C:/already/native.exe"), "C:/already/native.exe");
	assert.equal(normalizeWindowsShellPath("//server/share/bash.exe"), "//server/share/bash.exe");
});

check("normalizeShellPath：win32 分支真的接了盘符转换与 ~\\ 展开", () => {
	const real = Object.getOwnPropertyDescriptor(process, "platform")!;
	const setPlatform = (value: string) =>
		Object.defineProperty(process, "platform", { value, configurable: true });
	try {
		setPlatform("win32");
		assert.equal(
			normalizeShellPath("/c/Program Files/Git/bin/bash.exe"),
			"C:\\Program Files\\Git\\bin\\bash.exe",
			"Git Bash 写法要转成原生盘符",
		);
		assert.equal(normalizeShellPath("~\\bin\\bash.exe"), join(homedir(), "bin\\bash.exe"));
		// 断言必须在 mock 里做：宿主就是 win32 时，恢复 platform 不会产生「非 win32」状态。
		setPlatform("linux");
		assert.equal(normalizeShellPath("/c/tmp/bash"), "/c/tmp/bash", "非 win32 不转换盘符");
	} finally {
		Object.defineProperty(process, "platform", real);
	}
});

await finish();
