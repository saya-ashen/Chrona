import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, relative, resolve } from "node:path";

const CHRONA_ROOT = resolve(import.meta.dirname, "..");
const WORKSPACE_ROOT = resolve(CHRONA_ROOT, "..");
const SPECS_DIR = resolve(CHRONA_ROOT, "docs/specs");
export const REGISTRY_PATH = resolve(SPECS_DIR, "README.md");

export const VALID_STATUSES = ["planned", "implemented", "tested", "verified", "deprecated"] as const;
export type SpecStatus = (typeof VALID_STATUSES)[number];
export const VALID_STATUS_SET = new Set<string>(VALID_STATUSES);

const SPEC_ID_RE = /^([A-Z][A-Z0-9]*)-(\d{3,})$/u;
const INLINE_SPEC_ID_RE = /\b([A-Z][A-Z0-9]*-\d{3,})\b/gu;
const PLACEHOLDER_SPEC_ID_RE = /\b[A-Z][A-Z0-9]*-xxx\b/iu;
const TEST_FILE_RE = /(?:(?:\.bun\.test|\.integration\.test|\.browser-test|\.test|\.spec)\.[cm]?[jt]sx?|state-machine-invariants\.ts)$/iu;
const CODE_PATH_RE = /^(?:\.\.?\/)?[A-Za-z0-9_./-]+\.[cm]?[jt]sx?$/u;
const MAX_SINGLE_TABLE_ROWS = 50;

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

export type SpecFindingCode =
	| "duplicate-id" | "unregistered-prefix" | "invalid-status" | "missing-test-ref"
	| "missing-test-file" | "missing-id-tag" | "broken-table-row" | "oversized-spec-table"
	| "missing-journey-detail" | "missing-journey-links" | "unknown-linked-spec-id";

export interface SpecFinding {
	severity: "error" | "warning";
	code: SpecFindingCode;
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
	staticRefCount: number;
	taggedCount: number;
	testedOrVerifiedCount: number;
}

export interface CheckReport {
	files: SpecFileSummary[];
	entries: SpecEntry[];
	findings: SpecFinding[];
	totals: { total: number; counts: Record<SpecStatus, number>; staticRefCount: number; taggedCount: number; testedOrVerifiedCount: number };
}

export interface JourneyDetailSection {
	id: string;
	line: number;
	linkedIds: string[];
	hasPlaceholderLink: boolean;
}

export interface ParsedSpecDocument {
	entries: SpecEntry[];
	structuralFindings: SpecFinding[];
	journeyDetails: Map<string, JourneyDetailSection>;
}

const errFinding = (file: string, line: number, id: string, code: SpecFindingCode, message: string): SpecFinding => ({
	severity: "error", code, file, line, id, message,
});

export function splitMarkdownRow(line: string): string[] {
	const inner = line.trim().replace(/^\|/u, "").replace(/\|$/u, "");
	const cells: string[] = [];
	let current = "";
	for (let i = 0; i < inner.length; i++) {
		const ch = inner[i];
		if (ch === "\\" && inner[i + 1] === "|") {
			current += "|";
			i++;
		} else if (ch === "|") {
			cells.push(current.trim());
			current = "";
		} else {
			current += ch;
		}
	}
	cells.push(current.trim());
	return cells;
}

const stripBackticks = (v: string) => {
	const t = v.trim();
	return t.startsWith("`") && t.endsWith("`") && t.length >= 2 ? t.slice(1, -1).trim() : t;
};

export function parsePrefixRegistry(readmeContent: string): Set<string> {
	const prefixes = new Set<string>();
	let inFence = false;
	for (const rawLine of readmeContent.split(/\r?\n/u)) {
		const line = rawLine.trim();
		if (line.startsWith("```")) inFence = !inFence;
		else if (!inFence && line.startsWith("|")) {
			const cells = splitMarkdownRow(line);
			const first = stripBackticks(cells[0] ?? "");
			if (cells.length >= 2 && /^[A-Z][A-Z0-9]{1,15}$/u.test(first)) prefixes.add(first);
		}
	}
	return prefixes;
}

export function inferRepoRoot(specFilePath: string): string {
	const parentDir = dirname(resolve(specFilePath)).replace(/\\/gu, "/");
	return parentDir.endsWith("/docs/specs") ? resolve(parentDir, "../..") : resolve(parentDir, "..");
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
	const candidates = kind === "markdown-link"
		? [resolve(specDir, cleaned), resolve(repoRoot, cleaned)]
		: [resolve(repoRoot, cleaned), resolve(specDir, cleaned), resolve(WORKSPACE_ROOT, cleaned)];
	const found = candidates.find((candidate) => fileExists(candidate)) ?? null;
	const primary = found ?? candidates[0]!;
	return { raw: cleaned, kind, isTestFile: true, resolvedPath: found, externalToRepo: relative(CHRONA_ROOT, primary).startsWith("..") };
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
		const key = ref ? (ref.resolvedPath ?? ref.raw) : null;
		if (!ref || !key || seen.has(key)) return;
		seen.add(key);
		refs.push(ref);
	};
	for (const match of verificationCell.matchAll(/\[[^\]]*\]\(([^)]+)\)/gu)) if (match[1]) collect(match[1], "markdown-link");
	for (const match of verificationCell.matchAll(/`([^`]+)`/gu)) if (match[1]) collect(match[1], "inline-code");
	return refs;
}

interface TableState {
	inFence: boolean;
	inSpecTable: boolean;
	headerLine: number;
	expectedCols: number;
	rowCount: number;
	statusColIndex: number;
	verificationColIndex: number;
	sawBlankAfterSpecRow: boolean;
}

interface BuildRowContext {
	specFilePath: string;
	displayFile: string;
	repoRoot: string;
	line: number;
	enforceStructure: boolean;
	fileExists: (path: string) => boolean;
}

const isSpecHeaderRow = (first: string, last: string) => first.toUpperCase() === "ID" && (last === "状态" || last.toLowerCase() === "status");

const isMainRepoSpecFile = (specFilePath: string) => {
	const resolved = resolve(specFilePath).replace(/\\/gu, "/");
	return resolved.includes("/docs/specs/") && !resolved.includes("/docs/specs/_templates/");
};

function flushTableSizeCheck(state: TableState, displayFile: string, enforceStructure: boolean, findings: SpecFinding[]): void {
	if (enforceStructure && state.inSpecTable && state.rowCount > MAX_SINGLE_TABLE_ROWS) {
		findings.push(errFinding(
			displayFile, state.headerLine, "TABLE", "oversized-spec-table",
			`Spec table has ${state.rowCount} rows (> ${MAX_SINGLE_TABLE_ROWS}); split into subsection tables with repeated headers`,
		));
	}
}

function checkRowStructure(id: string, colCount: number, state: TableState, ctx: BuildRowContext, findings: SpecFinding[]): void {
	if (!ctx.enforceStructure) return;
	if (!state.inSpecTable) {
		findings.push(errFinding(ctx.displayFile, ctx.line, id, "broken-table-row", `Spec row '${id}' appears outside an active spec table (detached by separator or missing table header)`));
	} else if (colCount !== state.expectedCols) {
		findings.push(errFinding(ctx.displayFile, ctx.line, id, "broken-table-row", `Spec row '${id}' has ${colCount} columns, expected ${state.expectedCols}`));
	}
}

function buildSpecEntry(cells: string[], state: TableState, ctx: BuildRowContext, findings: SpecFinding[]): SpecEntry | null {
	const firstCell = stripBackticks(cells[0] ?? "");
	const idMatch = SPEC_ID_RE.exec(firstCell);
	if (!idMatch || (!state.inSpecTable && cells.length < 6)) return null;
	checkRowStructure(firstCell, cells.length, state, ctx, findings);
	const statusIdx = state.inSpecTable ? state.statusColIndex : cells.length - 1;
	const verifyIdx = state.inSpecTable ? state.verificationColIndex : cells.length - 2;
	const verificationCell = cells[verifyIdx] ?? "";
	return {
		id: firstCell,
		prefix: idMatch[1]!,
		file: ctx.specFilePath,
		displayFile: ctx.displayFile,
		line: ctx.line,
		summary: (cells[1] ?? "").replace(/\s+/gu, " ").trim(),
		status: stripBackticks(cells[statusIdx] ?? ""),
		verificationCell,
		testRefs: extractTestReferences(verificationCell, ctx.specFilePath, ctx.repoRoot, ctx.fileExists),
		hasIdTagInTests: false,
	};
}

export function parseJourneyDetails(content: string): Map<string, JourneyDetailSection> {
	const details = new Map<string, JourneyDetailSection>();
	let current: JourneyDetailSection | null = null;
	let inFence = false;
	for (const [idx, rawLine] of content.split(/\r?\n/u).entries()) {
		const trimmed = rawLine.trim();
		if (trimmed.startsWith("```")) {
			inFence = !inFence;
			continue;
		}
		if (inFence) continue;
		const headingMatch = /^###\s+`?(JOURNEY-\d{3,})`?\b/u.exec(trimmed);
		if (headingMatch?.[1]) {
			current = { id: headingMatch[1], line: idx + 1, linkedIds: [], hasPlaceholderLink: false };
			details.set(current.id, current);
		} else if (current && trimmed.includes("关联细粒度规范")) {
			if (PLACEHOLDER_SPEC_ID_RE.test(trimmed)) current.hasPlaceholderLink = true;
			for (const match of trimmed.matchAll(INLINE_SPEC_ID_RE)) if (match[1] && match[1] !== current.id) current.linkedIds.push(match[1]);
		}
	}
	return details;
}

function processDocLine(trimmed: string, state: TableState, ctx: BuildRowContext, entries: SpecEntry[], findings: SpecFinding[]): void {
	if (trimmed.startsWith("```")) {
		flushTableSizeCheck(state, ctx.displayFile, ctx.enforceStructure, findings);
		state.inFence = !state.inFence;
		state.inSpecTable = false;
		return;
	}
	if (state.inFence) return;
	if (!trimmed.startsWith("|")) {
		if (trimmed === "" && state.inSpecTable && !state.sawBlankAfterSpecRow) state.sawBlankAfterSpecRow = true;
		else {
			flushTableSizeCheck(state, ctx.displayFile, ctx.enforceStructure, findings);
			state.inSpecTable = false;
			state.sawBlankAfterSpecRow = false;
		}
		return;
	}
	state.sawBlankAfterSpecRow = false;
	const cells = splitMarkdownRow(trimmed);
	if (isSpecHeaderRow(stripBackticks(cells[0]!), stripBackticks(cells[cells.length - 1]!))) {
		flushTableSizeCheck(state, ctx.displayFile, ctx.enforceStructure, findings);
		state.inSpecTable = true;
		state.headerLine = ctx.line;
		state.expectedCols = cells.length;
		state.rowCount = 0;
		state.statusColIndex = cells.length - 1;
		state.verificationColIndex = Math.max(1, cells.length - 2);
		return;
	}
	const entry = buildSpecEntry(cells, state, ctx, findings);
	if (entry) {
		if (state.inSpecTable) state.rowCount++;
		entries.push(entry);
	}
}

export function parseSpecDocument(
	specFilePath: string,
	content: string,
	options: { displayFile?: string; repoRoot?: string; enforceStructure?: boolean; fileExists?: (path: string) => boolean } = {},
): ParsedSpecDocument {
	const repoRoot = options.repoRoot ?? inferRepoRoot(specFilePath);
	const displayFile = options.displayFile ?? relative(WORKSPACE_ROOT, specFilePath);
	const fileExists = options.fileExists ?? existsSync;
	const enforceStructure = options.enforceStructure ?? isMainRepoSpecFile(specFilePath);
	const entries: SpecEntry[] = [];
	const structuralFindings: SpecFinding[] = [];
	const state: TableState = {
		inFence: false, inSpecTable: false, headerLine: 0, expectedCols: 0, rowCount: 0,
		statusColIndex: -1, verificationColIndex: -1, sawBlankAfterSpecRow: false,
	};
	for (const [i, line] of content.split(/\r?\n/u).entries()) {
		const rowCtx: BuildRowContext = { specFilePath, displayFile, repoRoot, line: i + 1, enforceStructure, fileExists };
		processDocLine(line.trim(), state, rowCtx, entries, structuralFindings);
	}
	flushTableSizeCheck(state, displayFile, enforceStructure, structuralFindings);
	const journeyDetails = basename(specFilePath) === "journeys.md" ? parseJourneyDetails(content) : new Map<string, JourneyDetailSection>();
	return { entries, structuralFindings, journeyDetails };
}

export function parseSpecFile(
	specFilePath: string,
	content: string,
	options: { displayFile?: string; repoRoot?: string; fileExists?: (path: string) => boolean } = {},
): SpecEntry[] {
	return parseSpecDocument(specFilePath, content, options).entries;
}

export function discoverSpecFiles(repoOnly: boolean, root = CHRONA_ROOT): string[] {
	const specsDir = resolve(root, "docs/specs");
	const workspaceRoot = resolve(root, "..");
	const mainFiles = existsSync(specsDir)
		? readdirSync(specsDir, { withFileTypes: true })
			.filter((e) => e.isFile() && e.name.endsWith(".md") && e.name !== "README.md")
			.map((e) => resolve(specsDir, e.name))
		: [];
	const siblingFiles = !repoOnly && existsSync(workspaceRoot)
		? readdirSync(workspaceRoot, { withFileTypes: true })
			.filter((e) => e.isDirectory() && e.name !== basename(root))
			.map((e) => resolve(workspaceRoot, e.name, "docs/behavior-spec.md"))
			.filter((p) => existsSync(p))
		: [];
	return [...mainFiles, ...siblingFiles].sort((a, b) => a.localeCompare(b));
}

const emptyCounts = (): Record<SpecStatus, number> => ({ planned: 0, implemented: 0, tested: 0, verified: 0, deprecated: 0 });

function verifyTestedEntry(
	entry: SpecEntry,
	findings: SpecFinding[],
	options: { repoOnly: boolean; strictTags: boolean; readTestContent: (path: string) => string },
): { hasValidRef: boolean; foundTag: boolean } {
	if (entry.testRefs.length === 0) {
		findings.push(errFinding(entry.displayFile, entry.line, entry.id, "missing-test-ref", `Status '${entry.status}' requires at least one referenced test file path`));
		return { hasValidRef: false, foundTag: false };
	}
	let hasValidRef = true;
	let foundTag = false;
	for (const ref of entry.testRefs) {
		if (!ref.resolvedPath) {
			if (!options.repoOnly || !ref.externalToRepo) {
				hasValidRef = false;
				findings.push(errFinding(entry.displayFile, entry.line, entry.id, "missing-test-file", `Referenced test file does not exist: ${ref.raw}`));
			}
		} else if (options.readTestContent(ref.resolvedPath).includes(`[${entry.id}]`)) {
			foundTag = true;
		}
	}
	entry.hasIdTagInTests = foundTag;
	if (!foundTag && options.strictTags) {
		findings.push(errFinding(entry.displayFile, entry.line, entry.id, "missing-id-tag", `No referenced test file contains tag '[${entry.id}]'`));
	}
	return { hasValidRef, foundTag };
}

function validateEntryMeta(
	entry: SpecEntry,
	registeredPrefixes: Set<string>,
	seenIds: Map<string, { displayFile: string; line: number }>,
	findings: SpecFinding[],
): SpecStatus | null {
	if (registeredPrefixes.size > 0 && !registeredPrefixes.has(entry.prefix)) {
		findings.push(errFinding(entry.displayFile, entry.line, entry.id, "unregistered-prefix", `Prefix '${entry.prefix}' is not registered in Chrona/docs/specs/README.md`));
	}
	const existing = seenIds.get(entry.id);
	if (existing) {
		findings.push(errFinding(entry.displayFile, entry.line, entry.id, "duplicate-id", `Duplicate spec ID '${entry.id}' (first seen at ${existing.displayFile}:${existing.line})`));
	} else {
		seenIds.set(entry.id, { displayFile: entry.displayFile, line: entry.line });
	}
	if (!VALID_STATUS_SET.has(entry.status)) {
		findings.push(errFinding(entry.displayFile, entry.line, entry.id, "invalid-status", `Invalid status '${entry.status}' (expected one of: ${VALID_STATUSES.join(", ")})`));
		return null;
	}
	return entry.status as SpecStatus;
}

interface JourneyCrossRefContext {
	seenIds: Map<string, { displayFile: string; line: number }>;
	registeredPrefixes: Set<string>;
	repoOnly: boolean;
	mainRepoPrefixes: Set<string>;
	findings: SpecFinding[];
}

function checkSingleJourneyLinks(entry: SpecEntry, detail: JourneyDetailSection, ctx: JourneyCrossRefContext): void {
	for (const linkedId of detail.linkedIds) {
		const prefix = linkedId.split("-")[0]!;
		if (ctx.registeredPrefixes.size > 0 && !ctx.registeredPrefixes.has(prefix)) {
			ctx.findings.push(errFinding(entry.displayFile, detail.line, entry.id, "unknown-linked-spec-id", `Journey '${entry.id}' references unregistered spec prefix in '${linkedId}'`));
		} else if ((!ctx.repoOnly || ctx.mainRepoPrefixes.has(prefix)) && !ctx.seenIds.has(linkedId)) {
			ctx.findings.push(errFinding(entry.displayFile, detail.line, entry.id, "unknown-linked-spec-id", `Journey '${entry.id}' references non-existent spec ID '${linkedId}'`));
		}
	}
}

function validateJourneyCrossRefs(journeyEntries: SpecEntry[], journeyDetails: Map<string, JourneyDetailSection>, ctx: JourneyCrossRefContext): void {
	for (const entry of journeyEntries) {
		const detail = journeyDetails.get(entry.id);
		if (!detail) {
			ctx.findings.push(errFinding(entry.displayFile, entry.line, entry.id, "missing-journey-detail", `Journey '${entry.id}' is missing a '### \`${entry.id}\`' detail section`));
		} else if (detail.linkedIds.length === 0 || detail.hasPlaceholderLink) {
			ctx.findings.push(errFinding(entry.displayFile, detail.line, entry.id, "missing-journey-links", `Journey '${entry.id}' must list concrete fine-grained spec IDs in '关联细粒度规范' (no placeholders)`));
		} else {
			checkSingleJourneyLinks(entry, detail, ctx);
		}
	}
}

const matchesFilters = (entry: SpecEntry, filters: string[]) =>
	filters.length === 0 ||
	filters.some((f) => entry.prefix.toLowerCase() === f || entry.id.toLowerCase() === f || entry.displayFile.toLowerCase().includes(f));

interface EvalAccumulator extends JourneyCrossRefContext {
	strictTags: boolean;
	filters: string[];
	readText: (path: string) => string;
	fileExists: (path: string) => boolean;
	readTestContent: (path: string) => string;
	journeyChecks: Array<{ entries: SpecEntry[]; details: Map<string, JourneyDetailSection> }>;
	fileSummaries: SpecFileSummary[];
	allEntries: SpecEntry[];
	totals: CheckReport["totals"];
}

function summarizeFileEntries(displayFile: string, specFile: string, entries: SpecEntry[], acc: EvalAccumulator): SpecFileSummary {
	const counts = emptyCounts();
	const prefixSet = new Set<string>();
	let staticRefCount = 0;
	let taggedCount = 0;
	let testedOrVerifiedCount = 0;
	for (const entry of entries) {
		prefixSet.add(entry.prefix);
		acc.totals.total++;
		const status = validateEntryMeta(entry, acc.registeredPrefixes, acc.seenIds, acc.findings);
		if (status) {
			counts[status]++;
			acc.totals.counts[status]++;
		}
		if (status === "tested" || status === "verified") {
			testedOrVerifiedCount++;
			acc.totals.testedOrVerifiedCount++;
			const { hasValidRef, foundTag } = verifyTestedEntry(entry, acc.findings, acc);
			if (foundTag) {
				taggedCount++;
				acc.totals.taggedCount++;
			} else if (hasValidRef) {
				staticRefCount++;
				acc.totals.staticRefCount++;
			}
		}
		acc.allEntries.push(entry);
	}
	return { file: specFile, displayFile, prefixes: [...prefixSet].sort(), total: entries.length, counts, staticRefCount, taggedCount, testedOrVerifiedCount };
}

function evaluateOneFile(specFile: string, acc: EvalAccumulator): void {
	const displayFile = relative(WORKSPACE_ROOT, specFile);
	const doc = parseSpecDocument(specFile, acc.readText(specFile), { displayFile, fileExists: acc.fileExists });
	if (isMainRepoSpecFile(specFile)) doc.entries.forEach((e) => acc.mainRepoPrefixes.add(e.prefix));
	const entries = doc.entries.filter((entry) => matchesFilters(entry, acc.filters));
	if (acc.filters.length > 0 && entries.length === 0) return;
	acc.findings.push(...doc.structuralFindings);
	acc.fileSummaries.push(summarizeFileEntries(displayFile, specFile, entries, acc));
	const journeys = entries.filter((e) => e.prefix === "JOURNEY");
	if (doc.journeyDetails.size > 0 || journeys.length > 0) acc.journeyChecks.push({ entries: journeys, details: doc.journeyDetails });
}

export function evaluateSpecs(
	specFiles: string[],
	registeredPrefixes: Set<string>,
	options: { repoOnly?: boolean; strictTags?: boolean; filters?: string[]; readText?: (path: string) => string; fileExists?: (path: string) => boolean } = {},
): CheckReport {
	const readText = options.readText ?? ((path: string) => readFileSync(path, "utf8"));
	const testCache = new Map<string, string>();
	const acc: EvalAccumulator = {
		registeredPrefixes,
		repoOnly: Boolean(options.repoOnly),
		strictTags: Boolean(options.strictTags),
		filters: (options.filters ?? []).map((item) => item.trim().toLowerCase()).filter(Boolean),
		readText,
		fileExists: options.fileExists ?? existsSync,
		readTestContent: (path) => {
			const cached = testCache.get(path) ?? readText(path);
			testCache.set(path, cached);
			return cached;
		},
		seenIds: new Map(),
		mainRepoPrefixes: new Set(),
		journeyChecks: [],
		fileSummaries: [],
		findings: [],
		allEntries: [],
		totals: { total: 0, counts: emptyCounts(), staticRefCount: 0, taggedCount: 0, testedOrVerifiedCount: 0 },
	};
	for (const specFile of specFiles) evaluateOneFile(specFile, acc);
	if (acc.filters.length === 0) for (const item of acc.journeyChecks) validateJourneyCrossRefs(item.entries, item.details, acc);
	return { files: acc.fileSummaries, entries: acc.allEntries, findings: acc.findings, totals: acc.totals };
}
