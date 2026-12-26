/**
 * A workspace that is opened through a symbolic link, or holds one (#407,
 * ADR 0068). The index knows a file by its real path. The client must see its
 * own names in every answer, and a rename must find each use by either name.
 *
 * `link` leads to `real`, and `real/tools` to a folder beside it. `next` is a
 * second release, with two more lines in each file, that `link` leads to later.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { getCachePath } from "../../server/src/features/persistentCache";
import { createTestServer, type TestServer } from "./helpers";
import { poll } from "../helpers/stdioClient";

const FILES: Record<string, string> = {
  "real/Util.pmod": "int only() { return 7; }\nint again() { return only(); }\n",
  "real/main.pike": "int main() { write(\"%d\", Util.only()); return 0; }\n",
  "outside/helper.pike": "inherit \"../real/base.pike\";\nint helped() { return based(); }\n",
  "real/base.pike": "int based() { return 1; }\n",
};

const MORE = "// The second release.\n// It has two lines more.\n";
for (const file of ["Util.pmod", "main.pike"]) FILES[`next/${file}`] = MORE + FILES[`real/${file}`];

let root: string;
let server: TestServer;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "linked-workspace-")));
  for (const [file, text] of Object.entries(FILES)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  symlinkSync("real", join(root, "link"));
  symlinkSync("../outside", join(root, "real/tools"));
});

afterEach(async () => {
  await server.teardown();
  rmSync(root, { recursive: true, force: true });
});

const uri = (file: string): string => pathToFileURL(join(root, file)).href;
const start = async (...folders: string[]): Promise<void> => {
  server = await createTestServer(folders.length === 1
    ? { rootUri: uri(folders[0]) } : { rootUri: uri(folders[0]), workspaceFolders: folders.map(folder => join(root, folder)) });
};
/** The places that a rename edits, as `file:line`. */
async function renamed(file: string, line: number, character: number): Promise<string[]> {
  const edit = await server.client.sendRequest("textDocument/rename", {
    textDocument: { uri: uri(file) }, position: { line, character }, newName: "renamed",
  }) as { changes: Record<string, { range: { start: { line: number } } }[]> };
  return Object.entries(edit.changes).flatMap(([of, edits]) =>
    edits.map(({ range }) => `${of.slice(uri("").length + 1)}:${range.start.line + 1}`)).sort();
}

test("a rename through the link edits each use, by the client's names", async () => {
  await start("link");
  server.openDoc(uri("link/main.pike"), FILES["real/main.pike"]);
  expect(await renamed("link/main.pike", 0, 31)).toEqual(["link/Util.pmod:1", "link/Util.pmod:2", "link/main.pike:1"]);
});

test("a file opened by its real name in a linked workspace keeps that name", async () => {
  await start("link");
  server.openDoc(uri("real/main.pike"), FILES["real/main.pike"]);
  expect(await renamed("real/main.pike", 0, 31)).toEqual(["link/Util.pmod:1", "link/Util.pmod:2", "real/main.pike:1"]);
});

test("what is not saved counts, by whatever name the file is opened", async () => {
  await start("link");
  server.openDoc(uri("link/main.pike"), FILES["real/main.pike"]);
  server.openDoc(uri("link/Util.pmod"), `// not saved yet\n${FILES["real/Util.pmod"]}`);
  expect(await renamed("link/main.pike", 0, 31)).toEqual(["link/Util.pmod:2", "link/Util.pmod:3", "link/main.pike:1"]);
});

test("one file open by both names has two texts, and each has its own answers", async () => {
  await start("link");
  server.openDoc(uri("link/Util.pmod"), FILES["real/Util.pmod"]);
  server.openDoc(uri("real/Util.pmod"), `\n\n${FILES["real/Util.pmod"]}`);
  const linesOf = async (file: string): Promise<number[]> => (await server.client.sendRequest("textDocument/documentSymbol", {
    textDocument: { uri: uri(file) },
  }) as { range?: { start: { line: number } }; location?: { range: { start: { line: number } } } }[]).map(one => (one.range ?? one.location!.range).start.line);
  expect(await linesOf("link/Util.pmod")).toEqual([0, 1]);
  expect(await linesOf("real/Util.pmod")).toEqual([2, 3]);
});

test("the index cache keeps the name it always had", async () => {
  await start("link");
  // A file has to be indexed for there to be anything to save.
  server.openDoc(uri("link/main.pike"), FILES["real/main.pike"]);
  await renamed("link/main.pike", 0, 31);
  await server.client.sendRequest("shutdown");
  expect(existsSync(getCachePath(join(root, "link")))).toBe(true);
  expect(existsSync(getCachePath(join(root, "real")))).toBe(false);
});

test("problems are published for the client's name, and taken back when the file closes", async () => {
  await start("link");
  const published = new Map<string, number>();
  server.client.onNotification("textDocument/publishDiagnostics", ({ uri: of, diagnostics }: { uri: string; diagnostics: unknown[] }) => {
    published.set(of.slice(uri("").length + 1), diagnostics.length);
  });
  server.openDoc(uri("link/main.pike"), "int main( { return 0; }\n");
  await poll(() => (published.get("link/main.pike") ?? 0) > 0 || null);
  server.client.sendNotification("textDocument/didClose", { textDocument: { uri: uri("link/main.pike") } });
  await poll(() => published.get("link/main.pike") === 0 || null);
  expect([...published.keys()]).toEqual(["link/main.pike"]);
});

test("a folder open by both names is one folder, by its real name", async () => {
  await start("link", "real");
  server.openDoc(uri("real/main.pike"), FILES["real/main.pike"]);
  expect(await renamed("real/main.pike", 0, 31)).toEqual(["real/Util.pmod:1", "real/Util.pmod:2", "real/main.pike:1"]);
});

const close = (file: string): void => { server.client.sendNotification("textDocument/didClose", { textDocument: { uri: uri(file) } }); };
const type = (file: string, text: string): void => {
  server.client.sendNotification("textDocument/didChange", { textDocument: { uri: uri(file), version: 100 }, contentChanges: [{ text }] });
};

test.each([["link", "real"], ["real", "link"]])("one file open by both names: when %s closes, %s is the one that is edited", async (first, second) => {
  await start("real");
  server.openDoc(uri(`${first}/Util.pmod`), FILES["real/Util.pmod"]);
  server.openDoc(uri(`${second}/Util.pmod`), FILES["real/Util.pmod"]);
  close(`${first}/Util.pmod`);
  type(`${second}/Util.pmod`, `// not saved yet\n${FILES["real/Util.pmod"]}`);
  expect(await renamed(`${second}/Util.pmod`, 1, 4)).toEqual([`${second}/Util.pmod:2`, `${second}/Util.pmod:3`, "real/main.pike:1"].sort());
});

/** `link` leads to the second release from now on. */
function release(isWatched: boolean, ...names: string[]): void {
  unlinkSync(join(root, "link"));
  symlinkSync("next", join(root, "link"));
  if (isWatched) server.client.sendNotification("workspace/didChangeWatchedFiles", { changes: names.map(name => ({ uri: uri(`link/${name}`), type: 2 })) });
}

const OPENED = ["kept open", "closed and opened again", "first opened after it"];
describe.each([["watches files", true], ["watches none", false]])("the workspace's link leads elsewhere during the session, the client %s", (_, isWatched) => {
  test.each(OPENED.flatMap(how => ["main.pike", "Util.pmod"].map(file => [how, file])))("%s: %s", async (how, file) => {
    server = await createTestServer({ rootUri: uri("link"), watchedFiles: isWatched });
    if (how !== OPENED[2]) {
      server.openDoc(uri(`link/${file}`), FILES[`real/${file}`]);
      expect(await renamed(`link/${file}`, 0, file === "main.pike" ? 31 : 4)).toEqual(["link/Util.pmod:1", "link/Util.pmod:2", "link/main.pike:1"]);
      if (how === OPENED[1]) close(`link/${file}`);
    }
    release(isWatched, "main.pike", "Util.pmod");
    if (how === OPENED[0]) type(`link/${file}`, FILES[`next/${file}`]);
    else server.openDoc(uri(`link/${file}`), FILES[`next/${file}`]);
    expect(await renamed(`link/${file}`, 2, file === "main.pike" ? 31 : 4)).toEqual(["link/Util.pmod:3", "link/Util.pmod:4", "link/main.pike:3"]);
  });
});

test("the link of a folder in the workspace leads elsewhere during the session", async () => {
  mkdirSync(join(root, "newer"));
  writeFileSync(join(root, "newer/helper.pike"), MORE + FILES["outside/helper.pike"]);
  await start("real");
  server.openDoc(uri("real/tools/helper.pike"), FILES["outside/helper.pike"]);
  expect(await renamed("real/tools/helper.pike", 1, 26)).toEqual(["real/base.pike:1", "real/tools/helper.pike:2"]);
  unlinkSync(join(root, "real/tools"));
  symlinkSync("../newer", join(root, "real/tools"));
  type("real/tools/helper.pike", MORE + FILES["outside/helper.pike"]);
  expect(await renamed("real/tools/helper.pike", 3, 26)).toEqual(["real/base.pike:1", "real/tools/helper.pike:4"]);
});

test("a problem of a file whose link leads elsewhere is taken back", async () => {
  await start("link");
  const published = new Map<string, number>();
  server.client.onNotification("textDocument/publishDiagnostics", ({ uri: of, diagnostics }: { uri: string; diagnostics: unknown[] }) => {
    published.set(of.slice(uri("").length + 1), diagnostics.length);
  });
  server.openDoc(uri("link/main.pike"), "int main( { return 0; }\n");
  await poll(() => (published.get("link/main.pike") ?? 0) > 0 || null);
  release(false);
  type("link/main.pike", FILES["next/main.pike"]);
  await poll(() => published.get("link/main.pike") === 0 || null);
  expect([...published.keys()]).toEqual(["link/main.pike"]);
});

test("a folder that is linked into the workspace is searched", async () => {
  await start("real");
  server.openDoc(uri("real/base.pike"), FILES["real/base.pike"]);
  expect(await renamed("real/base.pike", 0, 4)).toEqual(["outside/helper.pike:2", "real/base.pike:1"]);
});

test("a link to a folder around the workspace is not followed", async () => {
  symlinkSync("../..", join(root, "real/circle"));
  await start("real");
  server.openDoc(uri("real/main.pike"), FILES["real/main.pike"]);
  expect(await renamed("real/main.pike", 0, 31)).toEqual(["real/Util.pmod:1", "real/Util.pmod:2", "real/main.pike:1"]);
});
