import { afterAll, beforeAll, expect, test } from "bun:test";
import { createConnection } from "node:net";
import { createHash } from "node:crypto";
import { startFinancialHttp } from "../../src/bootstrap/http";
import { createPostgresPersistence } from "../../src/bootstrap/postgres";
import { ReferenceWorker } from "../../src/messaging/application/reference-worker";
import type { FinancialHttpDiagnostics } from "../../src/financial/infrastructure/http/financial-http";
import { insertWallet, newClient, success, timestamp, waitForLock } from "./fixtures";

const db = newClient();
const diagnostics: unknown[] = [];
const reporter: FinancialHttpDiagnostics = {
  log: (event) => { diagnostics.push(event); },
  add: (name, labels, count) => { diagnostics.push({ name, labels, count }); },
};
let api: Awaited<ReturnType<typeof startFinancialHttp>>;

beforeAll(async () => {
  await db.connect();
  api = await startFinancialHttp({ diagnostics: reporter });
});
afterAll(async () => {
  await api?.stop();
  await db.end();
});

const money = (amount: string) => ({ amount, currency: "BRL" });
const walletInput = (playerId: string, balance: string) => ({ playerId, initialBalance: money(balance) });

async function call(method: string, route: string, body?: unknown, key?: string, port = api.port) {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method,
    headers: {
      "X-Correlation-ID": "http-test-corr",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(key === undefined ? {} : { "Idempotency-Key": key }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, correlation: res.headers.get("x-correlation-id"), body: await res.json() as any };
}

function raw(
  method: string, target: string, headers: string[], body = Buffer.alloc(0), chunked = false,
): Promise<{ status: number; correlation: string; body: any }> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port: api.port });
    const received: Buffer[] = [];
    socket.setTimeout(4000, () => socket.destroy(new Error("No raw HTTP response")));
    socket.once("error", reject);
    socket.once("connect", () => {
      const framing = chunked ? "Transfer-Encoding: chunked" : `Content-Length: ${body.length}`;
      socket.write([
        `${method} ${target} HTTP/1.1`, "Host: localhost", "Connection: close", framing, ...headers, "", "",
      ].join("\r\n"));
      if (chunked) {
        for (let start = 0; start < body.length; start += 2048) {
          const chunk = body.subarray(start, start + 2048);
          socket.write(`${chunk.length.toString(16)}\r\n`);
          socket.write(chunk);
          socket.write("\r\n");
        }
        socket.write("0\r\n\r\n");
      } else if (body.length) socket.write(body);
    });
    socket.on("data", chunk => received.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    socket.once("end", () => {
      try {
        const wire = Buffer.concat(received).toString("utf8");
        const end = wire.indexOf("\r\n\r\n");
        resolve({
          status: Number(wire.split(" ")[1]),
          correlation: /^x-correlation-id: (.*)$/im.exec(wire.slice(0, end))?.[1] ?? "",
          body: JSON.parse(wire.slice(end + 4)),
        });
      } catch (error) {
        reject(error);
      }
    });
  });
}

async function effects(walletId: string) {
  const { rows: [facts] } = await db.query(`
    SELECT
      (SELECT balance_minor FROM jungle.wallets WHERE id=$1) AS balance,
      (SELECT count(*)::int FROM jungle.wager_transactions WHERE requested_wallet_id=$1) AS wagers,
      (SELECT count(*)::int FROM jungle.wallet_ledger_entries WHERE wallet_id=$1) AS ledger,
      (SELECT count(*)::int FROM jungle.outbox_messages WHERE
        coalesce(payload->'data'->>'walletId', payload->'data'->>'requestedWalletId')=$1) AS events,
      (SELECT count(*)::int FROM jungle.pending_reference_jobs j JOIN jungle.wager_transactions w ON w.id=j.transaction_id
        WHERE w.requested_wallet_id=$1) AS jobs
  `, [walletId]);
  return facts;
}

function error(status: number, code: string, correlation = "http-test-corr") {
  return { status, correlation, body: { error: { code, correlationId: correlation, retryable: status === 503 } } };
}

async function open(player: string, amount: string) {
  const response = await call("POST", "/wallets", walletInput(player, amount));
  expect(response).toEqual({
    status: 201, correlation: "http-test-corr",
    body: { id: expect.any(String), playerId: player, balance: money(amount), version: 1 },
  });
  return response.body.id as string;
}

function wager(walletId: string, playerId: string, externalTransactionId: string, changes = {}) {
  return {
    walletId, playerId, externalTransactionId, providerId: "http-provider", roundId: "http-round", gameId: "http-game",
    kind: "BET", money: money("1.00"), ...changes,
  };
}
const postWager = (body: ReturnType<typeof wager>, key = body.externalTransactionId, port?: number) =>
  call("POST", "/wagering/transactions", body, key, port);
const getWager = (id: string) => call("GET", `/wagering/transactions/${encodeURIComponent(id)}`);

test("IMP5-A01 raw HTTP validates headers, bytes, exact URL grammar and bounds before effects", async () => {
  const body = Buffer.from(JSON.stringify(walletInput("http-invalid-raw", "1.00")));
  const json = ["Content-Type: application/json", "X-Correlation-ID: http-raw"];
  for (const [headers, bytes] of [
    [["Content-Type: application/json; charset=iso-8859-1", json[1]], body],
    [[...json, "content-TYPE: application/json"], body],
    [[json[1]], body],
    [json, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body])],
    [json, Buffer.concat([body.subarray(0, 13), Buffer.from([0xc3, 0x28]), body.subarray(13)])],
    [json, Buffer.from('{"playerId":"http-invalid-raw","initialBalance":{"amount":"1.00","\\u0061mount":"2.00","currency":"BRL"}}')],
    [json, Buffer.concat([body, Buffer.from(" {}")])],
    [json, Buffer.from('{"playerId":"x\\ud800","initialBalance":{"amount":"1.00","currency":"BRL"}}')],
    [json, Buffer.from('{"playerId":"x\\u0000","initialBalance":{"amount":"1.00","currency":"BRL"}}')],
    [json, Buffer.alloc(16_385, 32)],
  ] as const) {
    expect(await raw("POST", "/wallets", [...headers], bytes)).toEqual(error(400, "INVALID_PAYLOAD", "http-raw"));
  }
  expect(await raw("POST", "/wallets", json, Buffer.alloc(16_385, 32), true))
    .toEqual(error(400, "INVALID_PAYLOAD", "http-raw"));
  for (const headers of [[...json, "x-CORRELATION-ID: duplicate"], [json[0], "X-Correlation-ID: composed value"]]) {
    const response = await raw("POST", "/wallets", headers, body);
    expect(response.correlation).toMatch(/^[a-f0-9-]{36}$/);
    expect(response).toEqual(error(400, "INVALID_CORRELATION_ID", response.correlation));
  }
  for (const path of [
    "/wallets/%C3%28", "/wallets/%", "/wallets/%2F", "/wallets/%5C", "/wallets/%252F", "/wallets/",
    "/wallets/x/ledger?limit=1&%6cimit=1", "/wallets/x/ledger?limit=1%26limit%3D2",
    "/wallets/x/ledger?limit=%0A", "/wallets/x/ledger?limit=1%0A", "/wallets/x/ledger?unknown=1",
    "/wallets/x/ledger?limit=%FF", "/wallets/x?limit=1", "/wallets/x/ledger?limit=101",
  ]) expect(await raw("GET", path, [json[1]])).toEqual(error(400, "INVALID_PAYLOAD", "http-raw"));
  const invalidPath = await raw("GET", "/wallets/%C3%28", [json[1]]);
  console.log("Raw HTTP evidence", {
    requestLine: "GET /wallets/%C3%28 HTTP/1.1", status: invalidPath.status, correlation: "<redacted>",
    error: { ...invalidPath.body.error, correlationId: "<redacted>" },
  });
  expect(await raw("GET", "/wallets/x", [json[1]], body)).toEqual(error(400, "INVALID_PAYLOAD", "http-raw"));
  expect(await raw("POST", "/wallets/x/reconciliation", [json[1]], body)).toEqual(error(400, "INVALID_PAYLOAD", "http-raw"));
  expect((await db.query("SELECT count(*) AS n FROM jungle.wallets WHERE player_id='http-invalid-raw'")).rows)
    .toEqual([{ n: "0" }]);

  const maximum = Buffer.from(JSON.stringify(walletInput("é".repeat(64), "0.00")).padEnd(16_384 - 64, " "));
  expect(maximum.length).toBe(16_384);
  const response = await raw("POST", "/wallets", ["Content-Type: Application/JSON; Charset=UTF-8", "X-Correlation-ID: 検査-é"], maximum, true);
  expect(response).toEqual({
    status: 201, correlation: "検査-é",
    body: { id: expect.any(String), playerId: "é".repeat(64), balance: money("0.00"), version: 1 },
  });
  expect(await call("POST", "/wallets", walletInput("é".repeat(65), "0.00"))).toEqual(error(400, "INVALID_PAYLOAD"));
  await open("http-Å", "0.00");
  await open("http-Å", "0.00");
  expect((await db.query("SELECT player_id FROM jungle.wallets WHERE player_id IN ('http-Å','http-Å')")).rowCount).toBe(2);
});

test("IMP5-A02 wallet opening, duplicate conflict, current state and H=1 empty ledger", async () => {
  const zero = await open("http-zero", "0.00");
  const positive = await open("http-positive", "25.00");
  expect(await effects(zero)).toEqual({ balance: "0", wagers: 0, ledger: 0, events: 0, jobs: 0 });
  expect(await effects(positive)).toEqual({ balance: "2500", wagers: 1, ledger: 1, events: 2, jobs: 0 });
  expect(await call("POST", "/wallets", walletInput("http-positive", "100.00"))).toEqual(error(409, "WALLET_ALREADY_EXISTS"));
  expect(await effects(positive)).toEqual({ balance: "2500", wagers: 1, ledger: 1, events: 2, jobs: 0 });
  expect(await call("GET", `/wallets/%${positive.charCodeAt(0).toString(16)}${positive.slice(1)}`)).toEqual({
    status: 200, correlation: "http-test-corr", body: { id: positive, playerId: "http-positive", balance: money("25.00"), version: 1 },
  });
  expect(await call("GET", "/wallets/http-absent")).toEqual(error(404, "RESOURCE_NOT_FOUND"));
  expect((await call("GET", `/wallets/${zero}/ledger`)).body)
    .toEqual({ walletId: zero, highWaterVersion: 1, entries: [], nextCursor: null });
});

test.each([["0.00", [8, 7, 6, 5, 4, 3, 2]], ["25.00", [8, 7, 6, 5, 4, 3, 2, 1]]] as const)(
  "IMP5-A03 stable H=8 keyset traversal with opening %s excludes v9", async (opening, expected) => {
    const suffix = opening === "0.00" ? "zero" : "positive";
    const wallet = `http-page-${suffix}`;
    const player = wallet;
    if (opening === "0.00") {
      await insertWallet(db, wallet);
    }
    const id = opening === "0.00" ? wallet : await open(player, opening);
    for (let version = 2; version <= 8; version++) {
      expect((await postWager(wager(id, player, `${wallet}-${version}`, { kind: "WIN" }))).status).toBe(200);
    }
    const path = `/wallets/${id}/ledger`;
    const first = await call("GET", path + "?limit=2");
    expect(first.status).toBe(200);
    const wireCursor = (highWaterVersion: number, lastVersion: number, walletId = id) =>
      Buffer.from(JSON.stringify({ cursorVersion: 1, highWaterVersion, lastVersion, limit: 2, walletId })).toString("base64url");
    expect(first.body.nextCursor).toBe(wireCursor(8, 7));
    expect((await postWager(wager(id, player, `${wallet}-9`, { kind: "WIN" }))).status).toBe(200);
    let page = first.body;
    const versions: number[] = [];
    const entries: unknown[] = [];
    for (let iteration = 0; iteration < 4; iteration++) {
      expect(page.highWaterVersion).toBe(8);
      entries.push(...page.entries);
      versions.push(...page.entries.map((entry: { walletVersion: number }) => entry.walletVersion));
      if (page.nextCursor === null) break;
      expect(page.nextCursor).toBe(wireCursor(8, versions.at(-1)!));
      page = (await call("GET", path + "?cursor=" + page.nextCursor + (iteration === 0 ? "&limit=2" : ""))).body;
    }
    expect(page.nextCursor).toBeNull();
    expect(versions).toEqual([...expected]);
    const { rows } = await db.query(`
      SELECT transaction_id, direction, amount_minor, balance_before_minor, balance_after_minor, wallet_version, created_at
      FROM jungle.wallet_ledger_entries WHERE wallet_id=$1 AND wallet_version<=8 ORDER BY wallet_version DESC
    `, [id]);
    const asMoney = (minor: string) => money(`${BigInt(minor) / 100n}.${(BigInt(minor) % 100n).toString().padStart(2, "0")}`);
    expect(entries).toEqual(rows.map(row => ({
      transactionId: row.transaction_id, direction: row.direction, money: asMoney(row.amount_minor),
      balanceBefore: asMoney(row.balance_before_minor), balanceAfter: asMoney(row.balance_after_minor),
      walletVersion: Number(row.wallet_version), createdAt: row.created_at.toISOString(),
    })));
    expect((await call("GET", path)).body.highWaterVersion).toBe(9);
    for (const cursor of [first.body.nextCursor + "=", wireCursor(10, 8), wireCursor(8, 7, "other"),
      Buffer.from('{"walletId":"'+id+'","cursorVersion":1,"highWaterVersion":8,"lastVersion":7,"limit":2}').toString("base64url"),
      "A".repeat(2049)]) {
      expect(await call("GET", path + "?cursor=" + cursor)).toEqual(error(400, "INVALID_CURSOR"));
    }
    expect(await call("GET", path + "?cursor=" + first.body.nextCursor + "&limit=3")).toEqual(error(400, "INVALID_CURSOR"));
    expect(await call("GET", "/wallets/absent-http/ledger?cursor=" + wireCursor(8, 7, "absent-http")))
      .toEqual(error(404, "RESOURCE_NOT_FOUND"));
  },
);

test("IMP5-A04 wager input, C3, all kinds, historical replay, identity conflicts and rejection privacy", async () => {
  const player = "http-wager-player";
  const wallet = await open(player, "20.00");
  const bet = wager(wallet, player, "http-bet");
  const route = "/wagering/transactions";
  const origin = ["Content-Type: application/json", "X-Correlation-ID: http-raw"];
  const wire = Buffer.from(JSON.stringify(bet));
  for (const headers of [origin, [...origin, "Idempotency-Key: first", "idempotency-KEY: second"],
    [...origin, "Idempotency-Key: " + "a".repeat(129)], [...origin, "Idempotency-Key: é"]]) {
    expect(await raw("POST", route, headers, wire)).toEqual(error(400, "INVALID_PAYLOAD", "http-raw"));
  }
  for (const [invalid, code] of [
    [{ ...bet, idempotencyKey: "in-body" }, "INVALID_PAYLOAD"],
    [{ ...bet, extra: true }, "INVALID_PAYLOAD"],
    [{ ...bet, kind: "OPENING" }, "INVALID_KIND"],
    [{ ...bet, referenceExternalTransactionId: null }, "INVALID_PAYLOAD"],
    [{ ...bet, money: money("01.00") }, "INVALID_MONEY"],
    [{ ...bet, money: { amount: 1, currency: "BRL" } }, "INVALID_MONEY"],
  ] as const) expect(await call("POST", route, invalid, bet.externalTransactionId)).toEqual(error(400, code));
  expect(await effects(wallet)).toEqual({ balance: "2000", wagers: 1, ledger: 1, events: 2, jobs: 0 });

  const first = await postWager(bet, "a".repeat(128));
  expect(first).toEqual({
    status: 200, correlation: "http-test-corr",
    body: { transactionId: expect.any(String), status: "PROCESSED", balance: money("19.00"), idempotentReplay: false },
  });
  expect(await postWager({ ...bet, gameId: "changed" }, "a".repeat(128))).toEqual(error(409, "IDEMPOTENCY_CONFLICT"));
  expect(await postWager(bet, "different")).toEqual(error(409, "EXTERNAL_TRANSACTION_CONFLICT"));
  expect((await postWager(wager(wallet, player, "http-win", { kind: "WIN", money: money("2.00") }))).status).toBe(200);
  expect((await postWager(wager(wallet, player, "http-loss", { kind: "LOSS", money: money("0.00") }))).status).toBe(200);
  expect((await postWager(wager(wallet, player, "http-refund", { kind: "REFUND", referenceExternalTransactionId: "http-bet" }))).status).toBe(200);
  expect((await postWager(wager(wallet, player, "http-rollback", {
    kind: "ROLLBACK", referenceExternalTransactionId: "http-win", money: money("2.00"),
  }))).status).toBe(200);
  const reordered = Object.fromEntries(Object.entries(bet).reverse());
  const replay = await raw("POST", route, [
    "Content-Type: application/json", "X-Correlation-ID: another-correlation", "Idempotency-Key: " + "a".repeat(128),
  ], Buffer.from(JSON.stringify(reordered)));
  expect(replay).toEqual({ status: 200, correlation: "another-correlation", body: { ...first.body, idempotentReplay: true } });
  expect(await effects(wallet)).toEqual({ balance: "2000", wagers: 6, ledger: 5, events: 11, jobs: 0 });

  const mismatch = wager(wallet, "different-player", "http-privacy");
  const rejected = await postWager(mismatch);
  const rejectedError = error(422, "WALLET_PLAYER_MISMATCH");
  expect(rejected).toEqual({
    ...rejectedError, body: {
      ...rejectedError.body,
      transaction: { transactionId: expect.any(String), status: "REJECTED", failureCode: "WALLET_PLAYER_MISMATCH", idempotentReplay: false },
    },
  });
  const rejectReplay = await postWager(mismatch);
  expect(rejectReplay.body).toEqual({
    ...rejected.body, transaction: { ...rejected.body.transaction, idempotentReplay: true },
  });
  const id = rejected.body.transaction.transactionId;
  const direct = await getWager(id);
  const rejectedSql = await db.query("SELECT resolved_wallet_id, created_at FROM jungle.wager_transactions WHERE id=$1", [id]);
  expect(rejectedSql.rows[0].resolved_wallet_id).toBeNull();
  expect(direct.body).toEqual({
    transactionId: id, status: "REJECTED", origin: "EXTERNAL", kind: "BET",
    requestedPlayerId: "different-player", requestedWalletId: wallet, money: money("1.00"),
    providerId: bet.providerId, externalTransactionId: mismatch.externalTransactionId, roundId: bet.roundId, gameId: bet.gameId,
    failureCode: "WALLET_PLAYER_MISMATCH", createdAt: rejectedSql.rows[0].created_at.toISOString(),
  });
  expect(await effects(wallet)).toEqual({ balance: "2000", wagers: 7, ledger: 5, events: 12, jobs: 0 });

  const vectors = [
    [wager("wallet-9", "player-42", "tx-bet-001", {
      providerId: "provider-7", roundId: "round-88", gameId: "game-3", money: money("25.00"),
    }), "66df488795c2f46bb70e32f278061943c0169f15b44ff26b735ef2c5a5b0c3b4"],
    [wager("0192f291-27dd-7d3f-8071-5f8685deef37", "0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1", "transaction-123", {
      providerId: "provider-a", roundId: "round-987", gameId: "fortune-chimp", money: money("25.00"),
    }), "629836932b79106b99523d06a1e7fa80689b0ea1e1c47aa3f0a5a2c87d0c4344"],
  ] as const;
  for (const [input, hash] of vectors) {
    const response = await postWager(input);
    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe("WALLET_NOT_FOUND");
    const { rows } = await db.query("SELECT payload_hash, hash_version, resolved_wallet_id FROM jungle.wager_transactions WHERE id=$1",
      [response.body.transaction.transactionId]);
    expect(rows).toEqual([{ payload_hash: hash, hash_version: 1, resolved_wallet_id: null }]);
  }
});

test("IMP5-A04/A05 pending acceptance stays immutable after explicit worker terminalization; reads remain historical and provider-scoped", async () => {
  const player = "http-pending-player";
  const wallet = await open(player, "25.00");
  const input = wager(wallet, player, "http-pending", { kind: "WIN", referenceExternalTransactionId: "http-reference", money: money("2.00") });
  const first = await postWager(input);
  const id = first.body.transactionId;
  expect(first).toEqual({ status: 202, correlation: "http-test-corr", body: {
    transactionId: expect.any(String), status: "PENDING_REFERENCE", balance: money("25.00"), idempotentReplay: false,
  } });
  expect(await effects(wallet)).toEqual({ balance: "2500", wagers: 2, ledger: 1, events: 3, jobs: 1 });
  const before = await getWager(id);
  const { rows: [snapshot] } = await db.query(`SELECT created_at, initial_result,
    (SELECT payload->>'correlationId' FROM jungle.outbox_messages WHERE aggregate_id=$1) AS correlation
    FROM jungle.wager_transactions WHERE id=$1`, [id]);
  const common = {
    origin: "EXTERNAL", transactionId: id, kind: "WIN", requestedPlayerId: player, requestedWalletId: wallet,
    resolvedWalletId: wallet, money: money("2.00"), providerId: input.providerId, externalTransactionId: input.externalTransactionId,
    roundId: input.roundId, gameId: input.gameId, referenceExternalTransactionId: "http-reference",
    createdAt: snapshot.created_at.toISOString(),
  };
  expect(snapshot.correlation).toBe("http-test-corr");
  expect(before.body).toEqual({ ...common, status: "PENDING_REFERENCE", balance: money("25.00") });
  expect((await postWager(wager(wallet, player, "http-reference"))).status).toBe(200);

  const exclusion = newClient();
  await exclusion.connect();
  const persistence = await createPostgresPersistence();
  try {
    await exclusion.query("BEGIN");
    await exclusion.query(`SELECT transaction_id FROM jungle.pending_reference_jobs
      WHERE transaction_id<>$1 AND completed_at IS NULL AND blocked_at IS NULL FOR UPDATE NOWAIT`, [id]);
    expect(await new ReferenceWorker(persistence.unitOfWork).runOnce()).toBe("processed");
  } finally {
    await exclusion.query("ROLLBACK");
    await exclusion.end();
    await persistence.close();
  }
  expect((await postWager(wager(wallet, player, "http-after", { kind: "WIN", money: money("3.00") }))).status).toBe(200);
  const walletRead = await call("GET", `/wallets/${wallet}`);
  expect(walletRead.body).toEqual({ id: wallet, playerId: player, balance: money("29.00"), version: 4 });
  const beforeReads = await effects(wallet);
  expect(beforeReads).toEqual({ balance: "2900", wagers: 4, ledger: 4, events: 9, jobs: 1 });
  const { rows: [terminal] } = await db.query(`SELECT processed_at, initial_result, terminal_result,
    (SELECT completed_at FROM jungle.pending_reference_jobs WHERE transaction_id=$1) AS completed_at
    FROM jungle.wager_transactions WHERE id=$1`, [id]);
  expect(terminal.initial_result).toEqual(snapshot.initial_result);
  expect(terminal.terminal_result.balance).toEqual(money("26.00"));
  expect(terminal.completed_at).toBeInstanceOf(Date);
  const expected = { ...common, status: "PROCESSED", balance: money("26.00"), processedAt: terminal.processed_at.toISOString() };
  expect((await getWager(id)).body).toEqual(expected);
  expect((await call("GET", "/providers/http-provider/wagering/transactions/http-pending")).body).toEqual(expected);
  expect(await call("GET", "/providers/http-other/wagering/transactions/http-pending")).toEqual(error(404, "RESOURCE_NOT_FOUND"));
  expect(await getWager("http-unknown-transaction")).toEqual(error(404, "RESOURCE_NOT_FOUND"));
  expect(await postWager(input)).toEqual({ ...first, body: { ...first.body, idempotentReplay: true } });
  const openingSql = await db.query(`SELECT w.id, w.created_at, w.processed_at, l.balance_after_minor
    FROM jungle.wager_transactions w JOIN jungle.wallet_ledger_entries l ON l.transaction_id=w.id
    WHERE w.resolved_wallet_id=$1 AND w.origin='INTERNAL_OPENING'`, [wallet]);
  const [opening] = openingSql.rows;
  expect(opening.balance_after_minor).toBe("2500");
  expect((await getWager(opening.id)).body).toEqual({
    transactionId: opening.id, status: "PROCESSED", origin: "INTERNAL_OPENING", kind: "OPENING", requestedPlayerId: player,
    requestedWalletId: wallet, resolvedWalletId: wallet, money: money("25.00"), balance: money("25.00"),
    createdAt: opening.created_at.toISOString(), processedAt: opening.processed_at.toISOString(),
  });
  expect(await effects(wallet)).toEqual(beforeReads);
  const other = await postWager(wager(wallet, player, "http-pending", { providerId: "http-other" }));
  expect(other.status).toBe(200);
  expect((await call("GET", "/providers/http-other/wagering/transactions/http-pending")).body.transactionId)
    .toBe(other.body.transactionId);
  expect((await call("GET", "/providers/http-provider/wagering/transactions/http-pending")).body).toEqual(expected);
});

async function reconciliationOracle(wallet: string) {
  const { rows: [row] } = await db.query(`
    SELECT w.balance_minor AS stored, e.amount AS calculated, w.balance_minor - e.amount AS difference,
      e.checked, w.version FROM jungle.wallets w CROSS JOIN LATERAL (
        SELECT coalesce(sum((CASE direction WHEN 'CREDIT' THEN 1 ELSE -1 END) * amount_minor),0) AS amount,
          count(*) AS checked FROM jungle.wallet_ledger_entries WHERE wallet_id = w.id
      ) e WHERE w.id=$1`, [wallet]);
  return row;
}

async function seedProcessedCredit(wallet: string, id: string, minor: string, version: number, append = true) {
  await db.query(`
    INSERT INTO jungle.wager_transactions
      (id, requested_wallet_id, requested_player_id, resolved_wallet_id, currency, amount_minor, origin, kind,
       status, provider_id, external_transaction_id, idempotency_key, payload_hash, hash_version, round_id, game_id,
       created_at, processed_at, initial_result, terminal_result)
    VALUES ($1, $2, $2, $2, 'BRL', $3, 'EXTERNAL', 'WIN', 'PROCESSED', 'http-provider', $1, $1, repeat('a',64), 1,
      'http-round', 'http-game', $4, $4, $5, $5)`, [id, wallet, minor, timestamp, success(id)]);
  if (append) {
    await db.query(`
      INSERT INTO jungle.wallet_ledger_entries (id, wallet_id, transaction_id, currency, direction, amount_minor,
        balance_before_minor, balance_after_minor, wallet_version, created_at)
      VALUES ($1, $2, $1, 'BRL', 'CREDIT', $3, 0, $3, $4, $5)`, [id, wallet, minor, version, timestamp]);
  }
}

test("IMP5-A06 reconciliation projects exact signed wide totals, emits sanitized signals once and never repairs", async () => {
  const zero = await open("http-reconcile-zero", "0.00");
  const zeroOracle = await reconciliationOracle(zero);
  expect(zeroOracle).toEqual({ stored: "0", calculated: "0", difference: "0", checked: "0", version: "1" });
  const run = (wallet: string) => call("POST", `/wallets/${wallet}/reconciliation`);
  expect(diagnostics).toEqual([]);
  const counter = { name: "reconciliation_mismatches_total", labels: { role: "api", outcome: "mismatch" } };
  expect(await run(zero)).toEqual({ status: 200, correlation: "http-test-corr", body: {
    walletId: zero, storedBalance: money("0.00"), calculatedBalance: money("0.00"), difference: money("0.00"),
    consistent: true, checkedEntries: 0,
  } });
  expect(diagnostics).toEqual([{ ...counter, count: 0 }]);

  const wallet = "http-reconcile-wide";
  await insertWallet(db, wallet, "0", "BRL", wallet, "2");
  await seedProcessedCredit(wallet, "http-wide-1", "99999999999999999999", 1);
  await seedProcessedCredit(wallet, "http-wide-2", "1", 2);
  const before = await reconciliationOracle(wallet);
  const effectsBefore = await effects(wallet);
  expect(before).toEqual({
    stored: "0", calculated: "100000000000000000000", difference: "-100000000000000000000", checked: "2", version: "2",
  });
  expect(await run(wallet)).toEqual({ status: 200, correlation: "http-test-corr", body: {
    walletId: wallet, storedBalance: money("0.00"), calculatedBalance: money("1000000000000000000.00"),
    difference: money("-1000000000000000000.00"), consistent: false, checkedEntries: 2,
  } });
  expect(diagnostics).toEqual([
    { ...counter, count: 0 },
    { event: "wallet_reconciliation_mismatch", role: "api", outcome: "mismatch", correlationId: "http-test-corr" },
    { ...counter, count: 1 },
  ]);
  expect(await reconciliationOracle(wallet)).toEqual(before);
  expect(await effects(wallet)).toEqual(effectsBefore);
  expect(await run("http-absent-recon")).toEqual(error(404, "RESOURCE_NOT_FOUND"));
  expect(diagnostics).toHaveLength(3);
});

test("IMP5-A05/A07 only a durable FAILED snapshot is exposed on 500; conditional GET fields omit absence", async () => {
  for (const withBalance of [true, false]) {
    const id = withBalance ? "http-failed-with" : "http-failed-without";
    const wallet = withBalance ? await open(id, "51.00") : "http-failed-unresolved-wallet";
    const command = wager(wallet, id, id);
    const canonical = JSON.stringify({
      externalTransactionId: id, gameId: command.gameId, kind: "BET", money: money("1.00"),
      playerId: id, providerId: command.providerId, roundId: command.roundId, walletId: wallet,
    });
    const payloadHash = createHash("sha256").update(canonical).digest("hex");
    const balance = withBalance ? { balance: money("49.00") } : {};
    const wire = { transactionId: id, status: "FAILED", failureCode: "PERMANENT_PROCESSING_FAILURE", ...balance };
    const snapshot = { snapshotVersion: 1, result: "PERMANENT_FAILURE", ...wire };
    await db.query(`
      INSERT INTO jungle.wager_transactions
        (id, requested_wallet_id, requested_player_id, resolved_wallet_id, currency, amount_minor, origin, kind,
         status, provider_id, external_transaction_id, idempotency_key, payload_hash, hash_version, round_id, game_id,
         created_at, failure_code, initial_result, terminal_result)
      VALUES ($1,$2,$1,$3,'BRL',100,'EXTERNAL','BET','FAILED','http-provider',$1,$1,$4,1,'http-round','http-game',
        $5,'PERMANENT_PROCESSING_FAILURE',$6,$6)`, [id, wallet, withBalance ? wallet : null, payloadHash, timestamp, snapshot]);
    const before = await effects(wallet);
    expect(await getWager(id)).toEqual({ status: 200, correlation: "http-test-corr", body: {
      ...wire, ...(withBalance ? { resolvedWalletId: wallet } : {}),
      origin: "EXTERNAL", kind: "BET", requestedPlayerId: id, requestedWalletId: wallet, money: money("1.00"),
      providerId: "http-provider", externalTransactionId: id, roundId: "http-round", gameId: "http-game",
      createdAt: timestamp.toISOString(),
    } });
    const failure = error(500, "PERMANENT_PROCESSING_FAILURE");
    expect(await postWager(command)).toEqual({
      ...failure, body: { ...failure.body, transaction: { ...wire, idempotentReplay: true } },
    });
    expect(await effects(wallet)).toEqual(before);
  }
});

test("IMP5-A07 unconfirmed COMMIT, protected replay and listener stop on real runtime", async () => {
  const player = "http-commit-player";
  const wallet = await open(player, "15.00");
  const input = wager(wallet, player, "http-uncertain");
  const pids: number[] = [];
  let observation: unknown;
  const faulty = await startFinancialHttp({ diagnostics: reporter, transactionBoundary: async (verb, finish, pid) => {
    if (verb === "ROLLBACK") return finish();
    pids.push(pid);
    if (pids.length === 1) {
      await finish();
      observation = await effects(wallet);
    }
    throw new Error("controlled lost acknowledgment without durable read-back");
  } });
  try {
    const result = await postWager(input, input.externalTransactionId, faulty.port);
    expect(result).toEqual(error(503, "INFRASTRUCTURE_UNAVAILABLE"));
    expect(pids.length).toBe(6);
    expect(new Set(pids).size).toBe(6);
    expect(observation).toEqual({ balance: "1400", wagers: 2, ledger: 2, events: 4, jobs: 0 });
  } finally {
    await Promise.all([faulty.stop(), faulty.stop()]);
  }
  await expect(fetch(`http://127.0.0.1:${faulty.port}/wallets/${wallet}`, { keepalive: false })).rejects.toThrow();
  const replay = await postWager(input);
  expect(replay).toEqual({ status: 200, correlation: "http-test-corr", body: {
    transactionId: expect.any(String), status: "PROCESSED", balance: money("14.00"), idempotentReplay: true,
  } });
  expect(await effects(wallet)).toEqual(observation);
});

test("IMP5-A07 confirmed technical rollback and projection integrity use distinct sanitized 500 envelopes", async () => {
  const wallet = "http-technical";
  await insertWallet(db, wallet, "100");
  await seedProcessedCredit(wallet, "http-missing-original-ledger", "100", 1, false);
  const before = await effects(wallet);
  const reversal = wager(wallet, wallet, "http-technical-reversal", {
    kind: "ROLLBACK", referenceExternalTransactionId: "http-missing-original-ledger",
  });
  expect(await postWager(reversal)).toEqual(error(500, "INTERNAL_ERROR"));
  expect(await effects(wallet)).toEqual(before);
  await db.query(`
    INSERT INTO jungle.wager_transactions
      (id, requested_wallet_id, requested_player_id, resolved_wallet_id, currency, amount_minor, origin, kind,
       status, created_at, processed_at)
    VALUES ('http-missing-opening-ledger',$1,$1,$1,'BRL',100,'INTERNAL_OPENING','OPENING','PROCESSED',$2,$2)
  `, [wallet, timestamp]);
  expect(await getWager("http-missing-opening-ledger")).toEqual(error(500, "INTEGRITY_REPRESENTATION_ERROR"));
  expect(await call("GET", "/health/live")).toEqual(error(404, "RESOURCE_NOT_FOUND"));
});

test("IMP5-A07 real PostgreSQL lock timeouts exercise all three C8 attempts without effects", async () => {
  const wallet = "http-lock-exhaustion";
  await insertWallet(db, wallet, "1000");
  const locker = newClient();
  await locker.connect();
  let rollbacks = 0;
  const listener = await startFinancialHttp({ diagnostics: reporter, transactionBoundary: async (verb, finish) => {
    await finish();
    if (verb === "ROLLBACK") rollbacks++;
  } });
  const command = wager(wallet, wallet, "http-lock-exhaustion-bet");
  try {
    await locker.query("BEGIN");
    await locker.query("SELECT id FROM jungle.wallets WHERE id=$1 FOR NO KEY UPDATE", [wallet]);
    const started = performance.now();
    const response = postWager(command, command.externalTransactionId, listener.port);
    void response.catch(() => {});
    await waitForLock(db, "for no key update");
    expect(await response).toEqual(error(503, "INFRASTRUCTURE_UNAVAILABLE"));
    expect(rollbacks).toBe(3);
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(await effects(wallet)).toEqual({ balance: "1000", wagers: 0, ledger: 0, events: 0, jobs: 0 });
  } finally {
    await locker.query("ROLLBACK");
    await locker.end();
    await listener.stop();
  }
  expect((await postWager(command)).body).toEqual({
    transactionId: expect.any(String), status: "PROCESSED", balance: money("9.00"), idempotentReplay: false,
  });
}, 14_000);

test("IMP5-A07 F01-R1 lost ROLLBACK acknowledgment returns 503 after one attempt", async () => {
  const wallet = "http-rollback-unknown";
  await insertWallet(db, wallet, "1000");
  const before = await effects(wallet);
  expect(before).toEqual({ balance: "1000", wagers: 0, ledger: 0, events: 0, jobs: 0 });
  const finishes: string[] = [];
  const listener = await startFinancialHttp({ diagnostics: reporter, transactionBoundary: async (verb, finish) => {
    finishes.push(verb);
    await finish();
    if (verb === "ROLLBACK") throw new Error("Injected loss of ROLLBACK acknowledgment");
  } });
  const locker = newClient();
  const command = wager(wallet, wallet, "http-rollback-unknown-bet");
  const response = await (async () => {
    try {
      await locker.connect();
      await locker.query("BEGIN");
      await locker.query("SELECT id FROM jungle.wallets WHERE id=$1 FOR NO KEY UPDATE", [wallet]);
      const received = postWager(command, command.externalTransactionId, listener.port);
      void received.catch(() => {});
      await waitForLock(db, "for no key update");
      const result = await received;
      expect(finishes).toEqual(["ROLLBACK"]);
      expect(await effects(wallet)).toEqual(before);
      return result;
    } finally {
      try {
        await locker.end();
      } finally {
        await listener.stop();
      }
    }
  })();

  expect(await postWager(command)).toEqual({ status: 200, correlation: "http-test-corr", body: {
    transactionId: expect.any(String), status: "PROCESSED", balance: money("9.00"), idempotentReplay: false,
  } });
  expect(await effects(wallet)).toEqual({ balance: "900", wagers: 1, ledger: 1, events: 2, jobs: 0 });
  expect(response).toEqual(error(503, "INFRASTRUCTURE_UNAVAILABLE"));
}, 14_000);
