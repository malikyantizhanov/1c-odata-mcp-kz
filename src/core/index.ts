/**
 * Общее ядро MCP ↔ REST `/v1` (план §9, этап 2): реестр ресурсов, грамматика запросов, маппинг полей, организация
 * запроса, list/get/запись, операции записи (предпросмотр → confirm, этап 4), самоописание и problem+json.
 * REST-маршрутизатор и MCP-шлюз `onec.request` (DECISIONS #2) — тонкие входы над этими функциями.
 */
export * from "./registry/index.js";
export * from "./query.js";
export * from "./mapping.js";
export * from "./organization.js";
export * from "./engine.js";
export * from "./describe.js";
export * from "./problem-details.js";
export * from "./reports.js";
export * from "./settlements.js";
export * from "./operations.js";
export * from "./operation-store.js";
