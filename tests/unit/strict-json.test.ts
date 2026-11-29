import { expect, test } from "bun:test";
import { parseJsonObject, InvalidWireJson } from "../../src/shared/infrastructure/wire/strict-json";

const bytes = (text: string) => new TextEncoder().encode(text);

test.each([
  '{"a":1,"\\u0061":2}', '{"a":[{"b":1,"b":2}]}', '{"a":"\\ud800"}', '{"a":"\\udfff"}',
  '{"a":"\\u0000"}', '\ufeff{}', '{}false', '[]', 'null', '{"a":01}', '{"a":[1,]}', '{"a":}',
])("rejects invalid wire JSON %s", (input) => {
  expect(() => parseJsonObject(bytes(input))).toThrow(InvalidWireJson);
});

test("preserves Unicode and validates deep trees with an explicit stack", () => {
  expect(parseJsonObject(bytes('{"value":"\\ud83d\\ude00","nested":[{"a":1}],"a":true} \t')))
    .toEqual({ value: "😀", nested: [{ a: 1 }], a: true });
  expect(() => parseJsonObject(bytes('{"a":' + "[".repeat(7000) + "0" + "]".repeat(7000) + "}"))).not.toThrow();
  expect(() => parseJsonObject(Uint8Array.of(123, 255, 125))).toThrow(InvalidWireJson);
});
