import { expect, it } from "bun:test";
import * as path from "node:path";
import * as PiCodingAgent from "@oh-my-pi/pi-coding-agent";
import { loadCustomCommands } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/loader";
import { loadCustomTools } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/loader";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { loadHooks } from "@oh-my-pi/pi-coding-agent/extensibility/hooks/loader";
import { TempDir } from "@oh-my-pi/pi-utils";

declare global {
	var __ompHostPiForLoaderIdentityTest: typeof PiCodingAgent | undefined;
}

it("passes the in-process host pi module through every loader API", async () => {
	using project = TempDir.createSync("@loader-host-runtime-");
	const cwd = project.path();
	const agentDir = path.join(cwd, "agent");
	async function writeModule(file: string, body: string) {
		const modulePath = project.join(file);
		await Bun.write(
			modulePath,
			`export default function(api) {
			if (api.pi !== globalThis.__ompHostPiForLoaderIdentityTest) throw new Error("injected pi is not the host module");
			${body}
		}`,
		);
		return modulePath;
	}

	// Bun caches directory entries; write everything before the first loader runs.
	const [extension, tool, command, hook] = await Promise.all([
		writeModule("extension.ts", 'api.registerCommand("identity", { handler: async () => {} });'),
		writeModule(
			"tool.ts",
			`return {
			name: "identity_tool", label: "Identity Tool", description: "Identity test",
			parameters: api.zod.object({}), execute: async () => ({ content: [] }),
		};`,
		),
		writeModule(
			"agent/commands/identity/index.ts",
			'return { name: "identity_command", description: "Identity test", execute: () => "ok" };',
		),
		writeModule("hook.ts", 'api.on("identity:event", async () => "ok");'),
	]);
	const legacyTool = project.join("legacy-tool.ts");
	await Bun.write(
		legacyTool,
		`import { WaitTool } from "@mariozechner/pi-coding-agent/tools/wait";
export default function(api) {
	if (typeof WaitTool !== "function") throw new Error("legacy WaitTool subpath missing");
	return { name: "legacy_import_tool", label: "Legacy tool", description: "Checks the legacy import",
		parameters: api.zod.object({}), execute: async () => ({ content: [] }) };
}`,
	);

	globalThis.__ompHostPiForLoaderIdentityTest = PiCodingAgent;
	try {
		const extensions = await loadExtensions([extension], cwd);
		expect(extensions.errors).toEqual([]);
		expect(extensions.extensions[0]?.commands.has("identity")).toBe(true);

		const tools = await loadCustomTools([{ path: tool }, { path: legacyTool }], cwd, []);
		expect(tools.errors).toEqual([]);
		expect(tools.tools.map(tool => tool.tool.name)).toEqual(["identity_tool", "legacy_import_tool"]);

		const commands = await loadCustomCommands({ cwd, agentDir });
		expect(commands.errors.filter(error => error.path === command)).toEqual([]);
		expect(commands.commands.some(command => command.command.name === "identity_command")).toBe(true);

		const hooks = await loadHooks([hook], cwd);
		expect(hooks.errors).toEqual([]);
		expect(hooks.hooks[0]?.handlers.has("identity:event")).toBe(true);
	} finally {
		globalThis.__ompHostPiForLoaderIdentityTest = undefined;
	}
});
