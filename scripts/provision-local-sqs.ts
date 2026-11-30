import { CreateQueueCommand, GetQueueAttributesCommand, SQSClient } from "@aws-sdk/client-sqs";
import { connectLocalSqs, localQueueNames, localSqsEndpoint } from "../src/messaging/infrastructure/sqs/local-sqs";

async function provision(endpoint: string) {
  const client = new SQSClient({
    endpoint, region: "us-east-1", maxAttempts: 1, useQueueUrlAsEndpoint: false,
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
  });
  const request = () => ({ abortSignal: AbortSignal.timeout(5_000) });
  const create = async (name: string, retention: string, target?: string) => {
    const { QueueUrl } = await client.send(new CreateQueueCommand({ QueueName: name, Attributes: {
      FifoQueue: "true", ContentBasedDeduplication: "false", VisibilityTimeout: "60",
      MessageRetentionPeriod: retention,
      ...(target && { RedrivePolicy: JSON.stringify({ deadLetterTargetArn: target, maxReceiveCount: 5 }) }),
    } }), request());
    const url = QueueUrl && new URL(QueueUrl);
    if (!url || url.origin !== endpoint || url.username || url.password || url.search || url.hash ||
        !url.pathname.endsWith("/" + name)) throw new Error("Invalid local queue URL");
    return url.toString();
  };
  try {
    const dlq = await create(localQueueNames.dlq, "1209600");
    const { Attributes } = await client.send(new GetQueueAttributesCommand({
      QueueUrl: dlq, AttributeNames: ["QueueArn"],
    }), request());
    const arn = Attributes?.QueueArn;
    if (!arn?.endsWith(":" + localQueueNames.dlq)) throw new Error("Invalid local DLQ ARN");
    await create(localQueueNames.source, "345600", arn);
    await create(localQueueNames.events, "1209600");
    const broker = await connectLocalSqs(endpoint);
    broker.close();
    console.log("Local FIFO source, DLQ and events topology verified");
  } finally {
    client.destroy();
  }
}

try {
  const owner = process.env.JUNGLE_RUNTIME_PROJECT;
  if (!/^jungle-imp-007-[a-f0-9]{16}$/.test(owner ?? "") || process.argv.length !== 2) {
    throw new Error("Setup requires an owned disposable project");
  }
  await provision(localSqsEndpoint(process.env.JUNGLE_SQS_ENDPOINT ?? ""));
} catch {
  console.error("Local FIFO provisioning failed");
  process.exitCode = 1;
}
