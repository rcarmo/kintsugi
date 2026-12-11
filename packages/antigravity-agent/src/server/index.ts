import { createNativeAgentModule, nativeAgentParameters as agentParameters } from "@kintsugi/native-agent/server";
import { providerBrandIconHtml } from "@kintsugi/shared";
import { antigravityToolPresentations, rendering } from "./render.ts";
import { antigravityRoutes } from "./routes.ts";
import { createAntigravityAgents } from "./runtime.ts";
import { agentTypeId, label, requireSetup, settings } from "./setup.ts";

export const kintsugiServerModule = createNativeAgentModule({
  id: "antigravity-agent",
  agentTypeId,
  label,
  iconHtml: providerBrandIconHtml("antigravity", label),
  createAgents: createAntigravityAgents,
  rendering,
  routes: antigravityRoutes,
  requireSetup,
  settings,
  toolPresentations: antigravityToolPresentations,
  openApiPaths: {
    "/workspaces/{id}/antigravity-agents/{agentId}/messages": {
      post: {
        summary: "Send, steer, or queue a follow-up prompt or Antigravity slash command",
        parameters: agentParameters,
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["text"],
                properties: {
                  text: { type: "string" },
                  requestId: { type: "string" },
                  mode: { type: "string", enum: ["send", "steer", "followUp"] },
                },
              },
            },
          },
        },
        responses: { "202": { description: "Antigravity accepted the message" } },
      },
    },
    "/workspaces/{id}/antigravity-agents/{agentId}/queued-inputs/{submissionId}/steer": {
      post: {
        summary: "Promote a queued Antigravity follow-up to steering, or resume a stranded queue in order",
        parameters: [...agentParameters, { name: "submissionId", in: "path", required: true, schema: { type: "string" } }],
        responses: { "200": { description: "Queued input steer result" } },
      },
    },
    "/workspaces/{id}/antigravity-agents/{agentId}/queued-inputs/{submissionId}/cancel": {
      post: {
        summary: "Remove a queued Antigravity follow-up before it is sent",
        parameters: [...agentParameters, { name: "submissionId", in: "path", required: true, schema: { type: "string" } }],
        responses: { "200": { description: "Queued input cancel result" } },
      },
    },
    "/workspaces/{id}/antigravity-agents/{agentId}/abort": {
      post: {
        summary: "Interrupt Antigravity's active turn",
        parameters: agentParameters,
        responses: { "200": { description: "Interrupt requested" } },
      },
    },
    "/workspaces/{id}/antigravity-agents/{agentId}/model": {
      post: {
        summary: "Choose a model from Antigravity's catalog",
        parameters: agentParameters,
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { type: "object", required: ["model"], properties: { model: { type: "string" } } },
            },
          },
        },
        responses: { "200": { description: "Model selected" }, "422": { description: "Unsupported model or Agent is working" } },
      },
    },
    "/workspaces/{id}/antigravity-agents/{agentId}/thinking-level": {
      post: {
        summary: "Choose Antigravity's thinking level",
        parameters: agentParameters,
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { type: "object", required: ["thinkingLevel"], properties: { thinkingLevel: { type: "string" } } },
            },
          },
        },
        responses: { "200": { description: "Thinking level selected" }, "422": { description: "Unsupported thinking level or Agent is working" } },
      },
    },
  },
});
