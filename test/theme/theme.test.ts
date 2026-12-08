/**
 * 主题文件校验：文件名与 name 一致，每个颜色值都是合法写法或能解析到的变量。
 *
 * 只检查每个值能不能解析，不比对 Pi 内部的 token 清单，也不查键名：Pi 升级新增 token 时这里不会
 * 误报，手改主题留下的失效引用与写错的颜色值仍会被抓到。
 *
 * 运行：npm test
 */
import assert from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { check, finish } from "../harness.ts";

const THEME_DIR = "themes";
const HEX = /^#([\da-f]{3}|[\da-f]{6})$/i;
const FUNCTIONAL = /^(oklch|okhsl)\(/i;

type ColorValue = string | number;

interface ThemeFile {
	name: string;
	vars?: Record<string, ColorValue>;
	colors: Record<string, ColorValue>;
	export?: Record<string, ColorValue>;
}

/**
 * 颜色可以是 hex、oklch/okhsl、0 到 255 索引、空串（终端默认），
 * 或一个能链式解析到上述写法的变量名；循环引用与不存在的变量都算无效。
 */
function resolvable(value: unknown, vars: Record<string, ColorValue>, seen: Set<string> = new Set()): boolean {
	if (value === "") return true;
	if (typeof value === "number") return Number.isInteger(value) && value >= 0 && value <= 255;
	if (typeof value !== "string") return false;
	if (HEX.test(value) || FUNCTIONAL.test(value)) return true;
	if (seen.has(value)) return false;
	seen.add(value);
	const next = vars[value];
	return next === undefined ? false : resolvable(next, vars, seen);
}

const themes = readdirSync(THEME_DIR)
	.filter((file) => file.endsWith(".json"))
	.map((file) => ({ file, theme: JSON.parse(readFileSync(join(THEME_DIR, file), "utf8")) as ThemeFile }));

check("themes 目录至少有一个主题文件", () => {
	assert.ok(themes.length > 0, "themes/ 下没有 .json");
});

for (const { file, theme } of themes) {
	check(`${file}：name 与文件名一致且不含 /`, () => {
		assert.strictEqual(theme.name, file.replace(/\.json$/, ""));
		assert.ok(!theme.name.includes("/"), `name 不能含 /：${theme.name}`);
	});

	check(`${file}：colors 与 export 的每个值都能解析`, () => {
		const colors = theme.colors ?? {};
		assert.ok(Object.keys(colors).length > 0, "colors 为空，等于没有校验");
		const vars = theme.vars ?? {};
		const broken = Object.entries({ ...colors, ...(theme.export ?? {}) })
			.filter(([, value]) => !resolvable(value, vars))
			.map(([key, value]) => `${key}=${JSON.stringify(value)}`);
		assert.deepStrictEqual(broken, [], `无法解析的颜色：${broken.join(", ")}`);
	});
}

finish();
