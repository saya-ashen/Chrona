import { describe, expect, test } from "bun:test";
import { evaluateSpecs, parsePrefixRegistry, parseSpecFile } from "./behavior-specs";

describe("check-behavior-specs", () => {
	test("parses registered prefixes from README tables", () => {
		const readme = `
| 前缀 | 归属范围 |
| :--- | :--- |
| \`KERNEL\` | 内核 |
| \`CHAT\` | 聊天 |
\`\`\`md
| \`FAKE\` | code fence should be ignored |
\`\`\`
`;
		const prefixes = parsePrefixRegistry(readme);
		expect(prefixes.has("KERNEL")).toBe(true);
		expect(prefixes.has("CHAT")).toBe(true);
		expect(prefixes.has("FAKE")).toBe(false);
	});

	test("detects duplicate IDs, unregistered prefixes, invalid statuses, and missing test files", () => {
		const specPath = "/tmp/workspace/Chrona/docs/specs/sample.md";
		const files: Record<string, string> = {
			[specPath]: `
| ID | 场景 | 触发 | 预期 | 异常 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| \`KERNEL-001\` | s1 | w1 | t1 | e1 | \`packages/a.bun.test.ts\` | \`tested\` |
| \`KERNEL-001\` | s2 | w2 | t2 | e2 | \`packages/missing.bun.test.ts\` | \`tested\` |
| \`UNKNOWN-001\` | s3 | w3 | t3 | e3 | 待补 | \`planned\` |
| \`KERNEL-002\` | s4 | w4 | t4 | e4 | 待补 | \`done\` |
| \`KERNEL-003\` | s5 | w5 | t5 | e5 | 待补 | \`tested\` |
`,
			"/tmp/workspace/Chrona/packages/a.bun.test.ts": `test("[KERNEL-001] works", () => {});`,
		};

		const report = evaluateSpecs([specPath], new Set(["KERNEL"]), {
			strictTags: true,
			readText: (path) => files[path] ?? "",
			fileExists: (path) => path in files,
		});

		const codes = report.findings.map((finding) => `${finding.id}:${finding.code}`);
		expect(codes).toContain("KERNEL-001:duplicate-id");
		expect(codes).toContain("KERNEL-001:missing-test-file");
		expect(codes).toContain("UNKNOWN-001:unregistered-prefix");
		expect(codes).toContain("KERNEL-002:invalid-status");
		expect(codes).toContain("KERNEL-003:missing-test-ref");
		expect(report.totals.taggedCount).toBe(1);
	});

	test("supports bare IDs and markdown links in verification column", () => {
		const specPath = "/tmp/workspace/chrona-module-chat/docs/behavior-spec.md";
		const content = `
| ID | 场景 | 触发 | 预期 | 异常 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| CHAT-001 | s1 | w1 | t1 | e1 | Unit [\`reconcile.bun.test.ts\`](../reconcile.bun.test.ts) | \`tested\` |
`;
		const entries = parseSpecFile(specPath, content, {
			repoRoot: "/tmp/workspace/chrona-module-chat",
			fileExists: (path) => path === "/tmp/workspace/chrona-module-chat/reconcile.bun.test.ts",
		});

		expect(entries).toHaveLength(1);
		expect(entries[0]?.id).toBe("CHAT-001");
		expect(entries[0]?.testRefs).toHaveLength(1);
		expect(entries[0]?.testRefs[0]?.resolvedPath).toBe("/tmp/workspace/chrona-module-chat/reconcile.bun.test.ts");
	});

	test("still parses spec rows separated by an accidental blank line", () => {
		const specPath = "/tmp/workspace/chrona-module-chat/docs/behavior-spec.md";
		const content = `
| ID | 场景 | 触发 | 预期 | 异常 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| CHAT-054 | s1 | w1 | t1 | e1 | 待补 | \`implemented\` |

| CHAT-055 | s2 | w2 | t2 | e2 | 待补 | \`implemented\` |
`;
		const entries = parseSpecFile(specPath, content, {
			repoRoot: "/tmp/workspace/chrona-module-chat",
			fileExists: () => false,
		});

		expect(entries.map((item) => item.id)).toEqual(["CHAT-054", "CHAT-055"]);
	});
});
