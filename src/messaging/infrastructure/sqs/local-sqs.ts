import {
  ChangeMessageVisibilityCommand, DeleteMessageCommand, GetQueueAttributesCommand, GetQueueUrlCommand,
  ReceiveMessageCommand, SendMessageCommand, SQSClient,
} from "@aws-sdk/client-sqs";
import type { EventQueue, OutboundMessage, WagerQueue } from "../../application/sqs-transport";

export const localQueueNames = {
  source: "wager-transactions.fifo", dlq: "wager-transactions-dlq.fifo", events: "wager-events.fifo",
} as const;
const names = localQueueNames;
type Role = keyof typeof names;

export function localSqsEndpoint(endpoint: string): string {
  if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/?(?![\s\S])/.test(endpoint)) {
    throw new RangeError("SQS requires an explicit local loopback endpoint");
  }
  return new URL(endpoint).origin;
}

export function openLocalSqs(endpoint: string) {
  const origin = localSqsEndpoint(endpoint);
  const client = new SQSClient({
    endpoint: origin, region: "us-east-1", credentials: { accessKeyId: "test", secretAccessKey: "test" },
    maxAttempts: 1, useQueueUrlAsEndpoint: false,
  });
  let queues: Promise<readonly [string, string, string]> | undefined;
  const urls = () => queues ??= Promise.all([lookup("source"), lookup("dlq"), lookup("events")])
    .catch(error => { queues = undefined; throw error; });

  async function lookup(role: Role): Promise<string> {
    const { QueueUrl } = await client.send(new GetQueueUrlCommand({ QueueName: names[role] }),
      { abortSignal: AbortSignal.timeout(5_000) });
    const queue = QueueUrl && new URL(QueueUrl);
    if (!queue || queue.origin !== origin || queue.username || queue.password || queue.search || queue.hash ||
        !queue.pathname.endsWith("/" + names[role])) throw new Error("Invalid local SQS queue URL");
    return queue.toString();
  }
  async function attributes(url: string) {
    return (await client.send(new GetQueueAttributesCommand({ QueueUrl: url, AttributeNames: ["All"] }),
      { abortSignal: AbortSignal.timeout(5_000) })).Attributes ?? {};
  }

  async function verifyTopology(): Promise<void> {
    const [source, dlq, events] = await urls();
    const [inbound, deadLetter, outbound] = await Promise.all([attributes(source), attributes(dlq), attributes(events)]);
    const valid = [inbound, deadLetter, outbound].every(row =>
      row.FifoQueue === "true" && row.ContentBasedDeduplication === "false" && row.VisibilityTimeout === "60");
    const policy = JSON.parse(inbound.RedrivePolicy ?? "null");
    if (!valid || inbound.MessageRetentionPeriod !== "345600" || deadLetter.MessageRetentionPeriod !== "1209600" ||
        outbound.MessageRetentionPeriod !== "1209600" || !deadLetter.QueueArn ||
        policy?.maxReceiveCount !== 5 || policy.deadLetterTargetArn !== deadLetter.QueueArn) {
      throw new Error("Unexpected local SQS topology");
    }
  }
  const inbound: WagerQueue = {
    async receive(signal) {
      const [source] = await urls();
      const { Messages } = await client.send(new ReceiveMessageCommand({
        QueueUrl: source, MaxNumberOfMessages: 1, WaitTimeSeconds: 20,
        MessageSystemAttributeNames: ["MessageGroupId", "ApproximateReceiveCount"],
      }), { abortSignal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) });
      const entry = Messages?.[0];
      if (!entry) return;
      if (!entry.ReceiptHandle) throw new Error("Missing SQS receipt");
      const count = Number(entry.Attributes?.ApproximateReceiveCount);
      return {
        receipt: entry.ReceiptHandle, body: entry.Body ?? "", groupId: entry.Attributes?.MessageGroupId,
        receiveCount: Number.isSafeInteger(count) && count > 0 ? count : 1,
      };
    },
    async acknowledge(receipt, signal) {
      const [source] = await urls();
      await client.send(new DeleteMessageCommand({ QueueUrl: source, ReceiptHandle: receipt }), { abortSignal: signal });
    },
    async changeVisibility(receipt, seconds, signal) {
      const [source] = await urls();
      await client.send(new ChangeMessageVisibilityCommand({
        QueueUrl: source, ReceiptHandle: receipt, VisibilityTimeout: seconds,
      }), { abortSignal: signal });
    },
  };
  const outbound: EventQueue = {
    async send(event: OutboundMessage) {
      if (event.destination !== names.events) throw new Error("Unexpected event destination");
      const [, , events] = await urls();
      const result = await client.send(new SendMessageCommand({
        QueueUrl: events, MessageBody: event.body, MessageGroupId: event.groupId, MessageDeduplicationId: event.dedupId,
      }), { abortSignal: AbortSignal.timeout(10_000) });
      if (!result.MessageId) throw new Error("Unconfirmed SQS send");
    },
  };

  return {
    inbound, outbound, verifyTopology, close: () => client.destroy(),
    async dlqDepth() {
      const [, dlq] = await urls();
      const { ApproximateNumberOfMessages } = await attributes(dlq);
      if (!ApproximateNumberOfMessages || !/^[0-9]+$/.test(ApproximateNumberOfMessages)) return null;
      const count = Number(ApproximateNumberOfMessages);
      return Number.isSafeInteger(count) && count >= 0 ? count : null;
    },
  };
}

export async function connectLocalSqs(endpoint: string) {
  const broker = openLocalSqs(endpoint);
  try {
    await broker.verifyTopology();
    return broker;
  } catch {
    broker.close();
    throw new Error("Local SQS is unavailable or misconfigured");
  }
}
