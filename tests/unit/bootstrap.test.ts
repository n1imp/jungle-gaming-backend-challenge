import { expect, test } from "bun:test";
import { BootstrapModule, createApplicationContext } from "../../src/bootstrap/application-context";

test("boots and closes a real Nest application context", async () => {
  const context = await createApplicationContext();
  try {
    expect(context.get(BootstrapModule)).toBeInstanceOf(BootstrapModule);
  } finally {
    await context.close();
  }
});
