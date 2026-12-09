import { describe, expect, test } from "bun:test";
import { evaluateSpecs, parsePrefixRegistry, parseSpecFile } from "./behavior-specs";

describe("check-behavior-specs", () => {
	test("[REL-010] parses registered prefixes including archived module prefixes and ignores code fences", () => {
		const readme = `
| 前缀 | 归属范围 |
| :--- | :--- |
| \`KERNEL\` | 内核 |
| \`FOUND\` | 运行底座 |
| \`REL\` | 发行构建 |
| \`MEM\` | 已归档模块 |
| \`EVENTS\` | 已归档模块 |
\`\`\`md
| \`FAKE\` | code fence should be ignored |
\`\`\`
`;
		const prefixes = parsePrefixRegistry(readme);
		expect(prefixes.has("KERNEL")).toBe(true);
		expect(prefixes.has("FOUND")).toBe(true);
		expect(prefixes.has("REL")).toBe(true);
		expect(prefixes.has("MEM")).toBe(true);
		expect(prefixes.has("EVENTS")).toBe(true);
		expect(prefixes.has("FAKE")).toBe(false);
	});

	test("detects duplicate IDs, unregistered prefixes, invalid statuses, missing test files, and StaticRef vs [ID]Tag counts", () => {
		const specPath = "/tmp/workspace/Chrona/docs/specs/sample.md";
		const files: Record<string, string> = {
			[specPath]: `
| ID | 场景 | 触发 | 预期 | 异常 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| \`KERNEL-001\` | s1 | w1 | t1 | e1 | \`packages/a.bun.test.ts\` | \`tested\` |
| \`KERNEL-004\` | s2 | w2 | t2 | e2 | \`packages/untagged.bun.test.ts\` | \`tested\` |
| \`KERNEL-001\` | s3 | w3 | t3 | e3 | \`packages/missing.bun.test.ts\` | \`tested\` |
| \`UNKNOWN-001\` | s4 | w4 | t4 | e4 | 待补 | \`planned\` |
| \`KERNEL-002\` | s5 | w5 | t5 | e5 | 待补 | \`done\` |
| \`KERNEL-003\` | s6 | w6 | t6 | e6 | 待补 | \`tested\` |
`,
			"/tmp/workspace/Chrona/packages/a.bun.test.ts": `test("[KERNEL-001] works", () => {});`,
			"/tmp/workspace/Chrona/packages/untagged.bun.test.ts": `test("existing static assertion", () => {});`,
		};

		const nonStrict = evaluateSpecs([specPath], new Set(["KERNEL"]), {
			strictTags: false,
			readText: (path) => files[path] ?? "",
			fileExists: (path) => path in files,
		});
		expect(nonStrict.totals.taggedCount).toBe(1);
		expect(nonStrict.totals.staticRefCount).toBe(1);

		const strict = evaluateSpecs([specPath], new Set(["KERNEL"]), {
			strictTags: true,
			readText: (path) => files[path] ?? "",
			fileExists: (path) => path in files,
		});

		const codes = strict.findings.map((finding) => `${finding.id}:${finding.code}`);
		expect(codes).toContain("KERNEL-001:duplicate-id");
		expect(codes).toContain("KERNEL-001:missing-test-file");
		expect(codes).toContain("KERNEL-004:missing-id-tag");
		expect(codes).toContain("UNKNOWN-001:unregistered-prefix");
		expect(codes).toContain("KERNEL-002:invalid-status");
		expect(codes).toContain("KERNEL-003:missing-test-ref");
	});

	test("detects detached spec rows and oversized (>50 rows) unsplit tables in main repo specs", () => {
		const brokenPath = "/tmp/workspace/Chrona/docs/specs/broken.md";
		const oversizedPath = "/tmp/workspace/Chrona/docs/specs/oversized.md";
		const manyRows = Array.from({ length: 52 }, (_, idx) => {
			const id = `FOUND-${String(idx + 1).padStart(3, "0")}`;
			return `| \`${id}\` | s | w | t | e | 待补 | \`planned\` |`;
		}).join("\n");

		const files: Record<string, string> = {
			[brokenPath]: `
| ID | 场景 | 触发 | 预期 | 异常 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| \`KERNEL-001\` | s1 | w1 | t1 | e1 | 待补 | \`planned\` |

---
| \`KERNEL-180\` | detached | w2 | t2 | e2 | 待补 | \`planned\` |
`,
			[oversizedPath]: `
| ID | 场景 | 触发 | 预期 | 异常 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
${manyRows}
`,
		};

		const report = evaluateSpecs([brokenPath, oversizedPath], new Set(["KERNEL", "FOUND"]), {
			repoOnly: true,
			readText: (path) => files[path] ?? "",
			fileExists: (path) => path in files,
		});
		const codes = report.findings.map((finding) => `${finding.id}:${finding.code}`);
		expect(codes).toContain("KERNEL-180:broken-table-row");
		expect(codes).toContain("TABLE:oversized-spec-table");
	});

	test("validates journey detail sections and cross-referenced fine-grained spec IDs", () => {
		const journeysPath = "/tmp/workspace/Chrona/docs/specs/journeys.md";
		const kernelPath = "/tmp/workspace/Chrona/docs/specs/kernel.md";
		const files: Record<string, string> = {
			[kernelPath]: `
| ID | 场景 | 触发 | 预期 | 异常 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| \`KERNEL-001\` | s1 | w1 | t1 | e1 | 待补 | \`planned\` |
`,
			[journeysPath]: `
| ID | 旅程名称 | 涉及模块 | 核心目标 | 异常 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| \`JOURNEY-001\` | ok | KERNEL | g1 | e1 | 待补 | \`planned\` |
| \`JOURNEY-002\` | bad ref | KERNEL | g2 | e2 | 待补 | \`planned\` |
| \`JOURNEY-003\` | no detail | KERNEL | g3 | e3 | 待补 | \`planned\` |

### \`JOURNEY-001\` ok
- **关联细粒度规范**：\`KERNEL-001\`、\`CHAT-001\`

### \`JOURNEY-002\` bad ref
- **关联细粒度规范**：\`KERNEL-999\`
`,
		};

		const repoOnlyReport = evaluateSpecs([kernelPath, journeysPath], new Set(["JOURNEY", "KERNEL", "CHAT"]), {
			repoOnly: true,
			readText: (path) => files[path] ?? "",
			fileExists: (path) => path in files,
		});
		const codes = repoOnlyReport.findings.map((finding) => `${finding.id}:${finding.code}`);
		expect(codes).not.toContain("JOURNEY-001:unknown-linked-spec-id");
		expect(codes).toContain("JOURNEY-002:unknown-linked-spec-id");
		expect(codes).toContain("JOURNEY-003:missing-journey-detail");
	});

	test("supports bare IDs and single accidental blank line in sibling module specs", () => {
		const specPath = "/tmp/workspace/chrona-module-chat/docs/behavior-spec.md";
		const content = `
| ID | 场景 | 触发 | 预期 | 异常 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| CHAT-001 | s1 | w1 | t1 | e1 | Unit [\`reconcile.bun.test.ts\`](../reconcile.bun.test.ts) | \`tested\` |

| CHAT-002 | s2 | w2 | t2 | e2 | 待补 | \`implemented\` |
`;
		const entries = parseSpecFile(specPath, content, {
			repoRoot: "/tmp/workspace/chrona-module-chat",
			fileExists: (path) => path === "/tmp/workspace/chrona-module-chat/reconcile.bun.test.ts",
		});

		expect(entries.map((item) => item.id)).toEqual(["CHAT-001", "CHAT-002"]);
		expect(entries[0]?.testRefs[0]?.resolvedPath).toBe("/tmp/workspace/chrona-module-chat/reconcile.bun.test.ts");
	});
});
