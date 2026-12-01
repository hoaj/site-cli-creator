// How every tool prints its one JSON document (tools/lib/output.ts).
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const OUTPUT = join(import.meta.dir, "../tools/lib/output.ts");

/** Runs `main` through runTool in its own process, its stdout a shell pipe whose reader starts late, as an agent harness may. */
async function tool(main: string): Promise<{ code: number; out: string }> {
  const proc = Bun.spawn(["bash", "-o", "pipefail", "-c", '"$@" | (sleep 0.4; cat)', "bash", process.execPath, "-e", `import { fail, runTool } from ${JSON.stringify(OUTPUT)}; await runTool(async () => { ${main} });`], { stdout: "pipe", stderr: "ignore" });
  return { out: await new Response(proc.stdout).text(), code: await proc.exited };
}

describe("runTool", () => {
  for (const size of [1_000, 100_000, 1_000_000]) {
    test(`a ${size}-character result reaches the pipe whole, once, then the process exits`, async () => {
      const { code, out } = await tool(`return { pad: "x".repeat(${size}) };`);
      expect(code).toBe(0);
      expect(JSON.parse(out)).toEqual({ pad: "x".repeat(size) });
    });

    test(`a ${size}-character error does too, and exits 1`, async () => {
      const { code, out } = await tool(`fail("no", { pad: "x".repeat(${size}) });`);
      expect(code).toBe(1);
      expect(JSON.parse(out)).toEqual({ error: { message: "no", pad: "x".repeat(size) } });
    });
  }
});
