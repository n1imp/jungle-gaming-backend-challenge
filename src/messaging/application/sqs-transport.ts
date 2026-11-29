export type QueueDelivery = Readonly<{
  body: string;
  receipt: string;
  receiveCount: number;
  groupId?: string;
}>;

export interface WagerQueue {
  receive(signal: AbortSignal): Promise<QueueDelivery | undefined>;
  changeVisibility(receipt: string, seconds: number, signal: AbortSignal): Promise<void>;
  acknowledge(receipt: string, signal: AbortSignal): Promise<void>;
}

export type OutboundMessage = Readonly<{
  destination: string;
  body: string;
  groupId: string;
  dedupId: string;
  correlationId?: string;
}>;

export interface EventQueue {
  send(event: OutboundMessage): Promise<void>;
}
