import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { operationStatusSchema } from "../src/schemas/output.js";
import { createServer } from "../src/mcp/server.js";
import { RESOURCES } from "../src/core/registry/index.js";

/**
 * Тексты, которые при релизе расходились с кодом: число инструментов в README / package.json /
 * manifest.json, состав и схемы инструментов в манифесте, версия в трёх местах, раздел CHANGELOG.
 * Если тест упал — `npm run manifest` и поправить числа в текстах.
 */
const read = (path: string) => readFileSync(path, "utf8");
const pkg = JSON.parse(read("package.json")) as { version: string; description: string };
const manifest = JSON.parse(read("manifest.json")) as {
  version: string;
  long_description: string;
  tools: Array<{
    name: string;
    inputSchema: { properties?: Record<string, unknown> };
    outputSchema?: { properties?: Record<string, { enum?: string[] }> };
  }>;
};
const readme = read("README.md");
const changelog = read("CHANGELOG.md");

type Registered = Record<string, { inputSchema?: { shape?: Record<string, unknown> } }>;
const registered = (
  createServer({ db: () => undefined } as never) as unknown as { _registeredTools: Registered }
)._registeredTools;
const names = Object.keys(registered).sort();
const reads = names.filter((n) => n.startsWith("read.")).length;
const writes = names.filter((n) => n.startsWith("write.")).length;
const metas = names.filter((n) => n.startsWith("meta.")).length;
const gateways = names.filter((n) => n.startsWith("onec.")).length;

describe("документация совпадает с кодом", () => {
  it("каждый инструмент — read.*, write.*, служебный meta.* или шлюз REST onec.*", () => {
    expect(reads + writes + metas + gateways).toBe(names.length);
    expect(names.filter((n) => n.startsWith("meta."))).toEqual(["meta.call_tool", "meta.list_tools"]);
    expect(names.filter((n) => n.startsWith("onec."))).toEqual([
      "onec.prepare",
      "onec.request",
      "onec.schema",
    ]);
  });

  it("предел limit отчёта в реестре — тот же, что в схеме его инструмента", () => {
    const limits = RESOURCES.filter((r) => r.tools?.length).flatMap((r) => {
      const spec = r.filters.find((f) => f.name === "limit" && f.arg);
      return spec ? [[r.name, spec.max, manifest.tools.find((t) => t.name === r.tools![0])] as const] : [];
    });
    expect(limits.length).toBeGreaterThan(5);
    for (const [name, max, tool] of limits)
      expect([name, max]).toEqual([
        name,
        (tool!.inputSchema.properties!["limit"] as { maximum?: number }).maximum,
      ]);
  });

  it("manifest.json: тот же состав инструментов, что регистрирует сервер", () => {
    expect(manifest.tools.map((t) => t.name).sort()).toEqual(names);
  });

  it("manifest.json: operationId в схемах там же, где в коде (иначе манифест не пересобран)", () => {
    const withOperationId = (n: string) => "operationId" in (registered[n]!.inputSchema?.shape ?? {});
    const inManifest = (n: string) =>
      "operationId" in (manifest.tools.find((t) => t.name === n)!.inputSchema.properties ?? {});
    expect(names.filter(inManifest)).toEqual(names.filter(withOperationId));
    for (const name of ["write.sales.quick_invoice", "write.sales.quick_sale"]) {
      const schema = manifest.tools.find((t) => t.name === name)?.inputSchema;
      expect(schema?.properties?.batchKey).toMatchObject({ type: "string" });
      expect(registered[name]?.inputSchema?.shape).toHaveProperty("batchKey");
    }
  });

  it("manifest.json содержит актуальные статусы и схемы ответов всех write.* и диагностики журнала", async () => {
    const client = new Client({ name: "contract", version: "1" });
    const server = createServer({ db: () => undefined } as never);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    await client.connect(a);
    try {
      const declared = new Map(manifest.tools.map((tool) => [tool.name, tool.outputSchema]));
      expect(declared.get("write.operation.status")?.properties?.status?.enum).toEqual(
        operationStatusSchema.shape.status.options,
      );
      for (const tool of (await client.listTools()).tools.filter(
        (t) => t.name.startsWith("write.") || t.name === "read.system.health_check",
      )) {
        expect(declared.get(tool.name), tool.name).toEqual(tool.outputSchema);
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("версия одна в package.json и manifest.json, в CHANGELOG есть её раздел", () => {
    expect(manifest.version).toBe(pkg.version);
    expect(changelog).toContain(`## [${pkg.version}]`);
    expect(changelog).toContain(`[${pkg.version}]: `);
  });

  it("число инструментов в README, package.json и manifest.json", () => {
    // «71 инструмент», «72 инструмента», «69 инструментов»; после «у всех» — родительный падеж.
    const n = names.length;
    const one = n % 10 === 1 && n % 100 !== 11;
    const few = [2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100);
    const word = one ? "инструмент" : few ? "инструмента" : "инструментов";
    const genitive = one ? "инструмента" : "инструментов";
    expect(readme).toContain(
      `${n} ${word} (${reads} чтение/аналитика + ${writes} записей + ${metas} служебных \`meta.*\` + ${gateways} шлюза REST \`onec.*\`)`,
    );
    expect(readme).toContain(`У всех ${n} ${genitive}`);
    expect(pkg.description).toContain(`${n} tools`);
    expect(manifest.long_description).toContain(`${n} ${word}`);
  });

  it("каждый инструмент упомянут в README полным именем", () => {
    expect(names.filter((n) => !readme.includes(`\`${n}\``))).toEqual([]);
  });
});
