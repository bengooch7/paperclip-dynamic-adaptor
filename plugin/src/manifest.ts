import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";

export const PLUGIN_ID = "goochmakes.seat-ladder";

export const seatLadderManifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: "0.1.0",
  displayName: "Inference Seat Ladder",
  description: "Configure stored per-host local inference seat counts.",
  author: "GoochMakes",
  categories: ["ui"],
  capabilities: ["ui.page.register", "ui.sidebar.register", "api.routes.register"],
  entrypoints: {
    worker: "./dist/worker.js",
    ui: "./dist/ui",
  },
  instanceConfigSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      editorUserIds: {
        type: "array",
        items: {
          type: "string",
          minLength: 1,
        },
        title: "Editor User IDs",
        description: "Paperclip board user IDs allowed to modify seat counts.",
      },
    },
  },
  apiRoutes: [
    {
      routeKey: "seats.list",
      method: "GET",
      path: "/seats",
      auth: "board",
      capability: "api.routes.register",
      companyResolution: { from: "query", key: "companyId" },
    },
    {
      routeKey: "seats.patch",
      method: "PATCH",
      path: "/seats/:hostId",
      auth: "board",
      capability: "api.routes.register",
      companyResolution: { from: "query", key: "companyId" },
    },
    {
      routeKey: "seats.delete",
      method: "DELETE",
      path: "/seats/:hostId",
      auth: "board",
      capability: "api.routes.register",
      companyResolution: { from: "query", key: "companyId" },
    },
  ],
  ui: {
    slots: [
      {
        type: "page",
        id: "seat-ladder-page",
        displayName: "Inference Seats",
        exportName: "InferenceSeatsPage",
        routePath: "inference",
      },
      {
        type: "sidebar",
        id: "seat-ladder-sidebar",
        displayName: "Inference Seats",
        exportName: "InferenceSeatsSidebar",
      },
    ],
  },
};

export default seatLadderManifest;
