#!/usr/bin/env bun

import { existsSync, readFileSync } from "node:fs";
import { discoverSpecFiles, evaluateSpecs, parsePrefixRegistry, REGISTRY_PATH, VALID_STATUSES, VALID_STATUS_SET, type CheckReport } from "./behavior-specs";

function formatRow(label: string, width: number, cols: Array<string | number>): string {
	const padRight = (text: string, w: number) => (text.length >= w ? text : `${text}${" ".repeat(w - text.length)}`);
	const padLeft = (text: string, w: number) => (text.length >= w ? text : `${" ".repeat(w - text.length)}${text}`);
	const widths = [6, 6, 6, 6, 6, 6, 9, 9];
	return [padRight(label, width), ...cols.map((c, idx) => padLeft(String(c), widths[idx] ?? 6))].join("  ");
}

function formatReport(report: CheckReport, statusFilter: string | null): string {
	const fileWidth = Math.max(24, ...report.files.map((item) => item.displayFile.length));
	const header = formatRow("Spec File", fileWidth, ["Total", "Plan", "Impl", "Test", "Verif", "Depr", "StaticRef", "[ID]Tag"]);
	const divider = "-".repeat(header.length);
	const lines = ["Behavior Spec Coverage & Integrity Report", divider, header, divider];

	for (const file of report.files) {
		lines.push(
			formatRow(file.displayFile, fileWidth, [
				file.total,
				file.counts.planned,
				file.counts.implemented,
				file.counts.tested,
				file.counts.verified,
				file.counts.deprecated,
				`${file.staticRefCount}/${file.testedOrVerifiedCount}`,
				`${file.taggedCount}/${file.testedOrVerifiedCount}`,
			]),
		);
	}

	const totalStaticText = `${report.totals.staticRefCount}/${report.totals.testedOrVerifiedCount}`;
	const totalTagText = `${report.totals.taggedCount}/${report.totals.testedOrVerifiedCount}`;
	lines.push(
		divider,
		formatRow(`TOTAL (${report.files.length} files)`, fileWidth, [
			report.totals.total,
			report.totals.counts.planned,
			report.totals.counts.implemented,
			report.totals.counts.tested,
			report.totals.counts.verified,
			report.totals.counts.deprecated,
			totalStaticText,
			totalTagText,
		]),
	);

	const activeTotal = report.totals.total - report.totals.counts.deprecated;
	const covered = report.totals.counts.tested + report.totals.counts.verified;
	const coveredPct = activeTotal > 0 ? ((covered / activeTotal) * 100).toFixed(1) : "0.0";
	lines.push(
		"",
		`Active specs: ${activeTotal} | Automated/Verified: ${covered} (${coveredPct}%) | StaticRef: ${totalStaticText} | [ID]Tag: ${totalTagText}`,
	);

	if (statusFilter) {
		const matched = report.entries.filter((entry) => entry.status === statusFilter);
		lines.push("", `Entries with status '${statusFilter}' (${matched.length}):`);
		for (const entry of matched) {
			const clipped = entry.summary.length > 72 ? `${entry.summary.slice(0, 69)}...` : entry.summary;
			lines.push(`  - ${entry.id} (${entry.displayFile}:${entry.line}) ${clipped}`);
		}
	}

	const errors = report.findings.filter((item) => item.severity === "error");
	if (errors.length > 0) {
		lines.push("", `Errors (${errors.length}):`);
		for (const err of errors) {
			lines.push(`  [ERROR] ${err.file}:${err.line} (${err.id}) [${err.code}] ${err.message}`);
		}
	} else {
		lines.push("", "Integrity check passed: 0 errors.");
	}
	return lines.join("\n");
}

const booleanOptions = new Map<string, "repoOnly" | "strictTags" | "json" | "help">([
	["--repo-only", "repoOnly"],
	["--strict-tags", "strictTags"],
	["--json", "json"],
	["-h", "help"],
	["--help", "help"],
]);

function parseCliArgs(argv: string[]) {
	const state = { repoOnly: false, strictTags: false, json: false, help: false, filters: [] as string[], statusFilter: null as string | null };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		const flag = booleanOptions.get(arg);
		if (flag) state[flag] = true;
		else if (arg === "--filter") state.filters.push(...(argv[++i] ?? "").split(","));
		else if (arg.startsWith("--filter=")) state.filters.push(...arg.slice("--filter=".length).split(","));
		else if (arg === "--status") state.statusFilter = argv[++i] ?? null;
		else if (arg.startsWith("--status=")) state.statusFilter = arg.slice("--status=".length);
	}
	return state;
}

function main(): void {
	const args = parseCliArgs(process.argv.slice(2));
	if (args.help) {
		console.log(
			[
				"Usage: bun run scripts/check-behavior-specs.ts [options]",
				"",
				"Options:",
				"  --repo-only            Only scan Chrona/docs/specs/*.md (skip sibling module repos)",
				"  --filter <a,b>         Filter by prefix, ID, or file path substring (e.g. --filter CHAT,KERNEL)",
				`  --status <status>      Print worklist of entries matching status (${VALID_STATUSES.join("|")})`,
				"  --strict-tags          Fail if any tested/verified entry lacks [ID] tag in its referenced test file",
				"  --json                 Output machine-readable JSON report",
				"  -h, --help             Show this help message",
			].join("\n"),
		);
		return;
	}

	if (args.statusFilter && !VALID_STATUS_SET.has(args.statusFilter)) {
		console.error(`Invalid --status '${args.statusFilter}'. Expected one of: ${VALID_STATUSES.join(", ")}`);
		process.exit(1);
	}

	const registeredPrefixes = existsSync(REGISTRY_PATH)
		? parsePrefixRegistry(readFileSync(REGISTRY_PATH, "utf8"))
		: new Set<string>();
	const report = evaluateSpecs(discoverSpecFiles(args.repoOnly), registeredPrefixes, {
		repoOnly: args.repoOnly,
		strictTags: args.strictTags,
		filters: args.filters,
	});

	console.log(args.json ? JSON.stringify(report, null, 2) : formatReport(report, args.statusFilter));
	if (report.findings.some((item) => item.severity === "error")) {
		process.exit(1);
	}
}

if (import.meta.main) {
	main();
}
