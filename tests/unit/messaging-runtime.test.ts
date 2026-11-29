import { expect, test } from "bun:test";
import { retryDelay } from "../../src/messaging/application/messaging-runtime";
import { localSqsEndpoint } from "../../src/messaging/infrastructure/sqs/local-sqs";

test("consumer retry adds positive integer jitter and caps before exponentiation", () => {
  expect(retryDelay(0, 120, () => 0)).toBe(3);
  expect(retryDelay(1, 120, () => 0.9999)).toBe(4);
  expect(retryDelay(2, 120, () => 0.9999)).toBe(8);
  expect(retryDelay(6, 120, () => 0.9999)).toBe(120);
  expect(retryDelay(Number.MAX_SAFE_INTEGER, 120)).toBe(120);
});

test("publisher jitter retains the M6 bound both at and beyond its final claim", () => {
  expect(retryDelay(2, 300, () => 0)).toBe(5);
  expect(retryDelay(7, 300, () => 0.9999)).toBe(256);
  expect(retryDelay(8, 300, () => 0)).toBe(257);
  expect(retryDelay(8, 300, () => 0.9999)).toBe(300);
  expect(retryDelay(Number.MAX_SAFE_INTEGER, 300, () => 0)).toBe(257);
  expect(retryDelay(Number.MAX_SAFE_INTEGER, 300, () => 0.9999)).toBe(300);
});

test("SQS endpoint requires explicit loopback and a local port", () => {
  expect(localSqsEndpoint("http://127.0.0.1:4566/")).toBe("http://127.0.0.1:4566");
  for (const endpoint of [
    "https://sqs.us-east-1.amazonaws.com:443", "http://localhost:4566", "http://127.0.0.1",
    "http://127.0.0.1:4566@somewhere:4566", "http://127.0.0.1:65536", "http://127.0.0.1:4566/path",
  ]) expect(() => localSqsEndpoint(endpoint)).toThrow();
});
