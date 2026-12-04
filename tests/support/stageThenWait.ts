// a process the staging test kills. it stages an export, prints "staged", then waits to be killed
import { Result } from "better-result";
import { stageBulk } from "../../server/shopify/bulkStaging";

const LINES = 2000;

const staged = await stageBulk(async (visit) => {
  for (let i = 0; i < LINES; i++) {
    await visit({ id: `gid://shopify/Product/${i}`, parentId: null, data: { pad: "x".repeat(500) } });
  }
  return Result.ok(LINES);
});
if (staged.isErr()) {
  process.exit(1);
}
process.stdout.write("staged\n");
setInterval(() => undefined, 60_000);
