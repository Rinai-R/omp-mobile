/**
 * A phone's message with photos, sent into an omp that runs in a terminal.
 *
 * Typing it in would share the terminal's composer with the owner: a pasted
 * photo lands in whatever they are writing, and goes out with their message.
 * So the omp-mobile plugin in that omp (`omp-extension.mjs`) sends it from
 * inside omp instead (`pi.sendUserMessage` with the images, OMP's own way an
 * extension prompts), which never touches the composer: the owner's draft
 * stays as it was, and the phone's text and photos are one message.
 *
 * Files beside the session file, as with tool approvals (`approval-bridge.mjs`):
 * - `.<session>.omp-mobile-inbox`: the plugin takes messages for this omp
 *   process and session (`{pid, sessionId}`); without it, no photos are offered.
 * - `.<session>.omp-mobile-prompt-<id>`: one message, written by the daemon.
 *   Whoever renames it first owns it: the plugin to send it, the daemon to
 *   withdraw it when nobody took it. So it is sent once, or not at all.
 * - `.<session>.omp-mobile-prompt-<id>.result`: what omp made of it.
 */
import { readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { writeJson } from "./approval-bridge.mjs";

const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

export const inboxPath = (sessionFile) => join(dirname(sessionFile), `.${basename(sessionFile)}.omp-mobile-inbox`);
const prefix = (sessionFile) => `.${basename(sessionFile)}.omp-mobile-prompt-`;
export const promptPath = (sessionFile, id) => join(dirname(sessionFile), `${prefix(sessionFile)}${id}`);
export const resultPath = (sessionFile, id) => `${promptPath(sessionFile, id)}.result`;

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/** Whether the plugin in omp process `pid` takes messages for session `sessionId`. */
export function inboxOpen(sessionFile, pid, sessionId) {
  const inbox = readJson(inboxPath(sessionFile));
  return inbox?.pid === pid && inbox.sessionId === sessionId;
}

/** Leave a message for that omp. */
export function writePrompt(sessionFile, prompt) {
  writeJson(promptPath(sessionFile, prompt.id), prompt);
}

/** Take back a message nobody took yet: true when it is withdrawn, false when the plugin has it. */
export function withdrawPrompt(sessionFile, id) {
  const path = promptPath(sessionFile, id);
  try {
    renameSync(path, `${path}.withdrawn`);
  } catch {
    return false;
  }
  rmSync(`${path}.withdrawn`, { force: true });
  return true;
}

/** What omp made of message `id`, taken once: `{ok, error?}`, or undefined while there is no word yet. */
export function takeResult(sessionFile, id) {
  const path = resultPath(sessionFile, id);
  const result = readJson(path);
  if (result?.id !== id) return undefined;
  rmSync(path, { force: true });
  return { ok: result.ok === true, error: typeof result.error === "string" ? result.error : undefined };
}

/**
 * The plugin's side: claim each message for this process and session waiting beside `sessionFile`. A message
 * for another omp is left alone; one that is not a message (no text, an image that is not one) is answered
 * with an error. Each claimed message is returned once, as OMP's content for `sendUserMessage`.
 * @returns {{id: string, content: ({type: "text", text: string} | {type: "image", data: string, mimeType: string})[]}[]}
 */
export function claimPrompts(sessionFile, pid, sessionId) {
  const dir = dirname(sessionFile);
  const start = prefix(sessionFile);
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const claimed = [];
  for (const name of names) {
    if (!name.startsWith(start)) continue;
    // A message names its own file: a result, or a file taken or withdrawn meanwhile, names none (`prompt.id` below).
    const id = name.slice(start.length);
    const path = join(dir, name);
    const prompt = readJson(path);
    if (prompt?.pid !== pid || prompt.sessionId !== sessionId || prompt.id !== id) continue;
    try {
      renameSync(path, `${path}.taken`);
    } catch {
      // Withdrawn, or another look took it.
      continue;
    }
    rmSync(`${path}.taken`, { force: true });
    const images = Array.isArray(prompt.images) ? prompt.images : [];
    const valid =
      typeof prompt.text === "string" &&
      images.every((image) => typeof image?.data === "string" && image.data !== "" && IMAGE_TYPES.has(image.mimeType));
    if (!valid) {
      answerPrompt(sessionFile, pid, sessionId, id, { ok: false, error: "not a message omp can send" });
      continue;
    }
    claimed.push({
      id,
      content: [
        ...(prompt.text.trim() === "" ? [] : [{ type: "text", text: prompt.text }]),
        ...images.map((image) => ({ type: "image", data: image.data, mimeType: image.mimeType })),
      ],
    });
  }
  return claimed;
}

/** The plugin's word on message `id`. */
export function answerPrompt(sessionFile, pid, sessionId, id, result) {
  writeJson(resultPath(sessionFile, id), { pid, sessionId, id, ...result });
}
