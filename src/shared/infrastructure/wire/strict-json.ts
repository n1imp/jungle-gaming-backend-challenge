export class InvalidWireJson extends Error {
  constructor() {
    super("Invalid UTF-8 JSON object");
  }
}

export function decodeUtf8(bytes: Uint8Array): string {
  try {
    // Retain a BOM so that the grammar rejects it.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new InvalidWireJson();
  }
}

type Task = "value" | "arrayStart" | "arrayTail" | "objectStart" | "colon" |
  { keys: Set<string>; state: "key" | "tail" };

export function parseJsonObject(bytes: Uint8Array): Record<string, unknown> {
  const source = decodeUtf8(bytes);
  const whitespace = /[\x20\t\r\n]*/y;
  const stringToken = /"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"/y;
  const scalar = /true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
  let offset = 0;

  function match(pattern: RegExp): string | undefined {
    pattern.lastIndex = offset;
    const token = pattern.exec(source)?.[0];
    if (token !== undefined) offset = pattern.lastIndex;
    return token;
  }

  function consume(character: string): boolean {
    if (source[offset] !== character) return false;
    offset++;
    return true;
  }

  function readString(): string {
    const token = match(stringToken);
    if (token === undefined) throw new InvalidWireJson();
    const value: string = JSON.parse(token);
    if (/[\u0000\uD800-\uDFFF]/u.test(value)) throw new InvalidWireJson();
    return value;
  }

  match(whitespace);
  if (!consume("{")) throw new InvalidWireJson();
  const tasks: Task[] = ["objectStart"];
  while (tasks.length) {
    match(whitespace);
    const task = tasks.pop()!;
    switch (task) {
      case "objectStart":
        if (!consume("}")) tasks.push({ keys: new Set(), state: "key" });
        break;
      case "arrayStart":
        if (!consume("]")) tasks.push("arrayTail", "value");
        break;
      case "arrayTail":
        if (consume("]")) break;
        if (!consume(",")) throw new InvalidWireJson();
        tasks.push("arrayTail", "value");
        break;
      case "colon":
        if (!consume(":")) throw new InvalidWireJson();
        break;
      case "value":
        if (consume("{")) tasks.push("objectStart");
        else if (consume("[")) tasks.push("arrayStart");
        else if (source[offset] === '"') readString();
        else if (match(scalar) === undefined) throw new InvalidWireJson();
        break;
      default:
        if (task.state === "tail") {
          if (consume("}")) break;
          if (!consume(",")) throw new InvalidWireJson();
          tasks.push({ keys: task.keys, state: "key" });
          break;
        }
        const key = readString();
        if (task.keys.has(key)) throw new InvalidWireJson();
        task.keys.add(key);
        tasks.push({ keys: task.keys, state: "tail" }, "value", "colon");
    }
  }

  match(whitespace);
  if (offset !== source.length) throw new InvalidWireJson();
  return JSON.parse(source);
}
