#!/usr/bin/env node
/**
 * dsh-server.mjs — boots the DSH web profile as a child of the Electron shell.
 *
 * The Electron main process spawns this file with the system Node (or with
 * Electron's bundled Node via ELECTRON_RUN_AS_NODE as a fallback). It boots
 * the same `web` profile as `dsh web`, prints the same "dsh web: http://…"
 * line the Electron shell parses, and shuts the tree down gracefully when it
 * receives a line containing "shutdown" on stdin.
 *
 * Usage: node dsh-server.mjs [web-app args…]   (e.g. --port 0, --host …)
 */
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { loadLayeredEnv } from "@deepseek-ai/dsh-app-boot";

const require = createRequire(import.meta.url);

/** Locate `runProfile` inside @deepseek-ai/dsh/lib. The entry filenames are
 * content-hashed and change between releases, so match them by pattern. */
async function loadRunProfile() {
	const pkgRoot = dirname(require.resolve("@deepseek-ai/dsh/package.json"));
	const libDir = join(pkgRoot, "lib");
	const candidates = readdirSync(libDir).filter((name) => /^profile-boot-.*\.js$/.test(name));
	for (const name of candidates) {
		try {
			const mod = await import(pathToFileURL(join(libDir, name)).href);
			if (typeof mod.runProfile === "function") return mod.runProfile;
		} catch {
			// try the next hashed entry
		}
	}
	throw new Error("dsh-server: cannot locate runProfile in @deepseek-ai/dsh");
}

const runProfile = await loadRunProfile();
const { ctx, shutdown } = await runProfile({
	environment: loadLayeredEnv("dsh"),
	profile: "web",
	patchFiles: [],
	args: process.argv.slice(2)
});

let stopping = false;
const stop = (code) => {
	if (stopping) return;
	stopping = true;
	Promise.resolve()
		.then(() => shutdown.shutdown(code))
		.catch(() => {})
		.finally(() => process.exit(code));
};

// Graceful-shutdown channel used by the Electron shell.
process.stdin.resume();
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	if (chunk.split("\n").some((line) => line.trim() === "shutdown")) stop(0);
});
// Also stop cleanly on SIGTERM/SIGINT when run from a console.
process.on("SIGTERM", () => stop(0));
process.on("SIGINT", () => stop(130));

// If the tree disposes on its own (e.g. app requested exit), let the process
// drain naturally — the web server handles keep it alive otherwise.
void ctx;
