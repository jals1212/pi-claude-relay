// Prompt-cache bookkeeping for one provider: how many turns, how many claude processes were started or lost, and how much
// of the input came from Anthropic's cache; and the text of `/claude-relay stats`, which appends the latency block that
// timing.ts formats. Pure: no I/O and no Pi imports here (timing.ts, imported for that block, appends its log file).
import type { TurnInfo } from "./session.ts";
import type { PingReport } from "./keepalive.ts";
import { latencyLines, type TimingSummary } from "./timing.ts";

export type LastTurn = TurnInfo & { sessionKey: string };

export interface StatsSummary {
	turns: number;
	spawns: number;
	/** Restarts that continued claude's own session (`--resume`) instead of replaying a flattened transcript; a subset of `restarts.total`. */
	resumes: number;
	restarts: { total: number; byReason: Record<string, number> };
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	/** cacheRead / (input + cacheRead + cacheWrite); 0 when that sum is 0. */
	hitRate: number;
	/** Pi cache-warm requests answered locally. */
	warmRequests: number;
	/** Turns of throwaway sessions (compaction, summaries); kept out of the totals above. */
	throwawayTurns: number;
	/** Cache keepalive pings, kept out of every figure above. `sent` are the pings that completed, `failed` those that ran and did not; the cache figures add up both (a failed ping can still have read or written cache). */
	pings: { sent: number; skipped: number; failed: number; cacheRead: number; cacheWrite: number };
	last: LastTurn | undefined;
}

export interface Stats {
	record(sessionKey: string, info: TurnInfo, opts?: { throwaway?: boolean }): void;
	recordWarm(): void;
	/** One cache keepalive ping (see `SessionDeps.onKeepalive`). */
	recordPing(report: PingReport): void;
	summary(): StatsSummary;
}

export function createStats(): Stats {
	let turns = 0, spawns = 0, resumes = 0, input = 0, output = 0, cacheRead = 0, cacheWrite = 0, warmRequests = 0, throwawayTurns = 0;
	const byReason: Record<string, number> = {};
	let restartTotal = 0;
	let last: LastTurn | undefined;
	const pings = { sent: 0, skipped: 0, failed: 0, cacheRead: 0, cacheWrite: 0 };
	return {
		record(sessionKey, info, opts) {
			if (opts?.throwaway) { throwawayTurns++; return; }
			turns++;
			if (info.plan === "spawn") spawns++;
			else if (info.plan === "restart") {
				const reason = info.reason || "other";
				byReason[reason] = (byReason[reason] ?? 0) + 1;
				restartTotal++;
				if (info.resumed) resumes++;
			}
			if (info.usage) {
				input += info.usage.input; output += info.usage.output;
				cacheRead += info.usage.cacheRead; cacheWrite += info.usage.cacheWrite;
			}
			last = { sessionKey, ...info };
		},
		recordWarm() { warmRequests++; },
		recordPing(report) {
			if (report.status === "ok") pings.sent++;
			else if (report.status === "skipped") pings.skipped++;
			else pings.failed++;
			pings.cacheRead += report.cacheRead; pings.cacheWrite += report.cacheWrite;
		},
		summary() {
			const denominator = input + cacheRead + cacheWrite;
			return {
				turns, spawns, resumes, restarts: { total: restartTotal, byReason: { ...byReason } },
				input, output, cacheRead, cacheWrite, hitRate: denominator > 0 ? cacheRead / denominator : 0,
				warmRequests, throwawayTurns, pings: { ...pings }, last: last && { ...last },
			};
		},
	};
}

/** Latency timing as `/claude-relay stats` shows it: the switch and the summary of the timed requests, read from one timing source. */
export interface LatencyView { on: boolean; summary: TimingSummary }

/**
 * The text of `/claude-relay stats`: the prompt-cache figures when `s` is given, then the latency block when `latency` is
 * given. Each part appears only when its source is wired, so the text never claims a state nothing records.
 */
export function statsText(s: StatsSummary | undefined, latency?: LatencyView): string {
	return [...(s ? cacheLines(s) : []), ...(latency ? latencyLines(latency.on, latency.summary) : [])].join("\n");
}

function cacheLines(s: StatsSummary): string[] {
	const reasons = Object.entries(s.restarts.byReason)
		.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
		.map(([reason, n]) => `${reason} ${n}`);
	const restarts = `${s.restarts.total}${reasons.length ? ` (${reasons.join(", ")})` : ""}`;
	return [
		`Claude relay stats: ${s.turns} turns · cache hit ${Math.round(s.hitRate * 100)}%`,
		`process starts: ${s.spawns} · restarts: ${restarts}${s.resumes > 0 ? ` · resumed: ${s.resumes}` : ""}`,
		`cache warm requests answered locally: ${s.warmRequests} · one-off requests: ${s.throwawayTurns}`,
		...(s.pings.sent + s.pings.skipped + s.pings.failed > 0 ? [`cache keepalive pings: ${s.pings.sent} sent · ${s.pings.skipped} skipped · ${s.pings.failed} failed · read ${s.pings.cacheRead} · written ${s.pings.cacheWrite} tokens`] : []),
	];
}
