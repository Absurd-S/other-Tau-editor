import type { AiToolExecutionContext } from "@tau/ai/contracts";
import { assertContentWriteContext } from "../content-write-context";
import type { ContentEditPlan } from "./contentEditEngine";

interface PendingEdit {
  plan: ContentEditPlan;
  sessionId: string;
  signal: AbortSignal;
  input: string;
  release: () => void;
}

const pending = new Map<string, PendingEdit>();

export function rememberContentApproval(
  context: AiToolExecutionContext,
  input: Record<string, unknown>,
  plan: ContentEditPlan
) {
  const { executionId, session, signal } = context;
  if (pending.has(executionId))
    throw new Error("APPROVAL_CONFLICT: 正文预演身份重复，请重新申请修改");
  const release = () => {
    signal.removeEventListener("abort", release);
    pending.delete(executionId);
  };
  pending.set(executionId, {
    plan,
    signal,
    input: JSON.stringify(input),
    sessionId: session.sessionId,
    release,
  });
  signal.addEventListener("abort", release, { once: true });
}

export function getContentApprovalPlan(executionId: string, databaseName: string) {
  const entry = pending.get(executionId);
  if (!entry || entry.plan.snapshot.databaseName !== databaseName) return;
  try {
    assertContentWriteContext(entry.plan.snapshot.writeContext);
    return entry.plan;
  } catch {
    return undefined;
  }
}

export function takeContentApproval(
  context: AiToolExecutionContext,
  input: Record<string, unknown>
) {
  const entry = pending.get(context.executionId);
  if (!entry || entry.signal !== context.signal) return;
  entry.release();
  if (
    entry.sessionId !== context.session.sessionId ||
    entry.plan.snapshot.databaseName !== context.session.databaseName ||
    entry.input !== JSON.stringify(input)
  )
    return;
  return entry.plan;
}

export function clearContentApprovals(databaseName?: string) {
  for (const entry of pending.values()) {
    if (!databaseName || entry.plan.snapshot.databaseName === databaseName) entry.release();
  }
}
