/**
 * image-paste
 *
 * 粘贴剪贴板图片时，输入框里插入 `[Image #1]` 而不是临时文件路径；提交时把标记对应的
 * 临时文件读成图片附件（排在调用方已带上的附件之后），标记文本原样保留，因此转录区显示
 * 的是 `[Image #1]`。
 * 标记对不上文件时（文件被清掉、`/reload` 后表丢了、`↳` 收回队列重发）剥掉标记并提示，
 * 绝不挂错图。
 *
 * 渲染用户消息时隐藏 Pi 追加在末尾的图片缩放与格式转换提示，保留失败提示；只改终端显示，
 * 发给模型的文本和会话记录保持原样。
 *
 * 拦截点是 Pi 的 `Editor.insertTextAtCursor`：剪贴板图片走这条路，普通文本与 Finder
 * 路径不走；只认 `os.tmpdir()` 下 `pi-clipboard-<uuid>.<ext>` 形状的路径，其余原样插入。
 * 编号取「文本里已有的最大编号」与「表里已有的最大编号」的较大值加一；每次交互式提交
 * 后清空整张表（不带标记的提交也清），编号不跨消息。
 *
 * Pi 的默认编辑器是 CLI bundle 里的内联副本，补丁对它无效，所以启动时还要用
 * `setEditorComponent` 换成包里的 `CustomEditor`。不覆盖已有编辑器时直接包一层，
 * 与 `message-marks` 共用同一个未被内联的 `Editor` 原型。
 */

import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
	CustomEditor,
	detectSupportedImageMimeTypeFromFile,
	type ExtensionAPI,
	type ExtensionUIContext,
	type InputEventResult,
} from "@earendil-works/pi-coding-agent";
import { Editor } from "@earendil-works/pi-tui";

/** 编辑器工厂：与 `ui.setEditorComponent` 的入参同一类型。 */
type EditorFactory = NonNullable<Parameters<ExtensionUIContext["setEditorComponent"]>[0]>;

/** 标记：`[Image #12]`。 */
const MARKER_PATTERN = /\[Image #(\d+)\]/g;

/** 图片附件：与 Pi 的 `ImageContent` 同形，这里只声明用到的字段。 */
type ImagePart = { type: "image"; mimeType: string; data: string };

/** 剪贴板临时文件名：`pi-clipboard-<uuid>.<ext>`。 */
const CLIPBOARD_NAME =
	/^pi-clipboard-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:png|jpe?g|webp|gif)$/i;

const STATE_KEY = Symbol.for("pi-toolkit.image-paste");
const PATCH_KEY = Symbol.for("pi-toolkit.image-paste.patched");
const FACTORY_KEY = Symbol.for("pi-toolkit.image-paste.factory");

/** 编号到临时文件路径；存在 `globalThis` 上，`/reload` 后新旧实例共用一张表。 */
type MarkerState = { paths: Map<number, string> };

function markerState(): MarkerState {
	const holder = globalThis as Record<symbol, unknown>;
	let state = holder[STATE_KEY] as MarkerState | undefined;
	if (!state) {
		state = { paths: new Map() };
		holder[STATE_KEY] = state;
	}
	return state;
}

/** 剪贴板图片路径：临时目录下的固定命名，且整串不含换行。 */
function clipboardImagePath(text: string): string | undefined {
	if (text.includes("\n")) return undefined;
	if (path.dirname(text) !== os.tmpdir()) return undefined;
	return CLIPBOARD_NAME.test(path.basename(text)) ? text : undefined;
}

/** 文本里出现过的标记编号，按出现顺序去重。 */
export function parseMarkers(text: string): number[] {
	const ids: number[] = [];
	for (const match of text.matchAll(MARKER_PATTERN)) {
		const id = Number(match[1]);
		if (!ids.includes(id)) ids.push(id);
	}
	return ids;
}

/** 下一个编号：跳过文本里与表里已经用过的编号。 */
function nextImageId(text: string): number {
	let max = 0;
	for (const id of parseMarkers(text)) max = Math.max(max, id);
	for (const id of markerState().paths.keys()) max = Math.max(max, id);
	return max + 1;
}

/** 失配提示：单个报警号，多个按编号升序合成一句。 */
export function staleNotice(ids: readonly number[]): string {
	const sorted = [...ids].sort((a, b) => a - b);
	if (sorted.length === 1) return `⚠ Image #${sorted[0]} is no longer available`;
	return `⚠ Images ${sorted.map((id) => `#${id}`).join(", ")} are no longer available`;
}

/** 删掉指定编号的标记，其余文本原样保留。 */
function removeMarkers(text: string, ids: readonly number[]): string {
	return text.replace(MARKER_PATTERN, (marker, digits: string) =>
		ids.includes(Number(digits)) ? "" : marker,
	);
}

/**
 * 给 `Editor.prototype.insertTextAtCursor` 打补丁：插入剪贴板路径时换成标记并登记路径。
 *
 * 幂等：补丁位挂在原型上，重复调用（`/reload`、多次安装）只装一次。
 */
export function installImagePasteMarkers(): void {
	const proto = Editor.prototype as Editor & Record<symbol, unknown> & { insertTextAtCursor(text: string): void };
	if (proto[PATCH_KEY]) return;
	const original = proto.insertTextAtCursor;
	proto.insertTextAtCursor = function (this: Editor, text: string): void {
		const file = clipboardImagePath(text);
		if (!file) {
			original.call(this, text);
			return;
		}
		const id = nextImageId(this.getText());
		markerState().paths.set(id, file);
		original.call(this, `[Image #${id}]`);
	};
	proto[PATCH_KEY] = true;
}

async function transformInput(
	text: string,
	attached: readonly ImagePart[],
): Promise<{ result: InputEventResult; stale: number[] }> {
	const ids = parseMarkers(text);
	const paths = markerState().paths;
	const images: ImagePart[] = [...attached];
	const stale: number[] = [];
	for (const id of ids) {
		const file = paths.get(id);
		if (!file) {
			stale.push(id);
			continue;
		}
		try {
			const bytes = await readFile(file);
			const mimeType = await detectSupportedImageMimeTypeFromFile(file);
			if (!mimeType) throw new Error(`unsupported image: ${file}`);
			images.push({ type: "image", mimeType, data: bytes.toString("base64") });
		} catch {
			stale.push(id);
		}
	}
	paths.clear();
	return { result: { action: "transform", text: removeMarkers(text, stale), images }, stale };
}

/** Pi 缩放图片后追加的尺寸提示。 */
const RESIZE_HINT =
	/^\[Image: original \d+x\d+, displayed at \d+x\d+\. Multiply coordinates by \d+(?:\.\d+)? to map to original image\.\]$/;

/** Pi 转换图片格式后追加的提示。 */
const CONVERSION_HINT = /^\[Image converted from [^\s\]]+ to [^\s\]]+\.\]$/;

/** Pi 丢弃图片后追加的失败提示；参与识别末尾提示块，但保留显示。 */
const OMITTED_HINT = /^\[Image omitted: .+\]$/;

function isHiddenImageHint(line: string): boolean {
	return RESIZE_HINT.test(line) || CONVERSION_HINT.test(line);
}

/**
 * 去掉用户消息末尾由 Pi 追加的图片缩放与格式转换提示，保留失败提示与正文。
 *
 * Pi 总是把图片处理提示拼在消息末尾的 `\n\n` 之后；这里只检查最后一个 `\n\n` 后的段落，
 * 且整段都是提示行才动手，避免误伤正文里引用的同类文本。
 */
export function stripImageHints(markdown: string): string {
	const splitAt = markdown.lastIndexOf("\n\n");
	if (splitAt === -1) return markdown;
	const lines = markdown.slice(splitAt + 2).split("\n");
	if (!lines.every((line) => isHiddenImageHint(line) || OMITTED_HINT.test(line))) {
		return markdown;
	}
	const kept = lines.filter((line) => !isHiddenImageHint(line));
	if (kept.length === lines.length) return markdown;
	const head = markdown.slice(0, splitAt);
	return kept.length > 0 ? `${head}\n\n${kept.join("\n")}` : head;
}

installImagePasteMarkers();

export default function (pi: ExtensionAPI) {
	pi.registerMarkdownTransformer(stripImageHints, { messageTypes: ["user"] });

	pi.on("input", async (event, ctx) => {
		if (event.source !== "interactive") return;
		if (parseMarkers(event.text).length === 0) {
			// 不带标记的提交也清表：编号不跨消息，旧编号不会在新消息里挂上旧图。
			markerState().paths.clear();
			return;
		}
		try {
			const { result, stale } = await transformInput(event.text, event.images ?? []);
			if (stale.length > 0) ctx.ui.notify(staleNotice(stale), "warning");
			return result;
		} catch {
			// 读文件之外没有失败面，宁可发原文也不阻断提交。
			return;
		}
	});

	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI || ctx.mode !== "tui") return;
		const previous = ctx.ui.getEditorComponent();
		const marked = previous as (EditorFactory & Record<symbol, unknown>) | undefined;
		const holder = marked?.[FACTORY_KEY] as { inner: EditorFactory | undefined } | undefined;
		const inner = holder ? holder.inner : previous;
		const factory: EditorFactory = (tui, theme, keybindings) =>
			inner
				? inner(tui, theme, keybindings)
				: new CustomEditor(tui, theme, keybindings, { embedWorkingStatus: true });
		(factory as EditorFactory & Record<symbol, unknown>)[FACTORY_KEY] = { inner };
		ctx.ui.setEditorComponent(factory);
	});
}
