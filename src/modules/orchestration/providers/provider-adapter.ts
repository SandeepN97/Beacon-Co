import type { ProviderId } from "../domain/provider.ts";
import type { ProviderRun } from "../domain/provider-run.ts";
import type { ExecutionBudgetLedger, ModelCallKind } from "../execution-budget/execution-budget.ts";
import type { WorkRequest } from "../domain/work-request.ts";
import type { RetrievedContextPackage } from "../knowledge/context-packager.ts";

export interface ProviderPrompt {
  provider: ProviderId;
  requestId: string;
  content: string;
  simulated: true;
}

export interface SimulatedProviderResult {
  provider: ProviderId;
  status: "simulated-complete";
  prompt: ProviderPrompt;
  message: string;
  liveInvocation: false;
}

export interface SimulatedProviderAdapter {
  readonly provider: ProviderId;
  compile(request: WorkRequest, context: RetrievedContextPackage): ProviderPrompt;
  simulate(request: WorkRequest, context: RetrievedContextPackage): SimulatedProviderResult;
}

export interface ProviderAdapter extends SimulatedProviderAdapter {
  execute(request: ProviderExecutionRequest): Promise<ProviderExecutionResult>;
}

export interface ProviderExecutionRequest {
  providerRunId: string;
  agentRunId: string;
  workUnitId: string;
  taskFingerprint: string;
  prompt: string;
  compilationHash: string;
  resolvedModelId: string;
  requestedEffort: string | null;
  budgetLineageId: string;
  budgetLedger: ExecutionBudgetLedger;
  maxModelCalls: number;
  maxOutputTokens: number;
  /** Legacy provider-boundary alias. It must equal maxModelCalls exactly. */
  maxTurns: number;
  /**
   * Optional stricter output-token reservation for this one call (ADR-0023's
   * `requestedPerCallTokenCap`). It can only lower the allowance, never widen
   * lineage capacity. Omitted, the call reserves everything that remains, so a
   * call settled without authoritative usage leaves nothing for a retry,
   * fallback, or handoff. A caller that needs one must reserve less here.
   */
  requestedOutputTokenAllowance?: number;
  modelCallKind: ModelCallKind;
  providerTransitionFrom?: ProviderId | null;
  handoffFrom?: string | null;
}

export interface ProviderExecutionResult {
  providerRun: ProviderRun;
  outputText: string;
  toolEvidence: Array<{
    toolCallId: string;
    toolName: string;
    inputFingerprint: string;
  }>;
}

export type ProviderTransportBudgetContract =
  | {
      kind: "single-generation";
      generationBranchesPerInvoke: 1;
      automaticRetries: false;
      hardOutputTokenCap: "anthropic-max-tokens" | "openai-max-output-tokens";
      authoritativeTerminalUsage: true;
      streaming: false;
    }
  | {
      kind: "opaque";
      reason: string;
    };

export interface ProviderTransport {
  executionBudgetContract(provider: ProviderId): ProviderTransportBudgetContract;
  validateBeforeInvocation?(provider: ProviderId): void | Promise<void>;
  invoke(provider: ProviderId, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export class ProviderExecutionError extends Error {
  readonly provider: ProviderId;
  readonly category:
    "capacity" | "transient" | "authentication" | "policy" | "invalid-response" | "unknown";
  readonly retryable: boolean;
  readonly statusCode: number | null;
  readonly stopReason:
    "model-call-budget-exhausted" | "output-token-budget-exhausted" | "budget-exceeded" | null;

  constructor(
    provider: ProviderId,
    category:
      "capacity" | "transient" | "authentication" | "policy" | "invalid-response" | "unknown",
    message: string,
    retryable: boolean,
    statusCode: number | null = null,
    stopReason:
      | "model-call-budget-exhausted"
      | "output-token-budget-exhausted"
      | "budget-exceeded"
      | null = null,
  ) {
    super(message);
    this.name = "ProviderExecutionError";
    this.provider = provider;
    this.category = category;
    this.retryable = retryable;
    this.statusCode = statusCode;
    this.stopReason = stopReason;
  }
}
