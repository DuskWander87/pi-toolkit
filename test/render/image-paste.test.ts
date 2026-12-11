/**
 * image-paste 验证：剪贴板图片插入 `[Image #N]` 标记、提交时换成附件、失配时剥掉标记并提示。
 *
 * 运行：npm test
 */
import assert from "node:assert";
import { randomUUID } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
	CustomEditor,
	UserMessageComponent,
	getSelectListTheme,
	initTheme,
	type CustomEditorOptions,
	type InputEventResult,
	type KeybindingsManager,
	type MarkdownTransformer,
	type MarkdownTransformerOptions,
} from "@earendil-works/pi-coding-agent";
import type { EditorTheme, TUI } from "@earendil-works/pi-tui";
import extend, { installImagePasteMarkers, stripImageHints } from "../../extensions/render/image-paste/index.ts";
import { PromptPrefixEditor } from "../../extensions/render/message-marks/index.ts";
import { check, finish } from "../harness.ts";

initTheme("dark", false);

type Handler = (event: unknown, ctx: unknown) => InputEventResult | Promise<InputEventResult>;

const handlers = new Map<string, Handler>();
const markdownRegistrations: Array<{
	transformer: MarkdownTransformer;
	options?: MarkdownTransformerOptions;
}> = [];
const notices: Array<[string, string | undefined]> = [];
const ui = {
	notify(message: string, type?: string) {
		notices.push([message, type]);
	},
};

extend({
	on(event: string, handler: Handler) {
		handlers.set(event, handler);
	},
	registerMarkdownTransformer(transformer: MarkdownTransformer, options?: MarkdownTransformerOptions) {
		markdownRegistrations.push({ transformer, options });
	},
} as any);

const editorTui = { terminal: { rows: 40 }, requestRender() {}, setFocus() {} } as unknown as TUI;
const editorKeybindings = { matches: () => false } as unknown as KeybindingsManager;
const editorTheme = {
	borderColor: (text: string) => text,
	selectList: getSelectListTheme(),
} as unknown as EditorTheme;

function newEditor(options?: CustomEditorOptions): CustomEditor {
	return new CustomEditor(editorTui, editorTheme, editorKeybindings, { embedWorkingStatus: true, ...options });
}

/** 编号表跨用例共享，绝对编号断言之前先清空。 */
function resetTable(): void {
	const holder = (globalThis as Record<symbol, unknown>)[Symbol.for("pi-toolkit.image-paste")] as
		| { paths: Map<number, string> }
		| undefined;
	holder?.paths.clear();
}

function tableSize(): number {
	const holder = (globalThis as Record<symbol, unknown>)[Symbol.for("pi-toolkit.image-paste")] as
		| { paths: Map<number, string> }
		| undefined;
	return holder?.paths.size ?? 0;
}

/** 用例串行执行：编号表与通知记录跨用例共享，并行会互相打乱。 */
let queue: Promise<void> = Promise.resolve();
function step(name: string, fn: () => void | Promise<void>): void {
	const previous = queue;
	let release!: () => void;
	queue = new Promise<void>((resolve) => (release = resolve));
	check(name, async () => {
		await previous;
		try {
			await fn();
		} finally {
			release();
		}
	});
}

async function emitInput(
	text: string,
	source = "interactive",
	images?: Array<{ type: "image"; mimeType: string; data: string }>,
): Promise<InputEventResult | undefined> {
	const handler = handlers.get("input");
	assert.ok(handler, "没有注册 input");
	return await handler({ type: "input", text, source, images }, { mode: "tui", hasUI: true, ui });
}

/** 1×1 PNG。 */
const PNG_1X1 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/wF/9HkAAAAASUVORK5CYII=";

/** 写一个与 Pi 剪贴板临时文件同名的图片，返回路径。 */
async function clipboardFile(): Promise<string> {
	const file = path.join(os.tmpdir(), `pi-clipboard-${randomUUID()}.png`);
	await writeFile(file, Buffer.from(PNG_1X1, "base64"));
	return file;
}

step("粘一次剪贴板图片插入 `[Image #1]`，再粘一次插入 `[Image #2]`", async () => {
	resetTable();
	const first = await clipboardFile();
	const second = await clipboardFile();
	try {
		const editor = newEditor();
		editor.insertTextAtCursor(first);
		assert.equal(editor.getText(), "[Image #1]");
		editor.insertTextAtCursor(second);
		assert.equal(editor.getText(), "[Image #1][Image #2]");
	} finally {
		await unlink(first);
		await unlink(second);
	}
});

step("普通文本、Finder 路径与非临时目录下的同名文件原样插入", async () => {
	resetTable();
	const lookalike = path.join(os.homedir(), `pi-clipboard-${randomUUID()}.png`);
	const editor = newEditor();
	for (const text of ["hello", "/Users/me/Desktop/screenshot.png", lookalike]) {
		editor.setText("");
		editor.insertTextAtCursor(text);
		assert.equal(editor.getText(), text);
	}
});

step("文本里已有 `[Image #7]` 时下一个编号是 8", async () => {
	resetTable();
	const file = await clipboardFile();
	try {
		const editor = newEditor();
		editor.setText("[Image #7]");
		editor.insertTextAtCursor(file);
		assert.equal(editor.getText(), "[Image #7][Image #8]");
	} finally {
		await unlink(file);
	}
});

step("提交时把标记对应的临时文件读成附件，标记保留，编号表清空", async () => {
	resetTable();
	const file = await clipboardFile();
	try {
		const editor = newEditor();
		editor.insertTextAtCursor(file);
		const result = await emitInput(editor.getText());
		assert.deepEqual(result, {
			action: "transform",
			text: "[Image #1]",
			images: [{ type: "image", mimeType: "image/png", data: PNG_1X1 }],
		});
		assert.equal(tableSize(), 0);
	} finally {
		await unlink(file);
	}
});

step("同一标记出现两次只附一张图", async () => {
	resetTable();
	const file = await clipboardFile();
	try {
		const editor = newEditor();
		editor.insertTextAtCursor(file);
		editor.setText(`${editor.getText()} ${editor.getText()}`);
		const result = await emitInput(editor.getText());
		assert.ok(result && result.action === "transform", JSON.stringify(result));
		assert.equal(result.images?.length, 1);
		assert.equal(result.text, "[Image #1] [Image #1]");
	} finally {
		await unlink(file);
	}
});

step("提交时已有的附件排在标记图片之前", async () => {
	resetTable();
	const file = await clipboardFile();
	try {
		const editor = newEditor();
		editor.insertTextAtCursor(file);
		const attached = { type: "image" as const, mimeType: "image/jpeg", data: "AAAA" };
		const result = await emitInput(editor.getText(), "interactive", [attached]);
		assert.deepEqual(result, {
			action: "transform",
			text: "[Image #1]",
			images: [attached, { type: "image", mimeType: "image/png", data: PNG_1X1 }],
		});
	} finally {
		await unlink(file);
	}
});

step("粘贴后删掉标记再提交不附该图", async () => {
	resetTable();
	const file = await clipboardFile();
	try {
		const editor = newEditor();
		editor.insertTextAtCursor(file);
		editor.setText("描述一下这张图");
		const result = await emitInput(editor.getText());
		assert.equal(result, undefined);
	} finally {
		await unlink(file);
	}
});

step("不带标记的提交也清空编号表，下一条消息从 #1 起", async () => {
	resetTable();
	const first = await clipboardFile();
	const second = await clipboardFile();
	try {
		const editor = newEditor();
		editor.insertTextAtCursor(first);
		assert.equal(editor.getText(), "[Image #1]");
		editor.setText("描述一下这张图");
		assert.equal(await emitInput(editor.getText()), undefined);

		const next = newEditor();
		next.insertTextAtCursor(second);
		assert.equal(next.getText(), "[Image #1]");
	} finally {
		await unlink(first);
		await unlink(second);
	}
});

step("上一条消息的编号不在新消息里挂上旧图", async () => {
	resetTable();
	notices.length = 0;
	const file = await clipboardFile();
	try {
		const editor = newEditor();
		editor.insertTextAtCursor(file);
		editor.setText("描述一下这张图");
		assert.equal(await emitInput(editor.getText()), undefined);

		const result = await emitInput("再看一次 [Image #1]");
		assert.deepEqual(result, { action: "transform", text: "再看一次 ", images: [] });
		assert.deepEqual(notices, [["⚠ Image #1 is no longer available", "warning"]]);
	} finally {
		await unlink(file);
	}
});

step("标记没有映射时剥掉标记并提示一次", async () => {
	resetTable();
	notices.length = 0;
	const result = await emitInput("看看[Image #1]");
	assert.deepEqual(result, { action: "transform", text: "看看", images: [] });
	assert.deepEqual(notices, [["⚠ Image #1 is no longer available", "warning"]]);
	assert.ok(!(result as { text: string }).text.includes("[Image #"));
});

step("多个标记失配时合成一条提示", async () => {
	resetTable();
	notices.length = 0;
	const result = await emitInput("[Image #1] 和 [Image #3]");
	assert.deepEqual(result, { action: "transform", text: " 和 ", images: [] });
	assert.deepEqual(notices, [["⚠ Images #1, #3 are no longer available", "warning"]]);
});

step("非交互来源或没有标记时不返回 transform", async () => {
	resetTable();
	notices.length = 0;
	assert.equal(await emitInput("看看[Image #1]", "extension"), undefined);
	assert.equal(await emitInput("普通文本"), undefined);
	assert.deepEqual(notices, []);
});

step("原型补丁幂等，后注册的编辑器仍然插入标记", async () => {
	resetTable();
	installImagePasteMarkers();
	installImagePasteMarkers();
	const file = await clipboardFile();
	try {
		const plain = newEditor();
		plain.insertTextAtCursor(file);
		assert.equal(plain.getText(), "[Image #1]");

		const later = new PromptPrefixEditor(editorTui, editorTheme, editorKeybindings);
		later.insertTextAtCursor(file);
		assert.equal(later.getText(), "[Image #2]");
	} finally {
		await unlink(file);
	}
});

step("session_start 包住已有编辑器工厂，空位时换上有状态行的编辑器", () => {
	type Factory = (tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) => CustomEditor;
	const session = handlers.get("session_start") as unknown as (event: unknown, ctx: unknown) => void;
	let registered: Factory | undefined;
	const context = (previous: Factory | undefined) => ({
		hasUI: true,
		mode: "tui",
		ui: {
			getEditorComponent: () => previous,
			setEditorComponent: (factory: Factory) => {
				registered = factory;
			},
		},
	});

	session({ type: "session_start" }, context(undefined));
	assert.ok(registered, "没有注册编辑器工厂");
	const fallback = registered(editorTui, editorTheme, editorKeybindings);
	assert.equal(fallback.embedWorkingStatus, true);

	const previous: Factory = (tui, theme, keybindings) => new PromptPrefixEditor(tui, theme, keybindings);
	session({ type: "session_start" }, context(previous));
	const wrapped = registered!(editorTui, editorTheme, editorKeybindings);
	assert.ok(wrapped instanceof PromptPrefixEditor);

	// 再次 session_start 时取内层，不再把自家工厂套进链里
	session({ type: "session_start" }, context(registered));
	const reused = registered!(editorTui, editorTheme, editorKeybindings);
	assert.ok(reused instanceof PromptPrefixEditor);
});

const RESIZE_HINT =
	"[Image: original 2728x184, displayed at 2000x135. Multiply coordinates by 1.36 to map to original image.]";
const CONVERSION_HINT = "[Image converted from image/heic to image/png.]";
const OMITTED_HINT = "[Image omitted: could not be resized below the inline image size limit.]";

step("注册仅作用于 user 消息的 markdown transformer", () => {
	assert.equal(markdownRegistrations.length, 1);
	assert.deepEqual(markdownRegistrations[0].options, { messageTypes: ["user"] });
});

step("隐藏末尾缩放提示与格式转换提示，不留多余空行", () => {
	assert.equal(stripImageHints(`[Image #1] 这个配色可以改吗\n\n${RESIZE_HINT}`), "[Image #1] 这个配色可以改吗");
	assert.equal(stripImageHints(`[Image #1]\n\n${CONVERSION_HINT}`), "[Image #1]");
	assert.equal(stripImageHints(`[Image #1]\n\n${CONVERSION_HINT}\n${RESIZE_HINT}`), "[Image #1]");
	assert.equal(stripImageHints(`\n\n${RESIZE_HINT}`), "");
});

step("保留图片失败提示，并与缩放/转换提示混排时仅隐藏缩放与转换行", () => {
	assert.equal(stripImageHints(`[Image #1]\n\n${OMITTED_HINT}`), `[Image #1]\n\n${OMITTED_HINT}`);
	assert.equal(
		stripImageHints(`[Image #1][Image #2]\n\n${RESIZE_HINT}\n${OMITTED_HINT}`),
		`[Image #1][Image #2]\n\n${OMITTED_HINT}`,
	);
	assert.equal(
		stripImageHints(`[Image #1][Image #2][Image #3]\n\n${OMITTED_HINT}\n${CONVERSION_HINT}\n${RESIZE_HINT}`),
		`[Image #1][Image #2][Image #3]\n\n${OMITTED_HINT}`,
	);
});

step("不误删正文中间引用、无双换行分隔或混有正文的末尾段落", () => {
	const quoted = `为什么会出现：\n\n${RESIZE_HINT}\n\n这是因为什么`;
	assert.equal(stripImageHints(quoted), quoted);
	assert.equal(stripImageHints(RESIZE_HINT), RESIZE_HINT);
	const mixedTail = `[Image #1]\n\n${RESIZE_HINT}\n用户手写的一行`;
	assert.equal(stripImageHints(mixedTail), mixedTail);
});

step("UserMessageComponent 经 transformer 渲染后不显示缩放与转换提示，仍显示失败提示", () => {
	const { transformer } = markdownRegistrations[0];
	const renderedHidden = new UserMessageComponent(
		`[Image #1] 看一下\n\n${CONVERSION_HINT}\n${RESIZE_HINT}`,
		undefined,
		1,
		[transformer],
	)
		.render(120)
		.join("\n");
	assert.ok(renderedHidden.includes("[Image #1] 看一下"), renderedHidden);
	assert.ok(!renderedHidden.includes("Multiply coordinates"), renderedHidden);
	assert.ok(!renderedHidden.includes("Image converted"), renderedHidden);

	const renderedOmitted = new UserMessageComponent(
		`[Image #1][Image #2]\n\n${RESIZE_HINT}\n${OMITTED_HINT}`,
		undefined,
		1,
		[transformer],
	)
		.render(120)
		.join("\n");
	assert.ok(!renderedOmitted.includes("Multiply coordinates"), renderedOmitted);
	assert.ok(renderedOmitted.includes("Image omitted:"), renderedOmitted);
});

finish();
