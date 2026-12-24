import { afterAll, describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Runs the GitHub Action's steps the way the runner does: `${{ … }}`
// expressions are substituted textually into `run` and `env`, then bash runs
// the script. `npx` is a stub printing canned JSON, so nothing is installed.

const ROOT = import.meta.dir.replace("/src/__tests__", "");
const SANDBOX = mkdtempSync(join(tmpdir(), "llm-models-action-"));

afterAll(() => {
  rmSync(SANDBOX, { recursive: true, force: true });
});

interface Step {
  name?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
}

/** The two `if:` shapes action.yml uses: `inputs.x != ''` and `inputs.x == 'true'`. */
function enabled(condition: string | undefined, context: Record<string, string>): boolean {
  if (!condition) return true;
  const match = /^(\S+) (==|!=) '([^']*)'$/.exec(condition.trim());
  if (!match) throw new Error(`unsupported if: ${condition}`);
  const value = context[match[1]] ?? "";
  return match[2] === "==" ? value === match[3] : value !== match[3];
}

// action.yml sits at the repository root, two levels above the package.
const action = Bun.YAML.parse(await Bun.file(join(ROOT, "../../action.yml")).text()) as {
  runs: { steps: Step[] };
};

function substitute(text: string, context: Record<string, string>): string {
  return text.replace(/\$\{\{\s*([^}]+?)\s*\}\}/g, (_, expr: string) => context[expr] ?? "");
}

/** The arguments the last `npx` stub received, after `-y llm-models@latest`. */
let npxArgs: string[] = [];
/** The `model-count` output of the last run. */
let modelCount = "";

/** Run the action's steps in order, in a fresh runner sandbox, with `npx` printing `json`. */
async function runAction(json: string, inputs: Record<string, string>, stderr = "") {
  const dir = mkdtempSync(join(SANDBOX, "run-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(dir, "result.json"), json);
  writeFileSync(join(dir, "stderr.txt"), stderr);
  const argsFile = join(dir, "args");
  writeFileSync(argsFile, "");
  writeFileSync(
    join(bin, "npx"),
    `#!/bin/sh\nprintf '%s\\0' "$@" > "${argsFile}"\ncat "${join(dir, "stderr.txt")}" >&2\ncat "${join(dir, "result.json")}"\n`,
  );
  chmodSync(join(bin, "npx"), 0o755);
  const outputFile = join(dir, "github-output");
  writeFileSync(outputFile, "");

  const context: Record<string, string> = {
    "inputs.command": "find",
    "inputs.args": "",
    ...Object.fromEntries(Object.entries(inputs).map(([k, v]) => [`inputs.${k}`, v])),
  };
  const results: { name: string; stdout: string; stderr: string; code: number }[] = [];
  for (const step of action.runs.steps) {
    if (!step.run || !step.name || !enabled(step.if, context)) continue;
    const env = Object.fromEntries(
      Object.entries(step.env ?? {}).map(([key, value]) => [key, substitute(value, context)]),
    );
    const proc = Bun.spawn(["bash", "-e", "-c", substitute(step.run, context)], {
      env: {
        ...process.env,
        ...env,
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_OUTPUT: outputFile,
        RUNNER_TEMP: dir,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const code = await proc.exited;
    results.push({ name: step.name, stdout, stderr, code });
    if (code !== 0) break;
    // What the runner exposes as steps.run.outputs.result.
    const output = await Bun.file(outputFile).text();
    const result = /result<<EOF\n([\s\S]*?)\nEOF/.exec(output);
    if (result) context["steps.run.outputs.result"] = result[1];
  }
  modelCount = /^count=(.*)$/m.exec(readFileSync(outputFile, "utf-8"))?.[1] ?? "";
  npxArgs = readFileSync(argsFile, "utf-8").split("\0").slice(2, -1);
  return results;
}

// `find --json` output: descriptions routinely contain apostrophes.
const models = JSON.stringify([
  { id: "acme/old", status: "deprecated", description: "Acme's previous model" },
  { id: "acme/new", description: "Acme's current model" },
]);

describe("action.yml", () => {
  it("fails on a deprecated model even when the JSON holds an apostrophe", async () => {
    const steps = await runAction(models, { "fail-on-deprecated": "true" });
    const check = steps.find((s) => s.name === "Check deprecated");
    expect(check?.code).toBe(1);
    expect(check?.stderr).toContain("Deprecated models found: acme/old");
  });

  it("passes when no model is deprecated", async () => {
    const current = JSON.stringify([
      { id: "acme/new", capabilities: {}, description: "Acme's current model" },
    ]);
    const steps = await runAction(current, { "fail-on-deprecated": "true" });
    expect(steps.map((s) => [s.name, s.code])).toEqual([
      ["Run llm-models", 0],
      ["Check deprecated", 0],
    ]);
  });

  it("counts the models of every command, those that wrap them in an object included", async () => {
    const list = JSON.parse(models);
    for (const output of [list, { models: list, dimensions: {} }, { preset: {}, models: list }]) {
      await runAction(JSON.stringify(output), {});
      expect(modelCount).toBe("2");
    }
    await runAction(JSON.stringify({ preset: {}, models: [] }), {});
    expect(modelCount).toBe("0");
  });

  it("enforces the budget on cost output", async () => {
    const costs = JSON.stringify([
      { model: "acme/new", total_cost_usd: 12.5 },
      { model: "acme/cheap", total_cost_usd: 0.5 },
    ]);
    const over = await runAction(costs, { "max-budget": "10" });
    const budget = over.find((s) => s.name === "Check budget");
    expect(budget?.code).toBe(1);
    expect(budget?.stderr).toContain("Budget exceeded: acme/new");

    const within = await runAction(costs, { "max-budget": "20" });
    expect(within.find((s) => s.name === "Check budget")?.code).toBe(0);
  });

  it("passes arguments to the CLI as text, never as shell code", async () => {
    const marker = join(SANDBOX, "injected");
    const cases: [string, string[]][] = [
      ["-s O'Brien", ["-s", "O'Brien"]],
      ['-s "claude opus" -n 5', ["-s", "claude opus", "-n", "5"]],
      ["--search='claude opus'", ["--search=claude opus"]],
      ['--search=""', ["--search="]],
      [`; touch ${marker}`, [";", "touch", marker]],
      [`$(touch ${marker}) *`, ["$(touch", `${marker})`, "*"]],
      [`"; touch ${marker}; "`, [`; touch ${marker}; `]],
      ["-p openai\n-n 5", ["-p", "openai", "-n", "5"]],
      ["", []],
    ];
    for (const [args, expected] of cases) {
      const [step] = await runAction(models, { args });
      expect([args, step.code, step.stderr]).toEqual([args, 0, ""]);
      expect(npxArgs).toEqual(["find", ...expected, "--json"]);
      expect(await Bun.file(marker).exists()).toBe(false);
    }

    await runAction(models, { command: `find; touch ${marker};` });
    expect(npxArgs).toEqual(["find;", "touch", `${marker};`, "--json"]);
    expect(await Bun.file(marker).exists()).toBe(false);
  });

  it("interpolates no expression in a script, here or in the workflows", async () => {
    for (const step of action.runs.steps) expect(step.run ?? "").not.toContain("${{");
    const dir = join(ROOT, "../../.github/workflows");
    let scripts = 0;
    for await (const file of new Bun.Glob("*.yml").scan(dir)) {
      const workflow = Bun.YAML.parse(await Bun.file(join(dir, file)).text()) as {
        jobs: Record<string, { steps?: Step[] }>;
      };
      for (const job of Object.values(workflow.jobs))
        for (const step of job.steps ?? []) {
          if (step.run) scripts++;
          expect([file, step.name, step.run?.includes("${{") ?? false]).toEqual([
            file,
            step.name,
            false,
          ]);
        }
    }
    expect(scripts).toBeGreaterThan(0);
  });

  it("fails when the CLI does, with its message in the log", async () => {
    const dir = mkdtempSync(join(SANDBOX, "failing-"));
    writeFileSync(join(dir, "npx"), "#!/bin/sh\necho 'no price' >&2\nexit 3\n");
    chmodSync(join(dir, "npx"), 0o755);
    const run = action.runs.steps.find((s) => s.name === "Run llm-models")?.run ?? "";
    const proc = Bun.spawnSync(["bash", "-e", "-c", run], {
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        GITHUB_OUTPUT: join(dir, "output"),
        RUNNER_TEMP: dir,
        LLM_MODELS_COMMAND: "cost",
        LLM_MODELS_ARGS: "",
      },
    });
    expect(proc.exitCode).toBe(3);
    expect(proc.stderr.toString()).toContain("no price");
  });

  describe("fail-on-deprecated", () => {
    const check = async (data: unknown, stderr?: string) =>
      (await runAction(JSON.stringify(data), { "fail-on-deprecated": "true" }, stderr)).find(
        (s) => s.name === "Check deprecated",
      );

    it("reads the status of cost and compare output", async () => {
      const cost = await check([{ model: "acme/old", total_cost_usd: 1, status: "deprecated" }]);
      expect([cost?.code, cost?.stderr]).toEqual([1, "Deprecated models found: acme/old\n"]);
      const compared = await check({
        models: [
          { id: "acme/new", capabilities: {} },
          { id: "acme/old", capabilities: {}, status: "deprecated" },
        ],
        dimensions: {},
      });
      expect([compared?.code, compared?.stderr]).toEqual([
        1,
        "Deprecated models found: acme/old\n",
      ]);
      expect((await check([{ model: "acme/new", total_cost_usd: 1, status: null }]))?.code).toBe(0);
    });

    it("fails rather than pass on output that carries no status", async () => {
      for (const data of [[{ model: "acme/old", total_cost_usd: 1 }], { total_models: 3 }, ["a"]]) {
        const step = await check(data);
        expect(step?.code).toBe(1);
        expect(step?.stderr).toContain("does not carry the status");
      }
    });

    it("fails when a source was unavailable", async () => {
      const current = [{ id: "acme/new", capabilities: {} }];
      const partial = await check(
        current,
        "Warning: models.dev API unavailable (503), showing OpenRouter data only\n",
      );
      expect(partial?.code).toBe(1);
      expect(partial?.stderr).toContain("a source is unavailable");
      const cached = await check(
        current,
        "Warning: models.dev API unavailable (503), using expired cache\n",
      );
      expect(cached?.code).toBe(0);
    });
  });

  it("fails the budget check on output that holds no cost", async () => {
    for (const data of ["[]", models, '[{"model":"acme/new","total_cost_usd":null}]']) {
      const steps = await runAction(data, { "max-budget": "10" });
      const budget = steps.find((s) => s.name === "Check budget");
      expect(budget?.code).toBe(1);
      expect(budget?.stderr).toContain("holds no total cost");
    }
  });
});
