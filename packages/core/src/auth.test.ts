import test from "node:test";
import assert from "node:assert/strict";
import { deriveStepFunRealtimeWsUrl, resolveStepFunAuth } from "./auth.js";

test("resolveStepFunAuth reuses Step Code logged-in step/step-api provider auth", async () => {
  const auth = await resolveStepFunAuth({
    env: {},
    modelRegistry: {
      async getProviderAuth(provider) {
        if (provider === "step") {
          return {
            auth: {
              headers: { Authorization: "Bearer step-plan-oauth-token" },
              baseUrl: "https://api.stepfun.ai/v1",
            },
          };
        }
        return undefined;
      },
    },
  });

  assert.ok(auth);
  assert.equal(auth.providerId, "step");
  assert.equal(auth.apiKey, "step-plan-oauth-token");
  assert.equal(auth.baseUrl, "https://api.stepfun.ai/v1");
  assert.equal(auth.source, "stepcode-registry");
});

test("resolveStepFunAuth prefers step-api over step OAuth when both exist", async () => {
  const auth = await resolveStepFunAuth({
    env: {},
    modelRegistry: {
      async getProviderAuth(provider) {
        if (provider === "step-api") return { auth: { apiKey: "sk-step-api-key" } };
        if (provider === "step") return { auth: { apiKey: "sk-step-oauth" } };
        return undefined;
      },
    },
  });

  assert.equal(auth?.providerId, "step-api");
  assert.equal(auth?.apiKey, "sk-step-api-key");
});

test("deriveStepFunRealtimeWsUrl converts Step Code HTTP baseUrl to wss realtime endpoint", () => {
  assert.equal(
    deriveStepFunRealtimeWsUrl({ baseUrl: "https://api.stepfun.com/v1" }),
    "wss://api.stepfun.com/v1/realtime?model=stepaudio-3-realtime",
  );
  assert.equal(
    deriveStepFunRealtimeWsUrl({ baseUrl: "https://api.stepfun.ai/v1/", model: "stepaudio-3-realtime" }),
    "wss://api.stepfun.ai/v1/realtime?model=stepaudio-3-realtime",
  );
  assert.equal(
    deriveStepFunRealtimeWsUrl({}),
    "wss://api.stepfun.com/v1/realtime?model=stepaudio-3-realtime",
  );
});
