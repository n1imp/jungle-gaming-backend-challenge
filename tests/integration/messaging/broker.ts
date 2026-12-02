import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  ChangeMessageVisibilityCommand, CreateQueueCommand, DeleteMessageCommand, GetQueueAttributesCommand,
  ReceiveMessageCommand, SendMessageCommand, SQSClient, type Message,
} from "@aws-sdk/client-sqs";

export function disposableEnvironment() {
  const { JUNGLE_MESSAGING_DISPOSABLE: owner, JUNGLE_SQS_TEST_ENDPOINT: endpoint,
    JUNGLE_DB_RUNTIME_URL: runtimeUrl } = process.env;
  assert.match(owner ?? "", /^jungle-imp-006-[a-f0-9]{16}$/);
  assert.match(endpoint ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
  const database = new URL(runtimeUrl ?? "");
  assert.equal(database.hostname, "127.0.0.1");
  assert.equal(database.username, "jungle_runtime");
  assert.equal(database.pathname, "/jungle_imp_002");
  return { endpoint: endpoint!, runtimeUrl: runtimeUrl! };
}

export const digest = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

export async function provisionBroker(endpoint: string) {
  const client = new SQSClient({ endpoint, region: "us-east-1", maxAttempts: 1, useQueueUrlAsEndpoint: false,
    credentials: { accessKeyId: "test", secretAccessKey: "test" } });
  async function create(name: string, retention: string, target?: string) {
    const { QueueUrl } = await client.send(new CreateQueueCommand({ QueueName: name, Attributes: {
      FifoQueue: "true", ContentBasedDeduplication: "false", VisibilityTimeout: "60", MessageRetentionPeriod: retention,
      ...(target ? { RedrivePolicy: JSON.stringify({ deadLetterTargetArn: target, maxReceiveCount: 5 }) } : {}),
    } }), { abortSignal: AbortSignal.timeout(5000) });
    assert.ok(QueueUrl && new URL(QueueUrl).origin === endpoint);
    const facts = await attrs(QueueUrl);
    assert.equal(facts.FifoQueue, "true");
    assert.equal(facts.VisibilityTimeout, "60");
    assert.equal(facts.ContentBasedDeduplication, "false");
    assert.equal(facts.MessageRetentionPeriod, retention);
    if (target) assert.deepEqual(JSON.parse(facts.RedrivePolicy!), { deadLetterTargetArn: target, maxReceiveCount: 5 });
    assert.ok(facts.QueueArn);
    console.log("Queue verified", name, "retention", retention, "visibility 60", target ? "maxReceiveCount 5" : "");
    return { url: QueueUrl, arn: facts.QueueArn };
  }
  async function attrs(url: string) {
    return (await client.send(new GetQueueAttributesCommand({ QueueUrl: url, AttributeNames: ["All"] }),
      { abortSignal: AbortSignal.timeout(5_000) })).Attributes!;
  }

  try {
    const dlq = await create("wager-transactions-dlq.fifo", "1209600");
    const source = await create("wager-transactions.fifo", "345600", dlq.arn);
    const events = await create("wager-events.fifo", "1209600");
    async function sendTo(url: string, body: string, group: string, dedup: string) {
      assert.ok(url === source.url || url === events.url, "Expected an owned source or event queue");
      return await client.send(new SendMessageCommand({
        QueueUrl: url, MessageBody: body, MessageGroupId: group, MessageDeduplicationId: dedup,
      }), { abortSignal: AbortSignal.timeout(5_000) });
    }
    return {
      source: source.url, dlq: dlq.url, events: events.url, attrs, sendTo, close: () => client.destroy(),
      async send(body: string, walletId: string, group = "wallet:" + digest(walletId), dedup = digest(body)) {
        return await sendTo(source.url, body, group, dedup);
      },
      async read(url: string, wait = 0): Promise<Message | undefined> {
        return (await client.send(new ReceiveMessageCommand({ QueueUrl: url, MaxNumberOfMessages: 1,
          WaitTimeSeconds: wait, MessageSystemAttributeNames: ["All"],
        }), { abortSignal: AbortSignal.timeout((wait + 5) * 1000) })).Messages?.[0];
      },
      async extend(url: string, receipt: string, seconds: number) {
        return await client.send(new ChangeMessageVisibilityCommand({
          QueueUrl: url, ReceiptHandle: receipt, VisibilityTimeout: seconds,
        }), { abortSignal: AbortSignal.timeout(5_000) });
      },
      async remove(url: string, message: Message) {
        assert.ok(message.ReceiptHandle);
        await client.send(new DeleteMessageCommand({ QueueUrl: url, ReceiptHandle: message.ReceiptHandle }),
          { abortSignal: AbortSignal.timeout(5_000) });
      },
    };
  } catch (error) {
    client.destroy();
    throw error;
  }
}
