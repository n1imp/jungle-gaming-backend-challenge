import assert from "node:assert/strict";
import type { Client } from "pg";
import { createPostgresPersistence } from "../../../src/bootstrap/postgres";
import { FinancialTransactionError } from "../../../src/financial/application/operation-recovery";
import { InboxConsumer } from "../../../src/messaging/application/inbox-consumer";
import type { InboxUnitOfWork } from "../../../src/messaging/application/inbox-persistence";
import { WagerConsumer } from "../../../src/messaging/application/wager-consumer";
import { decodeWagerDelivery } from "../../../src/messaging/application/wager-delivery";
import { connectLocalSqs } from "../../../src/messaging/infrastructure/sqs/local-sqs";
import { disposableEnvironment } from "./broker";
import { afterWin, command, envelope, fixtureWallet, inboxFacts, until, walletFacts, zero, type Broker } from "./support";

export async function uncertaintyR2(db: Client, broker: Broker) {
  const persistence = await createPostgresPersistence();
  try {
    for (const scenario of ["commit-generic", "rollback-unknown", "constraint"] as const) {
      const wallet = "review-r2-" + scenario;
      await fixtureWallet(db, wallet);
      const message = envelope(command(wallet));
      const body = JSON.stringify(message);
      await broker.send(body, wallet);
      const receipt = await until(() => broker.read(broker.source, 1), 5000, "recovery delivery");
      assert.ok(receipt.Body === body);
      const order: string[] = [];
      let attempts = 0;
      let reads = 0;
      const unit: InboxUnitOfWork = {
        async run(work, budget) {
          let read = false;
          try {
            const result = await persistence.unitOfWork.run(async repos => {
              const proxy = { ...repos, inbox: {
                ...repos.inbox,
                async find(id: Parameters<typeof repos.inbox.find>[0]) {
                  read = true;
                  reads++;
                  order.push("find");
                  return repos.inbox.find(id);
                },
                async reserve(id: Parameters<typeof repos.inbox.reserve>[0], hash: string) {
                  attempts++;
                  order.push("reserve");
                  const value = await repos.inbox.reserve(id, hash);
                  if (scenario === "constraint") {
                    await db.query("SELECT 1");
                    throw Object.assign(new Error("controlled integrity violation"), { code: "23514" });
                  }
                  return value;
                },
              } };
              if (scenario === "rollback-unknown" && attempts === 0 && !read) {
                // Roll back the reservation before simulating lost rollback acknowledgement.
                await work(proxy);
                throw new Error("simulated transaction interruption");
              }
              return work(proxy);
            }, budget);
            if (scenario === "commit-generic" && attempts === 1 && !read) {
              throw new Error("simulated generic loss after actual COMMIT");
            }
            return result;
          } catch (error) {
            if (scenario === "rollback-unknown" && attempts === 1 && !read) {
              throw new FinancialTransactionError("rollback-unknown", error);
            }
            throw error;
          }
        },
      };
      const result = await new InboxConsumer(unit, persistence.financialEngine)
        .consume(decodeWagerDelivery(body), performance.now() + 30_000, new AbortController().signal);
      if (scenario === "commit-generic") {
        assert.equal(result, "ACK");
        assert.deepEqual(order, ["reserve", "find"]);
        assert.deepEqual(await walletFacts(db, wallet), afterWin);
        assert.equal((await inboxFacts(db, message.messageId)).disposition, "ACK");
        await broker.remove(broker.source, receipt);
      } else if (scenario === "constraint") {
        assert.equal(result, "RETRY");
        assert.equal(attempts, 1);
        assert.equal(reads, 0);
        assert.deepEqual(await walletFacts(db, wallet), zero);
        assert.equal(await inboxFacts(db, message.messageId), undefined);
      } else {
        assert.equal(result, "ACK");
        assert.deepEqual(order, ["reserve", "find", "reserve"]);
        assert.deepEqual(await walletFacts(db, wallet), afterWin);
        assert.equal((await inboxFacts(db, message.messageId)).disposition, "ACK");
      }
      assert.equal((await db.query("SELECT count(*)::int AS n FROM jungle.wager_transactions WHERE status='FAILED' AND requested_wallet_id=$1", [wallet])).rows[0].n, 0);
      if (scenario !== "commit-generic") await broker.remove(broker.source, receipt);
      console.log("F02", scenario, "attempts", attempts, "fresh inbox reads", reads, "result", result);
    }
  } finally { await persistence.close(); }
}

export async function heartbeatR2(db: Client, broker: Broker) {
  const connection = await connectLocalSqs(disposableEnvironment().endpoint);
  const persistence = await createPostgresPersistence();
  try {
    for (const failure of [false, true]) {
      const wallet = failure ? "review-r2-heartbeat-failure" : "review-r2-heartbeat-success";
      await fixtureWallet(db, wallet);
      const message = envelope(command(wallet));
      let changeCalls = 0;
      let acknowledgements = 0;
      let received = 0;
      let firstReceipt = "";
      let nextReceipt = "";
      let acknowledgedReceipt = "";
      let release!: () => void;
      const hold = new Promise<void>(resolve => { release = resolve; });
      let committed = false;
      let leaseSignal: AbortSignal | undefined;
      let invocations = 0;
      const engine = new InboxConsumer(persistence.unitOfWork, persistence.financialEngine);
      const worker = new WagerConsumer({
        ...connection.inbound,
        async receive(signal) {
          const item = await connection.inbound.receive(signal);
          if (item?.body === JSON.stringify(message)) {
            received++;
            if (received === 1) firstReceipt = item.receipt;
            else nextReceipt = item.receipt;
          }
          return item;
        },
        async changeVisibility(receipt, seconds, signal) {
          assert.equal(seconds, 60);
          changeCalls++;
          if (failure) throw new Error("injected visibility failure");
          await connection.inbound.changeVisibility(receipt, seconds, signal);
        },
        async acknowledge(receipt, signal) {
          await connection.inbound.acknowledge(receipt, signal);
          acknowledgedReceipt = receipt;
          acknowledgements++;
        },
      }, {
        async consume(delivery, deadline, signal) {
          invocations++;
          if (!leaseSignal) leaseSignal = signal;
          const outcome = await engine.consume(delivery, deadline, signal);
          if (delivery.messageId === message.messageId && !committed) {
            committed = true;
            await hold;
          }
          return outcome;
        },
      }, { slots: 1 });
      try {
        worker.start();
        await broker.send(JSON.stringify(message), wallet);
        await until(() => committed, 6000, "heartbeat committed before hold");
        assert.deepEqual(await walletFacts(db, wallet), afterWin);
        await until(() => changeCalls === 1, 25_000, "actual consumer heartbeat");
        if (failure) await until(() => leaseSignal?.aborted, 5000, "heartbeat failure stops new work");
        assert.equal(acknowledgements, 0);
        assert.equal(invocations, 1);
        assert.equal(leaseSignal?.aborted, failure);
        assert.equal((await inboxFacts(db, message.messageId)).disposition, "ACK");
        release();
        if (failure) {
          await Bun.sleep(300);
          assert.equal(acknowledgements, 0);
          await until(() => received >= 2, 95_000, "natural source redelivery after injected heartbeat failure");
          assert.ok(nextReceipt && nextReceipt !== firstReceipt);
        }
        await until(() => acknowledgements === 1, 6000, "confirmed current receipt ACK");
        assert.equal(acknowledgedReceipt, failure ? nextReceipt : firstReceipt);
        assert.deepEqual(await walletFacts(db, wallet), afterWin);
        console.log("F03", failure ? "injected visibility failure" : "real visibility extension", "heartbeat", changeCalls,
          "deliveries", received, "financial effects", 1);
      } finally {
        release();
        await worker.stop();
        await worker.waitForIdle();
      }
    }
  } finally {
    connection.close();
    await persistence.close();
  }
}
