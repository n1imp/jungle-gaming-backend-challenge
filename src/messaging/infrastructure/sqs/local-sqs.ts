import {
  ChangeMessageVisibilityCommand, DeleteMessageCommand, GetQueueAttributesCommand, GetQueueUrlCommand,
  ReceiveMessageCommand, SendMessageCommand, SQSClient,
} from "@aws-sdk/client-sqs";
import type { EventQueue, OutboundMessage, WagerQueue } from "../../application/sqs-transport";

const names = {
  source: "wager-transactions.fifo", dlq: "wager-transactions-dlq.fifo", events: "wager-events.fifo",
} as const;
type Role = keyof typeof names;

export function localSqsEndpoint(endpoint: string): string {
  if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/?(?![\s\S])/.test(endpoint)) {
    throw new RangeError("SQS requires an explicit local loopback endpoint");
  }
  return new URL(endpoint).origin;
}

export async function connectLocalSqs(endpoint: string) {
  const origin = localSqsEndpoint(endpoint);
  const client = new SQSClient({
    endpoint: origin, region: "us-east-1", credentials: { accessKeyId: "test", secretAccessKey: "test" },
    maxAttempts: 1, useQueueUrlAsEndpoint: false,
  });
  try {
    async function lookup(role: Role): Promise<string> {
      const { QueueUrl } = await client.send(new GetQueueUrlCommand({ QueueName: names[role] }),
        { abortSignal: AbortSignal.timeout(5_000) });
      const queue = QueueUrl && new URL(QueueUrl);
      if (!queue || queue.origin !== origin || queue.username || queue.password || queue.search || queue.hash ||
          !queue.pathname.endsWith("/" + names[role])) throw new Error("Invalid local SQS queue URL");
      return queue.toString();
    }
    const [source, dlq, events] = await Promise.all([lookup("source"), lookup("dlq"), lookup("events")]);

    async function attributes(url: string) {
      return (await client.send(new GetQueueAttributesCommand({ QueueUrl: url, AttributeNames: ["All"] }),
        { abortSignal: AbortSignal.timeout(5_000) })).Attributes ?? {};
    }

    async function verifyTopology(): Promise<void> {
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
    await verifyTopology();

    const inbound: WagerQueue = {
      async receive(signal) {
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
        await client.send(new DeleteMessageCommand({ QueueUrl: source, ReceiptHandle: receipt }), { abortSignal: signal });
      },
      async changeVisibility(receipt, seconds, signal) {
        await client.send(new ChangeMessageVisibilityCommand({
          QueueUrl: source, ReceiptHandle: receipt, VisibilityTimeout: seconds,
        }), { abortSignal: signal });
      },
    };
    const outbound: EventQueue = {
      async send(event: OutboundMessage) {
        if (event.destination !== names.events) throw new Error("Unexpected event destination");
        const result = await client.send(new SendMessageCommand({
          QueueUrl: events, MessageBody: event.body, MessageGroupId: event.groupId, MessageDeduplicationId: event.dedupId,
        }), { abortSignal: AbortSignal.timeout(10_000) });
        if (!result.MessageId) throw new Error("Unconfirmed SQS send");
      },
    };

    return {
      inbound, outbound, verifyTopology, close: () => client.destroy(),
      async dlqDepth() {
        const { ApproximateNumberOfMessages } = await attributes(dlq);
        const count = Number(ApproximateNumberOfMessages);
        return Number.isSafeInteger(count) && count >= 0 ? count : null;
      },
    };
  } catch {
    client.destroy();
    throw new Error("Local SQS is unavailable or misconfigured");
  }
}
