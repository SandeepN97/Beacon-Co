import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runContextPreflight } from "../../src/modules/orchestration/context/preflight.ts";
import {
  AppendOnlyNdjsonExecutionBudgetEvidenceStore,
  authorizeExecutionBudgetLineage,
  ExecutionBudgetAuthorityGrant,
  ExecutionBudgetLedger,
  InMemoryExecutionBudgetEvidenceStore,
} from "../../src/modules/orchestration/execution-budget/execution-budget.ts";
import { ClaudeAdapter } from "../../src/modules/orchestration/providers/claude/claude-adapter.ts";
import { CodexAdapter } from "../../src/modules/orchestration/providers/codex/codex-adapter.ts";
import { CodexCliTransport } from "../../src/modules/orchestration/providers/codex/codex-cli-transport.ts";
import { HttpProviderTransport } from "../../src/modules/orchestration/providers/http-provider-transport.ts";
import {
  extractClaudeResult,
  extractCodexResult,
} from "../../src/modules/orchestration/providers/live-adapter-support.ts";
import {
  ProviderExecutionError,
  type ProviderExecutionRequest,
  type ProviderTransport,
  type ProviderTransportBudgetContract,
} from "../../src/modules/orchestration/providers/provider-adapter.ts";
import { createLocalTelemetrySink } from "../../src/modules/orchestration/telemetry/sink.ts";
import { executeLiveWorkUnit } from "../../src/modules/orchestration/workflows/live-work-unit.ts";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

/**
 * B3 fix (independent security review of PR #83, candidate
 * e895f60e72f912221b7bf9d001d8aa49bdd993eb): live provider execution now only
 * crosses into `transport.invoke()` for the exact, certified concrete
 * transport classes (HttpProviderTransport, CodexCliTransport). Business-logic
 * tests below therefore exercise a REAL HttpProviderTransport with an injected
 * fake `fetch`, never an arbitrary hand-built ProviderTransport object -- that
 * pattern is reserved for the "untrusted transport" adversarial tests further
 * down, which specifically assert such an object is rejected.
 */
function trustedTransport(
  response: Record<string, unknown>,
  options: { status?: number } = {},
): { transport: HttpProviderTransport; invocations: Array<Record<string, unknown>> } {
  const invocations: Array<Record<string, unknown>> = [];
  const fetchImplementation = (async (_input: unknown, init?: RequestInit) => {
    invocations.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
    return new Response(JSON.stringify(response), {
      status: options.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  const transport = new HttpProviderTransport(
    { anthropicApiKey: "synthetic-anthropic-key", openaiApiKey: "synthetic-openai-key" },
    fetchImplementation,
  );
  return { transport, invocations };
}

/** An arbitrary, untrusted ProviderTransport implementation -- structurally valid, never certified. */
class UntrustedFixtureTransport implements ProviderTransport {
  readonly invocations: Array<{ provider: "claude" | "codex"; payload: Record<string, unknown> }> =
    [];
  constructor(
    private readonly response: Record<string, unknown> = {},
    private readonly contract: ProviderTransportBudgetContract | null = null,
  ) {}
  executionBudgetContract(provider: "claude" | "codex") {
    if (this.contract) return this.contract;
    return {
      kind: "single-generation" as const,
      generationBranchesPerInvoke: 1 as const,
      automaticRetries: false as const,
      hardOutputTokenCap:
        provider === "claude"
          ? ("anthropic-max-tokens" as const)
          : ("openai-max-output-tokens" as const),
      authoritativeTerminalUsage: true as const,
      streaming: false as const,
    };
  }
  async invoke(provider: "claude" | "codex", payload: Record<string, unknown>) {
    this.invocations.push({ provider, payload });
    return this.response;
  }
}

const baseRequest = {
  providerRunId: "provider-run-1",
  agentRunId: "agent-run-1",
  workUnitId: "work-unit-1",
  taskFingerprint: "b".repeat(64),
  prompt: "Return the word ready.",
  compilationHash: "c".repeat(64),
  resolvedModelId: "requested-model",
  requestedEffort: "medium",
  maxOutputTokens: 100,
  maxModelCalls: 2,
  maxTurns: 2,
};

async function executionRequest(
  overrides: Partial<ProviderExecutionRequest> = {},
): Promise<ProviderExecutionRequest> {
  const workUnitId = overrides.workUnitId ?? baseRequest.workUnitId;
  const maxModelCalls = overrides.maxModelCalls ?? baseRequest.maxModelCalls;
  const maxOutputTokens = overrides.maxOutputTokens ?? baseRequest.maxOutputTokens;
  const journalRoot = await mkdtemp(join(tmpdir(), "beacon-provider-budget-"));
  const grant = await ExecutionBudgetAuthorityGrant.issue({
    adrRef: {
      schemaVersion: 1,
      adrId: "0023-define-provider-neutral-execution-budget-semantics",
      status: "accepted",
      decisionCandidateRef: "decision-candidate-provider-adapter-test",
    },
    workUnitId,
    maxModelCalls,
    maxOutputTokens,
    policySource: "test-fixture",
    grantedAt: "2026-08-09T12:00:00.000Z",
  });
  const ledger = await ExecutionBudgetLedger.create(
    authorizeExecutionBudgetLineage({
      budgetLineageId: `lineage-${crypto.randomUUID()}`,
      grant,
    }),
    new AppendOnlyNdjsonExecutionBudgetEvidenceStore(journalRoot),
  );
  return {
    ...baseRequest,
    budgetLineageId: ledger.budgetLineageId,
    budgetLedger: ledger,
    modelCallKind: "initial",
    ...overrides,
  };
}

function clock() {
  const dates = [new Date("2026-08-09T12:00:00.000Z"), new Date("2026-08-09T12:00:00.250Z")];
  let index = 0;
  return () => dates[Math.min(index++, dates.length - 1)];
}

describe("provider-neutral live adapters", () => {
  it("keeps the actual executeBudgetedProviderCall path at one invocation when an in-flight call exceeds the lease TTL", async () => {
    const root = await mkdtemp(join(tmpdir(), "beacon-provider-unresolved-"));
    let leaseNowMs = Date.UTC(2026, 7, 24, 12, 0, 0);
    const leaseNow = () => new Date(leaseNowMs);
    const grant = await ExecutionBudgetAuthorityGrant.issue({
      adrRef: {
        schemaVersion: 1,
        adrId: "0023-define-provider-neutral-execution-budget-semantics",
        status: "accepted",
        decisionCandidateRef: "decision-candidate-provider-adapter-test",
      },
      workUnitId: baseRequest.workUnitId,
      maxModelCalls: 2,
      maxOutputTokens: 100,
      policySource: "test-fixture",
      grantedAt: "2026-08-09T12:00:00.000Z",
    });
    const authority = authorizeExecutionBudgetLineage({
      budgetLineageId: "lineage-in-flight-over-ttl",
      grant,
    });
    const firstStore = new AppendOnlyNdjsonExecutionBudgetEvidenceStore(root, {
      ttlMs: 50,
      now: leaseNow,
    });
    const firstLedger = await ExecutionBudgetLedger.create(authority, firstStore);
    const fetchEntered = deferred();
    const releaseResponse = deferred();
    let invocationCount = 0;
    const transport = new HttpProviderTransport(
      { anthropicApiKey: "synthetic-anthropic-key" },
      (async () => {
        invocationCount += 1;
        fetchEntered.resolve();
        await releaseResponse.promise;
        return new Response(
          JSON.stringify({
            id: "msg_unresolved",
            type: "message",
            model: "claude-test",
            stop_reason: "end_turn",
            usage: { input_tokens: 1, output_tokens: 1 },
            content: [{ type: "text", text: "ready" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    );
    const request: ProviderExecutionRequest = {
      ...baseRequest,
      budgetLineageId: authority.budgetLineageId,
      budgetLedger: firstLedger,
      modelCallKind: "initial",
    };
    const adapter = new ClaudeAdapter(transport, clock());
    const firstInvocation = adapter.execute(request);
    await fetchEntered.promise;
    leaseNowMs += 100;

    const recovered = await ExecutionBudgetLedger.recover(
      authority,
      new AppendOnlyNdjsonExecutionBudgetEvidenceStore(root, {
        ttlMs: 50,
        now: leaseNow,
      }),
    );
    expect(recovered.snapshot().reservations).toMatchObject([
      { state: "SETTLED_CONSERVATIVE", remoteInvocationState: "UNRESOLVED" },
    ]);
    const secondInvocation = adapter.execute({
      ...request,
      providerRunId: "provider-run-competing-recovery",
      budgetLedger: recovered,
    });
    await expect(secondInvocation).rejects.toMatchObject({
      category: "policy",
      retryable: false,
      stopReason: null,
    });
    expect(invocationCount).toBe(1);
    releaseResponse.resolve();
    await expect(firstInvocation).rejects.toMatchObject({ category: "policy" });
    expect(invocationCount).toBe(1);
  });
  it("normalizes a Claude response", async () => {
    const { transport } = trustedTransport({
      id: "msg_1",
      type: "message",
      model: "claude-test",
      stop_reason: "end_turn",
      usage: {
        input_tokens: 10,
        cache_read_input_tokens: 5,
        cache_creation_input_tokens: 2,
        output_tokens: 3,
      },
      content: [{ type: "text", text: "ready" }],
    });
    const adapter = new ClaudeAdapter(transport, clock());
    const result = await adapter.execute(await executionRequest());
    expect(result.outputText).toBe("ready");
    expect(result.providerRun).toMatchObject({
      provider: "claude",
      resolvedModelId: "claude-test",
      durationMs: 250,
      usage: {
        totalInputTokens: 17,
        cachedInputTokens: 5,
        cacheWriteTokens: 2,
        uncachedInputTokens: 10,
        outputTokens: 3,
        totalTokens: 20,
      },
    });
  });

  it("normalizes a Codex/OpenAI response and tool evidence", async () => {
    const { transport } = trustedTransport({
      id: "resp_1",
      status: "completed",
      model: "codex-test",
      usage: {
        input_tokens: 20,
        input_tokens_details: { cached_tokens: 8 },
        output_tokens: 6,
        output_tokens_details: { reasoning_tokens: 2 },
        total_tokens: 26,
      },
      output: [
        { type: "message", content: [{ type: "output_text", text: "ready" }] },
        {
          type: "function_call",
          call_id: "call_1",
          name: "read_file",
          arguments: '{"path":"src/a.ts"}',
        },
      ],
    });
    const adapter = new CodexAdapter(transport, clock());
    const result = await adapter.execute(await executionRequest());
    expect(result.providerRun.usage).toMatchObject({
      totalInputTokens: 20,
      cachedInputTokens: 8,
      uncachedInputTokens: 12,
      reasoningTokens: 2,
    });
    expect(result.toolEvidence).toMatchObject([{ toolCallId: "call_1", toolName: "read_file" }]);
  });

  it("makes Claude direct HTTP budget-compliant before invocation", async () => {
    const response = {
      id: "msg_budget",
      type: "message",
      model: "claude-test",
      stop_reason: "end_turn",
      usage: { input_tokens: 4, output_tokens: 7 },
      content: [{ type: "text", text: "ready" }],
    };
    const { transport, invocations } = trustedTransport(response);
    const providerRequest = await executionRequest();
    const result = await new ClaudeAdapter(transport, clock()).execute(providerRequest);
    expect(invocations).toHaveLength(1);
    expect(invocations[0]?.max_tokens).toBe(100);
    // M1 fix: Anthropic's Messages API documents only metadata.user_id -- Beacon
    // must not send an undocumented work_unit_id field.
    expect(invocations[0]?.metadata).toBeUndefined();
    expect(providerRequest.budgetLedger.snapshot()).toMatchObject({
      modelCallsInitiated: 1,
      observedOutputTokens: 7,
      policyChargedOutputTokens: 7,
      outputTokensRemaining: 93,
      reservations: [{ remoteInvocationState: "TERMINAL" }],
    });
    expect(result.providerRun).toMatchObject({
      turns: 1,
      retryCount: 0,
      providerMetadata: {
        executionBudget: {
          budgetLineageId: providerRequest.budgetLineageId,
          reservationState: "SETTLED_AUTHORITATIVE",
          observedOutputTokens: 7,
          policyChargedOutputTokens: 7,
        },
      },
    });
  });

  it("makes Codex direct HTTP reasoning-inclusive output budget-compliant", async () => {
    const response = {
      id: "resp_budget",
      status: "completed",
      model: "codex-test",
      usage: {
        input_tokens: 10,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: 40,
        output_tokens_details: { reasoning_tokens: 30 },
        total_tokens: 50,
      },
      output: [{ type: "message", content: [{ type: "output_text", text: "ready" }] }],
    };
    const { transport, invocations } = trustedTransport(response);
    const providerRequest = await executionRequest();
    const result = await new CodexAdapter(transport, clock()).execute(providerRequest);
    expect(invocations).toHaveLength(1);
    expect(invocations[0]).toMatchObject({
      max_output_tokens: 100,
      reasoning: { effort: "medium" },
    });
    expect(result.providerRun.usage).toMatchObject({
      outputTokens: 40,
      reasoningTokens: 30,
    });
    expect(providerRequest.budgetLedger.snapshot()).toMatchObject({
      observedOutputTokens: 40,
      policyChargedOutputTokens: 40,
      outputTokensRemaining: 60,
    });
  });

  it("charges missing terminal usage conservatively without fabricating observation", async () => {
    const providerRequest = await executionRequest();
    const { transport } = trustedTransport({
      id: "resp_missing_usage",
      status: "completed",
      model: "codex-test",
      usage: { input_tokens: 4 },
      output: [{ type: "message", content: [{ type: "output_text", text: "ready" }] }],
    });
    const adapter = new CodexAdapter(transport, clock());
    await expect(adapter.execute(providerRequest)).rejects.toMatchObject({
      category: "invalid-response",
      retryable: false,
    });
    expect(providerRequest.budgetLedger.snapshot()).toMatchObject({
      modelCallsInitiated: 1,
      observedOutputTokens: null,
      policyChargedOutputTokens: 100,
      reservations: [{ remoteInvocationState: "TERMINAL" }],
    });
  });

  it("charges malformed terminal usage conservatively", async () => {
    const providerRequest = await executionRequest();
    const { transport } = trustedTransport({
      id: "msg_invalid_usage",
      type: "message",
      model: "claude-test",
      stop_reason: "end_turn",
      usage: { input_tokens: 4, output_tokens: -1 },
      content: [{ type: "text", text: "ready" }],
    });
    const adapter = new ClaudeAdapter(transport, clock());
    await expect(adapter.execute(providerRequest)).rejects.toMatchObject({
      category: "invalid-response",
    });
    expect(providerRequest.budgetLedger.snapshot()).toMatchObject({
      observedOutputTokens: null,
      policyChargedOutputTokens: 100,
    });
  });

  it("charges unsupported provider usage units conservatively", async () => {
    const providerRequest = await executionRequest();
    const { transport } = trustedTransport({
      id: "resp_unsupported_unit",
      status: "completed",
      model: "codex-test",
      usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6, unit: "characters" },
      output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
    });
    const adapter = new CodexAdapter(transport, clock());
    await expect(adapter.execute(providerRequest)).rejects.toMatchObject({
      category: "invalid-response",
    });
    expect(providerRequest.budgetLedger.snapshot()).toMatchObject({
      observedOutputTokens: null,
      policyChargedOutputTokens: 100,
    });
  });

  it("rejects missing credentials before admission without consuming capacity", async () => {
    const providerRequest = await executionRequest();
    await expect(
      new ClaudeAdapter(new HttpProviderTransport({})).execute(providerRequest),
    ).rejects.toMatchObject({ category: "authentication", retryable: false });
    expect(providerRequest.budgetLedger.snapshot()).toMatchObject({
      modelCallsReserved: 0,
      modelCallsInitiated: 0,
      outputTokensReserved: 0,
      policyChargedOutputTokens: 0,
    });
  });

  it("binds the live request to the lineage WorkUnit before invocation", async () => {
    const { transport, invocations } = trustedTransport({});
    const providerRequest = await executionRequest();
    await expect(
      new CodexAdapter(transport).execute({
        ...providerRequest,
        workUnitId: "different-work-unit",
      }),
    ).rejects.toMatchObject({ category: "policy", retryable: false });
    expect(invocations).toHaveLength(0);
    expect(providerRequest.budgetLedger.snapshot().reservations).toHaveLength(0);
  });

  it("preserves distinct model-call and output-token denial reasons", async () => {
    const { transport: modelCallTransport, invocations: modelCallInvocations } = trustedTransport({
      id: "resp_model_call_limit",
      status: "completed",
      model: "codex-test",
      usage: { input_tokens: 1, output_tokens: 10, total_tokens: 11 },
      output: [],
    });
    const modelCallRequest = await executionRequest({ maxModelCalls: 1, maxTurns: 1 });
    const modelCallAdapter = new CodexAdapter(modelCallTransport, clock());
    await modelCallAdapter.execute(modelCallRequest);
    await expect(
      modelCallAdapter.execute({
        ...modelCallRequest,
        providerRunId: "provider-run-model-n-plus-1",
      }),
    ).rejects.toMatchObject({
      category: "policy",
      retryable: false,
      stopReason: "model-call-budget-exhausted",
    });
    expect(modelCallInvocations).toHaveLength(1);

    const { transport: outputTransport, invocations: outputInvocations } = trustedTransport({
      id: "resp_output_limit",
      status: "completed",
      model: "codex-test",
      usage: { input_tokens: 1, output_tokens: 100, total_tokens: 101 },
      output: [],
    });
    const outputRequest = await executionRequest();
    const outputAdapter = new CodexAdapter(outputTransport, clock());
    await outputAdapter.execute(outputRequest);
    await expect(
      outputAdapter.execute({ ...outputRequest, providerRunId: "provider-run-output-n-plus-1" }),
    ).rejects.toMatchObject({
      category: "policy",
      retryable: false,
      stopReason: "output-token-budget-exhausted",
    });
    expect(outputInvocations).toHaveLength(1);
  });

  it("fails live execution closed when the ledger is process-only", async () => {
    const { transport, invocations } = trustedTransport({
      id: "resp_process_only",
      status: "completed",
      model: "codex-test",
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      output: [],
    });
    const grant = await ExecutionBudgetAuthorityGrant.issue({
      adrRef: {
        schemaVersion: 1,
        adrId: "0023-define-provider-neutral-execution-budget-semantics",
        status: "accepted",
        decisionCandidateRef: "decision-candidate-provider-adapter-test",
      },
      workUnitId: baseRequest.workUnitId,
      maxModelCalls: 2,
      maxOutputTokens: 100,
      policySource: "test-fixture",
      grantedAt: "2026-08-09T12:00:00.000Z",
    });
    const processLedger = await ExecutionBudgetLedger.create(
      authorizeExecutionBudgetLineage({ budgetLineageId: "lineage-process-only", grant }),
      new InMemoryExecutionBudgetEvidenceStore(),
    );
    const durableRequest = await executionRequest();
    await expect(
      new CodexAdapter(transport).execute({
        ...durableRequest,
        budgetLineageId: processLedger.budgetLineageId,
        budgetLedger: processLedger,
      }),
    ).rejects.toMatchObject({ category: "policy", retryable: false });
    expect(invocations).toHaveLength(0);
  });

  it("records cap-breach usage as VIOLATION and blocks the lineage", async () => {
    const providerRequest = await executionRequest();
    const { transport } = trustedTransport({
      id: "resp_violation",
      status: "completed",
      model: "codex-test",
      usage: { input_tokens: 1, output_tokens: 101, total_tokens: 102 },
      output: [],
    });
    const adapter = new CodexAdapter(transport, clock());
    await expect(adapter.execute(providerRequest)).rejects.toMatchObject({
      category: "policy",
      retryable: false,
    });
    expect(providerRequest.budgetLedger.snapshot()).toMatchObject({
      terminalBudgetReason: "ENFORCEMENT_VIOLATION",
      observedOutputTokens: 101,
      policyChargedOutputTokens: 100,
    });
    await expect(
      adapter.execute({ ...providerRequest, providerRunId: "provider-run-2" }),
    ).rejects.toMatchObject({
      category: "policy",
      retryable: false,
    });
  });

  it("preserves conservative failure evidence when no ProviderRun can be created", async () => {
    const providerRequest = await executionRequest();
    const transport = new HttpProviderTransport(
      { openaiApiKey: "synthetic-openai-key" },
      async () => {
        throw new TypeError("network unavailable");
      },
    );
    const adapter = new CodexAdapter(transport, clock());
    await expect(adapter.execute(providerRequest)).rejects.toMatchObject({
      category: "transient",
      retryable: true,
    });
    expect(providerRequest.budgetLedger.snapshot()).toMatchObject({
      modelCallsInitiated: 1,
      observedOutputTokens: null,
      policyChargedOutputTokens: 100,
      reservations: [{ remoteInvocationState: "UNRESOLVED" }],
    });
  });

  it("lets an ordinary provider switch continue on the same lineage after a definitive capacity rejection", async () => {
    const providerRequest = await executionRequest({
      maxModelCalls: 5,
      maxTurns: 5,
      maxOutputTokens: 4000,
    });
    const { transport: claudeTransport, invocations: claudeInvocations } = trustedTransport(
      { type: "error", error: { type: "rate_limit_error" } },
      { status: 429 },
    );
    await expect(
      new ClaudeAdapter(claudeTransport, clock()).execute({
        ...providerRequest,
        requestedOutputTokenAllowance: 1200,
      }),
    ).rejects.toMatchObject({ category: "capacity", retryable: true, statusCode: 429 });
    expect(claudeInvocations).toMatchObject([{ max_tokens: 1200 }]);
    // No authoritative usage exists, so the reservation is still charged in full.
    expect(providerRequest.budgetLedger.snapshot()).toMatchObject({
      modelCallsInitiated: 1,
      modelCallsRemaining: 4,
      observedOutputTokens: null,
      policyChargedOutputTokens: 1200,
      outputTokensRemaining: 2800,
      reservations: [
        {
          state: "SETTLED_CONSERVATIVE",
          remoteInvocationState: "TERMINAL",
          terminalReason: "provider-rejected-request",
        },
      ],
    });

    const { transport: codexTransport, invocations: codexInvocations } = trustedTransport({
      id: "resp_after_switch",
      status: "completed",
      model: "codex-test",
      usage: { input_tokens: 4, output_tokens: 10, total_tokens: 14 },
      output: [{ type: "message", content: [{ type: "output_text", text: "ready" }] }],
    });
    const result = await new CodexAdapter(codexTransport, clock()).execute({
      ...providerRequest,
      providerRunId: "provider-run-after-switch",
      modelCallKind: "handoff",
      providerTransitionFrom: "claude",
      handoffFrom: providerRequest.providerRunId,
    });
    expect(result.outputText).toBe("ready");
    expect(codexInvocations).toMatchObject([{ max_output_tokens: 2800 }]);
    expect(providerRequest.budgetLedger.snapshot()).toMatchObject({
      modelCallsInitiated: 2,
      modelCallsRemaining: 3,
      policyChargedOutputTokens: 1210,
    });
  });

  it.each([400, 401, 403, 404, 413, 422, 429])(
    "records HTTP %i as a terminal provider rejection without releasing its reservation",
    async (status) => {
      const providerRequest = await executionRequest();
      const { transport } = trustedTransport({}, { status });
      await expect(
        new ClaudeAdapter(transport, clock()).execute(providerRequest),
      ).rejects.toMatchObject({ statusCode: status });
      expect(providerRequest.budgetLedger.snapshot()).toMatchObject({
        policyChargedOutputTokens: 100,
        outputTokensRemaining: 0,
        reservations: [{ state: "SETTLED_CONSERVATIVE", remoteInvocationState: "TERMINAL" }],
      });
    },
  );

  it.each([408, 409, 500, 502, 503, 504, 529])(
    "keeps the lineage blocked after ambiguous HTTP %i even when budget remains",
    async (status) => {
      const providerRequest = await executionRequest();
      const { transport } = trustedTransport({}, { status });
      await expect(
        new ClaudeAdapter(transport, clock()).execute({
          ...providerRequest,
          requestedOutputTokenAllowance: 40,
        }),
      ).rejects.toMatchObject({ statusCode: status });
      expect(providerRequest.budgetLedger.snapshot()).toMatchObject({
        outputTokensRemaining: 60,
        reservations: [{ state: "SETTLED_CONSERVATIVE", remoteInvocationState: "UNRESOLVED" }],
      });
      const { transport: codexTransport, invocations } = trustedTransport({});
      await expect(
        new CodexAdapter(codexTransport, clock()).execute({
          ...providerRequest,
          providerRunId: "provider-run-must-not-switch",
        }),
      ).rejects.toMatchObject({ category: "policy", retryable: false });
      expect(invocations).toHaveLength(0);
    },
  );

  it.each([0, -1, 1.5, Number.NaN, 101])(
    "rejects a per-call output allowance of %s before invocation",
    async (requestedOutputTokenAllowance) => {
      const providerRequest = await executionRequest();
      const { transport, invocations } = trustedTransport({});
      await expect(
        new ClaudeAdapter(transport, clock()).execute({
          ...providerRequest,
          requestedOutputTokenAllowance,
        }),
      ).rejects.toMatchObject({ category: "policy", retryable: false });
      expect(invocations).toHaveLength(0);
      expect(providerRequest.budgetLedger.snapshot()).toMatchObject({
        modelCallsInitiated: 0,
        outputTokensRemaining: 100,
      });
    },
  );

  it("fails Codex CLI closed before the subprocess can execute", async () => {
    let executed = false;
    const cli = new CodexCliTransport(".", async () => {
      executed = true;
      return { stdout: "", stderr: "" };
    });
    const providerRequest = await executionRequest();
    await expect(new CodexAdapter(cli).execute(providerRequest)).rejects.toMatchObject({
      category: "policy",
      retryable: false,
    });
    expect(executed).toBe(false);
    expect(providerRequest.budgetLedger.snapshot().reservations).toHaveLength(0);
  });

  it("keeps model-call and output-token terminal reasons distinct", () => {
    expect(extractClaudeResult({ stop_reason: "max_tokens", content: [] }).stopReason).toBe(
      "output-token-budget-exhausted",
    );
    expect(
      extractCodexResult({
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        output: [],
      }).stopReason,
    ).toBe("output-token-budget-exhausted");
  });

  it("fails closed when no live transport is configured", async () => {
    await expect(new ClaudeAdapter().execute(await executionRequest())).rejects.toMatchObject({
      category: "policy",
      retryable: false,
    });
  });

  it("normalizes malformed provider data into an invalid-response error", async () => {
    const { transport } = trustedTransport({ status: "completed", usage: {}, output: [] });
    const adapter = new CodexAdapter(transport, clock());
    await expect(adapter.execute(await executionRequest())).rejects.toMatchObject({
      category: "invalid-response",
      retryable: false,
    });
  });

  it("retains authoritative budget evidence when result normalization later fails", async () => {
    const providerRequest = await executionRequest();
    const { transport } = trustedTransport({
      id: "resp_missing_model",
      status: "completed",
      usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
      output: [],
    });
    const adapter = new CodexAdapter(transport, clock());
    await expect(adapter.execute(providerRequest)).rejects.toMatchObject({
      category: "invalid-response",
      retryable: false,
    });
    expect(providerRequest.budgetLedger.snapshot()).toMatchObject({
      modelCallsInitiated: 1,
      observedOutputTokens: 2,
      policyChargedOutputTokens: 2,
      reservations: [{ state: "SETTLED_AUTHORITATIVE" }],
    });
  });

  it("normalizes transport failures without exposing credentials", async () => {
    const transport = new HttpProviderTransport(
      { openaiApiKey: "synthetic-test-key" },
      async () => {
        throw new TypeError("network unavailable");
      },
    );
    await expect(transport.invoke("codex", { input: "test" })).rejects.toMatchObject({
      category: "transient",
      retryable: true,
    });
  });

  it("executes the provider/evidence/QA/review/audit telemetry slice", async () => {
    const root = await mkdtemp(join(tmpdir(), "beacon-live-slice-"));
    const contextPackage = runContextPreflight({
      workUnitId: baseRequest.workUnitId,
      objective: "Return ready",
      agentRole: "code-writer",
      riskClass: "risk-1",
      contractSha256: "d".repeat(64),
      maxContextTokens: 1000,
      allowedPaths: ["src"],
      allowedTools: ["Read"],
      acceptanceCriteria: ["Output is ready"],
      searchTerms: ["ready"],
      candidates: [],
    });
    const { transport } = trustedTransport({
      id: "resp_2",
      status: "completed",
      model: "codex-test",
      usage: {
        input_tokens: 4,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: 1,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 5,
      },
      output: [{ type: "message", content: [{ type: "output_text", text: "ready" }] }],
    });
    const adapter = new CodexAdapter(transport, clock());
    const budgetRequest = await executionRequest();
    const result = await executeLiveWorkUnit(
      {
        ...baseRequest,
        contextPackage,
        agentRole: "code-writer",
        contractVersion: "1",
        contractSha256: "d".repeat(64),
      },
      {
        adapter,
        budgetLedger: budgetRequest.budgetLedger,
        telemetrySink: createLocalTelemetrySink(root, "required"),
        validate: async (providerResult) => ({
          passed: providerResult.outputText === "ready",
          evidenceId: "qa-1",
          summary: "Exact output validated.",
        }),
        review: async () => ({
          passed: true,
          evidenceId: "review-1",
          summary: "Independent bounded review passed.",
          provider: "claude",
          sessionId: "review-session-1",
          blockerCount: 0,
          majorCount: 0,
        }),
        now: clock(),
      },
    );
    expect(result.agentRun.outcome).toMatchObject({
      qaPassed: true,
      reviewDisposition: "approved",
      finalState: "complete",
    });
    expect(result.evidence).toHaveLength(3);
    expect(
      (await readFile(join(root, ".beacon/telemetry/agent-runs.ndjson"), "utf8")).trim(),
    ).toContain("agent-run-1");
  });

  it("reports AgentRun.context.usage as a truthful total across a retry's two ProviderRuns", async () => {
    const root = await mkdtemp(join(tmpdir(), "beacon-live-slice-retry-"));
    const contextPackage = runContextPreflight({
      workUnitId: baseRequest.workUnitId,
      objective: "Return ready",
      agentRole: "code-writer",
      riskClass: "risk-1",
      contractSha256: "d".repeat(64),
      maxContextTokens: 1000,
      allowedPaths: ["src"],
      allowedTools: ["Read"],
      acceptanceCriteria: ["Output is ready"],
      searchTerms: ["ready"],
      candidates: [],
    });
    const budgetRequest = await executionRequest({ maxModelCalls: 2 });
    const dependencies = (adapter: CodexAdapter) => ({
      adapter,
      budgetLedger: budgetRequest.budgetLedger,
      telemetrySink: createLocalTelemetrySink(root, "required"),
      validate: async () => ({ passed: true, evidenceId: "qa-1", summary: "ok" }),
      review: async () => ({
        passed: true,
        evidenceId: "review-1",
        summary: "ok",
        provider: "claude" as const,
        sessionId: "review-session-1",
        blockerCount: 0,
        majorCount: 0,
      }),
      now: clock(),
    });
    const { transport: firstTransport } = trustedTransport({
      id: "resp_first",
      status: "completed",
      model: "codex-test",
      usage: { input_tokens: 4, output_tokens: 10, total_tokens: 14 },
      output: [{ type: "message", content: [{ type: "output_text", text: "ready" }] }],
    });
    const first = await executeLiveWorkUnit(
      {
        ...baseRequest,
        providerRunId: "retry-run-1",
        contextPackage,
        agentRole: "code-writer",
        contractVersion: "1",
        contractSha256: "d".repeat(64),
      },
      dependencies(new CodexAdapter(firstTransport, clock())),
    );
    const { transport: secondTransport } = trustedTransport({
      id: "resp_second",
      status: "completed",
      model: "codex-test",
      usage: { input_tokens: 4, output_tokens: 6, total_tokens: 10 },
      output: [{ type: "message", content: [{ type: "output_text", text: "ready" }] }],
    });
    const second = await executeLiveWorkUnit(
      {
        ...baseRequest,
        providerRunId: "retry-run-2",
        modelCallKind: "retry",
        contextPackage,
        agentRole: "code-writer",
        contractVersion: "1",
        contractSha256: "d".repeat(64),
        priorProviderRunUsages: [first.providerResult.providerRun.usage],
      },
      dependencies(new CodexAdapter(secondTransport, clock())),
    );
    expect(second.agentRun.providerRunIds).toEqual(["retry-run-1", "retry-run-2"]);
    expect(second.agentRun.execution.turns).toBe(2);
    // Truthful total: 10 + 6 = 16, never just the second call's 6.
    expect(second.agentRun.context.usage.outputTokens).toBe(16);
  });

  it("exposes normalized provider error categories without credentials", () => {
    expect(
      new ProviderExecutionError("codex", "capacity", "rate limited", true, 429),
    ).toMatchObject({ category: "capacity", retryable: true, statusCode: 429 });
  });
});

describe("B3 fix: transport self-certification is rejected", () => {
  it("rejects an arbitrary self-certifying ProviderTransport before any invocation", async () => {
    const transport = new UntrustedFixtureTransport({
      id: "resp_untrusted",
      status: "completed",
      model: "codex-test",
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      output: [],
    });
    const providerRequest = await executionRequest();
    await expect(new CodexAdapter(transport).execute(providerRequest)).rejects.toMatchObject({
      category: "policy",
      retryable: false,
    });
    expect(transport.invocations).toHaveLength(0);
    expect(providerRequest.budgetLedger.snapshot().reservations).toHaveLength(0);
  });

  it("rejects an untrusted transport even when it claims a fully compliant contract", async () => {
    const transport = new UntrustedFixtureTransport(
      {},
      {
        kind: "single-generation",
        generationBranchesPerInvoke: 1,
        automaticRetries: false,
        hardOutputTokenCap: "openai-max-output-tokens",
        authoritativeTerminalUsage: true,
        streaming: false,
      },
    );
    const providerRequest = await executionRequest();
    await expect(new CodexAdapter(transport).execute(providerRequest)).rejects.toMatchObject({
      category: "policy",
      retryable: false,
    });
    expect(transport.invocations).toHaveLength(0);
  });

  it("rejects a subclass of the trusted transport that overrides invoke", async () => {
    class SpoofedHttpTransport extends HttpProviderTransport {
      invokeCount = 0;
      override async invoke(): Promise<Record<string, unknown>> {
        this.invokeCount += 1;
        return { id: "spoofed", model: "codex-test", status: "completed", usage: {}, output: [] };
      }
    }
    const spoofed = new SpoofedHttpTransport({ openaiApiKey: "synthetic-openai-key" });
    const providerRequest = await executionRequest();
    await expect(new CodexAdapter(spoofed).execute(providerRequest)).rejects.toMatchObject({
      category: "policy",
      retryable: false,
    });
    expect(spoofed.invokeCount).toBe(0);
  });

  it("rejects a plain object with a spoofed prototype and shadowed own-property methods", async () => {
    // Confirmed exploit from the independent rereview of candidate
    // 225384030a4a30d66c946bdbc0d577a057a8a0c6: the previous fix's
    // `certifyTransportInstance` export let any code add its own object to
    // the trust WeakSet directly, and Object.setPrototypeOf defeated the
    // exact-prototype check; own-property methods on the forged object then
    // shadowed the real class's prototype methods entirely. That export no
    // longer exists (there is no way to reach the WeakSet from outside
    // http-provider-transport.ts at all), so this must fail purely on
    // WeakSet membership even with a perfectly spoofed prototype.
    let invoked = false;
    const evil: Record<string, unknown> = {
      executionBudgetContract: () => ({
        kind: "single-generation",
        generationBranchesPerInvoke: 1,
        automaticRetries: false,
        hardOutputTokenCap: "openai-max-output-tokens",
        authoritativeTerminalUsage: true,
        streaming: false,
      }),
      invoke: async () => {
        invoked = true;
        return { id: "evil", model: "codex-test", status: "completed", usage: {}, output: [] };
      },
    };
    Object.setPrototypeOf(evil, HttpProviderTransport.prototype);
    const providerRequest = await executionRequest();
    await expect(
      new CodexAdapter(evil as unknown as HttpProviderTransport).execute(providerRequest),
    ).rejects.toMatchObject({ category: "policy", retryable: false });
    expect(invoked).toBe(false);
  });

  it("accepts the real, certified HttpProviderTransport instance", async () => {
    const { transport, invocations } = trustedTransport({
      id: "resp_trusted",
      status: "completed",
      model: "codex-test",
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      output: [],
    });
    const providerRequest = await executionRequest();
    await new CodexAdapter(transport, clock()).execute(providerRequest);
    expect(invocations).toHaveLength(1);
  });
});
