import { expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { closeDb } from "@oh-my-pi/omp-stats";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { runStatsCommand } from "../src/cli/stats-cli";
import { useStatsSandbox } from "./helpers/Ucodingagen29";

useStatsSandbox(closeDb);

it("preserves rolling totals, unpriced costs, and token-ranked folders beyond the dashboard cap", async () => {
	const timestamp = Date.now() - 60_000;
	const entry = (id: string, at: number, input = 10, provider = "xai-oauth") => ({
		type: "message",
		id,
		timestamp: new Date(at).toISOString(),
		message: {
			role: "assistant",
			api: "openai-responses",
			provider,
			model: "test-supergrok-without-reference-price",
			stopReason: "stop",
			content: [],
			timestamp: at,
			usage: {
				input,
				output: 20,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: input + 20,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		},
	});
	async function writeSession(folder: string, records: Array<ReturnTypeForFixture>) {
		await Bun.write(
			path.join(getSessionsDir(), folder, "session.jsonl"),
			`${records.map(record => JSON.stringify(record)).join("\n")}\n`,
		);
	}
	const current = entry("recent", timestamp);
	type ReturnTypeForFixture = typeof current;
	await writeSession("--tmp--summary--", [
		current,
		...[3, 14].map(days => entry(`older-${days}`, timestamp - days * 86_400_000)),
	]);

	const lines: string[] = [];
	const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => lines.push(args.map(String).join(" ")));
	const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
	const summary = async () => {
		lines.length = 0;
		await runStatsCommand({ port: 0, host: "127.0.0.1", json: false, summary: true });
		return Bun.stripANSI(lines.join("\n"));
	};
	try {
		const output = await summary();
		const ranges = output.split("DETAILS (rolling 24h)")[0];
		expect(ranges).toMatch(/24h\n\s+Requests\s+1[\s\S]*7d\n\s+Requests\s+2[\s\S]*30d\n\s+Requests\s+3/);
		expect(output).toMatch(/\bCost\s+N\/A/);
		expect(output).toMatch(/\bUnpriced requests\s+1/);
		expect(output).not.toContain("$0.0000");
		expect(output).toContain("xai-oauth/test-supergrok-without-reference-price");

		// These low-token folders have more requests than the dominant folder, excluding it from the dashboard's bounded ranking.
		await Promise.all(
			Array.from({ length: 2_000 }, (_, i) =>
				writeSession(
					`--tmp--busy-${String(i).padStart(4, "0")}--`,
					[0, 1].map(slot => entry(`busy-${i}-${slot}`, timestamp, 10, "summary-ranking-fixture")),
				),
			),
		);
		await writeSession("--tmp--dominant-summary--", [
			entry("dominant", timestamp, 1_000_000, "summary-ranking-fixture"),
		]);
		const ranked = await summary();
		expect(ranked).toContain("1. /tmp/dominant-summary/");
		expect(ranked).toContain("1997 more folders;");
	} finally {
		log.mockRestore();
		stderr.mockRestore();
	}
}, 30_000);
