/**
 * Tool approvals of an omp running in a terminal, answered from the phone.
 *
 * The omp-mobile plugin in that omp (`omp-extension.mjs`) lists the tool
 * approvals waiting there in a file beside the session file, as OMP reports
 * them (`tool_approval_requested`, OMP 19.4.3 and later). The daemon's herdr
 * session shows each one an extension may answer as a native approval and
 * writes the phone's choice beside it; the plugin hands that choice to
 * `ctx.resolveToolApproval`. The terminal's own dialog stays up meanwhile:
 * OMP takes whichever answer comes first and closes the other.
 *
 * Both sides are this user's processes on this computer, as with a takeover
 * request (`takeover.mjs`). Each file names the omp process and session it is
 * for, so one left behind by an earlier omp is ignored.
 */
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** The approvals the omp holding `sessionFile` waits on. */
export function approvalsPath(sessionFile) {
  return join(dirname(sessionFile), `.${basename(sessionFile)}.omp-mobile-approvals`);
}

/** OMP's approval ids are UUIDs; only such an id names an answer file, so only such an approval is offered. */
export function isApprovalId(approvalId) {
  return typeof approvalId === "string" && /^[A-Za-z0-9-]{1,64}$/.test(approvalId);
}

/** The phone's choice for one approval; anything but an approval id names no file. */
export function answerPath(sessionFile, approvalId) {
  if (!isApprovalId(approvalId)) throw new Error("not an approval id");
  return join(dirname(sessionFile), `.${basename(sessionFile)}.omp-mobile-answer-${approvalId}`);
}

/** Written whole or not at all: a reader never sees half a file. */
export function writeJson(path, value) {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  renameSync(temporary, path);
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * The approvals omp process `pid` lists for session `sessionId`, oldest first; `[]` when there is no list, or
 * it is another process's or session's. An entry whose id names no answer file is dropped.
 * @returns {{approvalId: string, toolName: string, toolCallId: string, prompt: {full: string, compact?: string, session?: string, grants?: {scope: string, label: string, alwaysLabel: string}[]}, answerable: boolean, safetyChecks?: boolean, reason?: string}[]}
 */
export function readApprovals(sessionFile, pid, sessionId) {
  const list = readJson(approvalsPath(sessionFile));
  if (list?.pid !== pid || list.sessionId !== sessionId || !Array.isArray(list.approvals)) return [];
  return list.approvals.filter((approval) => isApprovalId(approval?.approvalId) && typeof approval.prompt?.full === "string");
}

/** The choice the phone made for `approvalId`, if one waits for omp process `pid` and session `sessionId`. */
export function readAnswer(sessionFile, approvalId, pid, sessionId) {
  const answer = readJson(answerPath(sessionFile, approvalId));
  if (answer?.pid !== pid || answer.sessionId !== sessionId || answer.approvalId !== approvalId) return undefined;
  return typeof answer.choice === "string" ? answer.choice : undefined;
}

export function removeAnswer(sessionFile, approvalId) {
  rmSync(answerPath(sessionFile, approvalId), { force: true });
}

/**
 * A prompt's answers as the labels OMP's own select offers them (OMP's `approvalChoiceLabels`): each grant for
 * this session, each grant across sessions, this call only, the session answer when offered, and Deny.
 */
export function approvalChoices(prompt) {
  const grants = Array.isArray(prompt.grants) ? prompt.grants : [];
  return [
    ...grants.map((grant) => grant.label),
    ...grants.map((grant) => grant.alwaysLabel),
    grants.length > 0 ? "Approve Once" : "Approve",
    ...(typeof prompt.session === "string" && prompt.session !== "" ? [prompt.session] : []),
    "Deny",
  ];
}

/** The answer a label from `approvalChoices` stands for (OMP's `approvalAnswerForChoice`); undefined for any other. */
export function answerForChoice(prompt, choice) {
  const grants = Array.isArray(prompt.grants) ? prompt.grants : [];
  if (choice === "Deny") return "deny";
  if (choice === (grants.length > 0 ? "Approve Once" : "Approve")) return "once";
  if (typeof prompt.session === "string" && prompt.session !== "" && choice === prompt.session) return "session";
  for (const grant of grants) {
    if (choice === grant.label) return { grant: grant.scope, always: false };
    if (choice === grant.alwaysLabel) return { grant: grant.scope, always: true };
  }
  return undefined;
}
