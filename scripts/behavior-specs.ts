import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

const CHRONA_ROOT = resolve(import.meta.dirname, "..");
const WORKSPACE_ROOT = resolve(CHRONA_ROOT, "..");
const SPECS_DIR = resolve(CHRONA_ROOT, "docs/specs");
export const REGISTRY_PATH = resolve(SPECS_DIR, "README.md");

export const VALID_STATUSES = ["planned", "implemented", "tested", "verified", "deprecated"] as const;
export type SpecStatus = (typeof VALID_STATUSES)[number];

export const VALID_STATUS_SET = new Set<string>(VALID_STATUSES);
const SPEC_ID_RE = /^([A-Z][A-Z0-9]*)-(\d{3,})$/u;
const TEST_FILE_RE = /(?:(?:\.bun\.test|\.integration\.test|\.browser-test|\.test|\.spec)\.[cm]?[jt]sx?|state-machine-invariants\.ts)$/iu;
const CODE_PATH_RE = /^(?:\.\.?\/)?[A-Za-z0-9_./-]+\.[cm]?[jt]sx?$/u;

export interface PathReference {
	raw: string;
	kind: "markdown-link" | "inline-code";
	isTestFile: boolean;
	resolvedPath: string | null;
	externalToRepo: boolean;
}

export interface SpecEntry {
	id: string;
	prefix: string;
	file: string;
	displayFile: string;
	line: number;
	summary: string;
	status: string;
	verificationCell: string;
	testRefs: PathReference[];
	hasIdTagInTests: boolean;
}

export interface SpecFinding {
	severity: "error" | "warning";
	code:
		| "duplicate-id"
		| "unregistered-prefix"
		| "invalid-status"
		| "missing-test-ref"
		| "missing-test-file"
		| "missing-id-tag";
	file: string;
	line: number;
	id: string;
	message: string;
}

export interface SpecFileSummary {
	file: string;
	displayFile: string;
	prefixes: string[];
	total: number;
	counts: Record<SpecStatus, number>;
	taggedCount: number;
	testedOrVerifiedCount: number;
}

export interface CheckReport {
	files: SpecFileSummary[];
	entries: SpecEntry[];
	findings: SpecFinding[];
	totals: {
		total: number;
		counts: Record<SpecStatus, number>;
		taggedCount: number;
		testedOrVerifiedCount: number;
	};
}

export function splitMarkdownRow(line: string): string[] {
	const inner = line.trim().replace(/^\|/u, "").replace(/\|$/u, "");
	const cells: string[] = [];
	let current = "";
	for (let i = 0; i < inner.length; i++) {
		const ch = inner[i];
		if (ch === "\\" && inner[i + 1] === "|") {
			current += "|";
			i++;
			continue;
		}
		if (ch === "|") {
			cells.push(current.trim());
			current = "";
			continue;
		}
		current += ch;
	}
	cells.push(current.trim());
	return cells;
}

function stripBackticks(value: string): string {
	const trimmed = value.trim();
	if (trimmed.startsWith("`") && trimmed.endsWith("`") && trimmed.length >= 2) {
		return trimmed.slice(1, -1).trim();
	}
	return trimmed;
}

export function parsePrefixRegistry(readmeContent: string): Set<string> {
	const prefixes = new Set<string>();
	let inFence = false;
	for (const rawLine of readmeContent.split(/\r?\n/u)) {
		const line = rawLine.trim();
		if (line.startsWith("```")) {
			inFence = !inFence;
			continue;
		}
		if (inFence || !line.startsWith("|")) continue;
		const cells = splitMarkdownRow(line);
		const first = stripBackticks(cells[0] ?? "");
		if (cells.length >= 2 && /^[A-Z][A-Z0-9]{1,15}$/u.test(first)) {
			prefixes.add(first);
		}
	}
	return prefixes;
}

export function inferRepoRoot(specFilePath: string): string {
	const parentDir = dirname(resolve(specFilePath));
	if (parentDir.endsWith("/docs/specs") || parentDir.endsWith("\\docs\\specs")) {
		return resolve(parentDir, "../..");
	}
	return resolve(parentDir, "..");
}

function resolveTestRef(
	rawTarget: string,
	kind: "markdown-link" | "inline-code",
	specFilePath: string,
	repoRoot: string,
	fileExists: (path: string) => boolean,
): PathReference | null {
	const cleaned = rawTarget.replace(/[?#].*$/u, "").trim();
	if (!CODE_PATH_RE.test(cleaned) || !TEST_FILE_RE.test(cleaned)) return null;

	const specDir = dirname(specFilePath);
	const candidates =
		kind === "markdown-link"
			? [resolve(specDir, cleaned), resolve(repoRoot, cleaned)]
			: [resolve(repoRoot, cleaned), resolve(specDir, cleaned), resolve(WORKSPACE_ROOT, cleaned)];

	const found = candidates.find((candidate) => fileExists(candidate)) ?? null;
	const primary = found ?? candidates[0]!;
	return {
		raw: cleaned,
		kind,
		isTestFile: true,
		resolvedPath: found,
		externalToRepo: relative(CHRONA_ROOT, primary).startsWith(".."),
	};
}

export function extractTestReferences(
	verificationCell: string,
	specFilePath: string,
	repoRoot: string,
	fileExists: (path: string) => boolean = existsSync,
): PathReference[] {
	const refs: PathReference[] = [];
	const seen = new Set<string>();
	const collect = (rawTarget: string, kind: "markdown-link" | "inline-code") => {
		const ref = resolveTestRef(rawTarget, kind, specFilePath, repoRoot, fileExists);
		if (!ref) return;
		const key = ref.resolvedPath ?? ref.raw;
		if (seen.has(key)) return;
		seen.add(key);
		refs.push(ref);
	};

	for (const match of verificationCell.matchAll(/\[[^\]]*\]\(([^)]+)\)/gu)) {
		if (match[1]) collect(match[1], "markdown-link");
	}
	for (const match of verificationCell.matchAll(/`([^`]+)`/gu)) {
		if (match[1]) collect(match[1], "inline-code");
	}
	return refs;
}

interface TableState {
	inFence: boolean;
	inSpecTable: boolean;
	statusColIndex: number;
	verificationColIndex: number;
}

function isSpecHeaderRow(firstCell: string, lastCell: string): boolean {
	return firstCell.toUpperCase() === "ID" && (lastCell === "状态" || lastCell.toLowerCase() === "status");
}

function buildSpecEntry(
	cells: string[],
	state: TableState,
	meta: {
		specFilePath: string;
		displayFile: string;
		repoRoot: string;
		line: number;
		fileExists: (path: string) => boolean;
	},
): SpecEntry | null {
	const firstCell = stripBackticks(cells[0] ?? "");
	const idMatch = SPEC_ID_RE.exec(firstCell);
	if (!idMatch) return null;
	if (!state.inSpecTable && cells.length < 6) return null;

	const statusIdx = state.inSpecTable ? state.statusColIndex : cells.length - 1;
	const verifyIdx = state.inSpecTable ? state.verificationColIndex : cells.length - 2;
	const verificationCell = cells[verifyIdx] ?? "";

	return {
		id: firstCell,
		prefix: idMatch[1]!,
		file: meta.specFilePath,
		displayFile: meta.displayFile,
		line: meta.line,
		summary: (cells[1] ?? "").replace(/\s+/gu, " ").trim(),
		status: stripBackticks(cells.at(statusIdx) ?? cells.at(-1) ?? ""),
		verificationCell,
		testRefs: extractTestReferences(verificationCell, meta.specFilePath, meta.repoRoot, meta.fileExists),
		hasIdTagInTests: false,
	};
}

export function parseSpecFile(
	specFilePath: string,
	content: string,
	options: {
		displayFile?: string;
		repoRoot?: string;
		fileExists?: (path: string) => boolean;
	} = {},
): SpecEntry[] {
	const repoRoot = options.repoRoot ?? inferRepoRoot(specFilePath);
	const displayFile = options.displayFile ?? relative(WORKSPACE_ROOT, specFilePath);
	const fileExists = options.fileExists ?? existsSync;
	const entries: SpecEntry[] = [];
	const state: TableState = { inFence: false, inSpecTable: false, statusColIndex: -1, verificationColIndex: -1 };

	const lines = content.split(/\r?\n/u);
	for (const [i, line] of lines.entries()) {
		const trimmed = line.trim();
		if (trimmed.startsWith("```")) {
			state.inFence = !state.inFence;
			state.inSpecTable = false;
			continue;
		}
		if (state.inFence) continue;
		if (!trimmed.startsWith("|")) {
			state.inSpecTable = false;
			continue;
		}

		const cells = splitMarkdownRow(trimmed);
		const firstCell = stripBackticks(cells[0]!);
		const lastCell = stripBackticks(cells[cells.length - 1]!);
		if (isSpecHeaderRow(firstCell, lastCell)) {
			state.inSpecTable = true;
			state.statusColIndex = cells.length - 1;
			state.verificationColIndex = Math.max(1, cells.length - 2);
			continue;
		}

		const entry = buildSpecEntry(cells, state, {
			specFilePath,
			displayFile,
			repoRoot,
			line: i + 1,
			fileExists,
		});
		if (entry) entries.push(entry);
	}
	return entries;
}

export function discoverSpecFiles(repoOnly: boolean): string[] {
	const files: string[] = [];
	if (existsSync(SPECS_DIR)) {
		for (const entry of readdirSync(SPECS_DIR, { withFileTypes: true })) {
			if (entry.isFile() && entry.name.endsWith(".md") && entry.name !== "README.md") {
				files.push(resolve(SPECS_DIR, entry.name));
			}
		}
	}
	if (!repoOnly && existsSync(WORKSPACE_ROOT)) {
		for (const entry of readdirSync(WORKSPACE_ROOT, { withFileTypes: true })) {
			if (!entry.isDirectory() || entry.name === "Chrona") continue;
			const candidate = resolve(WORKSPACE_ROOT, entry.name, "docs/behavior-spec.md");
			if (existsSync(candidate)) files.push(candidate);
		}
	}
	return files.sort((a, b) => a.localeCompare(b));
}

function isAutomated(status: SpecStatus | null) {
	return status === "tested" || status === "verified";
}

function emptyCounts(): Record<SpecStatus, number> {
	return { planned: 0, implemented: 0, tested: 0, verified: 0, deprecated: 0 };
}

function verifyTestedEntry(
	entry: SpecEntry,
	findings: SpecFinding[],
	options: { repoOnly: boolean; strictTags: boolean; readTestContent: (path: string) => string },
): boolean {
	if (entry.testRefs.length === 0) {
		findings.push({
			severity: "error",
			code: "missing-test-ref",
			file: entry.displayFile,
			line: entry.line,
			id: entry.id,
			message: `Status '${entry.status}' requires at least one referenced test file path`,
		});
		return false;
	}

	let foundTag = false;
	for (const ref of entry.testRefs) {
		if (!ref.resolvedPath) {
			if (options.repoOnly && ref.externalToRepo) continue;
			findings.push({
				severity: "error",
				code: "missing-test-file",
				file: entry.displayFile,
				line: entry.line,
				id: entry.id,
				message: `Referenced test file does not exist: ${ref.raw}`,
			});
			continue;
		}
		if (options.readTestContent(ref.resolvedPath).includes(`[${entry.id}]`)) {
			foundTag = true;
		}
	}

	entry.hasIdTagInTests = foundTag;
	if (!foundTag && options.strictTags) {
		findings.push({
			severity: "error",
			code: "missing-id-tag",
			file: entry.displayFile,
			line: entry.line,
			id: entry.id,
			message: `No referenced test file contains tag '[${entry.id}]'`,
		});
	}
	return foundTag;
}

function validateEntryMeta(
	entry: SpecEntry,
	registeredPrefixes: Set<string>,
	seenIds: Map<string, { displayFile: string; line: number }>,
	findings: SpecFinding[],
): SpecStatus | null {
	if (registeredPrefixes.size > 0 && !registeredPrefixes.has(entry.prefix)) {
		findings.push({
			severity: "error",
			code: "unregistered-prefix",
			file: entry.displayFile,
			line: entry.line,
			id: entry.id,
			message: `Prefix '${entry.prefix}' is not registered in Chrona/docs/specs/README.md`,
		});
	}

	const existing = seenIds.get(entry.id);
	if (existing) {
		findings.push({
			severity: "error",
			code: "duplicate-id",
			file: entry.displayFile,
			line: entry.line,
			id: entry.id,
			message: `Duplicate spec ID '${entry.id}' (first seen at ${existing.displayFile}:${existing.line})`,
		});
	} else {
		seenIds.set(entry.id, { displayFile: entry.displayFile, line: entry.line });
	}

	if (!VALID_STATUS_SET.has(entry.status)) {
		findings.push({
			severity: "error",
			code: "invalid-status",
			file: entry.displayFile,
			line: entry.line,
			id: entry.id,
			message: `Invalid status '${entry.status}' (expected one of: ${VALID_STATUSES.join(", ")})`,
		});
		return null;
	}
	return entry.status as SpecStatus;
}

function matchesFilters(entry: SpecEntry, filters: string[]): boolean {
	if (filters.length === 0) return true;
	return filters.some(
		(filter) =>
			entry.prefix.toLowerCase() === filter ||
			entry.id.toLowerCase() === filter ||
			entry.displayFile.toLowerCase().includes(filter),
	);
}

export function evaluateSpecs(
	specFiles: string[],
	registeredPrefixes: Set<string>,
	options: {
		repoOnly?: boolean;
		strictTags?: boolean;
		filters?: string[];
		readText?: (path: string) => string;
		fileExists?: (path: string) => boolean;
	} = {},
): CheckReport {
	const readText = options.readText ?? ((path: string) => readFileSync(path, "utf8"));
	const fileExists = options.fileExists ?? existsSync;
	const filters = (options.filters ?? []).map((item) => item.trim().toLowerCase()).filter(Boolean);
	const testCache = new Map<string, string>();
	const readTestContent = (path: string): string => {
		const cached = testCache.get(path);
		if (cached !== undefined) return cached;
		const content = readText(path);
		testCache.set(path, content);
		return content;
	};

	const allEntries: SpecEntry[] = [];
	const fileSummaries: SpecFileSummary[] = [];
	const findings: SpecFinding[] = [];
	const seenIds = new Map<string, { displayFile: string; line: number }>();
	const totals = { total: 0, counts: emptyCounts(), taggedCount: 0, testedOrVerifiedCount: 0 };

	for (const specFile of specFiles) {
		const displayFile = relative(WORKSPACE_ROOT, specFile);
		const entries = parseSpecFile(specFile, readText(specFile), { displayFile, fileExists }).filter((entry) =>
			matchesFilters(entry, filters),
		);
		if (filters.length > 0 && entries.length === 0) continue;

		const counts = emptyCounts();
		const prefixSet = new Set<string>();
		let taggedCount = 0;
		let testedOrVerifiedCount = 0;

		for (const entry of entries) {
			prefixSet.add(entry.prefix);
			totals.total++;
			const status = validateEntryMeta(entry, registeredPrefixes, seenIds, findings);
			if (status) {
				counts[status]++;
				totals.counts[status]++;
			}
			if (isAutomated(status)) {
				testedOrVerifiedCount++;
				totals.testedOrVerifiedCount++;
				const tagged = verifyTestedEntry(entry, findings, {
					repoOnly: Boolean(options.repoOnly),
					strictTags: Boolean(options.strictTags),
					readTestContent,
				});
				if (tagged) {
					taggedCount++;
					totals.taggedCount++;
				}
			}
			allEntries.push(entry);
		}

		fileSummaries.push({
			file: specFile,
			displayFile,
			prefixes: [...prefixSet].sort(),
			total: entries.length,
			counts,
			taggedCount,
			testedOrVerifiedCount,
		});
	}

	return { files: fileSummaries, entries: allEntries, findings, totals };
}
