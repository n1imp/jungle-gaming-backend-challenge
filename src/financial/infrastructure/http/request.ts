import type { IncomingMessage } from "node:http";
import { isBusinessId } from "../../application/wager-command";
import { decodeUtf8, parseJsonObject } from "../../../shared/infrastructure/wire/strict-json";

export class HttpInputError extends Error {
  constructor(readonly code = "INVALID_PAYLOAD") {
    super(code);
  }
}

export function header(request: IncomingMessage, name: string, code?: string): string | undefined {
  let value: string | undefined;
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    if (request.rawHeaders[index].toLowerCase() !== name) continue;
    if (value !== undefined) throw new HttpInputError(code);
    value = request.rawHeaders[index + 1];
  }
  return value;
}

export function readCorrelation(request: IncomingMessage): string | undefined {
  const value = header(request, "x-correlation-id", "INVALID_CORRELATION_ID");
  if (value === undefined) return undefined;
  try {
    // node:http exposes header octets as Latin-1 strings.
    const id = decodeUtf8(Buffer.from(value, "latin1"));
    if (isBusinessId(id)) return id;
  } catch {
    // An invalid header must never be propagated.
  }
  throw new HttpInputError("INVALID_CORRELATION_ID");
}

const bodyLimit = 16_384;
const contentType = /^application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?$/i;

async function readBody(request: IncomingMessage, limit: number): Promise<Buffer> {
  const length = request.headers["content-length"];
  if (length !== undefined && Number(length) > limit) throw new HttpInputError();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw new HttpInputError();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export async function jsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (!contentType.test(header(request, "content-type") ?? "")) throw new HttpInputError();
  return parseJsonObject(await readBody(request, bodyLimit));
}

export async function noBody(request: IncomingMessage): Promise<void> {
  await readBody(request, 0);
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpInputError();
  }
}

export function routeId(raw: string): string {
  const value = decode(raw);
  if (!isBusinessId(value)) throw new HttpInputError();
  return value;
}

export function queryParams(raw: string | undefined, allowed: readonly string[]): Map<string, string> {
  const result = new Map<string, string>();
  if (raw === undefined) return result;
  for (const part of raw.split("&")) {
    const delimiter = part.indexOf("=");
    if (delimiter < 1) throw new HttpInputError();
    const key = decode(part.slice(0, delimiter));
    const value = decode(part.slice(delimiter + 1));
    if (!allowed.includes(key) || result.has(key) || !value) throw new HttpInputError();
    if (/[&;#?]/.test(value)) throw new HttpInputError();
    result.set(key, value);
  }
  return result;
}

export function splitTarget(target: string): [path: string, query?: string] {
  if (!target.startsWith("/") || /[^\x21-\x7e]|[#\\]/.test(target)) throw new HttpInputError();
  const index = target.indexOf("?");
  if (index === -1) return [target];
  return [target.slice(0, index), target.slice(index + 1)];
}
