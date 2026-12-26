/**
 * The client's names of files, and the real ones (ADR 0068).
 *
 * An editor names a file by the path it was opened by, which can go through a
 * symbolic link. The index knows each file by its real path alone, and a file
 * known by two names has its uses in two places: a rename then left some out
 * without a message (#407). So names are changed here, where messages come in
 * and go out, and nothing behind this place sees a name through a link.
 */

import type { Connection } from "vscode-languageserver/node";
import type { TextDocument } from "vscode-languageserver-textdocument";
import { canonicalUri, forgetRealUris, normalizeUri, pathToUri, realUriNow, uriToPath } from "./util/uri";

/** What holds text of a file or of the user, and never the name of one. */
const TEXTS: ReadonlySet<string> = new Set(["text", "newText", "insertText", "value", "message"]);
/** A file that is renamed or watched: with a link, that is the link and not what it leads to. */
const NAMES_OF_LINKS: ReadonlySet<string> = new Set(["oldUri", "newUri"]);

type Rename = (uri: string, key: string) => string;
type Handler = (params: unknown, ...rest: unknown[]) => unknown;

/** A copy of a message with each URI of a file in it changed, those that are keys included. */
function withUris(message: unknown, rename: Rename, key = ""): unknown {
  if (typeof message === "string") return message.startsWith("file:") && !TEXTS.has(key) ? rename(message, key) : message;
  if (typeof message !== "object" || message === null) return message;
  // The numbers of semantic tokens.
  if (Array.isArray(message)) return typeof message[0] === "number" ? message : message.map(one => withUris(one, rename, key));
  // An error, a token, the type of a request.
  if (Object.getPrototypeOf(message) !== Object.prototype) return message;
  return Object.fromEntries(Object.entries(message).map(([name, value]) =>
    [withUris(name, rename), withUris(value, rename, name)]));
}

/** The same path in another spelling, such as `%28` for `(`, is no other name. */
const unlessSamePath = (uri: string, real: string): string => uriToPath(real) === uriToPath(uri) ? uri : real;

/** `file://server/x.pike` and a name with `%2F` have no path on this machine. */
function namesFileHere(uri: string): boolean {
  try {
    uriToPath(uri);
    return true;
  } catch {
    return false;
  }
}

/** The real name of a file, or of a link to one, below folders that may be links. */
function realName(uri: string, isLinkItself: boolean): string {
  if (!namesFileHere(uri)) return uri;
  const inRealFolder = canonicalUri(uri);
  return unlessSamePath(uri, isLinkItself ? inRealFolder : normalizeUri(inRealFolder));
}

class FileNames {
  /** By the name inside: the document's name for the client. Kept when it closes, for what is said about it afterwards. */
  private readonly documents = new Map<string, { client: string; isOpen: boolean }>();
  /** By the client's name: the name inside. */
  private readonly inside = new Map<string, string>();
  private folders: { of: string; pairs: [real: string, client: string][] } = { of: "", pairs: [] };
  /** Where the folders, and the documents opened through a link, led at the last message. */
  private leadsTo = new Map<string, string>();

  constructor(private readonly clientFolders: () => readonly string[]) {}

  /** A file has one document under its real name. Opened again by another name, that document keeps the client's. */
  open(uri: string): void {
    const real = realName(uri, false);
    const isTaken = (name: string): boolean => this.documents.get(name)?.isOpen === true;
    const name = [real, uri, this.documents.get(real)?.client ?? uri].find(name => !isTaken(name)) ?? uri;
    this.inside.set(uri, name);
    this.documents.set(name, { client: uri, isOpen: true });
  }

  close(uri: string): void {
    const document = this.documents.get(this.inside.get(uri) ?? uri);
    if (document) document.isOpen = false;
    this.inside.delete(uri);
  }

  /**
   * Does a link of the client lead elsewhere than at the last message? That of
   * a folder, such as `current`, which leads to one release after the other, or
   * that of a document that was opened through one, `opening` included.
   */
  linksMoved(opening: string): boolean {
    const linked = [...this.inside].filter(([client, name]) => client !== name).map(([client]) => client);
    const before = this.leadsTo;
    this.leadsTo = new Map();
    let isMoved = false;
    for (const uri of [...this.clientFolders().map(pathToUri), ...linked, ...opening === "" ? [] : [opening]]) {
      const now = realUriNow(uri);
      const last = before.get(uri) ?? (now && normalizeUri(uri));
      // With nothing there, the link is on its way from one to the other, or the file is not saved yet.
      if (last !== undefined) this.leadsTo.set(uri, now ?? last);
      if (now !== undefined && now !== last) isMoved = true;
    }
    return isMoved;
  }

  /** Where the folders lead is asked again when it is needed next. */
  forgetFolders(): void {
    this.folders = { of: "", pairs: [] };
  }

  /**
   * The open documents that another name is right for now: the link leads
   * elsewhere, or the document that had the real name is closed.
   */
  misnamed(): [client: string, name: string][] {
    const real = new Map([...this.inside.keys()].map(client => [client, realName(client, false)]));
    const taken = new Set([...this.inside].filter(([client, name]) => real.get(client) === name).map(([, name]) => name));
    return [...this.inside].filter(([client, name]) => {
      const right = real.get(client)!;
      return name !== right && (!taken.has(right) || realName(name, false) !== right);
    });
  }

  readonly toReal: Rename = (uri, key) =>
    NAMES_OF_LINKS.has(key) ? realName(uri, true) : this.inside.get(uri) ?? realName(uri, false);

  readonly toRealLink: Rename = uri => realName(uri, true);

  readonly toClient: Rename = (uri) => {
    const document = this.documents.get(uri);
    if (document && (document.isOpen || realName(document.client, false) === uri)) return document.client;
    const [real, client] = this.pairs().find(([real]) => uri === real || uri.startsWith(`${real}/`)) ?? ["", ""];
    return client + uri.slice(real.length);
  };

  /** Is every name the same on both sides? Then no answer has to be read. */
  isPlain(): boolean {
    return this.pairs().every(([real, client]) => real === client)
      && [...this.documents].every(([name, { client }]) => name === client);
  }

  /** The folders, the innermost first. One that the client has by its real name too keeps that. */
  private pairs(): [real: string, client: string][] {
    const of = this.clientFolders().join("\n");
    if (of !== this.folders.of) {
      const names = this.clientFolders().map(folder => pathToUri(folder).replace(/\/$/, ""));
      const byReal = new Map(names.map(name => [unlessSamePath(name, normalizeUri(name)), name]));
      for (const name of names) if (byReal.has(name)) byReal.set(name, name);
      this.folders = { of, pairs: [...byReal].sort(([a], [b]) => b.length - a.length) };
    }
    return this.folders.pairs;
  }
}

/** What the names are taken from, and who has to know when they change. */
export interface NamedFiles {
  clientFolders: () => readonly string[];
  document: (name: string) => TextDocument | undefined;
  /** A link of the client leads elsewhere: what is known of the files below it is about others. */
  linksMoved: () => void;
}

/** The same connection, with the real names of files on this side of it and the client's on the other. */
export function withRealNames(connection: Connection, files: NamedFiles): Connection {
  const names = new FileNames(files.clientFolders);
  const outward = (message: unknown): unknown => names.isPlain() ? message : withUris(message, names.toClient);
  const documents: { open?: Handler; close?: Handler } = {};
  /** A document whose name inside is another one now is closed by the old name and opened by the new. */
  const renameDocuments = (isMoved: boolean): void => {
    if (isMoved) forgetRealUris();
    const open = names.misnamed().map(([client, name]) => ({ client, name, document: files.document(name) }));
    for (const { name } of open) documents.close?.({ textDocument: { uri: name } });
    // Not before the close: what is said then goes to the client by the name it has.
    if (isMoved) names.forgetFolders();
    for (const { client } of open) names.close(client);
    for (const { client, document } of open) {
      names.open(client);
      if (!document) continue;
      const { languageId, version } = document;
      documents.open?.({ textDocument: { uri: names.toReal(client, ""), languageId, version, text: document.getText() } });
    }
    if (isMoved) files.linksMoved();
  };
  const followLinks = (opening: string): void => { if (names.linksMoved(opening)) renameDocuments(true); };
  const listening = (event: string, handler: Handler): Handler => {
    if (event === "onDidOpenTextDocument") documents.open = handler;
    if (event === "onDidCloseTextDocument") documents.close = handler;
    return (params, ...rest) => {
      const { uri = "" } = (params as { textDocument?: { uri?: string } } | null)?.textDocument ?? {};
      followLinks(event === "onDidOpenTextDocument" ? uri : "");
      if (event === "onDidOpenTextDocument") names.open(uri);
      const real = withUris(params, event === "onDidChangeWatchedFiles" ? names.toRealLink : names.toReal);
      const answer = handler(real, ...rest);
      if (event === "onDidCloseTextDocument") {
        names.close(uri);
        renameDocuments(false);
      }
      if (!(answer instanceof Promise)) return outward(answer);
      return answer.then(message => {
        // An answer about the files of before must not get the names of those that are there now.
        followLinks("");
        return outward(message);
      });
    };
  };
  return new Proxy(connection, { get: (target, name) => translated(target, String(name), Reflect.get(target, name), listening, outward) });
}

/** The folders come as the client writes them: which ones are links is read from them. */
const UNTRANSLATED: ReadonlySet<string> = new Set(["onInitialize", "onDidChangeWorkspaceFolders"]);

function translated(
  target: object, name: string, member: unknown,
  listening: (event: string, handler: Handler) => Handler, outward: (message: unknown) => unknown,
): unknown {
  if (/^(?:workspace|window|languages)$/.test(name)) {
    return new Proxy(member as object, { get: (part, of) => translated(part, String(of), Reflect.get(part, of), listening, outward) });
  }
  if (typeof member !== "function" || UNTRANSLATED.has(name)) return member;
  if (/^on[A-Z]/.test(name)) {
    return (...args: unknown[]) => member.apply(target, args.map(arg => typeof arg === "function" ? listening(name, arg as Handler) : arg));
  }
  if (/^send[A-Z]/.test(name)) return (...args: unknown[]) => member.apply(target, args.map(outward));
  return member;
}
