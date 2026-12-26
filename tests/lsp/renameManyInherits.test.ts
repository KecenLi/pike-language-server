/**
 * The server follows the first 500 inherits and imports of a scope (ADR 0069).
 * A rename that needs one after those must say so: it changed the declaration
 * and left the use, and the program no longer compiled.
 *
 * `last.pike` is what the program inherits last, behind `count` others.
 */

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PATHS_MAX } from "../../server/src/features/programPaths";
import { createTestServer, type TestServer } from "./helpers";

const LAST = "int legs() { return 4; }\n";
let root: string;
let server: TestServer;

async function start(files: Record<string, string>): Promise<void> {
  root = realpathSync(mkdtempSync(join(tmpdir(), "many-inherits-")));
  for (const [file, text] of Object.entries({ "filler.pike": "int wings() { return 2; }\n", "last.pike": LAST, ...files })) writeFileSync(join(root, file), text);
  server = await createTestServer({
    rootUri: pathToFileURL(root).href,
    initializationOptions: { diagnosticMode: "off" }, capabilities: { workspace: { fileOperations: { willRename: true } } },
  });
}
afterEach(async () => {
  await server.teardown();
  rmSync(root, { recursive: true, force: true });
});

const uri = (file: string): string => pathToFileURL(join(root, file)).href;
const program = (count: number, last = 'inherit "last.pike";'): string => `${'inherit "filler.pike";\n'.repeat(count)}${last}\nint main() { return legs(); }\n`;

/** The files a rename of the first function in `file` edits, or why it does not. */
async function renamed(file: string, text: string): Promise<string> {
  server.openDoc(uri(file), text);
  return await server.client.sendRequest("textDocument/rename", { textDocument: { uri: uri(file) }, position: { line: 0, character: 4 }, newName: "renamed" })
    .then(edit => Object.entries((edit as { changes: Record<string, unknown[]> }).changes).map(([of, edits]) => `${of.slice(uri("").length + 1)} ${edits.length}`).sort().join(", "),
      (error: Error) => error.message);
}

const TOO_MANY = `more than ${PATHS_MAX} inherits and imports`;

test("a use behind the last inherit that is followed is renamed", async () => {
  await start({ "main.pike": program(PATHS_MAX - 1) });
  expect(await renamed("last.pike", LAST)).toBe("last.pike 1, main.pike 1");
});

test("a use behind more inherits than are followed: the rename says so", async () => {
  await start({ "main.pike": program(PATHS_MAX) });
  const said = await renamed("last.pike", LAST);
  expect(said).toContain("main.pike");
  expect(said).toContain(TOO_MANY);
});

test("the same for a program that inherits such a one", async () => {
  await start({ "middle.pike": program(PATHS_MAX).replace(/int main.*\n/, ""), "main.pike": 'inherit "middle.pike";\nint main() { return legs(); }\n' });
  const said = await renamed("last.pike", LAST);
  expect(said).toContain("middle.pike");
  expect(said).toContain(TOO_MANY);
});

test("many classes with a few inherits each are followed", async () => {
  const classes = Array.from({ length: PATHS_MAX }, (_, number) => `class C${number} { inherit "filler.pike"; inherit "last.pike"; int go() { return legs(); } }\n`).join("");
  await start({ "main.pike": `${classes}int main() { return C${PATHS_MAX - 1}()->go(); }\n` });
  expect(await renamed("last.pike", LAST)).toBe(`last.pike 1, main.pike ${PATHS_MAX}`);
});

test("a name that such a program does not have is renamed", async () => {
  await start({ "big.pike": program(PATHS_MAX), "own.pike": "int own() { return 1; }\n", "user.pike": 'inherit "own.pike";\nint main() { return own(); }\n' });
  expect(await renamed("own.pike", "int own() { return 1; }\n")).toBe("own.pike 1, user.pike 1");
});

test("the rename of a file names such a program", async () => {
  await start({ "main.pike": program(PATHS_MAX, "inherit last;") });
  const messages: string[] = [];
  server.client.onNotification("window/showMessage", ({ message }: { message: string }) => { messages.push(message); });
  await server.client.sendRequest("workspace/willRenameFiles", { files: [{ oldUri: uri("last.pike"), newUri: uri("final.pike") }] });
  expect(messages.join("\n")).toContain("main.pike:1:1");
  expect(messages.join("\n")).toContain(TOO_MANY);
});
