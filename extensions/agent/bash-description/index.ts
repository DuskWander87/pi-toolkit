/**
 * bash-description
 *
 * 给 `bash` 加一个可选参数 `description`：模型在调用前用一句自然语言写清这条命令
 * 要做什么，`tool-run-groups` 拿它当「当前正在进行的任务」那行摘要。
 *
 * 同名覆盖内置 `bash`，执行仍走 Pi 自己的 `createBashToolDefinition`，这里只换
 * 参数表并补一条提示词。`description` 可选：模型不填时行为与内置工具一致。
 */

import { createBashToolDefinition, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";

/**
 * 参数表：内置的 `command` 与 `timeout` 原样保留，另外加一个可选描述。
 *
 * 措辞参照 Claude Code 的 Bash 工具，它给简单命令与管道命令分别示例，并要求
 * 主动语态；这里多一句语言要求，让描述跟随用户使用的语言。
 */
const parameters = Type.Object({
	command: Type.String({ description: "Shell command to execute" }),
	timeout: Type.Optional(
		Type.Number({ description: "Timeout in seconds (optional, no default timeout)" }),
	),
	description: Type.Optional(
		Type.String({
			description: `Clear, concise description of what this command does, in active voice, in the language the user is writing in.

For simple commands (git, npm, standard CLI tools), keep it brief (5-10 words):
- git status → "Show working tree status"
- npm install → "Install package dependencies"

For commands that are harder to parse at a glance (piped commands, obscure flags), add enough context to make the intent clear:
- find . -name "*.tmp" -exec rm {} \\; → "Find and delete all .tmp files recursively"
- git reset --hard origin/main → "Discard all local changes and match remote main"`,
		}),
	),
});

/** 补进 system prompt 的用法要求：写清意图，而不是重复命令本身。 */
export const DESCRIPTION_GUIDELINE =
	"Pass `description` on every bash call: one short active-voice sentence about the intent of the command, in the user's language. It is shown as the running task line while the command executes.";

/** 内置定义的具体类型：details 与渲染状态都跟着它，避免在转发时丢成 `unknown`。 */
type BashDefinition = ReturnType<typeof createBashToolDefinition>;

export default function (pi: ExtensionAPI) {
	// 加载时建一份取元数据：description / promptSnippet / outputSchema 都来自内置定义。
	const template = createBashToolDefinition(process.cwd());

	pi.registerTool({
		...template,
		parameters,
		promptGuidelines: [...(template.promptGuidelines ?? []), DESCRIPTION_GUIDELINE],
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			// `command` 与 `timeout` 原样交给内置实现，多出来的 `description` 不被读取。
			return definitionFor(pi, ctx.cwd).execute(toolCallId, params, signal, onUpdate, ctx);
		},
	});
}

/**
 * 按当前 settings 建一份内置定义。
 *
 * 不缓存：`shellPath` 与 `shellCommandPrefix` 随时可能在 `/settings` 里改，
 * 缓存会把旧值一直用下去。这里只是拼一个对象，shell 配置在执行时才解析。
 */
function definitionFor(pi: ExtensionAPI, cwd: string): BashDefinition {
	const settings = pi.getSettings();
	return createBashToolDefinition(cwd, {
		commandPrefix: settings.shellCommandPrefix,
		shellPath: settings.shellPath ? normalizeShellPath(settings.shellPath) : undefined,
	});
}

/**
 * Win32 下把 Git Bash / MSYS / Cygwin / WSL 的盘符路径换成原生写法。
 *
 * 与 Pi 的 `normalizeWindowsShellPath` 同规则，调用方负责判断平台。
 */
export function normalizeWindowsShellPath(value: string): string {
	if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return value;
	const match = value.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
	if (!match) return value;
	const suffix = match[2]?.replaceAll("/", "\\");
	return `${match[1]!.toUpperCase()}:\\${suffix ?? ""}`;
}

/**
 * settings 里的 shellPath 先按 Pi 的 `normalizePath` 处理再交给内置定义。
 *
 * Pi 内部会做盘符转换、`~` 展开与 `file://` 解包，但这个函数没有公开导出；
 * 原样传给 `createBashToolDefinition` 时，内置 bash 能用的写法在这里会报
 * `Custom shell path not found`，所以复刻 shellPath 用得到的这三步。
 */
export function normalizeShellPath(value: string): string {
	const normalized = process.platform === "win32" ? normalizeWindowsShellPath(value) : value;
	if (normalized === "~") return homedir();
	if (normalized.startsWith("~/") || (process.platform === "win32" && normalized.startsWith("~\\"))) {
		return join(homedir(), normalized.slice(2));
	}
	if (/^file:\/\//.test(normalized)) return fileURLToPath(normalized);
	return normalized;
}
