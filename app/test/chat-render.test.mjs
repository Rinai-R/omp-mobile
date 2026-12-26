import assert from "node:assert/strict";
import { test } from "node:test";
import { galleryOf } from "../src/gallery.ts";
import { createChatLayout, prependHistory } from "../src/liveRows.ts";
import { createStreamingParser, parseBlocks, parseMarkdown } from "../src/markdown.ts";
import { applyEvent, applyEvents, localUserMessage, snapshotItems, withStreaming } from "../src/messages.ts";
import { layoutRows, rowAt } from "../src/rows.ts";

function update(delta, type = "text_delta", message = { role: "assistant" }) {
  return { type: "message_update", message, assistantMessageEvent: { type, delta } };
}

function history(turns) {
  const messages = [];
  for (let turn = 1; turn <= turns; turn += 1) {
    messages.push({ role: "user", content: `第 ${turn} 轮，检查标题和时间。`, timestamp: turn * 10 });
    messages.push({
      role: "assistant",
      content: `**第 ${turn} 轮检查**\n\n标题限制为两行。\n\n- 标题允许换行\n- 保持首行位置` +
        (turn % 3 === 0 ? "\n\n```tsx\n<Text>{session.title}</Text>\n```" : ""),
      timestamp: turn * 10 + 5,
    });
  }
  return snapshotItems(messages);
}

test("600 individual deltas reuse the 2,400 history rows and completed Markdown paragraphs", (t) => {
  const layout = createChatLayout();
  const parse = createStreamingParser();
  const archived = parseMarkdown("**Saved** reply");
  let items = withStreaming([...history(600), localUserMessage("stream", undefined)], { role: "assistant", content: "" });
  const queue = [];
  const initial = layout(items, true, queue);
  const old = initial.rows.slice(-2400);
  assert.equal(old.length, 2400);
  let blocks = [];
  let text = "";
  let reused = 0;
  for (let n = 1; n <= 600; n += 1) {
    const delta = n === 600 ? "\n\n**完成 600 / 600**" : n % 10 === 1 ? `\n\n**批次 ${Math.ceil(n / 10)}** ` : `样本 ${n} `;
    text += delta;
    items = applyEvents(items, [update(delta)]);
    const view = layout(items, true, queue);
    assert.equal(view.rows[0].item.text, text);
    assert.equal(view.gallery, initial.gallery);
    assert.equal(view.agentCalls, initial.agentCalls);
    assert.equal(view.queuedElsewhere, queue);
    assert.ok(old.every((row, i) => row === view.rows[i + view.rows.length - old.length]));
    const next = parse(view.rows[0].item.text);
    for (let i = 0; i < blocks.length - 1; i += 1) {
      assert.equal(next[i], blocks[i]);
      reused += 1;
    }
    blocks = next;
  }
  assert.deepEqual(blocks, parseBlocks(text));
  assert.equal(parseMarkdown("**Saved** reply"), archived);
  assert.ok(reused > 17000);
  t.diagnostic(`${600 * old.length} historical row references and ${reused} completed blocks reused across 600 renders`);
  const ended = applyEvents(items, [
    { type: "message_end", message: { role: "assistant", content: text } },
    { type: "agent_end" },
  ]);
  const final = layout(ended, false, queue);
  assert.equal(final.rows[0].kind, "tail");
  assert.equal(final.rows[0].text, text.trim(), "copy action trims outer whitespace");
  assert.equal(final.rows[1].item.text, text, "the reply retains the exact message");
  assert.deepEqual(final.rows, layoutRows(ended).reverse());
});

test("batched updates preserve cumulative corrections, interleaved calls and immutable inputs", () => {
  const start = applyEvent(history(2), { type: "message_start", message: { id: "a", role: "assistant", content: "ahead" } });
  start.forEach(Object.freeze);
  Object.freeze(start);
  const events = [
    update("a"),
    update("head"),
    update("!", "text_delta", { role: "assistant", id: "a", content: "ahead! corrected" }),
    update(" corrected"),
    { type: "tool_execution_start", toolCallId: "tool", toolName: "bash" },
    { type: "tool_execution_update", toolCallId: "tool", partialResult: "running" },
    update(".", "text_delta", { id: "a" }),
  ];
  const items = applyEvents(start, events);
  assert.equal(start.at(-1).text, "ahead");
  assert.equal(items.at(-2).text, "ahead! corrected.");
  assert.deepEqual(items.at(-2), events.reduce(applyEvent, start).at(-2));
  assert.equal(items.at(-1).partial, "running");
  const resumed = withStreaming(items, { role: "assistant", content: [{ type: "thinking", thinking: "first" }] });
  const next = applyEvents(resumed, [update(" next", "thinking_delta"), update("ok"), update("!"), { type: "turn_end" }]);
  assert.equal(next.at(-1).thinking, "first next");
  assert.equal(next.at(-1).text, "ok!");
  assert.equal(next.at(-1).open, false);
});

test("the live layout matches a full rebuild after prepending, late tool updates, queued prompts and snapshot corrections", () => {
  const layout = createChatLayout();
  const check = (items, streaming) => {
    const view = layout(items, streaming, []);
    const expected = layoutRows(items, streaming).reverse();
    assert.deepEqual(view.rows, expected);
    assert.deepEqual(view.gallery, galleryOf(expected).reverse());
    assert.equal(rowAt(view.rows, 15), rowAt(expected, 15));
    return view;
  };
  let items = applyEvent([], { type: "tool_execution_start", toolName: "task", toolCallId: "t" });
  check(items, true);
  const sent = localUserMessage("queued", undefined);
  items = withStreaming([...items, sent], { role: "assistant", content: "partial" });
  const marked = layout(items, true, ["queued", "from another phone"]);
  assert.equal(marked.rows.find((row) => row.kind === "user").item.queued, true);
  assert.deepEqual(marked.queuedElsewhere, ["from another phone"]);
  assert.equal(sent.queued, undefined);
  assert.equal(check(items, true).agentCalls.running, true);
  items = prependHistory(items, history(10));
  check(items, true);
  items = applyEvents(items, [
    { type: "tool_execution_end", toolCallId: "t", result: { content: [{ type: "image", data: "A".repeat(32) }] } },
    update(" after history"),
  ]);
  const changed = check(items, true);
  assert.equal(changed.agentCalls.running, false);
  assert.equal(changed.gallery.length, 1);
  assert.equal(changed.rows[0].item.text, "partial after history");
  check([{ ...items[0], text: "corrected" }, ...items.slice(1)], false);
  check([], false);
});

test("incremental Markdown matches a fresh parse at every character, including revisions and shrinking", () => {
  const parse = createStreamingParser();
  const cases = [
    "intro\r\n\r\n# title\r\n\r\n- one\n\n  continuation\n\n- two\n  - nested\n\nnext",
    "intro\n\n```ts\nlet a = 1;\n\nnot done\n```\n\n> a quote\nlazy text\n\n## end",
    "a\tb\n \n| a | b |\n|---|---|\n| c | d |\n\n---\n\nsetext\n===\n\n**bold**",
    "changed\n\n1. first\n\n2. next\n   ```\n\n   x\n   ```\n\nlast\n\n",
  ];
  for (const source of cases) {
    for (let i = 0; i <= source.length; i += 1) {
      const text = source.slice(0, i);
      assert.deepEqual(parse(text), parseBlocks(text), text);
    }
    assert.deepEqual(parse(source.slice(0, 5)), parseBlocks(source.slice(0, 5)));
  }
});
