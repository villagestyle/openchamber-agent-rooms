#!/usr/bin/env node
// Self-contained harness for the Agent Rooms OpenCode plugin (plugin/index.js).
//
//   node scripts/test-plugin.mjs
//
// It points OPENCHAMBER_AGENT_ROOMS_DIR at a fresh temp dir *before* importing
// the plugin, collects the tools through a fake plugin context, drives them as
// different sessions, and checks the results plus the on-disk store.
//
// No external dependencies. Exits 1 when any check fails; in that case the temp
// dir is kept for inspection, otherwise it is removed.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const SESSION = {
  lead: 'ses_aaaa1111',
  backend: 'ses_bbbb2222',
  qa: 'ses_cccc3333',
  stranger: 'ses_dddd4444',
};

const NON_LEAD = 'ses_eeee5555';

const ROOM_NAME = 'harness-room';

// ---------------------------------------------------------------------------
// Fresh store, then load the plugin (it reads the env var at import time).

const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-rooms-test-${randomUUID().slice(0, 8)}-`));
process.env.OPENCHAMBER_AGENT_ROOMS_DIR = tempDir;
// Existing compatibility cases exercise the explicit 0.3.x behavior. The
// 0.4.0 off-mode contract is tested in isolated child processes below.
process.env.OPENCHAMBER_AGENT_ROOMS_WAKE_AGENT_MODE = 'legacy';
// Keep the wake-now receipt poll short in the harness.
process.env.OPENCHAMBER_AGENT_ROOMS_RECEIPT_MS = '1500';

// Only sessions with a lead brief can join. The harness marks its four fake
// sessions as leads and leaves NON_LEAD unmarked.
const leadsDir = path.join(tempDir, 'leads');
await fs.mkdir(leadsDir, { recursive: true });
for (const [name, id] of Object.entries(SESSION)) {
  // OpenChamber writes <id>.md once a brief exists and may leave only an
  // <id>.entry.md (empty at first). Both mark the session as a lead.
  const fileName = name === 'qa' ? `${id}.entry.md` : `${id}.md`;
  await fs.writeFile(path.join(leadsDir, fileName), '# Lead brief\n', 'utf8');
}
// Extra leads for the wake-receipt recipient-cap check run at the end.
for (let index = 0; index < 12; index += 1) {
  await fs.writeFile(path.join(leadsDir, `ses_bulk${index}.md`), '# Lead brief\n', 'utf8');
}
process.env.OPENCHAMBER_AGENT_ROOMS_LEADS_DIR = leadsDir;

const roomsFile = path.join(tempDir, 'rooms.json');

const tools = [];
const ctx = {
  tool: {
    transform: async (fn) => fn({ add: (tool) => tools.push(tool) }),
  },
};
const pluginModule = await import('../plugin/index.js');
const plugin = pluginModule.default;
const { BARE_SESSION_ID_RE, inspectQuestionMarkGarbling } = pluginModule;
await plugin.setup(ctx);

const toolByName = new Map(tools.map((tool) => [tool.name, tool]));

console.log(`Agent Rooms plugin harness — store: ${tempDir}`);
console.log(`Registered tools: ${tools.map((tool) => tool.name).join(', ') || '(none)'}\n`);

// ---------------------------------------------------------------------------
// Helpers

async function readStore() {
  return JSON.parse(await fs.readFile(roomsFile, 'utf8'));
}

const wakeFile = path.join(tempDir, 'wake-state.json');

async function writeWakeState(state) {
  const { budget = {}, ...rest } = state ?? {};
  await fs.writeFile(wakeFile, JSON.stringify({
    v: 1,
    budget: { windowStart: Date.now(), agent: 0, human: 0, force: 0, ...budget },
    cursors: {},
    skipped: 0,
    pending: {},
    notices: {},
    ...rest,
  }, null, 2), 'utf8');
}

async function deleteWakeState() {
  await fs.rm(wakeFile, { force: true });
}

// Stands in for the service while room_post waits for a force receipt: watches
// the room file for the new wake:"now" message, then either clears its pending
// ref (a delivered prompt) or leaves an attempt behind (a failed one).
const BANNED_WORDS = [
  '房间头部',
  '可立即唤醒',
  '可立即发送',
  '宿主拒绝',
  '重试 5 次',
  '唤醒失败（已重试 5 次）',
];

function assertNoBanned(text, label = 'output') {
  for (const word of BANNED_WORDS) {
    assert.ok(!text.includes(word), `${label} must not contain banned wording ${JSON.stringify(word)}:\n${text}`);
  }
}

function mentionMatches(text) {
  return [...String(text).matchAll(/@([a-zA-Z0-9][a-zA-Z0-9_-]{0,31})/g)].map((match) => match[1]);
}

function assertNoMentions(text, label = 'output') {
  const mentions = mentionMatches(text);
  assert.deepEqual(mentions, [], `${label} must not contain parseable @handle mentions:\n${text}`);
}

function assertNoSensitive(text, label = 'quota output') {
  assert.ok(!/ses_[a-z0-9]/i.test(text), `${label} must not contain session ids:\n${text}`);
  assert.ok(!/sk_[a-z0-9]/i.test(text), `${label} must not contain tokens:\n${text}`);
}

function quotaSection(text) {
  const index = text.lastIndexOf('唤醒额度：');
  assert.ok(index >= 0, `expected a wake quota block in:\n${text}`);
  return text.slice(index).trim();
}

function receiptText(content, status) {
  const marker = `Wake receipt: ${status}.`;
  const index = content.indexOf(marker);
  assert.ok(index >= 0, `expected ${marker} in:\n${content}`);
  const rest = content.slice(index);
  const end = rest.search(/\r?\n/);
  return end >= 0 ? rest.slice(0, end) : rest;
}

function receiptJson(content) {
  const line = content.split('\n').find((entry) => entry.startsWith('Wake receipt: {'));
  assert.ok(line, `expected a wake receipt JSON line in:\n${content}`);
  return JSON.parse(line.slice('Wake receipt: '.length));
}

async function fakeWakeService(roomId, { budget = { agent: 0, human: 0, force: 0 }, attempts = 0, holdMs = 500, hostLimited = false } = {}) {
  // Snapshot existing messages before room_post runs. Matching only ids unseen
  // in this baseline avoids picking an earlier test's wake:"now" message that
  // happens to fall inside a timestamp fudge window on a fast run.
  let baselineIds = new Set();
  try {
    baselineIds = new Set((await readRoomFile(roomId)).messages.map((message) => message.id));
  } catch {
    // The room file may not exist yet.
  }
  let stopped = false;
  const done = (async () => {
    const deadline = Date.now() + 4_000;
    let target = null;
    while (!stopped && Date.now() < deadline) {
      try {
        const { messages } = await readRoomFile(roomId);
        target = messages.find((message) => (
          message.wake === 'now'
          && message.author.kind === 'agent'
          && !baselineIds.has(message.id)
        ));
      } catch {
        // The file may not exist yet.
      }
      if (target) break;
      await sleep(25);
    }
    if (!target) return;
    const now = Date.now();
    const hostPrompt = hostLimited
      ? {
        events: Array.from({ length: 60 }, (_, index) => ({
          at: now - (59 - index) * 500,
          kind: 'agent',
          outcome: 'accepted',
        })),
      }
      : undefined;
    await writeWakeState({
      budget,
      ...(hostPrompt ? { hostPrompt } : {}),
      pending: { [SESSION.backend]: [{ roomId, id: target.id, attempts, ...(hostLimited ? { reason: 'host-limit' } : {}) }] },
    });
    if (hostLimited || attempts > 0) return;
    await sleep(holdMs);
    await writeWakeState({
      budget: { ...budget, force: Number(budget.force) + 1 },
      pending: {},
    });
  })();
  return { stop: () => { stopped = true; }, done };
}

async function readRoomFile(roomId) {
  const file = path.join(tempDir, 'messages', `${roomId}.jsonl`);
  const raw = await fs.readFile(file, 'utf8');
  const lines = raw.split('\n').filter((line) => line.trim());
  const messages = lines.map((line) => JSON.parse(line));
  return { raw, lines, messages };
}

async function snapshotFiles(root) {
  const out = {};
  async function walk(dir, rel) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(full, relPath);
      } else if (entry.isFile()) {
        const stat = await fs.stat(full);
        const buf = await fs.readFile(full);
        out[relPath] = `${stat.size}:${stat.mtimeMs}:${buf.toString('base64')}`;
      }
    }
  }
  await walk(root, '');
  return out;
}

async function call(toolName, input, sessionId) {
  const tool = toolByName.get(toolName);
  assert.ok(tool, `${toolName} is not registered by the plugin`);
  const result = await tool.execute(input, { sessionID: sessionId });
  assert.equal(typeof result?.content, 'string', `${toolName} must return { content: string }`);
  return result.content;
}

const checks = [];
async function check(name, fn) {
  try {
    await fn();
    checks.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (error) {
    checks.push({ name, ok: false, error });
    console.log(`FAIL  ${name}`);
    const message = error instanceof Error ? error.message : String(error);
    for (const line of message.split('\n').slice(0, 12)) console.log(`      ${line}`);
  }
}

let roomId = '';
let postTs = 0;

// ---------------------------------------------------------------------------
// Room lifecycle

await check('room_create creates one room with one lead member and marks the creation message read', async () => {
  const content = await call('room_create', { name: ROOM_NAME, handle: 'lead' }, SESSION.lead);
  assert.ok(content.includes(`Created #${ROOM_NAME}`), content);
  assert.match(content, /@lead\b/, 'result should name the lead handle');

  const store = await readStore();
  assert.equal(store.rooms.length, 1, 'rooms.json should hold exactly one room');
  const room = store.rooms[0];
  roomId = room.id;
  assert.equal(room.name, ROOM_NAME);
  assert.equal(room.members.length, 1, 'the room should have exactly one member');
  assert.equal(room.members[0].sessionId, SESSION.lead);
  assert.equal(room.members[0].handle, 'lead');
  assert.equal(room.owner, 'lead');
  assert.equal(room.leadSessionId, SESSION.lead);

  const { messages } = await readRoomFile(room.id);
  assert.ok(messages.length >= 1, 'the creation message should exist');
  const created = messages[0];
  assert.equal(created.author.kind, 'system');
  assert.ok(
    room.members[0].lastReadAt >= created.ts,
    `lastReadAt ${room.members[0].lastReadAt} should be >= creation ts ${created.ts}`,
  );
});

await check('room_join from a non-member is refused; the lead adds with room_add', async () => {
  assert.ok(roomId, 'room_create did not produce a room');
  const content = await call('room_join', { room: roomId, handle: 'backend' }, SESSION.backend);
  assert.ok(content.startsWith('Agent Rooms: '), content);
  assert.ok(content.includes('only the room lead can add members'), `expected a lead-only refusal, got:\n${content}`);
  assert.ok(content.includes('@lead'), 'the refusal should name the lead');

  let store = await readStore();
  let room = store.rooms.find((entry) => entry.id === roomId);
  assert.equal(room.members.length, 1, 'a refused join must not add a member');

  const added = await call('room_add', {
    room: roomId,
    sessionId: SESSION.backend,
    handle: 'backend',
  }, SESSION.lead);
  assert.ok(added.includes('Added ses_bbbb2222 as @backend'), added);

  store = await readStore();
  room = store.rooms.find((entry) => entry.id === roomId);
  const member = room.members.find((entry) => entry.sessionId === SESSION.backend);
  assert.ok(member, 'backend member missing from rooms.json');
  assert.equal(member.handle, 'backend');
  assert.ok(member.lastReadAt > 0, 'room_add should mark the join message read');

  const { messages } = await readRoomFile(roomId);
  const joined = messages[messages.length - 1];
  assert.equal(joined.author.kind, 'system');
  assert.ok(joined.mentions.includes('backend'), 'the join message should wake the new member');
});

await check('room_join by an existing member shows the room without changing it', async () => {
  const before = (await readStore()).rooms.find((entry) => entry.id === roomId).members.length;
  const content = await call('room_join', { room: roomId }, SESSION.backend);
  assert.ok(content.startsWith('Already in'), `expected an Already-in header, got: ${content.split('\n')[0]}`);
  assert.ok(content.includes('Recent messages:'), 'join should include recent messages');
  assert.ok(content.includes('you are @backend'), 'join should name the caller handle');
  const after = (await readStore()).rooms.find((entry) => entry.id === roomId).members.length;
  assert.equal(after, before, 'an existing member rejoining must not change membership');
});

await check('room_post infers @backend mention and records agent authorship', async () => {
  assert.ok(roomId, 'room_create did not produce a room');
  // Keep the post's timestamp strictly after the join's lastReadAt.
  await sleep(5);
  const content = await call('room_post', { room: roomId, text: 'Please check @backend' }, SESSION.lead);
  assert.ok(content.includes('Posted to #'), content);
  assert.ok(content.includes('Mentioned: @backend'), content);

  const { messages } = await readRoomFile(roomId);
  const last = messages[messages.length - 1];
  assert.equal(last.text, 'Please check @backend');
  assert.deepEqual(last.mentions, ['backend'], 'mentions should be inferred from the text');
  assert.equal(last.author.kind, 'agent');
  assert.equal(last.author.sessionId, undefined, 'message authors must never persist a session id');
  assert.equal(last.author.handle, 'lead');
  postTs = last.ts;
});

await check('a member whose handle is @user wins over the display mention', async () => {
  const added = await call('room_add', {
    room: roomId,
    sessionId: SESSION.stranger,
    handle: 'user',
  }, SESSION.lead);
  assert.ok(added.includes('@user'), added);
  const content = await call('room_post', { room: roomId, text: 'Ask @user about it' }, SESSION.lead);
  assert.ok(content.includes('Mentioned: @user'), content);
  assert.ok(!content.includes('Addressed the user'), content);
  const { messages } = await readRoomFile(roomId);
  assert.deepEqual(messages[messages.length - 1].mentions, ['user']);
  const left = await call('room_leave', { room: roomId }, SESSION.stranger);
  assert.ok(left.includes('You left'), left);
});

await check('room_post addresses the human with @user and canonicalizes aliases', async () => {
  const first = await call('room_post', { room: roomId, text: 'Need @user to decide' }, SESSION.lead);
  assert.ok(first.includes('Addressed the user (@user)'), first);
  let { messages } = await readRoomFile(roomId);
  let last = messages[messages.length - 1];
  assert.deepEqual(last.mentions, ['user'], 'the human mention should be recorded as the room human handle');

  const alias = await call('room_post', { room: roomId, text: 'Ping @you and @human' }, SESSION.lead);
  assert.ok(alias.includes('Addressed the user'), alias);
  ({ messages } = await readRoomFile(roomId));
  last = messages[messages.length - 1];
  assert.deepEqual(last.mentions, ['user'], 'aliases should collapse to the room human handle');

  const explicit = await call('room_post', {
    room: roomId,
    text: 'For the user only',
    mentions: ['you'],
  }, SESSION.lead);
  assert.ok(explicit.includes('Addressed the user'), explicit);
  ({ messages } = await readRoomFile(roomId));
  last = messages[messages.length - 1];
  assert.deepEqual(last.mentions, ['user'], 'an explicit alias should also address the human');
});

await check('room_read with no since returns the unread post and marks it read', async () => {
  assert.ok(roomId, 'room_create did not produce a room');
  assert.ok(postTs, 'room_post did not produce a message');
  const content = await call('room_read', { room: roomId }, SESSION.backend);
  assert.ok(content.includes('Please check @backend'), `unread post missing from read output:\n${content}`);
  assert.ok(!content.includes('created the room'), 'read should not replay messages from before the join');

  const store = await readStore();
  const member = store.rooms
    .find((entry) => entry.id === roomId)
    ?.members.find((entry) => entry.sessionId === SESSION.backend);
  assert.ok(member, 'backend member missing from rooms.json');
  assert.ok(member.lastReadAt >= postTs, `lastReadAt ${member.lastReadAt} should be >= post ts ${postTs}`);
});

await check('a second room_read reports no unread messages', async () => {
  const content = await call('room_read', { room: roomId }, SESSION.backend);
  assert.ok(content.includes('No unread messages'), content);
});

await check('room_list shows zero unread and the latest message preview for backend', async () => {
  const content = await call('room_list', {}, SESSION.backend);
  assert.ok(content.includes('0 unread'), content);
  assert.ok(content.includes('latest: @lead: For the user only'), content);
});

await check('room_add adds qa with a system message that mentions qa', async () => {
  const content = await call('room_add', {
    room: roomId,
    sessionId: SESSION.qa,
    handle: 'qa',
  }, SESSION.lead);
  assert.ok(content.includes('Added ses_cccc3333 as @qa'), content);

  const store = await readStore();
  const room = store.rooms.find((entry) => entry.id === roomId);
  assert.ok(room, 'room missing from rooms.json');
  assert.equal(room.members.length, 3, 'room should now have three members');
  const qa = room.members.find((entry) => entry.sessionId === SESSION.qa);
  assert.ok(qa, 'qa member missing from rooms.json');
  assert.equal(qa.handle, 'qa');

  const { messages } = await readRoomFile(roomId);
  const last = messages[messages.length - 1];
  assert.equal(last.author.kind, 'system');
  assert.ok(last.mentions.includes('qa'), 'legacy system message should mention qa');
  assert.equal(last.silent, undefined);
  assert.ok(last.text.includes('@qa'), 'system message text should name @qa');
});

await check('room_add from a member who is not the lead is refused', async () => {
  const before = (await readStore()).rooms.find((entry) => entry.id === roomId).members.length;
  const content = await call('room_add', {
    room: roomId,
    sessionId: SESSION.stranger,
    handle: 'stranger',
  }, SESSION.backend);
  assert.ok(content.startsWith('Agent Rooms: '), content);
  assert.ok(content.includes('only the room lead can add members'), content);
  assert.ok(content.includes('@lead'), 'the refusal should name the lead');
  const after = (await readStore()).rooms.find((entry) => entry.id === roomId).members.length;
  assert.equal(after, before, 'a refused add must not add a member');
});

await check('room_add refuses a target that is not a lead', async () => {
  const before = (await readStore()).rooms.find((entry) => entry.id === roomId).members.length;
  const content = await call('room_add', {
    room: roomId,
    sessionId: NON_LEAD,
    handle: 'notlead',
  }, SESSION.lead);
  assert.ok(content.startsWith('Agent Rooms: '), content);
  assert.ok(content.includes('marked as a lead'), `expected a lead-only refusal, got:\n${content}`);
  const after = (await readStore()).rooms.find((entry) => entry.id === roomId).members.length;
  assert.equal(after, before, 'a non-lead must not become a member');
});

await check('room_leave as qa removes the member', async () => {
  const leaveTool = toolByName.get('room_leave');
  assert.ok(
    leaveTool,
    'plugin/index.js registers no room_leave tool: expected a room_leave { room } tool that removes the calling session, '
      + `but the registered tools are ${tools.map((tool) => tool.name).join(', ')}`,
  );
  const content = await call('room_leave', { room: roomId }, SESSION.qa);
  assert.ok(content.includes('left') || content.includes('Removed') || content.includes('no longer'), content);

  const store = await readStore();
  const room = store.rooms.find((entry) => entry.id === roomId);
  assert.ok(room, 'room missing from rooms.json');
  assert.ok(!room.members.some((entry) => entry.sessionId === SESSION.qa), 'qa should no longer be a member');
});

// ---------------------------------------------------------------------------
// Room workspace

const docContent = '# Migration plan\n\nMove the API to v2.\n\n- step one\n- step two';

await check('room_doc_write stores a document and a short system event', async () => {
  const content = await call('room_doc_write', {
    room: roomId,
    title: 'Migration plan',
    content: docContent,
  }, SESSION.backend);
  assert.ok(content.includes('Stored "Migration plan"'), content);
  assert.match(content, /\(d_[a-z0-9_]+, [\d.]+ B, revision 1\)/, content);

  const index = JSON.parse(await fs.readFile(path.join(tempDir, 'workspace', roomId, 'index.json'), 'utf8'));
  assert.equal(index.docs.length, 1, 'the workspace index should hold one document');
  const doc = index.docs[0];
  assert.equal(doc.title, 'Migration plan');
  assert.equal(doc.rev, 1);
  assert.equal(doc.author.sessionId, undefined, 'document authors must never persist a session id');
  assert.equal(doc.bytes, Buffer.byteLength(docContent, 'utf8'));
  assert.equal(await fs.readFile(path.join(tempDir, 'workspace', roomId, `${doc.id}.md`), 'utf8'), docContent);

  const { messages } = await readRoomFile(roomId);
  const event = messages[messages.length - 1];
  assert.equal(event.author.kind, 'system');
  assert.ok(event.text.includes('Document "Migration plan" added'));
  assert.ok(event.text.includes('rev 1'), event.text);
  assert.deepEqual(event.docRefs, [{
    id: doc.id,
    title: doc.title,
    rev: 1,
    bytes: doc.bytes,
  }]);
});

await check('room_docs and room_doc_read expose the workspace to members', async () => {
  const list = await call('room_docs', { room: roomId }, SESSION.backend);
  assert.ok(list.includes('1 active, 0 archived (1 total) documents:'), list);
  assert.ok(list.includes('"Migration plan"'), list);
  assert.ok(list.includes('rev 1'), list);

  const read = await call('room_doc_read', { room: roomId, doc: 'Migration plan' }, SESSION.backend);
  assert.ok(read.includes('Move the API to v2.'), read);
  assert.ok(read.includes('revision 1'), read);

  const offset = await call('room_doc_read', {
    room: roomId,
    doc: 'Migration plan',
    offset: 10,
  }, SESSION.backend);
  assert.ok(offset.includes(docContent.slice(10, 40)), offset);
  assert.ok(!offset.includes(docContent.slice(0, 9)), offset);
});

await check('room_doc_write rejects a duplicate title and points at the existing id', async () => {
  const content = await call('room_doc_write', {
    room: roomId,
    title: 'Migration plan',
    content: 'different',
  }, SESSION.lead);
  assert.ok(content.startsWith('Agent Rooms: '), content);
  assert.ok(content.includes('already exists'), content);
  assert.match(content, /"doc": "d_/, content);
});

await check('a second member updates the same document and revision rises', async () => {
  const indexBefore = JSON.parse(await fs.readFile(path.join(tempDir, 'workspace', roomId, 'index.json'), 'utf8')).docs[0];
  const content = await call('room_doc_write', {
    room: roomId,
    doc: indexBefore.id,
    title: 'Migration plan v2',
    content: `${docContent}\n\nApproved.`,
    summary: 'Approved migration plan',
  }, SESSION.lead);
  assert.ok(content.includes('Updated "Migration plan v2"'), content);
  const index = JSON.parse(await fs.readFile(path.join(tempDir, 'workspace', roomId, 'index.json'), 'utf8'));
  assert.equal(index.docs[0].rev, 2);
  assert.equal(index.docs[0].title, 'Migration plan v2');
  assert.equal(index.docs[0].summary, 'Approved migration plan');
  assert.equal(index.docs[0].updatedBy.sessionId, undefined, 'document updates must never persist a session id');
});

await check('room_post snapshots cited documents by id, title and explicit refs', async () => {
  const index = JSON.parse(await fs.readFile(path.join(tempDir, 'workspace', roomId, 'index.json'), 'utf8')).docs[0];
  const content = await call('room_post', {
    room: roomId,
    text: `Read ${index.id} and 《${index.title}》 before replying`,
  }, SESSION.backend);
  assert.ok(content.includes(`Cited: "${index.title}"`), content);
  let { messages } = await readRoomFile(roomId);
  let last = messages[messages.length - 1];
  assert.deepEqual(last.docRefs, [{
    id: index.id,
    title: index.title,
    rev: 2,
    bytes: index.bytes,
  }], 'the id and title should resolve to one revision snapshot');

  const explicit = await call('room_post', {
    room: roomId,
    text: 'Title-only note',
    docs: [index.title],
  }, SESSION.backend);
  assert.ok(explicit.includes('Cited:'), explicit);
  ({ messages } = await readRoomFile(roomId));
  last = messages[messages.length - 1];
  assert.equal(last.docRefs?.length, 1);

  const missing = await call('room_post', {
    room: roomId,
    text: 'Broken reference',
    docs: ['No such document'],
  }, SESSION.backend);
  assert.ok(missing.startsWith('Agent Rooms: '), missing);
  assert.ok(missing.includes('no document matches'), missing);
});

await check('a non-member cannot read or write workspace documents', async () => {
  const read = await call('room_doc_read', { room: roomId, doc: 'Migration plan v2' }, SESSION.stranger);
  assert.ok(read.includes('not a member'), read);
  const write = await call('room_doc_write', {
    room: roomId,
    title: 'Intrusion',
    content: 'nope',
  }, SESSION.stranger);
  assert.ok(write.includes('not a member'), write);
  const list = await call('room_docs', { room: roomId }, SESSION.stranger);
  assert.ok(list.includes('not a member'), list);
});

await check('room_doc_delete is limited to the author or the lead', async () => {
  const created = await call('room_doc_write', {
    room: roomId,
    title: 'Lead notes',
    content: 'Only the lead can remove this.',
  }, SESSION.lead);
  assert.ok(created.includes('Stored "Lead notes"'), created);

  const denied = await call('room_doc_delete', { room: roomId, doc: 'Lead notes' }, SESSION.backend);
  assert.ok(denied.startsWith('Agent Rooms: '), denied);
  assert.ok(denied.includes('only the document\'s author or the room lead'), denied);

  const removed = await call('room_doc_delete', { room: roomId, doc: 'Lead notes' }, SESSION.lead);
  assert.ok(removed.includes('Deleted "Lead notes"'), removed);
  const index = JSON.parse(await fs.readFile(path.join(tempDir, 'workspace', roomId, 'index.json'), 'utf8'));
  assert.ok(!index.docs.some((doc) => doc.title === 'Lead notes'), 'the deleted document should leave the index');
});

await check('room_doc_write allows the 1000th document and refuses the 1001st', async () => {
  const workspace = path.join(tempDir, 'workspace', roomId);
  const indexPath = path.join(workspace, 'index.json');
  const originalRaw = await fs.readFile(indexPath, 'utf8');
  const originalIndex = JSON.parse(originalRaw);
  const seeded = {
    v: 1,
    docs: [
      ...originalIndex.docs,
      ...Array.from({ length: 999 - originalIndex.docs.length }, (_, index) => ({
        id: `d_seed_${index.toString(36)}`,
        title: `Seed ${index}`,
        format: 'markdown',
        summary: '',
        rev: 1,
        bytes: 0,
        createdAt: 1,
        updatedAt: 1,
        author: { kind: 'agent', sessionId: SESSION.lead, handle: 'lead' },
        updatedBy: { kind: 'agent', sessionId: SESSION.lead, handle: 'lead' },
      })),
    ],
  };
  assert.equal(seeded.docs.length, 999, 'seed index should hold 999 documents');
  let createdId = null;
  try {
    await fs.writeFile(indexPath, JSON.stringify(seeded, null, 2), 'utf8');
    const allowed = await call('room_doc_write', {
      room: roomId,
      title: 'Cap check 1000',
      content: 'allowed',
    }, SESSION.backend);
    assert.ok(allowed.includes('Stored "Cap check 1000"'), allowed);
    const indexAtCap = JSON.parse(await fs.readFile(indexPath, 'utf8'));
    assert.equal(indexAtCap.docs.length, 1000, 'the 1000th document should be stored');
    createdId = indexAtCap.docs.find((doc) => doc.title === 'Cap check 1000')?.id ?? null;

    const rejected = await call('room_doc_write', {
      room: roomId,
      title: 'Cap check 1001',
      content: 'rejected',
    }, SESSION.backend);
    assert.ok(rejected.startsWith('Agent Rooms: '), rejected);
    assert.ok(rejected.includes('(archived documents still count toward the limit)'), rejected);
    assert.ok(rejected.includes('Delete archived documents first.'), rejected);
    const indexAfter = JSON.parse(await fs.readFile(indexPath, 'utf8'));
    assert.equal(indexAfter.docs.length, 1000, 'the refused document must not be stored');
    assert.ok(!indexAfter.docs.some((doc) => doc.title === 'Cap check 1001'));
  } finally {
    await fs.writeFile(indexPath, originalRaw, 'utf8');
    if (createdId) await fs.rm(path.join(workspace, `${createdId}.md`), { force: true });
  }
});

await check('room_post refuses a long document and points at room_doc_write', async () => {
  const before = (await readRoomFile(roomId)).messages.length;
  const content = await call('room_post', {
    room: roomId,
    text: 'x'.repeat(2_001),
  }, SESSION.backend);
  assert.ok(content.startsWith('Agent Rooms: '), content);
  assert.ok(content.includes('longer than 2000 characters'), content);
  assert.ok(content.includes('room_doc_write'), content);
  const after = (await readRoomFile(roomId)).messages.length;
  assert.equal(after, before, 'a rejected long post must not append a message');
});

// ---------------------------------------------------------------------------
// Room tickets

let ticketId = '';

await check('room_ticket_create stores an assigned ticket and wakes the assignee in legacy mode', async () => {
  const content = await call('room_ticket_create', {
    room: roomId,
    title: 'Review migration PR',
    description: 'Check #42 against the migration plan.',
    priority: 'high',
    assignee: 'lead',
  }, SESSION.backend);
  assert.ok(content.includes('Created #1 "Review migration PR"'), content);
  const wakeRequest = '已请求唤醒 lead（以房间回执为准）';
  assert.ok(content.includes(wakeRequest), content);
  assert.ok(!content.includes('@lead was woken'), content);
  assert.ok(!content.includes('was woken'), content);
  assertNoMentions(wakeRequest, 'ticket create wake receipt');
  assert.ok(content.includes('唤醒额度：'), content);

  const ticketsFile = path.join(tempDir, 'tickets', `${roomId}.json`);
  const store = JSON.parse(await fs.readFile(ticketsFile, 'utf8'));
  assert.equal(store.v, 1);
  assert.equal(store.tickets.length, 1, 'tickets/<room>.json should hold one ticket');
  const ticket = store.tickets[0];
  ticketId = ticket.id;
  assert.match(ticket.id, /^t_[a-z0-9_]+$/);
  assert.equal(ticket.num, 1);
  assert.equal(ticket.title, 'Review migration PR');
  assert.equal(ticket.status, 'open');
  assert.equal(ticket.priority, 'high');
  assert.equal(ticket.assignee.handle, 'lead');
  assert.equal(ticket.assignee.sessionId, undefined, 'ticket assignees must never persist a session id');
  assert.equal(ticket.createdBy.sessionId, undefined, 'ticket authors must never persist a session id');
  assert.equal(ticket.version, 1);
  assert.equal(ticket.events.length, 1);
  assert.equal(ticket.events[0].kind, 'created');

  const { messages } = await readRoomFile(roomId);
  const last = messages[messages.length - 1];
  assert.equal(last.author.kind, 'system');
  assert.ok(last.mentions.includes('lead'), 'the legacy assignment message should mention the assignee');
  assert.deepEqual(last.systemWake, {
    id: `ticket:${ticket.id}:v1:assigned`,
    label: 'Ticket 指派',
    target: 'lead',
  });
  assert.equal(last.wake, 'now');
  assert.equal(last.author.sessionId, undefined, 'ticket assignment messages must not persist session ids');
});

await check('room_ticket_list and room_ticket_read expose state, owner and history', async () => {
  const list = await call('room_ticket_list', { room: roomId }, SESSION.lead);
  assert.ok(list.includes('1 ticket'), list);
  assert.ok(list.includes('#1 "Review migration PR"'), list);
  assert.ok(list.includes('high priority'), list);
  assert.ok(list.includes('@lead'), list);
  assert.doesNotMatch(list, /(^|[^A-Za-z0-9_])ses_[A-Za-z0-9]+(?![A-Za-z0-9_])/);

  const read = await call('room_ticket_read', { room: roomId, ticket: '#1' }, SESSION.lead);
  assert.ok(read.includes('Check #42 against the migration plan.'), read);
  assert.ok(read.includes('History:'), read);
  assert.ok(read.includes('Created the ticket and assigned it to @lead.'), read);
});

await check('plugin tools scrub legacy text in messages, documents, tickets and approval projections', async () => {
  const messagePath = path.join(tempDir, 'messages', `${roomId}.jsonl`);
  const originalMessages = await fs.readFile(messagePath, 'utf8');
  const docIndexPath = path.join(tempDir, 'workspace', roomId, 'index.json');
  const originalDocIndex = await fs.readFile(docIndexPath, 'utf8');
  const docIndex = JSON.parse(originalDocIndex);
  const existingDoc = docIndex.docs[0];
  const docPath = path.join(tempDir, 'workspace', roomId, `${existingDoc.id}.md`);
  const originalDoc = await fs.readFile(docPath, 'utf8');
  const ticketsPath = path.join(tempDir, 'tickets', `${roomId}.json`);
  const originalTickets = await fs.readFile(ticketsPath, 'utf8');
  const approvalsDir = path.join(tempDir, 'approvals');
  await fs.mkdir(approvalsDir, { recursive: true });
  const approvalsPath = path.join(approvalsDir, `${roomId}.json`);
  let originalApprovals;
  try { originalApprovals = await fs.readFile(approvalsPath, 'utf8'); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  try {
  await fs.appendFile(messagePath, `${JSON.stringify({
    v: 1, id: 'm_legacy_text', roomId, ts: Date.now(), author: { kind: 'agent', handle: 'backend' },
    text: 'legacy ses_Message123 ses_document_body_marker', mentions: [],
  })}\n`, 'utf8');
  const roomRead = await call('room_read', { room: roomId, since: 'start', markRead: false }, SESSION.lead);
  assert.ok(roomRead.includes('legacy [SESSION_ID] ses_document_body_marker'), roomRead);
  assert.doesNotMatch(roomRead, /(^|[^A-Za-z0-9_])ses_[A-Za-z0-9]+(?![A-Za-z0-9_])/);

  existingDoc.title = 'Legacy doc ses_Title123';
  existingDoc.summary = 'Summary ses_Summary123';
  await fs.writeFile(docIndexPath, JSON.stringify(docIndex, null, 2), 'utf8');
  await fs.writeFile(path.join(tempDir, 'workspace', roomId, `${existingDoc.id}.md`), 'Body ses_DocBody123 ses_document_body_marker', 'utf8');
  const docList = await call('room_docs', { room: roomId }, SESSION.lead);
  const docRead = await call('room_doc_read', { room: roomId, doc: existingDoc.id }, SESSION.lead);
  for (const output of [docList, docRead]) {
    assert.doesNotMatch(output, /(^|[^A-Za-z0-9_])ses_[A-Za-z0-9]+(?![A-Za-z0-9_])/);
    assert.ok(output.includes('[SESSION_ID]'), output);
  }
  assert.ok(docRead.includes('ses_document_body_marker'), docRead);

  const ticketsStore = JSON.parse(await fs.readFile(ticketsPath, 'utf8'));
  ticketsStore.tickets[0].title = 'Legacy ticket ses_Ticket123';
  ticketsStore.tickets[0].description = 'Description ses_Description123';
  ticketsStore.tickets[0].events[0].text = 'Event ses_Event123';
  await fs.writeFile(ticketsPath, JSON.stringify(ticketsStore, null, 2), 'utf8');
  for (const output of [
    await call('room_ticket_list', { room: roomId }, SESSION.lead),
    await call('room_ticket_list', { room: roomId, assignee: 'lead' }, SESSION.lead),
    await call('room_ticket_read', { room: roomId, ticket: ticketId }, SESSION.lead),
  ]) {
    assert.doesNotMatch(output, /(^|[^A-Za-z0-9_])ses_[A-Za-z0-9]+(?![A-Za-z0-9_])/);
    assert.ok(output.includes('[SESSION_ID]'), output);
  }

  await fs.writeFile(approvalsPath, JSON.stringify({ v: 1, approvals: [{
    id: 'a_abcdef012345', roomId, kind: 'inquiry', status: 'answered', title: 'Approval ses_Title123',
    body: 'Body ses_Body123', options: [{ value: 'ses_Option123', label: 'Label ses_Label123' }],
    requestedBy: { sessionId: SESSION.backend, handle: 'backend' }, assignee: { handle: 'you' },
    decision: { by: { kind: 'user', handle: 'you' }, at: Date.now(), value: 'ses_Answer123', message: 'Decision ses_Decision123', source: 'panel', decisionId: 'decision-clean' },
    expiresAt: Date.now() + 60_000, version: 2, createdAt: Date.now(), updatedAt: Date.now(),
    events: [{ ts: Date.now(), kind: 'decided', by: 'the user', text: 'Event ses_ApprovalEvent123' }],
  }] }, null, 2), 'utf8');
  const approvalList = await call('room_approval_list', { room: roomId, status: 'all' }, SESSION.lead);
  const approvalRead = await call('room_approval_read', { room: roomId, approval: 'a_abcdef012345' }, SESSION.lead);
  for (const output of [approvalList, approvalRead]) {
    assert.doesNotMatch(output, /(^|[^A-Za-z0-9_])ses_[A-Za-z0-9]+(?![A-Za-z0-9_])/);
    assert.ok(output.includes('[SESSION_ID]'), output);
  }
  assert.equal(JSON.parse(await fs.readFile(path.join(approvalsDir, `${roomId}.json`), 'utf8')).approvals[0].requestedBy.sessionId, SESSION.backend);
  } finally {
    await fs.writeFile(messagePath, originalMessages, 'utf8');
    await fs.writeFile(docIndexPath, originalDocIndex, 'utf8');
    await fs.writeFile(docPath, originalDoc, 'utf8');
    await fs.writeFile(ticketsPath, originalTickets, 'utf8');
    if (originalApprovals === undefined) await fs.rm(approvalsPath, { force: true });
    else await fs.writeFile(approvalsPath, originalApprovals, 'utf8');
  }
});

await check('room_ticket_update records status, priority and a note', async () => {
  const content = await call('room_ticket_update', {
    room: roomId,
    ticket: '#1',
    status: 'doing',
    priority: 'urgent',
    comment: 'Waiting on the API freeze.',
  }, SESSION.lead);
  assert.ok(content.includes('Updated #1 "Review migration PR"'), content);

  const store = JSON.parse(await fs.readFile(path.join(tempDir, 'tickets', `${roomId}.json`), 'utf8'));
  const ticket = store.tickets[0];
  assert.equal(ticket.status, 'doing');
  assert.equal(ticket.priority, 'urgent');
  const kinds = ticket.events.map((event) => event.kind);
  assert.ok(kinds.includes('status'), `missing status event: ${kinds}`);
  assert.ok(kinds.includes('priority'), `missing priority event: ${kinds}`);
  assert.ok(kinds.includes('comment'), `missing comment event: ${kinds}`);
  const last = ticket.events[ticket.events.length - 1];
  assert.equal(last.by.sessionId, undefined, 'ticket event authors must never persist a session id');
  assert.ok(last.text.includes('Waiting on the API freeze.'), last.text);

  const read = await call('room_ticket_read', { room: roomId, ticket: ticketId }, SESSION.lead);
  assert.ok(read.includes('Status: in progress'), read);
  assert.ok(read.includes('priority: urgent'), read);
});

await check('room_ticket_update reassigns; room_ticket_list assignee "me" follows', async () => {
  const content = await call('room_ticket_update', {
    room: roomId,
    ticket: ticketId,
    assignee: 'backend',
    status: 'blocked',
  }, SESSION.lead);
  const wakeRequest = '已请求唤醒 backend（以房间回执为准）';
  assert.ok(content.includes(wakeRequest), content);
  assert.ok(!content.includes('@backend was woken'), content);
  assert.ok(!content.includes('was woken'), content);
  assertNoMentions(wakeRequest, 'ticket update wake receipt');

  const { messages } = await readRoomFile(roomId);
  const assignMarker = messages.find((message) => message.systemWake?.id === `ticket:${ticketId}:v3:assigned`);
  assert.ok(assignMarker, 'reassigning a ticket must carry a versioned assignment event marker');
  assert.equal(assignMarker.systemWake.target, 'backend');
  assert.equal(assignMarker.wake, 'now');
  const blockedMarker = messages.find((message) => message.systemWake?.id === `ticket:${ticketId}:v3:blocked`);
  assert.ok(blockedMarker, 'blocking an assigned ticket must carry a versioned blocked event marker');
  assert.equal(blockedMarker.systemWake.target, 'backend');
  assert.equal(blockedMarker.wake, 'now');

  const mine = await call('room_ticket_list', { room: roomId, assignee: 'me' }, SESSION.backend);
  assert.ok(mine.includes('#1 "Review migration PR"'), mine);
  const leadMine = await call('room_ticket_list', { room: roomId, assignee: 'me' }, SESSION.lead);
  assert.ok(leadMine.includes('No matching tickets'), leadMine);
  for (const assignee of ['user', 'you', 'human']) {
    const filtered = await call('room_ticket_list', { room: roomId, assignee }, SESSION.lead);
    assert.ok(filtered.includes('ticket') || filtered.includes('No matching tickets'), `${assignee}: ${filtered}`);
    assert.doesNotMatch(filtered, /ReferenceError/);
  }
});

await check('room_ticket_update assigns to the user without a wake, and room_ticket_list finds it', async () => {
  const content = await call('room_ticket_update', {
    room: roomId,
    ticket: ticketId,
    assignee: 'user',
  }, SESSION.backend);
  assert.ok(content.includes('the user'), content);
  assert.ok(!content.includes('was woken'), content);

  const store = JSON.parse(await fs.readFile(path.join(tempDir, 'tickets', `${roomId}.json`), 'utf8'));
  const ticket = store.tickets[0];
  assert.equal(ticket.assignee.sessionId, undefined);
  assert.equal(ticket.assignee.handle, 'you');
  const lastEvent = ticket.events[ticket.events.length - 1];
  assert.equal(lastEvent.kind, 'assigned');
  assert.equal(lastEvent.text, 'Assigned to the user.');

  const { messages } = await readRoomFile(roomId);
  const last = messages[messages.length - 1];
  assert.equal(last.author.kind, 'system');
  assert.deepEqual(last.mentions, [], 'assigning to the user must not mention or wake an agent');
  assert.ok(last.text.includes('assigned to the user'), last.text);

  const userTickets = await call('room_ticket_list', { room: roomId, assignee: 'user' }, SESSION.lead);
  assert.ok(userTickets.includes('#1 "Review migration PR"'), userTickets);
  const backendMine = await call('room_ticket_list', { room: roomId, assignee: 'me' }, SESSION.backend);
  assert.ok(backendMine.includes('No matching tickets'), backendMine);
});

await check('a non-member cannot use the ticket tools', async () => {
  const list = await call('room_ticket_list', { room: roomId }, SESSION.stranger);
  assert.ok(list.includes('not a member'), list);
  const read = await call('room_ticket_read', { room: roomId, ticket: '#1' }, SESSION.stranger);
  assert.ok(read.includes('not a member'), read);
  const created = await call('room_ticket_create', { room: roomId, title: 'Intrusion' }, SESSION.stranger);
  assert.ok(created.includes('not a member'), created);
  const updated = await call('room_ticket_update', { room: roomId, ticket: '#1', status: 'done' }, SESSION.stranger);
  assert.ok(updated.includes('not a member'), updated);

  const store = JSON.parse(await fs.readFile(path.join(tempDir, 'tickets', `${roomId}.json`), 'utf8'));
  assert.equal(store.tickets.length, 1, 'a refused create must not add a ticket');
  assert.equal(store.tickets[0].status, 'blocked', 'a refused update must not change the ticket');
});

await check('room_ticket_create can assign to the user without waking anyone', async () => {
  const content = await call('room_ticket_create', {
    room: roomId,
    title: 'Reply to the API thread',
    assignee: 'user',
  }, SESSION.lead);
  assert.ok(content.includes('Created #2 "Reply to the API thread"'), content);
  assert.ok(content.includes('the user'), content);
  assert.ok(!content.includes('was woken'), content);

  const store = JSON.parse(await fs.readFile(path.join(tempDir, 'tickets', `${roomId}.json`), 'utf8'));
  assert.equal(store.tickets.length, 2);
  const ticket = store.tickets[1];
  assert.equal(ticket.assignee.sessionId, undefined);
  assert.equal(ticket.assignee.handle, 'you');

  const { messages } = await readRoomFile(roomId);
  const last = messages[messages.length - 1];
  assert.deepEqual(last.mentions, [], 'creating a user-assigned ticket must not mention or wake an agent');
  assert.ok(last.text.includes('assigned to the user'), last.text);

  const list = await call('room_ticket_list', { room: roomId, assignee: 'user' }, SESSION.backend);
  assert.ok(list.includes('Reply to the API thread'), list);
});

await check('an agent assigning or completing a ticket for itself does not mark a system wake', async () => {
  const selfCreated = await call('room_ticket_create', {
    room: roomId,
    title: 'Self-owned ticket',
    assignee: 'me',
  }, SESSION.backend);
  assert.ok(selfCreated.includes('Created #3 "Self-owned ticket"'), selfCreated);
  let { messages } = await readRoomFile(roomId);
  let last = messages[messages.length - 1];
  assert.equal(last.systemWake, undefined, 'self-assignment must not mark a system wake');
  assert.ok(last.silent, 'a self-assigned create stays a silent ticket signal');

  const blocked = await call('room_ticket_update', {
    room: roomId,
    ticket: '#3',
    status: 'blocked',
  }, SESSION.backend);
  assert.ok(blocked.includes('Updated #3 "Self-owned ticket"'), blocked);
  ({ messages } = await readRoomFile(roomId));
  last = messages[messages.length - 1];
  assert.equal(last.systemWake, undefined, 'blocking your own ticket must not wake yourself');
  assert.ok(last.silent);

  const done = await call('room_ticket_update', {
    room: roomId,
    ticket: '#3',
    status: 'done',
  }, SESSION.backend);
  assert.ok(done.includes('Updated #3 "Self-owned ticket"'), done);
  ({ messages } = await readRoomFile(roomId));
  last = messages[messages.length - 1];
  assert.equal(last.systemWake, undefined, 'completing your own ticket must not wake the creator (yourself)');
  assert.ok(last.silent);

  const noted = await call('room_ticket_update', {
    room: roomId,
    ticket: '#3',
    priority: 'low',
    comment: 'ordinary note',
  }, SESSION.lead);
  assert.ok(noted.includes('Updated #3 "Self-owned ticket"'), noted);
  ({ messages } = await readRoomFile(roomId));
  last = messages[messages.length - 1];
  assert.equal(last.systemWake, undefined, 'ordinary edits and comments must not mark a system wake');
});

await check('done wakes the ticket creator when another agent completes it', async () => {
  const created = await call('room_ticket_create', {
    room: roomId,
    title: 'Creator accepts the result',
    assignee: 'lead',
  }, SESSION.backend);
  assert.ok(created.includes('Created #4 "Creator accepts the result"'), created);
  const store = JSON.parse(await fs.readFile(path.join(tempDir, 'tickets', `${roomId}.json`), 'utf8'));
  const ticket = store.tickets.find((entry) => entry.num === 4);
  assert.ok(ticket, 'ticket #4 should be on disk');
  assert.equal(ticket.version, 1);

  const done = await call('room_ticket_update', {
    room: roomId,
    ticket: '#4',
    status: 'done',
  }, SESSION.lead);
  assert.ok(done.includes('Updated #4 "Creator accepts the result"'), done);
  const { messages } = await readRoomFile(roomId);
  const marker = messages.find((message) => message.systemWake?.id === `ticket:${ticket.id}:v2:done`);
  assert.ok(marker, 'done by another agent must mark a versioned done event');
  assert.equal(marker.systemWake.target, 'backend');
  assert.equal(marker.wake, 'now');
  assert.ok(marker.text.includes('is done'), marker.text);
});

await check('room_ticket_create rejects a blank title and an unknown priority', async () => {
  const blank = await call('room_ticket_create', { room: roomId, title: '   ' }, SESSION.lead);
  assert.ok(blank.startsWith('Agent Rooms: '), blank);
  assert.ok(blank.includes('ticket title is required'), blank);

  const priority = await call('room_ticket_create', { room: roomId, title: 'Bad priority', priority: 'whenever' }, SESSION.lead);
  assert.ok(priority.startsWith('Agent Rooms: '), priority);
  assert.ok(priority.includes('priority must be one of'), priority);
});

// ---------------------------------------------------------------------------
// Error paths

await check('room_post from a session that never joined is rejected without writing', async () => {
  const before = (await readRoomFile(roomId)).messages.length;
  const content = await call('room_post', { room: roomId, text: 'intruder' }, SESSION.stranger);
  assert.ok(content.startsWith('Agent Rooms: '), content);
  assert.ok(content.includes('not a member'), `expected a not-a-member message, got:\n${content}`);
  const after = (await readRoomFile(roomId)).messages.length;
  assert.equal(after, before, 'a rejected post must not append a message');
});

await check('room_create with an existing name fails cleanly', async () => {
  const content = await call('room_create', { name: ROOM_NAME, handle: 'other' }, SESSION.stranger);
  assert.ok(content.startsWith('Agent Rooms: '), content);
  assert.ok(content.includes('already exists'), `expected an already-exists message, got:\n${content}`);
  const store = await readStore();
  assert.equal(store.rooms.length, 1, 'a duplicate create must not add a room');
});

await check('room_create rejects empty, blank and over-long names', async () => {
  for (const name of ['', '   ', 'x'.repeat(61)]) {
    const content = await call('room_create', { name }, SESSION.stranger);
    assert.ok(
      content.includes('name must be 1-60 characters'),
      `name ${JSON.stringify(name)} should be rejected, got:\n${content}`,
    );
  }
  const store = await readStore();
  assert.equal(store.rooms.length, 1, 'invalid creates must not add a room');
});

// ---------------------------------------------------------------------------
// Append concurrency

await check('ten parallel room_posts append ten valid, unique JSONL lines', async () => {
  assert.ok(roomId, 'room_create did not produce a room');
  const before = (await readRoomFile(roomId)).messages.length;
  const texts = Array.from({ length: 10 }, (_, index) => `parallel ${index} ${randomUUID().slice(0, 8)}`);
  const posters = [SESSION.lead, SESSION.backend];

  const contents = await Promise.all(texts.map((text, index) => (
    call('room_post', { room: roomId, text }, posters[index % posters.length])
  )));
  contents.forEach((content, index) => {
    assert.ok(content.includes('Posted to #'), `parallel post ${index} failed:\n${content}`);
  });

  const { lines } = await readRoomFile(roomId);
  assert.equal(lines.length, before + 10, `expected ${before + 10} JSONL lines after ten posts, got ${lines.length}`);

  const parsed = lines.map((line, index) => {
    try {
      return JSON.parse(line);
    } catch {
      assert.fail(`line ${index + 1} is not valid JSON: ${line.slice(0, 200)}`);
    }
  });
  const appended = parsed.slice(-10);
  const ids = new Set(appended.map((message) => message.id));
  assert.equal(ids.size, 10, 'all ten messages should have unique ids');
  const recorded = new Set(appended.map((message) => message.text));
  for (const text of texts) assert.ok(recorded.has(text), `missing appended message: ${text}`);
  for (const message of appended) {
    assert.equal(message.v, 1);
    assert.equal(message.author.kind, 'agent');
    assert.ok(message.ts > 0, 'every message should carry a timestamp');
  }
});

await check('when the lead leaves, the earliest remaining member becomes the lead', async () => {
  const created = await call('room_create', { name: 'lead-room', handle: 'boss' }, SESSION.lead);
  assert.ok(created.includes('Created #lead-room'), created);

  let store = await readStore();
  const room = store.rooms.find((entry) => entry.name === 'lead-room');
  assert.ok(room, 'lead-room missing from rooms.json');
  const leadRoomId = room.id;

  const first = await call('room_add', {
    room: leadRoomId,
    sessionId: SESSION.backend,
    handle: 'backend',
  }, SESSION.lead);
  assert.ok(first.includes('Added'), first);
  await sleep(10);
  const second = await call('room_add', {
    room: leadRoomId,
    sessionId: SESSION.qa,
    handle: 'qa',
  }, SESSION.lead);
  assert.ok(second.includes('Added'), second);

  const left = await call('room_leave', { room: leadRoomId }, SESSION.lead);
  assert.ok(left.includes('left'), left);
  assert.ok(left.includes('@backend is now the lead'), `expected a lead hand-off, got:\n${left}`);

  store = await readStore();
  const afterLeave = store.rooms.find((entry) => entry.id === leadRoomId);
  assert.equal(afterLeave.members.length, 2, 'the two other members should remain');
  assert.equal(afterLeave.owner, 'backend');
  assert.equal(afterLeave.leadSessionId, SESSION.backend);

  const denied = await call('room_add', {
    room: leadRoomId,
    sessionId: SESSION.stranger,
    handle: 'stranger',
  }, SESSION.qa);
  assert.ok(denied.includes('only the room lead can add members'), denied);

  const promoted = await call('room_add', {
    room: leadRoomId,
    sessionId: SESSION.stranger,
    handle: 'stranger',
  }, SESSION.backend);
  assert.ok(promoted.includes('Added'), promoted);
});

// ---------------------------------------------------------------------------
// Wake receipts and wake:"now"
//
// These run last: they add bulk members for the recipient cap.

await check('room_post reports a scheduled wake while the service has not delivered yet', async () => {
  await deleteWakeState();
  const before = Date.now();
  const content = await call('room_post', { room: roomId, text: 'receipt scheduled @backend' }, SESSION.lead);
  const after = Date.now();
  assert.ok(content.includes('Wake receipt: scheduled'), content);
  assert.ok(content.includes('将在 120s 内尝试'), content);
  assert.ok(content.includes('将在 120s 内尝试唤醒 backend；尚未送达。'), content);
  assert.ok(!content.includes('30s'), content);
  assert.ok(!content.includes('已唤醒'), content);
  assert.ok(content.includes('"status":"scheduled"'), content);
  const receipt = receiptJson(content);
  assert.ok(
    receipt.retryAt >= before + 120_000 && receipt.retryAt <= after + 120_000,
    `scheduled retryAt must use the 2-minute window: ${JSON.stringify(receipt)}`,
  );
  assert.ok(toolByName.get('room_post').input.properties.wake.description.includes('Legacy mode only'));
  assertNoBanned(content, 'scheduled receipt');
  assertNoMentions(receiptText(content, 'scheduled'), 'scheduled receipt');
  const { messages } = await readRoomFile(roomId);
  assert.equal(messages[messages.length - 1].wake, undefined, 'a normal post must not carry wake:"now"');
});

await check('room_post reports queued, a retry time and "not delivered" when the agent pool is full', async () => {
  await writeWakeState({ budget: { agent: 100, human: 0, force: 0 } });
  try {
    const content = await call('room_post', { room: roomId, text: 'receipt queued @backend' }, SESSION.lead);
    assert.ok(content.includes('Wake receipt: queued'), content);
    assert.ok(content.includes('已排队，预计'), content);
    assert.ok(content.includes('重试，不是已送达'), content);
    assert.ok(!content.includes('已唤醒'), content);
    assert.ok(content.includes('agent-budget 池已满'), content);
    assert.ok(content.includes('额度释放后可在面板点「Wake now」（force 池未满且唤醒额度未满时才会发送）。'), content);
    assertNoBanned(content, 'agent-budget receipt');
    assertNoMentions(receiptText(content, 'queued'), 'agent-budget receipt');
    assert.ok(content.includes('"status":"queued"'), content);
    assert.ok(content.includes('"reason":"agent-budget"'), content);
    const { messages } = await readRoomFile(roomId);
    assert.equal(messages[messages.length - 1].text, 'receipt queued @backend');
  } finally {
    await deleteWakeState();
  }
});

await check('room_post reports a room-budget queue when only this room is at 40', async () => {
  await writeWakeState({ budget: { agent: 60, human: 0, force: 0, rooms: { [roomId]: 40 } } });
  try {
    const content = await call('room_post', { room: roomId, text: 'receipt room queued @backend' }, SESSION.lead);
    assert.ok(content.includes('Wake receipt: queued'), content);
    assert.ok(content.includes('已排队，预计'), content);
    assert.ok(content.includes('不是已送达'), content);
    assert.ok(content.includes('本房 agent 池 40/小时已满'), content);
    assert.ok(content.includes('"reason":"room-budget"'), content);
    assert.ok(content.includes('额度释放后可在面板点「Wake now」（force 池未满且唤醒额度未满时才会发送）。'), content);
    assertNoBanned(content, 'room-budget receipt');
    assertNoMentions(receiptText(content, 'queued'), 'room-budget receipt');
  } finally {
    await deleteWakeState();
  }
});

await check('room_post wake:"now" waits for the force receipt and reports delivered', async () => {
  await deleteWakeState();
  const watcher = await fakeWakeService(roomId);
  try {
    const content = await call('room_post', {
      room: roomId,
      text: 'receipt delivered @backend',
      wake: 'now',
    }, SESSION.lead);
    assert.ok(content.includes('Wake receipt: delivered'), content);
    assert.ok(content.includes('已唤醒 backend'), content);
    assert.ok(!content.includes('已唤醒 @backend'), content);
    assert.ok(content.includes('"status":"delivered"'), content);
    assert.ok(!content.includes('已排队'), content);
    assertNoBanned(content, 'delivered post');
    assertNoMentions(receiptText(content, 'delivered'), 'delivered receipt');
  } finally {
    watcher.stop();
    await watcher.done;
  }
  const { messages } = await readRoomFile(roomId);
  const posted = messages.find((message) => message.text === 'receipt delivered @backend');
  assert.equal(posted?.wake, 'now', 'wake:"now" must be persisted on the message');
});

await check('room_post wake:"now" reports queued when the last send failed', async () => {
  await deleteWakeState();
  const watcher = await fakeWakeService(roomId, { attempts: 1 });
  try {
    const content = await call('room_post', {
      room: roomId,
      text: 'receipt send-failed @backend',
      wake: 'now',
    }, SESSION.lead);
    assert.ok(content.includes('Wake receipt: queued'), content);
    assert.ok(content.includes('send-failed'), content);
    assert.ok(content.includes('不是已送达'), content);
    assert.ok(!content.includes('已唤醒 @backend'), content);
    assert.ok(content.includes('额度释放后可在面板点「Wake now」（force 池未满且唤醒额度未满时才会发送）。'), content);
    assertNoBanned(content, 'send-failed receipt');
  } finally {
    watcher.stop();
    await watcher.done;
    await deleteWakeState();
  }
});

await check('wake:"now" refuses everyone and only-human posts without writing a message', async () => {
  const before = (await readRoomFile(roomId)).messages.length;
  const everyone = await call('room_post', {
    room: roomId,
    text: 'force everyone @backend',
    mentions: ['everyone'],
    wake: 'now',
  }, SESSION.lead);
  assert.ok(everyone.includes('cannot be combined with everyone'), everyone);
  const human = await call('room_post', {
    room: roomId,
    text: 'force the human @user',
    wake: 'now',
  }, SESSION.lead);
  assert.ok(human.includes('needs at least one agent member'), human);
  const after = (await readRoomFile(roomId)).messages.length;
  assert.equal(after, before, 'a refused wake:"now" must not append a message');
});

await check('room_post reports queued recipient-limit without pretending delivery', async () => {
  // The room now holds 13 agents besides the author; everyone exceeds the cap.
  for (let index = 0; index < 12; index += 1) {
    const sessionId = `ses_bulk${index}`;
    const handle = `bulk${index}`;
    const added = await call('room_add', { room: roomId, sessionId, handle }, SESSION.lead);
    assert.ok(added.includes(`@${handle}`), added);
  }
  const content = await call('room_post', {
    room: roomId,
    text: 'everyone gets this',
    mentions: ['everyone'],
  }, SESSION.lead);
  assert.ok(content.includes('Wake receipt: queued'), content);
  assert.ok(content.includes('recipient-limit'), content);
  assert.ok(content.includes('不是已送达'), content);
  assert.ok(content.includes('请拆分消息或分别提及后重发'), content);
  assert.ok(!content.includes('Wake now'), content);
  assert.ok(!content.includes('已唤醒'), content);
  assert.ok(content.includes('"status":"queued"'), content);
  assertNoBanned(content, 'recipient-limit receipt');
});

// ---------------------------------------------------------------------------
// Quota blocks, room_quota, and tool guidance

await check('room_list, room_read, room_post, and ticket tools append the quota block', async () => {
  await deleteWakeState();
  await writeWakeState({ budget: { agent: 1, human: 0, force: 0, rooms: { [roomId]: 1 } } });
  try {
    const list = await call('room_list', {}, SESSION.lead);
    assert.ok(list.includes('1 room:'), list);
    assert.ok(list.includes('唤醒额度：'), list);
    const listBlock = quotaSection(list);
    assert.equal(listBlock.split('\n').length, 1, listBlock);
    assert.ok(listBlock.includes('本房 agent 1/40'), listBlock);
    assert.ok(!listBlock.includes('紧急事项可改为直接私聊'), listBlock);
    assertNoBanned(listBlock, 'room_list quota block');
    assertNoMentions(listBlock, 'room_list quota block');

    const read = await call('room_read', {
      room: roomId,
      since: 'start',
      limit: 1,
      markRead: false,
    }, SESSION.lead);
    assert.ok(read.includes('唤醒额度：'), read);
    assert.equal(quotaSection(read).split('\n').length, 1);
    assert.equal(quotaSection(read), listBlock);

    const post = await call('room_post', { room: roomId, text: 'quota tail check' }, SESSION.lead);
    assert.ok(post.includes('Posted to #harness-room'), post);
    assert.ok(post.includes('No members were mentioned'), post);
    assert.ok(post.includes('唤醒额度：'), post);
    assert.equal(quotaSection(post).split('\n').length, 1);

    const created = await call('room_ticket_create', {
      room: roomId,
      title: 'Quota tail ticket',
      assignee: 'user',
    }, SESSION.lead);
    assert.ok(created.includes('Created #'), created);
    assert.ok(created.includes('the user'), created);
    assert.ok(created.includes('唤醒额度：'), created);
    assert.equal(quotaSection(created).split('\n').length, 1);
    const num = created.match(/#(\d+) "Quota tail ticket"/)[1];

    const updated = await call('room_ticket_update', {
      room: roomId,
      ticket: `#${num}`,
      comment: 'quota tail update',
    }, SESSION.lead);
    assert.ok(updated.includes(`Updated #${num} "Quota tail ticket"`), updated);
    assert.ok(updated.includes('唤醒额度：'), updated);
    assert.equal(quotaSection(updated).split('\n').length, 1);

    const ticketList = await call('room_ticket_list', { room: roomId }, SESSION.lead);
    assert.ok(ticketList.includes('Quota tail ticket'), ticketList);
    assert.ok(ticketList.includes('唤醒额度：'), ticketList);
    assert.equal(quotaSection(ticketList).split('\n').length, 1);

    const ticketRead = await call('room_ticket_read', { room: roomId, ticket: `#${num}` }, SESSION.lead);
    assert.ok(ticketRead.includes('quota tail update'), ticketRead);
    assert.ok(ticketRead.includes('唤醒额度：'), ticketRead);
    assert.equal(quotaSection(ticketRead).split('\n').length, 1);

    const multi = await call('room_list', {}, SESSION.backend);
    assert.ok(multi.includes('2 rooms:'), multi);
    const multiBlock = quotaSection(multi);
    assert.equal(multiBlock.split('\n').length, 1, multiBlock);
    assert.ok(!multiBlock.includes('本房 agent'), multiBlock);
    assertNoBanned(multiBlock, 'multi-room list quota block');
    assertNoMentions(multiBlock, 'multi-room list quota block');
  } finally {
    await deleteWakeState();
  }
});

await check('room_quota normal state is one line without guidance; warn, queued and limited add guidance', async () => {
  await deleteWakeState();
  try {
    await writeWakeState({ budget: { agent: 20, human: 1, force: 0, rooms: { [roomId]: 8 } } });
    const normal = await call('room_quota', {}, SESSION.lead);
    assert.equal(normal, '唤醒额度：宿主 0/60 · agent 20/100 · human 1/10 · force 0/10 · 本房 agent 8/40；排队 0。');
    assert.ok(!normal.includes('紧急事项可改为直接私聊'), normal);
    assert.ok(!normal.includes('@'), normal);
    assertNoBanned(normal, 'normal room_quota');
    assertNoSensitive(normal, 'normal room_quota');
    assertNoMentions(normal, 'normal room_quota');

    const now = Date.now();
    const events = (count) => Array.from({ length: count }, (_, index) => ({
      at: now - (count - 1 - index) * 500,
      kind: 'agent',
      outcome: 'accepted',
    }));

    // Host >= 80%.
    await writeWakeState({
      budget: { agent: 20, human: 1, force: 0, rooms: { [roomId]: 8 } },
      hostPrompt: { events: events(48) },
    });
    const warn = await call('room_quota', {}, SESSION.lead);
    assert.ok(warn.includes('唤醒额度：宿主 48/60（80%，接近上限）'), warn);
    assert.equal(warn.split('\n')[1], '紧急事项可改为直接私聊对方负责人，非紧急等待自动重试；在房间保留工单/文档记录。');
    assert.ok(warn.includes('session.list { leads: true }'), warn);
    assert.ok(warn.includes('session.send'), warn);
    assert.ok(warn.includes('唯一目标'), warn);
    assert.ok(warn.includes('不猜 sessionId'), warn);
    assert.ok(warn.includes('非保密'), warn);
    assert.ok(warn.includes('不能绕过权限'), warn);
    assert.ok(warn.includes('不要重复提醒'), warn);
    assert.ok(warn.includes('排队中的提及仍会在恢复后自动重试'), warn);
    assert.ok(warn.includes('（60/h）'), warn);
    assert.ok(!warn.includes('undefined'), warn);
    assertNoBanned(warn, 'warn room_quota');
    assertNoMentions(warn, 'warn room_quota');
    assertNoSensitive(warn, 'warn room_quota');
    assert.ok(Buffer.byteLength(warn, 'utf8') <= 2048, `room_quota warn output too long: ${Buffer.byteLength(warn, 'utf8')}`);

    // Current room >= 80%.
    await writeWakeState({ budget: { agent: 10, human: 1, force: 0, rooms: { [roomId]: 32 } } });
    const roomWarn = await call('room_quota', {}, SESSION.lead);
    assert.ok(roomWarn.includes('本房 agent 32/40（80%，接近上限）'), roomWarn);
    assert.ok(roomWarn.includes('紧急事项可改为直接私聊对方负责人'), roomWarn);

    // Queued mention with room full.
    await writeWakeState({
      budget: { agent: 60, human: 0, force: 0, rooms: { [roomId]: 40 } },
      pending: { [SESSION.backend]: [{ roomId, id: 'm_queue_probe', attempts: 0, reason: 'room-budget' }] },
    });
    const queued = await call('room_quota', {}, SESSION.lead);
    assert.ok(queued.includes('本房 agent 40/40（已满）'), queued);
    assert.ok(queued.includes('；排队 1。'), queued);
    assert.ok(queued.includes('紧急事项可改为直接私聊对方负责人'), queued);
    assert.ok(queued.includes('非紧急等待最早 '), queued);

    // Host full / limited.
    await writeWakeState({
      budget: { agent: 20, human: 0, force: 0, rooms: { [roomId]: 8 } },
      hostPrompt: { events: events(60) },
    });
    const full = await call('room_quota', {}, SESSION.lead);
    assert.match(full, /唤醒额度：宿主 60\/60（100%，已满，最早 \d{2}:\d{2} 自动重试）/);
    assert.ok(full.includes('紧急事项可改为直接私聊对方负责人'), full);
    assert.ok(!full.includes('undefined'), full);
    assertNoBanned(full, 'full room_quota');
    assertNoMentions(full, 'full room_quota');
    assertNoSensitive(full, 'full room_quota');
  } finally {
    await deleteWakeState();
  }
});

await check('room_quota is read-only, returns only rooms the caller belongs to, and accepts an optional room', async () => {
  await deleteWakeState();
  const store = await readStore();
  const leadRoom = store.rooms.find((room) => room.name === 'lead-room');
  assert.ok(leadRoom, 'lead-room should exist from the earlier hand-off check');
  const otherId = 'r_othersecret';
  const now = Date.now();
  await writeWakeState({
    budget: { agent: 55, human: 2, force: 3, rooms: { [roomId]: 20, [leadRoom.id]: 39, [otherId]: 40 } },
    pending: { [SESSION.backend]: [{ roomId: leadRoom.id, id: 'm_secret_pending', attempts: 0, reason: 'room-budget' }] },
    quota: {
      asOf: now,
      warnPercent: 80,
      hostPrompt: {
        used: 48,
        limit: 60,
        windowMs: 3_600_000,
        remaining: 12,
        nextAt: null,
        resetAt: null,
        limited: false,
        observedLimitAt: null,
      },
      pools: {
        agent: { used: 55, limit: 100, remaining: 45, percent: 55, full: false },
        human: { used: 2, limit: 10, remaining: 8, percent: 20, full: false },
        force: { used: 3, limit: 10, remaining: 7, percent: 30, full: false },
        total: { used: 60, limit: 120 },
      },
      rooms: {
        [roomId]: {
          roomId,
          agent: { used: 20, limit: 40 },
          queued: { mentions: 0, nextAt: null, reasons: [] },
          level: 'ok',
        },
        [leadRoom.id]: {
          roomId: leadRoom.id,
          agent: { used: 39, limit: 40 },
          queued: { mentions: 1, nextAt: now + 600_000, reasons: ['room-budget'] },
          level: 'full',
        },
        [otherId]: {
          roomId: otherId,
          agent: { used: 40, limit: 40 },
          queued: { mentions: 9, nextAt: now + 600_000, reasons: ['host-limit'] },
          level: 'host-limit',
        },
      },
      overallLevel: 'warn',
      queued: { mentions: 10, nextAt: null, hostLimited: false },
      guidance: { level: 'near-limit', text: 'must not be echoed verbatim' },
      secret: 'TOP SECRET SNAPSHOT FIELD',
    },
  });
  try {
    const beforeFiles = await snapshotFiles(tempDir);
    const beforeMessages = (await readRoomFile(roomId)).lines.length;
    let fetchCalls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      fetchCalls += 1;
      throw new Error('room_quota must not call the network');
    };
    try {
      const leadQuota = await call('room_quota', {}, SESSION.lead);
      const leadRoomQuota = await call('room_quota', { room: roomId }, SESSION.lead);
      const leadByName = await call('room_quota', { room: ROOM_NAME }, SESSION.lead);
      const deniedOther = await call('room_quota', { room: leadRoom.id }, SESSION.lead);
      const backendAll = await call('room_quota', {}, SESSION.backend);
      const backendOne = await call('room_quota', { room: leadRoom.name }, SESSION.backend);
      const outsider = await call('room_quota', {}, 'ses_outsider999');

      assert.ok(leadQuota.includes('唤醒额度：宿主 48/60（80%，接近上限）'), leadQuota);
      assert.ok(leadQuota.includes('本房 agent 20/40'), leadQuota);
      assert.ok(leadQuota.includes('；排队 0。'), leadQuota);
      assert.ok(leadQuota.includes('唯一目标'), leadQuota);
      assert.ok(!leadQuota.includes(leadRoom.name), leadQuota);
      assert.ok(!leadQuota.includes(leadRoom.id), leadQuota);
      assert.ok(!leadQuota.includes(otherId), leadQuota);
      assert.ok(!leadQuota.includes('TOP SECRET'), leadQuota);
      assert.ok(!leadQuota.includes('must not be echoed verbatim'), leadQuota);
      assertNoMentions(leadQuota, 'lead room_quota');
      assertNoBanned(leadQuota, 'lead room_quota');
      assertNoSensitive(leadQuota, 'lead room_quota');

      assert.equal(leadRoomQuota, leadByName, 'room name and room id should select the same room');
      assert.equal(leadQuota, leadRoomQuota, 'the only own room should match the all-rooms summary');

      assert.ok(deniedOther.startsWith('Agent Rooms: '), deniedOther);
      assert.ok(deniedOther.includes('no matching room among your rooms'), deniedOther);
      assert.ok(!deniedOther.includes(leadRoom.name), deniedOther);
      assert.ok(!deniedOther.includes(leadRoom.id), deniedOther);

      assert.ok(backendAll.includes('harness-room 20/40'), backendAll);
      assert.ok(backendAll.includes('lead-room 39/40（98%，接近上限）'), backendAll);
      assert.ok(backendAll.includes('；排队 1。'), backendAll);
      assert.ok(backendAll.includes('唯一目标'), backendAll);
      assert.ok(!backendAll.includes(otherId), backendAll);
      assert.ok(!backendAll.includes(leadRoom.id), backendAll);
      assert.ok(Buffer.byteLength(backendAll, 'utf8') <= 2048, `multi-room room_quota too long: ${Buffer.byteLength(backendAll, 'utf8')}`);
      assertNoMentions(backendAll, 'multi-room room_quota');
      assertNoBanned(backendAll, 'multi-room room_quota');

      assert.ok(backendOne.includes('本房 agent 39/40（98%，接近上限）'), backendOne);
      assert.ok(backendOne.includes('；排队 1。'), backendOne);
      assert.ok(!backendOne.includes(roomId), backendOne);
      assertNoMentions(backendOne, 'backend single room_quota');
      assertNoBanned(backendOne, 'backend single room_quota');

      assert.ok(outsider.startsWith('唤醒额度：宿主 48/60'), outsider);
      assert.ok(!outsider.includes('本房 agent'), outsider);
      assert.ok(!outsider.includes('harness-room'), outsider);
      assert.ok(!outsider.includes('lead-room'), outsider);
      assert.ok(!outsider.includes(otherId), outsider);

      assert.equal(fetchCalls, 0, 'room_quota must not call fetch or a host prompt method');
    } finally {
      globalThis.fetch = originalFetch;
    }
    const afterFiles = await snapshotFiles(tempDir);
    assert.deepEqual(afterFiles, beforeFiles, 'room_quota must not write or change any file');
    assert.equal((await readRoomFile(roomId)).lines.length, beforeMessages, 'room_quota must not append a message');
  } finally {
    await deleteWakeState();
  }
});

await check('quota output never includes session ids, secrets, or message text', async () => {
  await deleteWakeState();
  const secretText = 'SECRET_BODY_quota_check_9f2a';
  await call('room_post', { room: roomId, text: secretText }, SESSION.lead);
  const now = Date.now();
  const secretPath = 'C:/secret/quota/path';
  await writeWakeState({
    budget: { agent: 20, human: 1, force: 0, rooms: { [roomId]: 8 } },
    pending: { [SESSION.backend]: [{ roomId, id: 'm_pending_secret_77', attempts: 0, reason: 'room-budget' }] },
    secretToken: 'sk_test_secret_token',
    quota: {
      hostPrompt: {
        used: 0,
        limit: 60,
        windowMs: 3_600_000,
        nextAt: null,
        resetAt: null,
        limited: false,
        observedLimitAt: null,
        secret: 'sk_snapshot_secret',
      },
      pools: {
        agent: { used: 20, limit: 100, secret: 'token_should_not_leak' },
        human: { used: 1, limit: 10 },
        force: { used: 0, limit: 10 },
        total: { used: 21, limit: 120, message: secretText },
      },
      rooms: {
        [roomId]: {
          roomId,
          agent: { used: 8, limit: 40 },
          queued: { mentions: 1, nextAt: now + 600_000, reasons: ['room-budget'] },
          level: 'warn',
          message: secretText,
        },
      },
      message: secretText,
      token: 'secret-token-value',
      path: secretPath,
    },
  });
  try {
    const outputs = {
      room_quota: await call('room_quota', {}, SESSION.lead),
      room_quota_room: await call('room_quota', { room: roomId }, SESSION.lead),
      room_list: quotaSection(await call('room_list', {}, SESSION.lead)),
      room_read: quotaSection(await call('room_read', { room: roomId, since: 'start', limit: 1, markRead: false }, SESSION.lead)),
      room_post: quotaSection(await call('room_post', { room: roomId, text: 'quota leak probe' }, SESSION.lead)),
      ticket_list: quotaSection(await call('room_ticket_list', { room: roomId }, SESSION.lead)),
      ticket_read: quotaSection(await call('room_ticket_read', { room: roomId, ticket: '#1' }, SESSION.lead)),
    };
    for (const [name, text] of Object.entries(outputs)) {
      assertNoSensitive(text, `${name} quota output`);
      assert.ok(!text.includes(secretText), `${name} leaked message text:\n${text}`);
      assert.ok(!text.includes('secret-token-value'), `${name} leaked token:\n${text}`);
      assert.ok(!text.includes('sk_snapshot_secret'), `${name} leaked snapshot secret:\n${text}`);
      assert.ok(!text.includes('token_should_not_leak'), `${name} leaked pool extra field:\n${text}`);
      assert.ok(!text.includes('m_pending_secret_77'), `${name} leaked message id:\n${text}`);
      assert.ok(!text.includes(tempDir), `${name} leaked store path:\n${text}`);
      assert.ok(!text.includes(secretPath), `${name} leaked path:\n${text}`);
      assert.ok(!text.includes('undefined'), `${name} contains undefined:\n${text}`);
      assertNoMentions(text, `${name} quota output`);
      assertNoBanned(text, `${name} quota output`);
    }
  } finally {
    await deleteWakeState();
  }
});

await check('reading quota calls no host prompt method', async () => {
  await deleteWakeState();
  await writeWakeState({ budget: { agent: 20, human: 1, force: 0, rooms: { [roomId]: 8 } } });
  try {
    const before = await snapshotFiles(tempDir);
    let calls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      calls += 1;
      return new Response('{}');
    };
    try {
      const outputs = [
        await call('room_quota', {}, SESSION.lead),
        await call('room_quota', { room: roomId }, SESSION.lead),
        await call('room_list', {}, SESSION.lead),
        await call('room_ticket_list', { room: roomId }, SESSION.lead),
        await call('room_ticket_read', { room: roomId, ticket: '#1' }, SESSION.lead),
      ];
      for (const output of outputs) assert.ok(output.includes('唤醒额度：'), output);
    } finally {
      globalThis.fetch = originalFetch;
    }
    assert.equal(calls, 0, 'quota reads must not call host prompt methods or the network');
    assert.deepEqual(await snapshotFiles(tempDir), before, 'quota reads must not write to the store');
  } finally {
    await deleteWakeState();
  }
});

await check('tool descriptions include direct-chat boundaries and the room_quota schema', async () => {
  const guided = [
    'room_list',
    'room_post',
    'room_read',
    'room_add',
    'room_ticket_list',
    'room_ticket_read',
    'room_ticket_create',
    'room_ticket_update',
    'room_quota',
  ];
  const expected = [
    'session.send',
    'sessionId',
  ];
  for (const name of guided) {
    const tool = toolByName.get(name);
    assert.ok(tool, `${name} should be registered`);
    for (const phrase of expected) {
      assert.ok(tool.description.includes(phrase), `${name} description missing ${JSON.stringify(phrase)}:\n${tool.description}`);
    }
    assertNoMentions(tool.description, `${name} new guidance`);
    assertNoBanned(tool.description, `${name} description`);
  }
  const quotaTool = toolByName.get('room_quota');
  assert.ok(quotaTool.description.includes('Read-only'), quotaTool.description);
  assert.ok(quotaTool.description.includes('room_quota returns only the caller'), quotaTool.description);
  assert.equal(quotaTool.input.properties.room.description, '可选，房间名或 id；省略返回你所属全部房间的摘要');
  assert.deepEqual(quotaTool.input.required ?? [], []);
  assert.ok(toolByName.get('room_post').description.includes('0.4.0') || toolByName.get('room_post').description.includes('legacy'));
});

await check('wakeReceipt reports host-limit with nextAt and directs urgent matters to direct lead chat', async () => {
  await deleteWakeState();
  const now = Date.now();
  const events = Array.from({ length: 60 }, (_, index) => ({
    at: now - (59 - index) * 500,
    kind: 'agent',
    outcome: 'accepted',
  }));
  const expectedNextAt = events[0].at + 3_600_000 + 1_000;
  await writeWakeState({
    budget: { agent: 100, human: 0, force: 10 },
    hostPrompt: { events },
  });
  try {
    const content = await call('room_post', { room: roomId, text: 'host limit receipt @backend' }, SESSION.lead);
    const receipt = receiptJson(content);
    assert.equal(receipt.status, 'queued');
    assert.equal(receipt.reason, 'host-limit');
    assert.equal(receipt.retryAt, expectedNextAt);
    assert.deepEqual(receipt.hostPrompt, { used: 60, limit: 60, nextAt: expectedNextAt });
    const receiptLine = receiptText(content, 'queued');
    const when = new Date(expectedNextAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
    assert.equal(
      receiptLine,
      `Wake receipt: queued. 已排队，预计 ${when} 自动重试，不是已送达。原因：唤醒额度已满（60/60，OpenChamber 每小时共享上限）；紧急事项请直接私聊对方负责人，非紧急等待自动重试。`,
    );
    assertNoBanned(receiptLine, 'host-limit receipt');
    assertNoMentions(receiptLine, 'host-limit receipt');
    assert.ok(!receiptLine.includes('@'), receiptLine);
    assert.ok(!receiptLine.includes('宿主拒绝'), receiptLine);
    assert.ok(!receiptLine.includes('重试 5 次'), receiptLine);
    assert.ok(!receiptLine.includes('唤醒失败'), receiptLine);
    assert.ok(!receiptLine.includes('send-failed'), receiptLine);
    const quota = quotaSection(content);
    assert.ok(quota.includes('宿主 60/60（100%，已满，最早 '), quota);
    assert.ok(quota.includes('紧急事项可改为直接私聊对方负责人'), quota);
    assertNoBanned(quota, 'host-limit quota block');
    assertNoMentions(quota, 'host-limit quota block');

    const forceContent = await call('room_post', {
      room: roomId,
      text: 'host limit force receipt @backend',
      wake: 'now',
    }, SESSION.lead);
    const forceReceipt = receiptJson(forceContent);
    assert.equal(forceReceipt.status, 'queued');
    assert.equal(forceReceipt.reason, 'host-limit');
    assert.equal(forceReceipt.pool, 'force');
    assert.equal(forceReceipt.retryAt, receipt.retryAt);
  } finally {
    await deleteWakeState();
  }
});

await check('wake:"now" polling reports queued host-limit instead of delivered or send-failed', async () => {
  await deleteWakeState();
  const watcher = await fakeWakeService(roomId, { hostLimited: true });
  try {
    const content = await call('room_post', {
      room: roomId,
      text: 'receipt host limit wake now @backend',
      wake: 'now',
    }, SESSION.lead);
    const receipt = receiptJson(content);
    assert.equal(receipt.status, 'queued');
    assert.equal(receipt.reason, 'host-limit');
    assert.equal(receipt.pool, 'force');
    assert.ok(receipt.retryAt > Date.now(), JSON.stringify(receipt));
    assert.equal(receipt.hostPrompt.used, 60);
    assert.equal(receipt.hostPrompt.limit, 60);
    const receiptLine = receiptText(content, 'queued');
    assert.ok(receiptLine.includes('原因：唤醒额度已满（60/60，OpenChamber 每小时共享上限）'), receiptLine);
    assert.ok(!content.includes('send-failed'), content);
    assert.ok(!content.includes('"status":"delivered"'), content);
    assertNoBanned(content, 'host-limit wake-now');
    assertNoMentions(receiptLine, 'host-limit wake-now receipt');
  } finally {
    watcher.stop();
    await watcher.done;
    await deleteWakeState();
  }
});

await check('effective hostPromptLimit 30 renders 30 in receipts, quota blocks and guidance', async () => {
  await deleteWakeState();
  const now = Date.now();
  const events = Array.from({ length: 30 }, (_, index) => ({
    at: now - (29 - index) * 500,
    kind: 'agent',
    outcome: 'accepted',
  }));
  await writeWakeState({
    budget: { agent: 30, human: 0, force: 0, rooms: { [roomId]: 15 } },
    limits: { agentLimit: 100, roomLimit: 40, hostPromptLimit: 30, hostPromptWindowMs: 3_600_000, quotaWarnPercent: 80 },
    hostPrompt: { events },
  });
  try {
    const content = await call('room_post', { room: roomId, text: 'configured thirty @backend' }, SESSION.lead);
    const receiptLine = receiptText(content, 'queued');
    assert.ok(receiptLine.includes('原因：唤醒额度已满（30/30，OpenChamber 每小时共享上限）'), receiptLine);
    assert.ok(!receiptLine.includes('60'), receiptLine);
    const quota = quotaSection(content);
    assert.ok(quota.includes('宿主 30/30（100%，已满，最早 '), quota);
    assert.ok(!quota.includes('/60'), quota);
    const standalone = await call('room_quota', {}, SESSION.lead);
    assert.ok(standalone.includes('宿主 30/30'), standalone);
    assert.ok(standalone.includes('（30/h）'), standalone);
    assert.ok(!standalone.includes('（60/h）'), standalone);
    assert.ok(!standalone.includes('/60'), standalone);
  } finally {
    await deleteWakeState();
  }
});

await check('configured hostPromptLimit 30 via env renders 30 in tool descriptions, receipts and room_quota', async () => {
  const childRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-plugin30-'));
  try {
    const storeDir = path.join(childRoot, 'store');
    const leadsDir = path.join(childRoot, 'leads');
    await fs.mkdir(leadsDir, { recursive: true });
    await fs.writeFile(path.join(leadsDir, 'ses_thirtylead.md'), '# Lead brief\n', 'utf8');
    await fs.writeFile(path.join(leadsDir, 'ses_thirtybackend.md'), '# Lead brief\n', 'utf8');
    const scriptPath = path.join(childRoot, 'run.mjs');
    const script = [
      "import { promises as fs } from 'node:fs';",
      "import path from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      "const plugin = (await import(pathToFileURL(process.env.PLUGIN_PATH).href)).default;",
      'const tools = [];',
      'await plugin.setup({ tool: { transform: async (fn) => fn({ add: (tool) => tools.push(tool) }) } });',
      'const map = new Map(tools.map((tool) => [tool.name, tool]));',
      "const call = async (name, input, sessionID) => (await map.get(name).execute(input, { sessionID })).content;",
      "const lead = 'ses_thirtylead';",
      "const backend = 'ses_thirtybackend';",
      "const created = await call('room_create', { name: 'thirty-room', handle: 'lead' }, lead);",
      "const store = JSON.parse(await fs.readFile(path.join(process.env.OPENCHAMBER_AGENT_ROOMS_DIR, 'rooms.json'), 'utf8'));",
      'const roomId = store.rooms[0].id;',
      "const added = await call('room_add', { room: roomId, sessionId: backend, handle: 'backend' }, lead);",
      'const now = Date.now();',
      "await fs.writeFile(path.join(process.env.OPENCHAMBER_AGENT_ROOMS_DIR, 'wake-state.json'), JSON.stringify({",
      '  v: 1,',
      '  budget: { windowStart: now, agent: 30, human: 0, force: 0, rooms: { [roomId]: 15 } },',
      '  cursors: {}, skipped: 0, pending: {}, notices: {},',
      '  hostPrompt: { events: Array.from({ length: 30 }, (_, index) => ({ at: now - (29 - index) * 500, kind: "agent", outcome: "accepted" })) },',
      "}), 'utf8');",
      "const post = await call('room_post', { room: roomId, text: 'thirty check @backend' }, lead);",
      "const quota = await call('room_quota', {}, lead);",
      "console.log(JSON.stringify({ created: created.includes('Created #thirty-room'), added: added.includes('Added'), post, quota, quotaDescription: map.get('room_quota').description, postDescription: map.get('room_post').description }));",
    ].join('\n');
    await fs.writeFile(scriptPath, script, 'utf8');
    const stdout = execFileSync(process.execPath, [scriptPath], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        OPENCHAMBER_AGENT_ROOMS_DIR: storeDir,
        OPENCHAMBER_AGENT_ROOMS_LEADS_DIR: leadsDir,
        OPENCHAMBER_AGENT_ROOMS_HOST_PROMPT_LIMIT: '30',
        OPENCHAMBER_AGENT_ROOMS_RECEIPT_MS: '1500',
        PLUGIN_PATH: path.resolve('plugin/index.js'),
      },
      encoding: 'utf8',
    });
    const result = JSON.parse(stdout.trim().split('\n').filter(Boolean).pop());
    assert.equal(result.created, true, stdout);
    assert.equal(result.added, true, stdout);
    assert.ok(result.quotaDescription.includes('30/h'), result.quotaDescription);
    assert.ok(result.postDescription.includes('30/h'), result.postDescription);
    assert.ok(!/\b60\b/.test(result.quotaDescription), result.quotaDescription);
    assert.ok(!/\b60\b/.test(result.postDescription), result.postDescription);
    const receiptLine = receiptText(result.post, 'queued');
    assert.ok(receiptLine.includes('原因：唤醒额度已满（30/30，OpenChamber 每小时共享上限）'), receiptLine);
    assert.ok(!receiptLine.includes('60'), receiptLine);
    assert.ok(result.quota.startsWith('唤醒额度：宿主 30/30'), result.quota);
    assert.ok(result.quota.includes('（30/h）'), result.quota);
    assert.ok(!result.quota.includes('/60'), result.quota);
  } finally {
    await fs.rm(childRoot, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Summary

await check('0.4.0 off mode isolates agent actions, resolves same-room ids, and persists no session ids outside membership', async () => {
  const childRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-off-'));
  try {
    const storeDir = path.join(childRoot, 'store');
    const leadsDir = path.join(childRoot, 'leads');
    await fs.mkdir(leadsDir, { recursive: true });
    await fs.writeFile(path.join(leadsDir, 'ses_offlead.md'), '# Lead brief\n', 'utf8');
    await fs.writeFile(path.join(leadsDir, 'ses_offmember.md'), '# Lead brief\n', 'utf8');
    const scriptPath = path.join(childRoot, 'run.mjs');
    const script = [
      "import { promises as fs } from 'node:fs';",
      "import path from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      "const plugin = (await import(pathToFileURL(process.env.PLUGIN_PATH).href)).default;",
      'const registered = [];',
      'await plugin.setup({ tool: { transform: async (fn) => fn({ add: (tool) => registered.push(tool) }) } });',
      'const tools = new Map(registered.map((tool) => [tool.name, tool]));',
      "const call = async (name, input, sessionID) => (await tools.get(name).execute(input, { sessionID })).content;",
      "const lead = 'ses_offlead'; const peer = 'ses_offmember';",
      "const created = await call('room_create', { name: 'off-room', handle: 'owner' }, lead);",
      "const store = JSON.parse(await fs.readFile(path.join(process.env.OPENCHAMBER_AGENT_ROOMS_DIR, 'rooms.json'), 'utf8'));",
      'const roomId = store.rooms[0].id;',
      "const added = await call('room_add', { room: roomId, sessionId: peer, handle: 'peer' }, lead);",
      "const post = await call('room_post', { room: roomId, text: 'please act @peer' }, lead);",
      "const deniedWake = await call('room_post', { room: roomId, text: 'must not write @peer', wake: 'now' }, lead);",
      "const ticket = await call('room_ticket_create', { room: roomId, title: 'Off ticket', assignee: 'peer' }, lead);",
      "const ticketData = JSON.parse(await fs.readFile(path.join(process.env.OPENCHAMBER_AGENT_ROOMS_DIR, 'tickets', `${roomId}.json`), 'utf8'));",
      "const blocked = await call('room_ticket_update', { room: roomId, ticket: '#1', status: 'blocked' }, lead);",
      "const done = await call('room_ticket_update', { room: roomId, ticket: '#1', status: 'done' }, peer);",
      "const doc = await call('room_doc_write', { room: roomId, title: 'Privacy', content: 'No ids in metadata.' }, lead);",
      "const messagesFile = path.join(process.env.OPENCHAMBER_AGENT_ROOMS_DIR, 'messages', `${roomId}.jsonl`);",
      "const messagesRaw = await fs.readFile(messagesFile, 'utf8');",
      "const docIndexRaw = await fs.readFile(path.join(process.env.OPENCHAMBER_AGENT_ROOMS_DIR, 'workspace', roomId, 'index.json'), 'utf8');",
      "const before = await fs.readFile(messagesFile, 'utf8');",
      "const members = await call('room_members', { room: roomId }, lead);",
      "const after = await fs.readFile(messagesFile, 'utf8');",
      "const outsider = await call('room_members', { room: roomId }, 'ses_outsider');",
      "const list = await call('room_list', {}, lead);",
      "const quota = await call('room_quota', {}, lead);",
      "console.log(JSON.stringify({ created: created.includes('Created #off-room'), added, post, deniedWake, ticket, blocked, done, doc, ticketRaw: JSON.stringify(ticketData), messagesRaw, docIndexRaw, members, unchanged: before === after, outsider, list, quota, tools: registered.map(({ name, description }) => ({ name, description })) }));",
    ].join('\n');
    await fs.writeFile(scriptPath, script, 'utf8');
    const stdout = execFileSync(process.execPath, [scriptPath], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        OPENCHAMBER_AGENT_ROOMS_DIR: storeDir,
        OPENCHAMBER_AGENT_ROOMS_LEADS_DIR: leadsDir,
        OPENCHAMBER_AGENT_ROOMS_WAKE_AGENT_MODE: 'off',
        PLUGIN_PATH: path.resolve('plugin/index.js'),
      },
      encoding: 'utf8',
    });
    const result = JSON.parse(stdout.trim().split('\n').filter(Boolean).pop());
    assert.equal(result.created, true, stdout);
    assert.ok(result.added.includes('session.send') && result.added.includes('off-room') && result.added.includes('peer'), result.added);
    assert.ok(result.added.includes('silent') && !result.added.includes('ses_offmember joined'), result.added);
    assert.ok(result.post.includes('no agent wake was queued'), result.post);
    assert.ok(result.post.includes('peer -> ses_offmember'), result.post);
    assert.ok(result.deniedWake.includes('reserved for the human panel'), result.deniedWake);
    assert.ok(!result.deniedWake.includes('Posted to'), result.deniedWake);
    assert.ok(result.ticket.includes('peer -> ses_offmember'), result.ticket);
    assert.ok(result.blocked.includes('peer -> ses_offmember'), result.blocked);
    assert.ok(result.done.includes('owner -> ses_offlead'), result.done);
    assert.ok(result.members.includes('@peer') && result.members.includes('ses_offmember') && result.members.includes('(you)'), result.members);
    assert.ok(result.outsider.includes('no matching room among your current rooms'), result.outsider);
    assert.ok(!result.outsider.includes('ses_offmember'), result.outsider);
    assert.equal(result.unchanged, true, 'room_members must not write message history');
    assert.ok(result.list.includes('room owner') && result.list.includes('off-room'), result.list);
    assert.ok(result.quota.includes('用户提及 0/50') && result.quota.includes('审批/优先 0/60'), result.quota);
    for (const raw of [result.ticketRaw, result.messagesRaw, result.docIndexRaw]) {
      assert.equal(raw.includes('ses_'), false, 'persistent ticket/message/document metadata must contain no session ids');
    }
    for (const message of JSON.parse(`[${result.messagesRaw.trim().split('\n').join(',')}]`)) {
      assert.equal(message.wake, undefined);
      assert.equal(message.systemWake, undefined);
      if (message.text.includes('Ticket #') || message.text.includes('please act')) {
        if (message.text.includes('please act')) {
          assert.equal(message.silent, undefined, 'room_post remains visible in the room while avoiding extension wake');
        } else {
          assert.equal(message.silent, true, `off-mode ticket event must be silent: ${message.text}`);
        }
      }
    }
    const roomAddDescription = result.tools.find((tool) => tool.name === 'room_add')?.description ?? '';
    assert.ok(roomAddDescription.includes('default off mode') && roomAddDescription.includes('silent'), roomAddDescription);
  } finally {
    await fs.rm(childRoot, { recursive: true, force: true });
  }
});

await check('plugin ticket edits reject private text before writing history', async () => {
  const before = await snapshotFiles(tempDir);
  for (const field of ['title', 'description', 'comment']) {
    const response = await call('room_ticket_update', { room: roomId, ticket: ticketId, [field]: 'private ses_Private123' }, SESSION.lead);
    assert.match(response, /must not contain a session ID/);
    assert.equal(response.includes('ses_Private123'), false);
    assert.deepEqual(await snapshotFiles(tempDir), before);
  }
});

await check('plugin direct writes reject complete session tokens without changing persisted files', async () => {
  const before = await snapshotFiles(tempDir);
  const cases = [
    ['room_post', { text: 'private ses_Private123' }],
    ['room_doc_write', { title: 'private ses_Private123', content: 'safe' }],
    ['room_doc_write', { title: 'Privacy probe', content: 'private ses_Private123' }],
    ['room_doc_write', { title: 'Privacy probe', content: 'safe', summary: 'private ses_Private123' }],
    ['room_ticket_create', { title: 'private ses_Private123' }],
    ['room_ticket_create', { title: 'Privacy probe', description: 'private ses_Private123' }],
    ['room_approval_request', { kind: 'inquiry', title: 'private ses_Private123' }],
    ['room_approval_request', { kind: 'inquiry', title: 'Privacy probe', body: 'private ses_Private123' }],
    ['room_approval_request', { kind: 'inquiry', title: 'Privacy probe', options: [{ value: 'ses_Private123', label: 'safe' }] }],
    ['room_approval_request', { kind: 'inquiry', title: 'Privacy probe', options: [{ value: 'safe', label: 'private ses_Private123' }] }],
    ['room_approval_request', { kind: 'inquiry-group', title: 'Privacy probe', questions: [{ id: 'q1', prompt: 'private ses_Private123', kind: 'text', required: true, allowNA: false }] }],
    ['room_approval_request', { kind: 'inquiry-group', title: 'Privacy probe', questions: [{ id: 'q1', prompt: 'safe', kind: 'choice', required: true, allowNA: false, options: [{ value: 'safe', label: 'private ses_Private123' }] }] }],
  ];
  for (const [tool, input] of cases) {
    const response = await call(tool, { room: roomId, ...input }, SESSION.lead);
    assert.match(response, /must not contain a session ID/, `${tool}: ${response}`);
    assert.equal(response.includes('ses_Private123'), false);
    assert.deepEqual(await snapshotFiles(tempDir), before, `${tool} rejection changed persisted files`);
  }
  const accepted = await call('room_post', { room: roomId, text: 'keep ses_document_body_marker' }, SESSION.lead);
  assert.match(accepted, /Posted/);
  assert.equal((await readRoomFile(roomId)).messages.at(-1).text, 'keep ses_document_body_marker');
});

await check('#58 H3 room_post filters the author self-mention without changing text, wake targets, or quota', async () => {
  const created = await call('room_create', { name: 'guards-h3-room', handle: 'ann' }, SESSION.lead);
  assert.ok(created.includes('Created #guards-h3-room'), created);
  const store = await readStore();
  const guardRoom = store.rooms.find((entry) => entry.name === 'guards-h3-room');
  assert.ok(guardRoom, 'guards-h3-room missing');
  const guardRoomId = guardRoom.id;
  assert.ok((await call('room_add', { room: guardRoomId, sessionId: SESSION.backend, handle: 'anna' }, SESSION.lead)).includes('Added'));
  assert.ok((await call('room_add', { room: guardRoomId, sessionId: SESSION.qa, handle: 'bob' }, SESSION.lead)).includes('Added'));

  await deleteWakeState();
  const text = '@ann and @ANN note';
  const selfOnly = await call('room_post', { room: guardRoomId, text, mentions: ['ann', 'ANN'] }, SESSION.lead);
  assert.ok(selfOnly.includes('Posted to #guards-h3-room as @ann'), selfOnly);
  assert.ok(selfOnly.includes('No members were mentioned; nobody will be woken.'), selfOnly);
  assert.ok(!selfOnly.includes('Mentioned:'), selfOnly);
  assert.ok(!selfOnly.includes('Wake receipt'), selfOnly);
  assert.ok(quotaSection(selfOnly).includes('排队 0'), quotaSection(selfOnly));
  let last = (await readRoomFile(guardRoomId)).messages.at(-1);
  assert.equal(last.text, text, 'self filtering must not change the stored body text');
  assert.deepEqual(last.mentions, [], 'self mentions must not be recorded');
  assert.equal(last.author.handle, 'ann');
  assert.equal(last.wake, undefined);
  assert.equal(last.systemWake, undefined);
  await assert.rejects(fs.access(wakeFile), 'a self-only mention must not queue or touch wake state');

  const explicitSelf = await call('room_post', { room: guardRoomId, text: 'Explicit self only', mentions: ['aNn'] }, SESSION.lead);
  assert.ok(explicitSelf.includes('No members were mentioned'), explicitSelf);
  last = (await readRoomFile(guardRoomId)).messages.at(-1);
  assert.equal(last.text, 'Explicit self only');
  assert.deepEqual(last.mentions, [], 'explicit self mentions are filtered case-insensitively');

  const boundary = await call('room_post', { room: guardRoomId, text: 'Boundary @Anna vs @ANN vs @ann_extra' }, SESSION.lead);
  assert.ok(boundary.includes('Mentioned: @anna'), boundary);
  assert.ok(boundary.includes('Not in the room: @ann_extra'), boundary);
  last = (await readRoomFile(guardRoomId)).messages.at(-1);
  assert.equal(last.text, 'Boundary @Anna vs @ANN vs @ann_extra');
  assert.deepEqual(last.mentions, ['anna'], 'handle boundary keeps @anna and drops only the exact self handle');

  const grouped = await call('room_post', {
    room: guardRoomId,
    text: '@ann @anna @bob @user heads-up',
    mentions: ['ANN'],
  }, SESSION.lead);
  assert.ok(grouped.includes('Mentioned: @anna, @bob'), grouped);
  assert.ok(grouped.includes('Addressed the user (@user)'), grouped);
  last = (await readRoomFile(guardRoomId)).messages.at(-1);
  assert.equal(last.text, '@ann @anna @bob @user heads-up');
  assert.deepEqual(last.mentions, ['anna', 'bob', 'user'], 'self does not consume either of the two other recipient slots and @user is preserved');

  const broadcast = await call('room_post', { room: guardRoomId, text: 'Broadcast @everyone' }, SESSION.lead);
  assert.ok(broadcast.includes('Mentioned: @anna, @bob'), broadcast);
  last = (await readRoomFile(guardRoomId)).messages.at(-1);
  assert.deepEqual(last.mentions, ['everyone']);

  const everyoneRoom = await call('room_create', { name: 'guards-everyone-room', handle: 'everyone' }, SESSION.lead);
  assert.ok(everyoneRoom.includes('Created #guards-everyone-room'), everyoneRoom);
  const everyoneRoomId = (await readStore()).rooms.find((entry) => entry.name === 'guards-everyone-room').id;
  assert.ok((await call('room_add', { room: everyoneRoomId, sessionId: SESSION.backend, handle: 'peer' }, SESSION.lead)).includes('Added'));
  const everyoneByEveryone = await call('room_post', { room: everyoneRoomId, text: '@everyone hi @everyone' }, SESSION.lead);
  assert.ok(everyoneByEveryone.includes('Mentioned: @peer'), everyoneByEveryone);
  last = (await readRoomFile(everyoneRoomId)).messages.at(-1);
  assert.equal(last.text, '@everyone hi @everyone');
  assert.deepEqual(last.mentions, ['everyone'], '@everyone is never filtered even when the author handle is everyone');
});

await check('#58 H3 off-mode room_post keeps both other recipients when the author also mentions itself', async () => {
  const childRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-h3-'));
  try {
    const storeDir = path.join(childRoot, 'store');
    const leadsDir = path.join(childRoot, 'leads');
    await fs.mkdir(leadsDir, { recursive: true });
    for (const id of ['ses_guardowner', 'ses_guardpeer1', 'ses_guardpeer2']) {
      await fs.writeFile(path.join(leadsDir, `${id}.md`), '# Lead brief\n', 'utf8');
    }
    const scriptPath = path.join(childRoot, 'run.mjs');
    const script = [
      "import { promises as fs } from 'node:fs';",
      "import path from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      "const plugin = (await import(pathToFileURL(process.env.PLUGIN_PATH).href)).default;",
      'const registered = [];',
      'await plugin.setup({ tool: { transform: async (fn) => fn({ add: (tool) => registered.push(tool) }) } });',
      'const tools = new Map(registered.map((tool) => [tool.name, tool]));',
      "const call = async (name, input, sessionID) => (await tools.get(name).execute(input, { sessionID })).content;",
      "const owner = 'ses_guardowner'; const peer1 = 'ses_guardpeer1'; const peer2 = 'ses_guardpeer2';",
      "await call('room_create', { name: 'guards-offroom', handle: 'owner' }, owner);",
      "const store = JSON.parse(await fs.readFile(path.join(process.env.OPENCHAMBER_AGENT_ROOMS_DIR, 'rooms.json'), 'utf8'));",
      'const roomId = store.rooms[0].id;',
      "await call('room_add', { room: roomId, sessionId: peer1, handle: 'peer1' }, owner);",
      "await call('room_add', { room: roomId, sessionId: peer2, handle: 'peer2' }, owner);",
      "const text = '@owner @peer1 @peer2 @user please act';",
      "const post = await call('room_post', { room: roomId, text, mentions: ['OWNER'] }, owner);",
      "const raw = await fs.readFile(path.join(process.env.OPENCHAMBER_AGENT_ROOMS_DIR, 'messages', `${roomId}.jsonl`), 'utf8');",
      "const messages = raw.trim().split('\\n').map((line) => JSON.parse(line));",
      "console.log(JSON.stringify({ post, text, last: messages[messages.length - 1] }));",
    ].join('\n');
    await fs.writeFile(scriptPath, script, 'utf8');
    const stdout = execFileSync(process.execPath, [scriptPath], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        OPENCHAMBER_AGENT_ROOMS_DIR: storeDir,
        OPENCHAMBER_AGENT_ROOMS_LEADS_DIR: leadsDir,
        OPENCHAMBER_AGENT_ROOMS_WAKE_AGENT_MODE: 'off',
        PLUGIN_PATH: path.resolve('plugin/index.js'),
      },
      encoding: 'utf8',
    });
    const result = JSON.parse(stdout.trim().split('\n').filter(Boolean).pop());
    assert.equal(result.last.text, result.text, 'off-mode text must stay unchanged');
    assert.deepEqual(result.last.mentions, ['peer1', 'peer2', 'user'], 'self mention is not recorded; both peers and @user remain');
    assert.ok(result.post.includes('Mentioned: @peer1, @peer2.'), result.post);
    assert.ok(result.post.includes('peer1 -> ses_guardpeer1'), result.post);
    assert.ok(result.post.includes('peer2 -> ses_guardpeer2'), result.post);
    assert.ok(!result.post.includes('owner -> '), result.post);
    assert.ok(result.post.includes('Addressed the user (@user)'), result.post);
    assert.ok(result.post.includes('每次最多通知 2 人'), result.post);
  } finally {
    await fs.rm(childRoot, { recursive: true, force: true });
  }
});

await check('#59 H4 four write paths reject bare session ID tokens with one hint and no partial writes', async () => {
  const baselineDoc = await call('room_doc_write', {
    room: roomId,
    title: 'H4 baseline document',
    content: 'clean body',
  }, SESSION.lead);
  assert.ok(baselineDoc.includes('Stored "H4 baseline document"'), baselineDoc);
  const docIndexPath = path.join(tempDir, 'workspace', roomId, 'index.json');
  const baselineDocEntry = JSON.parse(await fs.readFile(docIndexPath, 'utf8')).docs.find((doc) => doc.title === 'H4 baseline document');
  assert.ok(baselineDocEntry, 'H4 baseline document missing');

  const baselineTicketResponse = await call('room_ticket_create', {
    room: roomId,
    title: 'H4 baseline ticket',
    description: 'clean description',
  }, SESSION.lead);
  assert.ok(baselineTicketResponse.includes('Created #'), baselineTicketResponse);
  const ticketsPath = path.join(tempDir, 'tickets', `${roomId}.json`);
  const baselineTicket = JSON.parse(await fs.readFile(ticketsPath, 'utf8')).tickets.find((ticket) => ticket.title === 'H4 baseline ticket');
  assert.ok(baselineTicket, 'H4 baseline ticket missing');

  assert.equal(BARE_SESSION_ID_RE.test('ses_a1B2c3D4e5'), true, '10 alphanumerics after ses_ must match the bare token rule');
  assert.equal(BARE_SESSION_ID_RE.test('ses_a1B2c3D4e'), false, '9 alphanumerics do not match the bare token regex');

  const token = 'ses_AbCdEf1234567890';
  const boundaryToken = 'ses_a1B2c3D4e5';
  const shortToken = 'ses_Reason123';
  const cases = [
    ['room_post message', 'room_post', { text: `please ask ${token}` }, token],
    ['room_post exact-10 boundary', 'room_post', { text: `请私聊（${boundaryToken}）` }, boundaryToken],
    ['room_post legacy short complete token', 'room_post', { text: `legacy short ${shortToken}` }, shortToken],
    ['room_doc_write title', 'room_doc_write', { title: `doc ${token}`, content: 'safe' }, token],
    ['room_doc_write content', 'room_doc_write', { title: 'H4 doc content', content: `body ${token}` }, token],
    ['room_doc_write summary', 'room_doc_write', { title: 'H4 doc summary', content: 'safe body', summary: `summary ${token}` }, token],
    ['room_doc_write update content', 'room_doc_write', { doc: baselineDocEntry.id, content: `updated ${token}` }, token],
    ['room_doc_write update summary', 'room_doc_write', { doc: baselineDocEntry.id, content: 'clean update', summary: `bad ${token}` }, token],
    ['room_ticket_create title', 'room_ticket_create', { title: `ticket ${token}`, description: 'safe' }, token],
    ['room_ticket_create description', 'room_ticket_create', { title: 'H4 ticket description', description: `desc ${token}` }, token],
    ['room_ticket_update title', 'room_ticket_update', { ticket: baselineTicket.id, title: `renamed ${token}` }, token],
    ['room_ticket_update description', 'room_ticket_update', { ticket: baselineTicket.id, description: `new desc ${token}` }, token],
    ['room_ticket_update comment', 'room_ticket_update', { ticket: baselineTicket.id, comment: `note ${token}` }, token],
    ['room_ticket_update mixed fields', 'room_ticket_update', { ticket: baselineTicket.id, status: 'doing', title: 'Renamed cleanly', comment: `bad ${token}` }, token],
  ];
  const before = await snapshotFiles(tempDir);
  for (const [label, tool, input, rejectedToken] of cases) {
    const response = await call(tool, { room: roomId, ...input }, SESSION.lead);
    assert.ok(response.startsWith('Agent Rooms: '), `${label}: ${response}`);
    assert.ok(response.includes('must not contain a session ID.'), `${label}: ${response}`);
    assert.ok(response.includes('Use a role name, ticket number, or document id instead'), `${label}: ${response}`);
    for (const hint of ['角色名', '工单号', '文档号']) {
      assert.ok(response.includes(hint), `${label} missing hint ${hint}: ${response}`);
    }
    assert.equal(response.includes(rejectedToken), false, `${label} must not echo the rejected token`);
    assert.deepEqual(await snapshotFiles(tempDir), before, `${label} rejection must leave every persisted file unchanged`);
  }
  const ticketAfterReject = JSON.parse(await fs.readFile(ticketsPath, 'utf8')).tickets.find((ticket) => ticket.id === baselineTicket.id);
  assert.equal(ticketAfterReject.status, 'open', 'mixed-field rejection must not apply an earlier field');
  assert.equal(ticketAfterReject.title, 'H4 baseline ticket');
  assert.equal(ticketAfterReject.version, baselineTicket.version);

  const safePostText = 'Safe [SESSION_ID] and ses_document_body_marker';
  const safePost = await call('room_post', { room: roomId, text: safePostText }, SESSION.lead);
  assert.ok(safePost.includes('Posted to #'), safePost);
  assert.equal((await readRoomFile(roomId)).messages.at(-1).text, safePostText);

  const safeDoc = await call('room_doc_write', {
    room: roomId,
    title: 'Safe doc [SESSION_ID]',
    content: 'body [SESSION_ID] ses_document_body_marker',
    summary: 'summary [SESSION_ID]',
  }, SESSION.lead);
  assert.ok(safeDoc.includes('Stored "Safe doc [SESSION_ID]"'), safeDoc);
  const safeDocEntry = JSON.parse(await fs.readFile(docIndexPath, 'utf8')).docs.find((doc) => doc.title === 'Safe doc [SESSION_ID]');
  assert.ok(safeDocEntry, 'safe placeholder document missing');
  assert.equal(
    await fs.readFile(path.join(tempDir, 'workspace', roomId, `${safeDocEntry.id}.md`), 'utf8'),
    'body [SESSION_ID] ses_document_body_marker',
  );

  const safeTicket = await call('room_ticket_create', {
    room: roomId,
    title: 'Safe ticket [SESSION_ID]',
    description: 'desc [SESSION_ID] ses_document_body_marker',
  }, SESSION.lead);
  assert.ok(safeTicket.includes('Created #'), safeTicket);
  const safeTicketEntry = JSON.parse(await fs.readFile(ticketsPath, 'utf8')).tickets.find((ticket) => ticket.title === 'Safe ticket [SESSION_ID]');
  assert.ok(safeTicketEntry, 'safe placeholder ticket missing');
  assert.equal(safeTicketEntry.description, 'desc [SESSION_ID] ses_document_body_marker');

  const safeUpdate = await call('room_ticket_update', {
    room: roomId,
    ticket: baselineTicket.id,
    comment: 'note [SESSION_ID] ses_document_body_marker',
  }, SESSION.lead);
  assert.ok(safeUpdate.includes('Updated #'), safeUpdate);
  assert.ok(JSON.parse(await fs.readFile(ticketsPath, 'utf8')).tickets
    .find((ticket) => ticket.id === baselineTicket.id).events.at(-1).text.includes('[SESSION_ID] ses_document_body_marker'));
});

await check('#60 H5 question-mark thresholds and exemptions are explicit', async () => {
  const triple = inspectQuestionMarkGarbling('???');
  assert.equal(triple.garbled, true);
  assert.equal(triple.longestRun, 3);
  assert.equal(triple.questionMarks, 3);
  assert.equal(triple.visibleChars, 3);
  assert.equal(triple.ratio, 1);

  const exactRatio = inspectQuestionMarkGarbling(`${'a'.repeat(27)}???`);
  assert.equal(exactRatio.visibleChars, 30);
  assert.equal(exactRatio.ratio, 0.1);
  assert.equal(exactRatio.garbled, true, 'run 3 at exactly 10% question ratio is rejected');

  const belowRatio = inspectQuestionMarkGarbling(`${'a'.repeat(28)}???`);
  assert.equal(belowRatio.visibleChars, 31);
  assert.ok(belowRatio.ratio < 0.1);
  assert.equal(belowRatio.garbled, false, 'run 3 below 10% ratio is accepted');

  const hardRun = inspectQuestionMarkGarbling(`${'a'.repeat(40)}????`);
  assert.equal(hardRun.longestRun, 4);
  assert.ok(hardRun.ratio < 0.1);
  assert.equal(hardRun.garbled, true, 'run 4 is always rejected');

  const densePairs = inspectQuestionMarkGarbling('?? ?? ??');
  assert.equal(densePairs.longestRun, 2);
  assert.equal(densePairs.questionMarks, 6);
  assert.equal(densePairs.garbled, true, 'dense >=4 question marks with >=50% ratio and a ?? run is rejected');

  const double = inspectQuestionMarkGarbling('What?? Really??');
  assert.equal(double.longestRun, 2);
  assert.equal(double.garbled, false);

  const single = inspectQuestionMarkGarbling('你好吗？ Is it ready?');
  assert.equal(single.longestRun, 1);
  assert.equal(single.garbled, false);

  const fullwidth = inspectQuestionMarkGarbling('真的吗？？？');
  assert.equal(fullwidth.longestRun, 3);
  assert.equal(fullwidth.garbled, true, 'fullwidth ？ runs count the same as ASCII ?');

  for (const exempt of [
    'https://example.com/search?q=???',
    'See /api/search?q=??? now',
    'example.com/search?q=???',
    '`a???b`',
    '``a ` ??? b``',
    '```\n???\n```',
    '~~~\n???\n~~~',
    '<code>???</code>',
    '<pre>???</pre>',
    '```js\nconst x = "????";\n```',
  ]) {
    assert.equal(inspectQuestionMarkGarbling(exempt).garbled, false, `exempt text was flagged: ${exempt}`);
  }
  assert.equal(inspectQuestionMarkGarbling('see https://x.test/?q=??? 乱码???').garbled, true, 'real garble outside an exempt URL is still caught');
});

await check('#60 H5 room_post rejects garbled question marks and accepts normal questions, URLs, and code', async () => {
  const tokensForReject = [
    '???',
    '请检查???接口返回',
    'Hello???',
    '接口返回??????',
    '真的吗？？？',
    '?? ?? ??',
    `${'a'.repeat(27)}???`,
    `${'a'.repeat(40)}????`,
    '正常文字 https://example.com/search?q=??? 后面出现乱码???',
  ];
  const before = await snapshotFiles(tempDir);
  for (const text of tokensForReject) {
    const response = await call('room_post', { room: roomId, text }, SESSION.lead);
    assert.ok(response.startsWith('Agent Rooms: '), `${JSON.stringify(text)}: ${response}`);
    assert.ok(response.includes('garbled'), `${JSON.stringify(text)}: ${response}`);
    assert.ok(response.includes('encoding'), `${JSON.stringify(text)}: ${response}`);
    assert.ok(response.includes('编码乱码'), `${JSON.stringify(text)}: ${response}`);
    assert.deepEqual(await snapshotFiles(tempDir), before, `garbled rejection changed persisted files: ${JSON.stringify(text)}`);
  }

  const accepted = [
    '这个接口现在可用吗？',
    'Is the API ready? Please confirm.',
    'Ready? Verified? Ship it?',
    'Really??',
    'What?? Really??',
    'Use a ?? b nullish fallback',
    'pattern \\?\\?\\? escaped',
    'Check https://example.com/search?q=???&lang=zh for details',
    'Open https://example.com/?q=??? now?',
    'Relative /api/search?q=??? is fine',
    'Domain example.com/search?q=??? is fine',
    'Inline `a???b` stays code',
    'Block:\n```js\nconst q = "???"; // ????\n```\nDone.',
    'Tilde:\n~~~\n???\n~~~\nDone.',
    'HTML <code>x???y</code> stays ok',
    `${'a'.repeat(28)}???`,
  ];
  for (const text of accepted) {
    const response = await call('room_post', { room: roomId, text }, SESSION.lead);
    assert.ok(response.includes('Posted to #'), `${JSON.stringify(text)}: ${response}`);
    assert.equal((await readRoomFile(roomId)).messages.at(-1).text, text, `accepted text must be stored unchanged: ${JSON.stringify(text)}`);
  }
});

// ---------------------------------------------------------------------------
// v0.5.2: ticket due times and document binding / archive

const V052_DUE_FORMAT_ERROR = 'due must be an ISO-8601 timestamp with timezone offset, local "YYYY-MM-DD HH:00", "none", "" or null to clear, or omitted to keep it.';
const V052_DUE_RANGE_ERROR = 'due must be a safe integer timestamp between 2000-01-01 and 2100-01-01.';
const v052DueLocalError = (value) => `due local time "${value}" is nonexistent or ambiguous in the host timezone. Use an ISO-8601 timestamp with an explicit offset.`;
const v052Pad = (value, width = 2) => String(value).padStart(width, '0');
const v052DueText = (ts) => {
  const date = new Date(ts);
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  return `${v052Pad(date.getFullYear(), 4)}-${v052Pad(date.getMonth() + 1)}-${v052Pad(date.getDate())} `
    + `${v052Pad(date.getHours())}:${v052Pad(date.getMinutes())} `
    + `(UTC${sign}${v052Pad(Math.floor(abs / 60))}:${v052Pad(abs % 60)})`;
};
const v052LocalTime = (year, month, day, hour) => new Date(year, month - 1, day, hour, 0, 0, 0).getTime();
const v052TicketsFile = (room) => path.join(tempDir, 'tickets', `${room}.json`);
const v052DocIndexFile = (room) => path.join(tempDir, 'workspace', room, 'index.json');
const v052ReadTickets = async (room) => JSON.parse(await fs.readFile(v052TicketsFile(room), 'utf8'));
const v052ReadDocIndex = async (room) => JSON.parse(await fs.readFile(v052DocIndexFile(room), 'utf8'));
const v052DocEvents = (messages) => messages.filter((message) => (
  message.author?.kind === 'system' && String(message.text ?? '').startsWith('Document "')
));
const v052SystemWakes = (messages) => messages.filter((message) => message.systemWake !== undefined);
const v052FormatBytes = (bytes) => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};
let v052RoomId = '';

await check('v0.5.2: plugin schemas and descriptions match the due/docs contract', async () => {
  const docsTool = toolByName.get('room_docs');
  const writeTool = toolByName.get('room_doc_write');
  const createTool = toolByName.get('room_ticket_create');
  const updateTool = toolByName.get('room_ticket_update');
  assert.ok(docsTool && writeTool && createTool && updateTool);
  assert.equal(
    docsTool.input.properties.archived.description,
    `List archived documents instead of active documents. Default false (active only). Output includes active/archived/total counts and each document's ticket and archived state.`,
  );
  assert.equal(docsTool.input.properties.archived.type, 'boolean');
  assert.equal(createTool.input.properties.due.anyOf.some((entry) => entry.type === 'string'), true);
  assert.equal(createTool.input.properties.due.anyOf.some((entry) => entry.type === 'null'), true);
  assert.equal(
    createTool.input.properties.due.description,
    `Optional due time. Use an ISO-8601 timestamp with timezone offset (e.g. 2026-12-27T18:00:00+08:00) or local "YYYY-MM-DD HH:00" in the host timezone. Omit, null, "none" or "" for no due time.`,
  );
  assert.equal(updateTool.input.properties.due.anyOf.some((entry) => entry.type === 'string'), true);
  assert.equal(updateTool.input.properties.due.anyOf.some((entry) => entry.type === 'null'), true);
  assert.equal(
    updateTool.input.properties.due.description,
    `New due time: ISO-8601 with timezone offset, local "YYYY-MM-DD HH:00", "none", "" or null to clear. Omit to keep the current due time.`,
  );
  assert.equal(
    writeTool.input.properties.ticket.description,
    `Bind this document to a ticket: "#12", "t_...", or "none"/"" to unbind. Each document belongs to at most one ticket; binding to a done/cancelled ticket archives it.`,
  );
  assert.equal(writeTool.input.properties.archived.type, 'boolean');
  assert.equal(
    writeTool.input.properties.archived.description,
    `Manually archive (true) or restore (false) an unbound document. Manual archive is rejected for documents bound to a ticket; their archive state follows the ticket. Not accepted when creating a new document.`,
  );
  assert.equal(
    writeTool.input.properties.content.description,
    `Document body, Markdown or plain text, up to 256 KB. Required for a new document. On an existing document, omit content and pass only ticket/archived to update metadata without bumping rev; changes to content, title, summary or format always bump rev by 1.`,
  );
  assert.deepEqual(writeTool.input.required, ['room']);

  const created = await call('room_create', { name: 'v052-plugin-room', handle: 'lead' }, SESSION.lead);
  assert.ok(created.includes('Created #v052-plugin-room'), created);
  const added = await call('room_add', { room: 'v052-plugin-room', sessionId: SESSION.backend, handle: 'backend' }, SESSION.lead);
  assert.ok(added.includes(`Added ${SESSION.backend} as @backend`), added);
  const store = await readStore();
  v052RoomId = store.rooms.find((room) => room.name === 'v052-plugin-room')?.id ?? '';
  assert.ok(v052RoomId, 'v052-plugin-room missing from rooms.json');
});

await check('v0.5.2: room_ticket_create accepts due forms, applies the closed range and writes no due event', async () => {
  const room = v052RoomId;
  const accepted = [
    ['2026-12-27T18:00:00+08:00', Date.UTC(2026, 11, 27, 10, 0, 0)],
    ['2026-12-27T10:00Z', Date.UTC(2026, 11, 27, 10, 0, 0)],
    ['2026-12-27T18:00+0800', Date.UTC(2026, 11, 27, 10, 0, 0)],
    ['2026-12-27T18:00:17+08:00', Date.UTC(2026, 11, 27, 10, 0, 17)],
    ['2026-12-27T18:00:17.123+08:00', Date.UTC(2026, 11, 27, 10, 0, 17, 123)],
    ['2026-12-27T18:00:17.5+08:00', Date.UTC(2026, 11, 27, 10, 0, 17, 500)],
    ['2000-01-01T00:00:00Z', 946684800000],
    ['2100-01-01T00:00:00Z', 4102444800000],
  ];
  for (let index = 0; index < accepted.length; index += 1) {
    const [due, expected] = accepted[index];
    const title = `v052 due accept ${index}`;
    const response = await call('room_ticket_create', { room, title, due }, SESSION.backend);
    assert.ok(response.includes('Created #'), `${due}: ${response}`);
    assert.ok(response.includes(`, due ${v052DueText(expected)}`), `${due}: ${response}`);
    const store = await v052ReadTickets(room);
    const ticket = store.tickets.find((entry) => entry.title === title);
    assert.ok(ticket, `${due}: ticket missing`);
    assert.equal(ticket.dueAt, expected, `${due} dueAt mismatch`);
    assert.deepEqual(ticket.events.map((event) => event.kind), ['created'], 'create must not add a due event');
  }

  const localMs = v052LocalTime(2026, 12, 27, 18);
  const localResponse = await call('room_ticket_create', { room, title: 'v052 due accept local', due: '2026-12-27 18:00' }, SESSION.backend);
  assert.ok(localResponse.includes('Created #'), localResponse);
  assert.ok(localResponse.includes(`, due ${v052DueText(localMs)}`), localResponse);
  const localTicket = (await v052ReadTickets(room)).tickets.find((entry) => entry.title === 'v052 due accept local');
  assert.equal(localTicket.dueAt, localMs, 'local due should map to the host local hour');
  assert.deepEqual(localTicket.events.map((event) => event.kind), ['created']);

  const clearForms = [
    ['null', null],
    ['empty', ''],
    ['none', 'none'],
    ['omitted', undefined],
  ];
  for (const [label, due] of clearForms) {
    const title = `v052 due unset ${label}`;
    const input = { room, title };
    if (due !== undefined) input.due = due;
    const response = await call('room_ticket_create', input, SESSION.backend);
    assert.ok(response.includes('Created #'), `${label}: ${response}`);
    assert.ok(!response.includes(', due '), `${label} output must have no due fragment: ${response}`);
    const ticket = (await v052ReadTickets(room)).tickets.find((entry) => entry.title === title);
    assert.equal(ticket.dueAt, null, `${label} should store dueAt null`);
  }

  const rawTicketsBefore = await fs.readFile(v052TicketsFile(room), 'utf8');
  const rawMessagesBefore = (await readRoomFile(room)).raw;
  const formatRejects = [
    '2026-12-27',
    '2026-12-27T18:00',
    '2026-12-27 18:30',
    '2026-12-27 18:00:00',
    '2026-02-29 18:00',
    '2026-12-27 24:00',
    '2026-12-27T18:00:00',
    '2026-12-27T18:00:00+24:00',
    '2026-12-27T18:00:00+08:60',
    '12/27/2026 18:00',
  ];
  for (const due of formatRejects) {
    const response = await call('room_ticket_create', { room, title: `v052 bad ${due}`, due }, SESSION.backend);
    assert.equal(response, `Agent Rooms: ${V052_DUE_FORMAT_ERROR}`, `${due}: ${response}`);
  }
  const rangeRejects = [
    '1999-12-31T23:59:59Z',
    '2100-01-01T00:00:01Z',
    '2000-01-01T00:00:00+01:00',
    '2099-12-31T23:00:00-02:00',
  ];
  for (const due of rangeRejects) {
    const response = await call('room_ticket_create', { room, title: `v052 range ${due}`, due }, SESSION.backend);
    assert.equal(response, `Agent Rooms: ${V052_DUE_RANGE_ERROR}`, `${due}: ${response}`);
  }
  const typeReject = await call('room_ticket_create', { room, title: 'v052 due number', due: 12345 }, SESSION.backend);
  assert.ok(typeReject.startsWith('Agent Rooms: '), typeReject);
  assert.equal(await fs.readFile(v052TicketsFile(room), 'utf8'), rawTicketsBefore, 'rejected due creates must not write tickets');
  assert.equal((await readRoomFile(room)).raw, rawMessagesBefore, 'rejected due creates must not write messages');
});

await check('v0.5.2: room_ticket_update due set/change/clear, no wake, no-op replay and local due', async () => {
  const room = v052RoomId;
  const created = await call('room_ticket_create', { room, title: 'v052 due flow', assignee: 'lead' }, SESSION.backend);
  assert.ok(created.includes('Created #'), created);
  const initialTicket = (await v052ReadTickets(room)).tickets.find((entry) => entry.title === 'v052 due flow');
  assert.ok(initialTicket);
  assert.equal(initialTicket.dueAt, null);
  const ticketRef = initialTicket.id;
  const num = initialTicket.num;

  let read = await call('room_ticket_read', { room, ticket: ticketRef }, SESSION.lead);
  assert.ok(read.split('\n').includes('due: none'), read);
  assert.ok(read.includes('Bound documents: none'), read);
  let list = await call('room_ticket_list', { room }, SESSION.lead);
  let listLine = list.split('\n').find((line) => line.includes('"v052 due flow"'));
  assert.ok(listLine, list);
  assert.ok(!listLine.includes(', due '), listLine);

  const ts1 = Date.UTC(2026, 11, 27, 10, 0, 0);
  const ts2 = Date.UTC(2026, 11, 28, 1, 30, 15, 250);
  const before = await readRoomFile(room);
  const wakesBefore = v052SystemWakes(before.messages).length;
  let response = await call('room_ticket_update', { room, ticket: ticketRef, due: '2026-12-27T18:00:00+08:00' }, SESSION.lead);
  assert.ok(response.includes(`Updated #${num} "v052 due flow"`), response);
  assert.ok(response.includes(`, due ${v052DueText(ts1)}`), response);
  let updated = (await v052ReadTickets(room)).tickets.find((entry) => entry.id === ticketRef);
  assert.equal(updated.dueAt, ts1);
  assert.equal(updated.version, initialTicket.version + 1);
  assert.equal(updated.events.length, initialTicket.events.length + 1);
  assert.equal(updated.events.at(-1).kind, 'due');
  assert.equal(updated.events.at(-1).text, `Due set to ${v052DueText(ts1)}.`);
  let after = await readRoomFile(room);
  assert.equal(v052SystemWakes(after.messages).length, wakesBefore, 'due-only update must not add a systemWake');
  assert.equal(after.messages.length, before.messages.length + 1, 'due-only update writes one silent ticket signal');
  assert.equal(after.messages.at(-1).systemWake, undefined);

  const rawNoopTickets = await fs.readFile(v052TicketsFile(room), 'utf8');
  const rawNoopMessages = after.raw;
  const noop = await call('room_ticket_update', { room, ticket: ticketRef, due: '2026-12-27T10:00:00Z' }, SESSION.lead);
  assert.ok(noop.startsWith(`No change: #${num} "v052 due flow"`), noop);
  assert.equal(await fs.readFile(v052TicketsFile(room), 'utf8'), rawNoopTickets, 'same instant due must be a no-op');
  assert.equal((await readRoomFile(room)).raw, rawNoopMessages, 'no-op due update must not write messages');

  const responseChanged = await call('room_ticket_update', { room, ticket: ticketRef, due: '2026-12-28T09:30:15.250+08:00' }, SESSION.lead);
  assert.ok(responseChanged.includes(`, due ${v052DueText(ts2)}`), responseChanged);
  updated = (await v052ReadTickets(room)).tickets.find((entry) => entry.id === ticketRef);
  assert.equal(updated.dueAt, ts2);
  assert.equal(updated.events.at(-1).kind, 'due');
  assert.equal(updated.events.at(-1).text, `Due changed from ${v052DueText(ts1)} to ${v052DueText(ts2)}.`);
  assert.equal(v052SystemWakes((await readRoomFile(room)).messages).length, wakesBefore, 'changing due must not add a systemWake');

  const clearValues = [null, '', 'none'];
  const clearSeeds = [
    '2026-12-29T18:00:00+08:00',
    '2026-12-30T18:00:00+08:00',
    '2026-12-31T18:00:00+08:00',
  ];
  for (let index = 0; index < clearValues.length; index += 1) {
    const seed = await call('room_ticket_update', { room, ticket: ticketRef, due: clearSeeds[index] }, SESSION.lead);
    assert.ok(seed.includes(`Updated #${num} "v052 due flow"`), seed);
    const seeded = (await v052ReadTickets(room)).tickets.find((entry) => entry.id === ticketRef);
    assert.ok(Number.isSafeInteger(seeded.dueAt), 'seed due should be set');
    const wakes = v052SystemWakes((await readRoomFile(room)).messages).length;
    const cleared = await call('room_ticket_update', { room, ticket: ticketRef, due: clearValues[index] }, SESSION.lead);
    assert.ok(cleared.includes(`Updated #${num} "v052 due flow"`), cleared);
    assert.ok(!cleared.includes(', due '), cleared);
    const afterClear = (await v052ReadTickets(room)).tickets.find((entry) => entry.id === ticketRef);
    assert.equal(afterClear.dueAt, null, `due ${JSON.stringify(clearValues[index])} clears`);
    assert.equal(afterClear.events.at(-1).kind, 'due');
    assert.equal(afterClear.events.at(-1).text, 'Due cleared.');
    assert.equal(v052SystemWakes((await readRoomFile(room)).messages).length, wakes, 'clearing due must not add a systemWake');
    const rawTickets = await fs.readFile(v052TicketsFile(room), 'utf8');
    const rawMessages = (await readRoomFile(room)).raw;
    const replay = await call('room_ticket_update', { room, ticket: ticketRef, due: clearValues[index] }, SESSION.lead);
    assert.ok(replay.startsWith('No change:'), replay);
    assert.equal(await fs.readFile(v052TicketsFile(room), 'utf8'), rawTickets, 'clearing an already cleared due must be a no-op');
    assert.equal((await readRoomFile(room)).raw, rawMessages);
  }

  const localMs = v052LocalTime(2026, 12, 27, 18);
  const localSet = await call('room_ticket_update', { room, ticket: ticketRef, due: '2026-12-27 18:00' }, SESSION.lead);
  assert.ok(localSet.includes(`, due ${v052DueText(localMs)}`), localSet);
  let current = (await v052ReadTickets(room)).tickets.find((entry) => entry.id === ticketRef);
  assert.equal(current.dueAt, localMs);
  const currentEvents = current.events.length;
  const keep = await call('room_ticket_update', { room, ticket: ticketRef, comment: 'keep the due' }, SESSION.lead);
  assert.ok(keep.includes(`, due ${v052DueText(localMs)}`), keep);
  current = (await v052ReadTickets(room)).tickets.find((entry) => entry.id === ticketRef);
  assert.equal(current.dueAt, localMs, 'omitted due keeps the current value');
  assert.equal(current.events.length, currentEvents + 1);
  assert.equal(current.events.at(-1).kind, 'comment');

  const rawTicketsBeforeBad = await fs.readFile(v052TicketsFile(room), 'utf8');
  const rawMessagesBeforeBad = (await readRoomFile(room)).raw;
  for (const due of ['2026-12-27', '2026-12-27T18:00', '2026-12-27 18:30']) {
    const bad = await call('room_ticket_update', { room, ticket: ticketRef, due }, SESSION.lead);
    assert.equal(bad, `Agent Rooms: ${V052_DUE_FORMAT_ERROR}`, `${due}: ${bad}`);
  }
  for (const due of ['1999-12-31T23:59:59Z', '2100-01-01T00:00:01Z']) {
    const bad = await call('room_ticket_update', { room, ticket: ticketRef, due }, SESSION.lead);
    assert.equal(bad, `Agent Rooms: ${V052_DUE_RANGE_ERROR}`, `${due}: ${bad}`);
  }
  assert.equal(await fs.readFile(v052TicketsFile(room), 'utf8'), rawTicketsBeforeBad, 'invalid due updates must not write tickets');
  assert.equal((await readRoomFile(room)).raw, rawMessagesBeforeBad, 'invalid due updates must not write messages');

  read = await call('room_ticket_read', { room, ticket: ticketRef }, SESSION.lead);
  const dueLine = read.split('\n').find((line) => line.startsWith('due: '));
  assert.ok(dueLine && dueLine.startsWith(`due: ${v052DueText(localMs)}`), read);
});

await check('v0.5.2: ticket due fragments show overdue, due within 24h, scheduled and terminal states', async () => {
  const room = v052RoomId;
  const past = Date.UTC(2001, 0, 1, 0, 0, 0);
  const overdueCreated = await call('room_ticket_create', { room, title: 'v052 bracket overdue', due: '2001-01-01T00:00:00Z' }, SESSION.lead);
  assert.ok(overdueCreated.includes(`due ${v052DueText(past)} [overdue]`), overdueCreated);
  const overdueTicket = (await v052ReadTickets(room)).tickets.find((entry) => entry.title === 'v052 bracket overdue');

  const soonTs = Date.now() + 3_600_000;
  const soonCreated = await call('room_ticket_create', { room, title: 'v052 bracket soon', due: new Date(soonTs).toISOString() }, SESSION.lead);
  assert.ok(soonCreated.includes(`due ${v052DueText(soonTs)} [due within 24h]`), soonCreated);
  const soonTicket = (await v052ReadTickets(room)).tickets.find((entry) => entry.title === 'v052 bracket soon');

  const far = Date.UTC(2099, 0, 1, 0, 0, 0);
  const scheduledCreated = await call('room_ticket_create', { room, title: 'v052 bracket scheduled', due: '2099-01-01T00:00:00Z' }, SESSION.lead);
  assert.ok(scheduledCreated.includes(`, due ${v052DueText(far)} in #`), scheduledCreated);
  assert.ok(!scheduledCreated.includes('[overdue]') && !scheduledCreated.includes('[due within 24h]'), scheduledCreated);
  const scheduledTicket = (await v052ReadTickets(room)).tickets.find((entry) => entry.title === 'v052 bracket scheduled');

  let read = await call('room_ticket_read', { room, ticket: overdueTicket.id }, SESSION.lead);
  assert.ok(read.split('\n').includes(`due: ${v052DueText(past)} [overdue]`), read);
  read = await call('room_ticket_read', { room, ticket: soonTicket.id }, SESSION.lead);
  assert.ok(read.split('\n').includes(`due: ${v052DueText(soonTs)} [due within 24h]`), read);
  read = await call('room_ticket_read', { room, ticket: scheduledTicket.id }, SESSION.lead);
  assert.ok(read.split('\n').includes(`due: ${v052DueText(far)}`), read);

  let list = await call('room_ticket_list', { room }, SESSION.lead);
  let line = list.split('\n').find((entry) => entry.includes('"v052 bracket overdue"'));
  assert.ok(line && line.includes(`due ${v052DueText(past)} [overdue]`), line ?? list);
  line = list.split('\n').find((entry) => entry.includes('"v052 bracket soon"'));
  assert.ok(line && line.includes(`due ${v052DueText(soonTs)} [due within 24h]`), line ?? list);
  line = list.split('\n').find((entry) => entry.includes('"v052 bracket scheduled"'));
  assert.ok(line && line.includes(`, due ${v052DueText(far)}`), line ?? list);
  assert.ok(line && !line.includes('[overdue]') && !line.includes('[due within 24h]'), line);

  const overdueDone = await call('room_ticket_update', { room, ticket: overdueTicket.id, status: 'done' }, SESSION.lead);
  assert.ok(overdueDone.includes(`Updated #${overdueTicket.num} "v052 bracket overdue"`), overdueDone);
  assert.ok(overdueDone.includes(`, due ${v052DueText(past)} in #`), overdueDone);
  assert.ok(!overdueDone.includes('[overdue]'), overdueDone);
  read = await call('room_ticket_read', { room, ticket: overdueTicket.id }, SESSION.lead);
  assert.ok(read.split('\n').includes(`due: ${v052DueText(past)}`), read);

  const soonCancelled = await call('room_ticket_update', { room, ticket: soonTicket.id, status: 'cancelled' }, SESSION.lead);
  assert.ok(soonCancelled.includes(`, due ${v052DueText(soonTs)} in #`), soonCancelled);
  assert.ok(!soonCancelled.includes('[due within 24h]'), soonCancelled);
  read = await call('room_ticket_read', { room, ticket: soonTicket.id }, SESSION.lead);
  assert.ok(read.split('\n').includes(`due: ${v052DueText(soonTs)}`), read);

  list = await call('room_ticket_list', { room, status: 'all' }, SESSION.lead);
  line = list.split('\n').find((entry) => entry.includes('"v052 bracket overdue"'));
  assert.ok(line && line.includes(', due ') && !line.includes('[overdue]'), line ?? list);
  line = list.split('\n').find((entry) => entry.includes('"v052 bracket soon"'));
  assert.ok(line && line.includes(', due ') && !line.includes('[due within 24h]'), line ?? list);
});

await check('v0.5.2: room_doc_write binds tickets and archives metadata silently without bumping rev', async () => {
  const room = v052RoomId;
  for (const title of ['v052 doc open', 'v052 doc done', 'v052 doc cancelled']) {
    const response = await call('room_ticket_create', { room, title }, SESSION.lead);
    assert.ok(response.includes('Created #'), response);
  }
  const tickets = await v052ReadTickets(room);
  const openTicket = tickets.tickets.find((ticket) => ticket.title === 'v052 doc open');
  const doneTicket = tickets.tickets.find((ticket) => ticket.title === 'v052 doc done');
  const cancelledTicket = tickets.tickets.find((ticket) => ticket.title === 'v052 doc cancelled');
  assert.ok(openTicket && doneTicket && cancelledTicket);
  await call('room_ticket_update', { room, ticket: doneTicket.id, status: 'done' }, SESSION.lead);
  await call('room_ticket_update', { room, ticket: cancelledTicket.id, status: 'cancelled' }, SESSION.lead);

  const docACreated = await call('room_doc_write', { room, title: 'v052 Doc A', content: 'alpha body' }, SESSION.backend);
  assert.ok(docACreated.includes('Stored "v052 Doc A" ('), docACreated);
  assert.ok(docACreated.includes('Ticket: unbound'), docACreated);
  assert.ok(docACreated.includes('\nArchived: no\n'), docACreated);
  assert.ok(!docACreated.includes('Archived documents still count'), docACreated);
  assert.ok(docACreated.includes('Read it with room_doc_read'), docACreated);
  assert.ok(docACreated.includes('Cite it with room_post'), docACreated);
  let index = await v052ReadDocIndex(room);
  const docA = index.docs.find((doc) => doc.title === 'v052 Doc A');
  assert.ok(docA);
  assert.equal(docA.ticketId, null);
  assert.equal(docA.archivedAt, null);
  assert.equal(docA.rev, 1);
  let read = await call('room_doc_read', { room, doc: docA.id }, SESSION.backend);
  assert.ok(read.includes('Ticket: unbound'), read);
  assert.ok(!read.includes('Archived:'), read);
  assert.ok(read.includes('alpha body'), read);

  await sleep(5);
  const messagesBeforeBind = await readRoomFile(room);
  const docEventsBeforeBind = v052DocEvents(messagesBeforeBind.messages).length;
  const ticketsRawBeforeBind = await fs.readFile(v052TicketsFile(room), 'utf8');
  const bindResponse = await call('room_doc_write', { room, doc: docA.id, ticket: `#${openTicket.num}` }, SESSION.backend);
  assert.ok(
    bindResponse.startsWith(`Updated "v052 Doc A" (${docA.id}, metadata only, revision 1) in #v052-plugin-room.`),
    bindResponse,
  );
  assert.ok(bindResponse.includes(`Ticket: #${openTicket.num}`), bindResponse);
  assert.ok(bindResponse.includes('\nArchived: no\n'), bindResponse);
  assert.ok(!bindResponse.includes('Archived documents still count'), bindResponse);
  assert.ok(bindResponse.includes('Read it with room_doc_read'), bindResponse);
  assert.ok(bindResponse.includes('Cite it with room_post'), bindResponse);
  index = await v052ReadDocIndex(room);
  const docABound = index.docs.find((doc) => doc.id === docA.id);
  assert.equal(docABound.ticketId, openTicket.id);
  assert.equal(docABound.rev, 1);
  assert.equal(docABound.archivedAt, null);
  assert.ok(docABound.updatedAt > docA.updatedAt, 'metadata update should bump updatedAt');
  assert.equal((await readRoomFile(room)).raw, messagesBeforeBind.raw, 'binding must not append room messages or doc events');
  assert.equal(v052DocEvents((await readRoomFile(room)).messages).length, docEventsBeforeBind);
  assert.equal(await fs.readFile(v052TicketsFile(room), 'utf8'), ticketsRawBeforeBind, 'binding must not write ticket events');

  const rawIndexNoop = await fs.readFile(v052DocIndexFile(room), 'utf8');
  const rawMessagesNoop = (await readRoomFile(room)).raw;
  const noopBind = await call('room_doc_write', { room, doc: docA.id, ticket: openTicket.id }, SESSION.backend);
  assert.ok(noopBind.startsWith(`Updated "v052 Doc A" (${docA.id}, metadata only, revision 1) in #v052-plugin-room.`), noopBind);
  assert.ok(noopBind.includes(`Ticket: #${openTicket.num}`), noopBind);
  assert.equal(await fs.readFile(v052DocIndexFile(room), 'utf8'), rawIndexNoop, 'no-op bind must not rewrite the doc index');
  assert.equal((await readRoomFile(room)).raw, rawMessagesNoop);

  const activeList = await call('room_docs', { room }, SESSION.lead);
  const listLine = activeList.split('\n').find((entry) => entry.includes('"v052 Doc A"'));
  assert.ok(listLine && listLine.endsWith(` · ticket #${openTicket.num}`), listLine ?? activeList);
  read = await call('room_doc_read', { room, doc: docA.id }, SESSION.lead);
  assert.ok(read.includes(`Ticket: #${openTicket.num}`), read);
  assert.ok(!read.includes('Archived:'), read);

  const ticketReadOpen = await call('room_ticket_read', { room, ticket: openTicket.id }, SESSION.lead);
  assert.ok(ticketReadOpen.includes('Bound documents (1):'), ticketReadOpen);
  const boundOpenLine = ticketReadOpen.split('\n').find((entry) => entry.includes(docA.id));
  assert.ok(
    boundOpenLine && boundOpenLine.startsWith(`- "v052 Doc A" (${docA.id}, rev 1, ${v052FormatBytes(docA.bytes)}, active, updated `),
    boundOpenLine ?? ticketReadOpen,
  );

  const docBCreated = await call('room_doc_write', { room, title: 'v052 Doc B', content: 'beta body' }, SESSION.backend);
  assert.ok(docBCreated.includes('Stored "v052 Doc B" ('), docBCreated);
  const docB = (await v052ReadDocIndex(room)).docs.find((doc) => doc.title === 'v052 Doc B');
  assert.ok(docB);
  await sleep(5);
  const messagesBeforeArchive = await readRoomFile(room);
  const ticketsRawBeforeArchive = await fs.readFile(v052TicketsFile(room), 'utf8');
  const archiveResponse = await call('room_doc_write', { room, doc: docB.id, archived: true }, SESSION.backend);
  assert.ok(archiveResponse.startsWith(`Updated "v052 Doc B" (${docB.id}, metadata only, revision 1) in #v052-plugin-room.`), archiveResponse);
  assert.ok(archiveResponse.includes('Ticket: unbound'), archiveResponse);
  assert.ok(!archiveResponse.includes('\nArchived: no\n'), archiveResponse);
  assert.ok(archiveResponse.includes("Archived documents still count toward the room's 1000-document limit."), archiveResponse);
  index = await v052ReadDocIndex(room);
  const docBArchived = index.docs.find((doc) => doc.id === docB.id);
  assert.ok(Number.isSafeInteger(docBArchived.archivedAt), 'manual archive should set archivedAt');
  assert.equal(docBArchived.ticketId, null);
  assert.equal(docBArchived.rev, 1);
  assert.ok(docBArchived.updatedAt > docB.updatedAt);
  assert.ok(archiveResponse.includes(`Archived: ${new Date(docBArchived.archivedAt).toLocaleString()}`), archiveResponse);
  assert.equal((await readRoomFile(room)).raw, messagesBeforeArchive.raw, 'manual archive must be silent');
  assert.equal(await fs.readFile(v052TicketsFile(room), 'utf8'), ticketsRawBeforeArchive);

  const rawIndexArchived = await fs.readFile(v052DocIndexFile(room), 'utf8');
  const replayArchive = await call('room_doc_write', { room, doc: docB.id, archived: true }, SESSION.backend);
  assert.ok(replayArchive.includes('metadata only, revision 1'), replayArchive);
  assert.ok(replayArchive.includes("Archived documents still count toward the room's 1000-document limit."), replayArchive);
  assert.equal(await fs.readFile(v052DocIndexFile(room), 'utf8'), rawIndexArchived, 'replaying archived:true keeps the first archivedAt');

  read = await call('room_doc_read', { room, doc: docB.id }, SESSION.backend);
  assert.ok(read.includes(`Archived: ${new Date(docBArchived.archivedAt).toLocaleString()} (still readable)`), read);
  assert.ok(read.includes('beta body'), read);
  const activeAfterArchive = await call('room_docs', { room }, SESSION.lead);
  assert.ok(!activeAfterArchive.includes('"v052 Doc B"'), activeAfterArchive);
  const archivedList = await call('room_docs', { room, archived: true }, SESSION.lead);
  const archivedLineB = archivedList.split('\n').find((entry) => entry.includes('"v052 Doc B"'));
  assert.ok(
    archivedLineB && archivedLineB.endsWith(` · archived ${new Date(docBArchived.archivedAt).toLocaleString()}`),
    archivedLineB ?? archivedList,
  );

  await sleep(5);
  const messagesBeforeRestore = await readRoomFile(room);
  const restoreResponse = await call('room_doc_write', { room, doc: docB.id, archived: false }, SESSION.backend);
  assert.ok(restoreResponse.startsWith(`Updated "v052 Doc B" (${docB.id}, metadata only, revision 1) in #v052-plugin-room.`), restoreResponse);
  assert.ok(restoreResponse.includes('\nArchived: no\n'), restoreResponse);
  assert.ok(!restoreResponse.includes('Archived documents still count'), restoreResponse);
  const docBActive = (await v052ReadDocIndex(room)).docs.find((doc) => doc.id === docB.id);
  assert.equal(docBActive.archivedAt, null);
  assert.ok(docBActive.updatedAt > docBArchived.updatedAt);
  assert.equal((await readRoomFile(room)).raw, messagesBeforeRestore.raw, 'restore must be silent');
  const rawIndexActive = await fs.readFile(v052DocIndexFile(room), 'utf8');
  const replayRestore = await call('room_doc_write', { room, doc: docB.id, archived: false }, SESSION.backend);
  assert.ok(replayRestore.includes('metadata only, revision 1'), replayRestore);
  assert.equal(await fs.readFile(v052DocIndexFile(room), 'utf8'), rawIndexActive, 'replaying archived:false must be a no-op');
});

await check('v0.5.2: binding derives archive state from terminal tickets and unbind restores active', async () => {
  const room = v052RoomId;
  const tickets = await v052ReadTickets(room);
  const openTicket = tickets.tickets.find((ticket) => ticket.title === 'v052 doc open');
  const doneTicket = tickets.tickets.find((ticket) => ticket.title === 'v052 doc done');
  const cancelledTicket = tickets.tickets.find((ticket) => ticket.title === 'v052 doc cancelled');
  let docB = (await v052ReadDocIndex(room)).docs.find((doc) => doc.title === 'v052 Doc B');

  await sleep(5);
  const messagesBefore = await readRoomFile(room);
  const ticketsRawBefore = await fs.readFile(v052TicketsFile(room), 'utf8');
  const bindDone = await call('room_doc_write', { room, doc: docB.id, ticket: `#${doneTicket.num}` }, SESSION.backend);
  assert.ok(bindDone.startsWith(`Updated "v052 Doc B" (${docB.id}, metadata only, revision 1) in #v052-plugin-room.`), bindDone);
  assert.ok(bindDone.includes(`Ticket: #${doneTicket.num}`), bindDone);
  assert.ok(bindDone.includes("Archived documents still count toward the room's 1000-document limit."), bindDone);
  let index = await v052ReadDocIndex(room);
  let bound = index.docs.find((doc) => doc.id === docB.id);
  assert.equal(bound.ticketId, doneTicket.id);
  assert.ok(Number.isSafeInteger(bound.archivedAt), 'binding to done must archive');
  assert.equal(bound.rev, 1);
  assert.ok(bound.updatedAt > docB.updatedAt);
  assert.equal((await readRoomFile(room)).raw, messagesBefore.raw, 'terminal bind cascade must be silent');
  assert.equal(await fs.readFile(v052TicketsFile(room), 'utf8'), ticketsRawBefore, 'terminal bind must not write ticket events');

  const rawIndexNoop = await fs.readFile(v052DocIndexFile(room), 'utf8');
  const firstArchivedAt = bound.archivedAt;
  const noop = await call('room_doc_write', { room, doc: docB.id, ticket: doneTicket.id }, SESSION.backend);
  assert.ok(noop.includes('metadata only, revision 1'), noop);
  assert.equal(await fs.readFile(v052DocIndexFile(room), 'utf8'), rawIndexNoop, 'same terminal ticket replay keeps archivedAt');

  await sleep(5);
  const bindCancelled = await call('room_doc_write', { room, doc: docB.id, ticket: cancelledTicket.id }, SESSION.backend);
  assert.ok(bindCancelled.includes(`Ticket: #${cancelledTicket.num}`), bindCancelled);
  index = await v052ReadDocIndex(room);
  bound = index.docs.find((doc) => doc.id === docB.id);
  assert.equal(bound.ticketId, cancelledTicket.id);
  assert.equal(bound.archivedAt, firstArchivedAt, 'terminal -> terminal keeps the first archivedAt');
  assert.equal(bound.rev, 1);

  await sleep(5);
  const bindActive = await call('room_doc_write', { room, doc: docB.id, ticket: `#${openTicket.num}` }, SESSION.backend);
  assert.ok(bindActive.includes(`Ticket: #${openTicket.num}`), bindActive);
  assert.ok(bindActive.includes('\nArchived: no\n'), bindActive);
  assert.ok(!bindActive.includes('Archived documents still count'), bindActive);
  index = await v052ReadDocIndex(room);
  bound = index.docs.find((doc) => doc.id === docB.id);
  assert.equal(bound.ticketId, openTicket.id);
  assert.equal(bound.archivedAt, null, 'binding to active ticket restores');
  assert.equal(bound.rev, 1);

  await call('room_doc_write', { room, doc: docB.id, ticket: doneTicket.id }, SESSION.backend);
  bound = (await v052ReadDocIndex(room)).docs.find((doc) => doc.id === docB.id);
  assert.ok(Number.isSafeInteger(bound.archivedAt));
  const archivedBeforeUnbind = bound.archivedAt;
  await sleep(5);
  const unbindEmpty = await call('room_doc_write', { room, doc: docB.id, ticket: '' }, SESSION.backend);
  assert.ok(unbindEmpty.startsWith(`Updated "v052 Doc B" (${docB.id}, metadata only, revision 1) in #v052-plugin-room.`), unbindEmpty);
  assert.ok(unbindEmpty.includes('Ticket: unbound'), unbindEmpty);
  assert.ok(unbindEmpty.includes('\nArchived: no\n'), unbindEmpty);
  bound = (await v052ReadDocIndex(room)).docs.find((doc) => doc.id === docB.id);
  assert.equal(bound.ticketId, null);
  assert.equal(bound.archivedAt, null);
  assert.equal(bound.rev, 1);
  assert.ok(bound.updatedAt > archivedBeforeUnbind);

  await call('room_doc_write', { room, doc: docB.id, ticket: doneTicket.id }, SESSION.backend);
  bound = (await v052ReadDocIndex(room)).docs.find((doc) => doc.id === docB.id);
  assert.ok(Number.isSafeInteger(bound.archivedAt));
  const unbindNone = await call('room_doc_write', { room, doc: docB.id, ticket: ' NONE ' }, SESSION.backend);
  assert.ok(unbindNone.includes('Ticket: unbound'), unbindNone);
  assert.ok(unbindNone.includes('\nArchived: no\n'), unbindNone);
  bound = (await v052ReadDocIndex(room)).docs.find((doc) => doc.id === docB.id);
  assert.equal(bound.ticketId, null);
  assert.equal(bound.archivedAt, null);
  assert.equal(bound.rev, 1);
});

await check('v0.5.2: room_doc_write enforces combination, type, create and ticket errors without writing', async () => {
  const room = v052RoomId;
  const created = await call('room_doc_write', { room, title: 'v052 Doc V', content: 'validation body' }, SESSION.backend);
  assert.ok(created.includes('Stored "v052 Doc V"'), created);
  const index = await v052ReadDocIndex(room);
  const docV = index.docs.find((doc) => doc.title === 'v052 Doc V');
  const docA = index.docs.find((doc) => doc.title === 'v052 Doc A');
  const tickets = await v052ReadTickets(room);
  const openTicket = tickets.tickets.find((ticket) => ticket.title === 'v052 doc open');
  assert.ok(docV && docA && openTicket);
  const before = await snapshotFiles(tempDir);
  const cases = [
    ['create archived true', { title: 'v052 new archived', content: 'x', archived: true }, 'archived is not accepted when creating a document.'],
    ['create archived false', { title: 'v052 new unarchived', content: 'x', archived: false }, 'archived is not accepted when creating a document.'],
    ['create ticket+archived', { title: 'v052 new combo', content: 'x', ticket: `#${openTicket.num}`, archived: true }, 'archived is not accepted when creating a document.'],
    ['create ticket type', { title: 'v052 new type', content: 'x', ticket: 123 }, 'ticketId must be a string or null.'],
    ['create archived type', { title: 'v052 new archived type', content: 'x', archived: 'yes' }, 'archived must be a boolean.'],
    ['create missing ticket', { title: 'v052 new missing ticket', content: 'x', ticket: '#9999' }, 'no ticket matches "#9999" in #v052-plugin-room. Use room_ticket_list to list them.'],
    ['update no fields', { doc: docV.id }, 'nothing to update: pass content, title, summary, format, ticket or archived.'],
    ['update ticket+archived', { doc: docV.id, ticket: openTicket.id, archived: true }, 'pass either ticket or archived, not both.'],
    ['update ticket+archived false', { doc: docV.id, ticket: openTicket.id, archived: false }, 'pass either ticket or archived, not both.'],
    ['update ticket type', { doc: docV.id, ticket: 123 }, 'ticketId must be a string or null.'],
    ['update archived type', { doc: docV.id, archived: 'yes' }, 'archived must be a boolean.'],
    ['update missing ticket', { doc: docV.id, ticket: '#9999' }, 'no ticket matches "#9999" in #v052-plugin-room. Use room_ticket_list to list them.'],
    ['manual archive bound', { doc: docA.id, archived: true }, `manual archive is only for unbound documents; this document follows ticket #${openTicket.num} (open).`],
    ['manual restore bound', { doc: docA.id, archived: false }, `manual archive is only for unbound documents; this document follows ticket #${openTicket.num} (open).`],
    ['content + archived bound', { doc: docA.id, content: 'changed', archived: true }, `manual archive is only for unbound documents; this document follows ticket #${openTicket.num} (open).`],
  ];
  for (const [label, input, message] of cases) {
    const response = await call('room_doc_write', { room, ...input }, SESSION.backend);
    assert.equal(response, `Agent Rooms: ${message}`, `${label}: ${response}`);
    assert.deepEqual(await snapshotFiles(tempDir), before, `${label} must not write any file`);
  }
  for (const input of [
    { title: 'v052 missing content' },
    { content: 'v052 missing title' },
    {},
  ]) {
    const response = await call('room_doc_write', { room, ...input }, SESSION.backend);
    assert.ok(response.startsWith('Agent Rooms: '), response);
    assert.deepEqual(await snapshotFiles(tempDir), before, `create reject must not write: ${JSON.stringify(input)}`);
  }
});

await check('v0.5.2 plugin D2: archived unbound doc keeps archivedAt on ticket:null/none content+metadata updates; real unbind still restores', async () => {
  const room = v052RoomId;
  const created = await call('room_doc_write', {
    room, title: 'v052 D2 archived doc', content: 'archived d2 body',
  }, SESSION.backend);
  assert.ok(created.includes('Stored "v052 D2 archived doc"'), created);
  let index = await v052ReadDocIndex(room);
  let doc = index.docs.find((entry) => entry.title === 'v052 D2 archived doc');
  assert.ok(doc);
  assert.equal(doc.ticketId, null);
  assert.equal(doc.archivedAt, null);

  const archivedResp = await call('room_doc_write', { room, doc: doc.id, archived: true }, SESSION.backend);
  assert.ok(archivedResp.includes('metadata only'), archivedResp);
  index = await v052ReadDocIndex(room);
  doc = index.docs.find((entry) => entry.id === doc.id);
  assert.ok(Number.isSafeInteger(doc.archivedAt), 'fixture doc must be manually archived');
  const archivedAt = doc.archivedAt;
  assert.equal(doc.ticketId, null);

  // Content edit carrying ticket:null must keep archivedAt bit-for-bit and bump rev.
  const messagesBeforeEdit = (await readRoomFile(room)).messages.length;
  const editNull = await call('room_doc_write', {
    room, doc: doc.id, content: 'edited archived d2 body', ticket: null,
  }, SESSION.backend);
  assert.ok(editNull.includes('revision 2'), editNull);
  assert.ok(!editNull.includes('metadata only'), editNull);
  assert.ok(editNull.includes(`Archived: ${new Date(archivedAt).toLocaleString()}`), editNull);
  index = await v052ReadDocIndex(room);
  doc = index.docs.find((entry) => entry.id === doc.id);
  assert.equal(doc.archivedAt, archivedAt, 'ticket:null content edit must preserve archivedAt');
  assert.equal(doc.ticketId, null);
  assert.equal(doc.rev, 2);
  assert.equal((await readRoomFile(room)).messages.length, messagesBeforeEdit + 1);

  // Same-value ticket:null on the already-unbound doc is a no-op for archive state.
  const rawBeforeNoop = await fs.readFile(v052DocIndexFile(room), 'utf8');
  const noopNull = await call('room_doc_write', { room, doc: doc.id, ticket: null }, SESSION.backend);
  assert.ok(noopNull.includes('metadata only, revision 2'), noopNull);
  assert.ok(noopNull.includes(`Archived: ${new Date(archivedAt).toLocaleString()}`), noopNull);
  index = await v052ReadDocIndex(room);
  doc = index.docs.find((entry) => entry.id === doc.id);
  assert.equal(doc.archivedAt, archivedAt, 'same ticket:null must not clear archivedAt');
  assert.equal(await fs.readFile(v052DocIndexFile(room), 'utf8'), rawBeforeNoop, 'same ticket:null must be a raw-byte no-op');

  // ticket:'none' on the already-unbound doc likewise must not clear archivedAt.
  const noneResp = await call('room_doc_write', { room, doc: doc.id, ticket: 'none' }, SESSION.backend);
  assert.ok(noneResp.includes('metadata only, revision 2'), noneResp);
  index = await v052ReadDocIndex(room);
  doc = index.docs.find((entry) => entry.id === doc.id);
  assert.equal(doc.archivedAt, archivedAt, 'ticket:none on unbound archived doc must not clear archivedAt');
  assert.equal(doc.ticketId, null);

  // Content edit with ticket:'none' keeps archivedAt too.
  const editNone = await call('room_doc_write', {
    room, doc: doc.id, content: 'edited archived d2 body 2', ticket: 'none',
  }, SESSION.backend);
  assert.ok(editNone.includes('revision 3'), editNone);
  assert.ok(editNone.includes(`Archived: ${new Date(archivedAt).toLocaleString()}`), editNone);
  index = await v052ReadDocIndex(room);
  doc = index.docs.find((entry) => entry.id === doc.id);
  assert.equal(doc.archivedAt, archivedAt, 'ticket:none content edit must preserve archivedAt');
  assert.equal(doc.rev, 3);

  // Real unbind of a ticket-bound archived doc still restores active (existing cascade semantics).
  const tickets = await v052ReadTickets(room);
  const doneTicket = tickets.tickets.find((ticket) => ticket.title === 'v052 doc done');
  assert.ok(doneTicket, 'v052 doc done ticket fixture must exist');
  const boundCreate = await call('room_doc_write', {
    room, title: 'v052 D2 bound archived', content: 'bound body', ticket: doneTicket.id,
  }, SESSION.backend);
  assert.ok(boundCreate.includes(`Ticket: #${doneTicket.num}`), boundCreate);
  index = await v052ReadDocIndex(room);
  let bound = index.docs.find((entry) => entry.title === 'v052 D2 bound archived');
  assert.ok(Number.isSafeInteger(bound.archivedAt), 'binding to done must archive');
  const boundArchivedAt = bound.archivedAt;
  const realUnbind = await call('room_doc_write', { room, doc: bound.id, ticket: null }, SESSION.backend);
  assert.ok(realUnbind.includes('Ticket: unbound'), realUnbind);
  assert.ok(realUnbind.includes('\nArchived: no\n'), realUnbind);
  index = await v052ReadDocIndex(room);
  bound = index.docs.find((entry) => entry.id === bound.id);
  assert.equal(bound.ticketId, null);
  assert.equal(bound.archivedAt, null, 'real unbind of a bound doc must still restore active');
  assert.notEqual(boundArchivedAt, null);
});

await check('v0.5.2 plugin D2p: ticket:null/none plus explicit archived keeps explicit archive semantics on unbound docs', async () => {
  const room = v052RoomId;
  const created = await call('room_doc_write', {
    room, title: 'v052 D2p explicit archive', content: 'd2p body',
  }, SESSION.backend);
  assert.ok(created.includes('Stored "v052 D2p explicit archive"'), created);
  let index = await v052ReadDocIndex(room);
  let doc = index.docs.find((entry) => entry.title === 'v052 D2p explicit archive');
  assert.ok(doc);
  assert.equal(doc.ticketId, null);
  assert.equal(doc.archivedAt, null);

  // Unbound active doc + {ticket:null, archived:true}: the explicit bool must archive it.
  const comboArchive = await call('room_doc_write', {
    room, doc: doc.id, ticket: null, archived: true,
  }, SESSION.backend);
  assert.ok(comboArchive.includes('metadata only, revision 1'), comboArchive);
  assert.ok(!comboArchive.includes('\nArchived: no\n'), comboArchive);
  index = await v052ReadDocIndex(room);
  doc = index.docs.find((entry) => entry.id === doc.id);
  assert.ok(Number.isSafeInteger(doc.archivedAt), 'ticket:null + archived:true must archive an unbound active doc');
  const firstArchivedAt = doc.archivedAt;

  // Repeating that same combo keeps the first archivedAt and stays a raw-byte no-op.
  const rawBeforeReplay = await fs.readFile(v052DocIndexFile(room), 'utf8');
  const comboReplay = await call('room_doc_write', {
    room, doc: doc.id, ticket: null, archived: true,
  }, SESSION.backend);
  assert.ok(comboReplay.includes('metadata only, revision 1'), comboReplay);
  index = await v052ReadDocIndex(room);
  doc = index.docs.find((entry) => entry.id === doc.id);
  assert.equal(doc.archivedAt, firstArchivedAt, 'replayed explicit archive must keep the first archivedAt');
  assert.equal(await fs.readFile(v052DocIndexFile(room), 'utf8'), rawBeforeReplay, 'replayed explicit archive must be a raw-byte no-op');

  // Unbound archived doc + {ticket:'none', archived:false}: the explicit bool must restore it to active.
  const comboRestore = await call('room_doc_write', {
    room, doc: doc.id, ticket: 'none', archived: false,
  }, SESSION.backend);
  assert.ok(comboRestore.includes('metadata only, revision 1'), comboRestore);
  assert.ok(comboRestore.includes('\nArchived: no\n'), comboRestore);
  index = await v052ReadDocIndex(room);
  doc = index.docs.find((entry) => entry.id === doc.id);
  assert.equal(doc.archivedAt, null, 'ticket:none + archived:false must restore an unbound archived doc');
  assert.equal(doc.ticketId, null);

  // Once active again, a bare ticket:null repeat still leaves it active.
  const bare = await call('room_doc_write', { room, doc: doc.id, ticket: null }, SESSION.backend);
  assert.ok(bare.includes('metadata only, revision 1'), bare);
  assert.ok(bare.includes('\nArchived: no\n'), bare);
  index = await v052ReadDocIndex(room);
  doc = index.docs.find((entry) => entry.id === doc.id);
  assert.equal(doc.archivedAt, null);

  // A real unbind (doc still bound) keeps the old same-request archived handling.
  const tickets = await v052ReadTickets(room);
  const doneTicket = tickets.tickets.find((ticket) => ticket.title === 'v052 doc done');
  assert.ok(doneTicket, 'v052 doc done ticket fixture must exist');
  const boundCreate = await call('room_doc_write', {
    room, title: 'v052 D2p bound combo', content: 'bound combo body', ticket: doneTicket.id,
  }, SESSION.backend);
  assert.ok(boundCreate.includes(`Ticket: #${doneTicket.num}`), boundCreate);
  index = await v052ReadDocIndex(room);
  let bound = index.docs.find((entry) => entry.title === 'v052 D2p bound combo');
  assert.ok(Number.isSafeInteger(bound.archivedAt), 'binding to done must archive');
  const unbindKeepArchived = await call('room_doc_write', {
    room, doc: bound.id, ticket: null, archived: true,
  }, SESSION.backend);
  assert.ok(unbindKeepArchived.includes('Ticket: unbound'), unbindKeepArchived);
  index = await v052ReadDocIndex(room);
  bound = index.docs.find((entry) => entry.id === bound.id);
  assert.equal(bound.ticketId, null);
  assert.ok(Number.isSafeInteger(bound.archivedAt), 'real unbind with archived:true must stay archived');
  const unbindRestore = await call('room_doc_write', {
    room, doc: bound.id, ticket: 'none', archived: false,
  }, SESSION.backend);
  assert.ok(unbindRestore.includes('Ticket: unbound'), unbindRestore);
  assert.ok(unbindRestore.includes('\nArchived: no\n'), unbindRestore);
  index = await v052ReadDocIndex(room);
  bound = index.docs.find((entry) => entry.id === bound.id);
  assert.equal(bound.archivedAt, null, 'explicit archived:false must restore an archived unbound doc');
});

await check('v0.5.2: content edits bump rev, preserve archivedAt, keep the standard output, and append a doc event', async () => {
  const room = v052RoomId;
  let index = await v052ReadDocIndex(room);
  const docA = index.docs.find((doc) => doc.title === 'v052 Doc A');
  const docV = index.docs.find((doc) => doc.title === 'v052 Doc V');
  const tickets = await v052ReadTickets(room);
  const openTicket = tickets.tickets.find((ticket) => ticket.title === 'v052 doc open');
  const doneTicket = tickets.tickets.find((ticket) => ticket.title === 'v052 doc done');
  assert.ok(docA && docV && openTicket && doneTicket);

  const messagesBefore = await readRoomFile(room);
  const editA = await call('room_doc_write', { room, doc: docA.id, content: 'alpha body v2' }, SESSION.backend);
  assert.ok(editA.includes(`Updated "v052 Doc A" (${docA.id}, `), editA);
  assert.ok(editA.includes('revision 2'), editA);
  assert.ok(!editA.includes('metadata only'), editA);
  assert.ok(editA.includes(`Ticket: #${openTicket.num}`), editA);
  assert.ok(editA.includes('\nArchived: no\n'), editA);
  const messagesAfter = await readRoomFile(room);
  assert.equal(messagesAfter.messages.length, messagesBefore.messages.length + 1, 'content edit appends one doc event');
  assert.ok(messagesAfter.messages.at(-1).text.includes('Document "v052 Doc A" updated'), messagesAfter.messages.at(-1).text);
  index = await v052ReadDocIndex(room);
  let doc = index.docs.find((entry) => entry.id === docA.id);
  assert.equal(doc.rev, 2);
  assert.equal(doc.ticketId, openTicket.id);
  assert.equal(doc.archivedAt, null);

  const metaBefore = (await readRoomFile(room)).messages.length;
  const titleUpdate = await call('room_doc_write', {
    room,
    doc: docA.id,
    title: 'v052 Doc A renamed',
    summary: 'renamed summary',
    format: 'text',
  }, SESSION.backend);
  assert.ok(titleUpdate.includes('Updated "v052 Doc A renamed"'), titleUpdate);
  assert.ok(titleUpdate.includes('revision 3'), titleUpdate);
  assert.ok(!titleUpdate.includes('metadata only'), titleUpdate);
  assert.ok(titleUpdate.includes(`Ticket: #${openTicket.num}`), titleUpdate);
  assert.equal((await readRoomFile(room)).messages.length, metaBefore + 1);
  index = await v052ReadDocIndex(room);
  doc = index.docs.find((entry) => entry.id === docA.id);
  assert.equal(doc.rev, 3);
  assert.equal(doc.format, 'text');
  assert.equal(doc.summary, 'renamed summary');
  await assert.rejects(fs.access(path.join(tempDir, 'workspace', room, `${docA.id}.md`)));
  assert.equal(await fs.readFile(path.join(tempDir, 'workspace', room, `${docA.id}.txt`), 'utf8'), 'alpha body v2');

  const archivedCreate = await call('room_doc_write', {
    room,
    title: 'v052 Doc Archived',
    content: 'archived body',
    ticket: doneTicket.id,
  }, SESSION.backend);
  assert.ok(archivedCreate.includes('Stored "v052 Doc Archived"'), archivedCreate);
  assert.ok(archivedCreate.includes(`Ticket: #${doneTicket.num}`), archivedCreate);
  assert.ok(archivedCreate.includes("Archived documents still count toward the room's 1000-document limit."), archivedCreate);
  index = await v052ReadDocIndex(room);
  let archivedDoc = index.docs.find((entry) => entry.title === 'v052 Doc Archived');
  assert.ok(archivedDoc);
  assert.equal(archivedDoc.rev, 1);
  assert.equal(archivedDoc.ticketId, doneTicket.id);
  assert.ok(Number.isSafeInteger(archivedDoc.archivedAt));
  const archivedAtBeforeEdit = archivedDoc.archivedAt;
  await sleep(5);
  const archivedEdit = await call('room_doc_write', { room, doc: archivedDoc.id, content: 'archived body v2' }, SESSION.backend);
  assert.ok(archivedEdit.includes('revision 2'), archivedEdit);
  assert.ok(!archivedEdit.includes('metadata only'), archivedEdit);
  assert.ok(archivedEdit.includes(`Ticket: #${doneTicket.num}`), archivedEdit);
  assert.ok(archivedEdit.includes(`Archived: ${new Date(archivedAtBeforeEdit).toLocaleString()}`), archivedEdit);
  assert.ok(archivedEdit.includes("Archived documents still count toward the room's 1000-document limit."), archivedEdit);
  index = await v052ReadDocIndex(room);
  archivedDoc = index.docs.find((entry) => entry.id === archivedDoc.id);
  assert.equal(archivedDoc.rev, 2);
  assert.equal(archivedDoc.archivedAt, archivedAtBeforeEdit, 'editing an archived doc keeps archivedAt');
  assert.ok(archivedDoc.updatedAt > archivedAtBeforeEdit);

  const comboActive = await call('room_doc_write', { room, doc: docV.id, content: 'combo body', ticket: openTicket.id }, SESSION.backend);
  assert.ok(comboActive.includes('revision 2'), comboActive);
  assert.ok(!comboActive.includes('metadata only'), comboActive);
  assert.ok(comboActive.includes(`Ticket: #${openTicket.num}`), comboActive);
  assert.ok(comboActive.includes('\nArchived: no\n'), comboActive);
  index = await v052ReadDocIndex(room);
  let docVAfter = index.docs.find((entry) => entry.id === docV.id);
  assert.equal(docVAfter.rev, 2);
  assert.equal(docVAfter.ticketId, openTicket.id);
  assert.equal(docVAfter.archivedAt, null);

  await sleep(5);
  const comboTerminal = await call('room_doc_write', { room, doc: docV.id, content: 'combo terminal body', ticket: doneTicket.id }, SESSION.backend);
  assert.ok(comboTerminal.includes('revision 3'), comboTerminal);
  assert.ok(comboTerminal.includes(`Ticket: #${doneTicket.num}`), comboTerminal);
  assert.ok(comboTerminal.includes("Archived documents still count toward the room's 1000-document limit."), comboTerminal);
  index = await v052ReadDocIndex(room);
  docVAfter = index.docs.find((entry) => entry.id === docV.id);
  assert.equal(docVAfter.rev, 3);
  assert.equal(docVAfter.ticketId, doneTicket.id);
  assert.ok(Number.isSafeInteger(docVAfter.archivedAt));
});

await check('v0.5.2: room_docs counts, archived filter and empty states', async () => {
  const room = v052RoomId;
  const index = await v052ReadDocIndex(room);
  const activeDocs = index.docs.filter((doc) => doc.archivedAt == null);
  const archivedDocs = index.docs.filter((doc) => doc.archivedAt != null);
  assert.ok(archivedDocs.length >= 1, 'expected archived docs for filtering checks');
  const activeList = await call('room_docs', { room }, SESSION.lead);
  assert.ok(activeList.includes(`#v052-plugin-room — ${activeDocs.length} active, ${archivedDocs.length} archived (${index.docs.length} total) documents:`), activeList);
  const activeLines = activeList.split('\n').filter((line) => line.startsWith('- '));
  assert.equal(activeLines.length, activeDocs.length, activeList);
  for (const doc of activeDocs) {
    assert.ok(activeLines.some((line) => line.includes(`"${doc.title}"`)), `active doc missing: ${doc.title}`);
  }
  const activeExplicit = await call('room_docs', { room, archived: false }, SESSION.lead);
  assert.equal(activeExplicit, activeList);
  const archivedList = await call('room_docs', { room, archived: true }, SESSION.lead);
  assert.ok(archivedList.includes(`#v052-plugin-room — ${activeDocs.length} active, ${archivedDocs.length} archived (${index.docs.length} total) documents:`), archivedList);
  const archivedLines = archivedList.split('\n').filter((line) => line.startsWith('- '));
  assert.equal(archivedLines.length, archivedDocs.length, archivedList);
  for (const doc of archivedDocs) {
    const line = archivedLines.find((entry) => entry.includes(`"${doc.title}"`));
    assert.ok(line, `archived doc missing: ${doc.title}`);
    assert.ok(line.includes(` · archived ${new Date(doc.archivedAt).toLocaleString()}`), line);
  }

  const emptyName = 'v052-empty-docs';
  const created = await call('room_create', { name: emptyName, handle: 'lead' }, SESSION.lead);
  assert.ok(created.includes(`Created #${emptyName}`), created);
  const emptyRoomId = (await readStore()).rooms.find((entry) => entry.name === emptyName).id;
  const emptyActive = await call('room_docs', { room: emptyRoomId }, SESSION.lead);
  assert.ok(emptyActive.includes(`#${emptyName} — 0 active, 0 archived (0 total) documents:`), emptyActive);
  assert.ok(emptyActive.includes('No documents yet.'), emptyActive);
  const emptyArchived = await call('room_docs', { room: emptyRoomId, archived: true }, SESSION.lead);
  assert.ok(emptyArchived.includes(`#${emptyName} — 0 active, 0 archived (0 total) documents:`), emptyArchived);
  assert.ok(emptyArchived.includes('No archived documents yet.'), emptyArchived);

  const only = await call('room_doc_write', { room: emptyRoomId, title: 'v052 only archived', content: 'only body' }, SESSION.lead);
  assert.ok(only.includes('Stored "v052 only archived"'), only);
  const onlyDoc = (await v052ReadDocIndex(emptyRoomId)).docs.find((doc) => doc.title === 'v052 only archived');
  const archived = await call('room_doc_write', { room: emptyRoomId, doc: onlyDoc.id, archived: true }, SESSION.lead);
  assert.ok(archived.includes('metadata only'), archived);
  const onlyArchivedList = await call('room_docs', { room: emptyRoomId }, SESSION.lead);
  assert.ok(onlyArchivedList.includes(`#${emptyName} — 0 active, 1 archived (1 total) documents:`), onlyArchivedList);
  assert.ok(onlyArchivedList.includes('No active documents (1 archived).'), onlyArchivedList);
  const onlyArchivedFilter = await call('room_docs', { room: emptyRoomId, archived: true }, SESSION.lead);
  assert.ok(onlyArchivedFilter.includes('"v052 only archived"'), onlyArchivedFilter);
  assert.ok(onlyArchivedFilter.includes(' · archived '), onlyArchivedFilter);
});

await check('v0.5.2: archived documents stay readable and can be deleted by author or lead', async () => {
  const room = v052RoomId;
  const created = await call('room_doc_write', { room, title: 'v052 Doc Delete', content: 'delete body' }, SESSION.backend);
  assert.ok(created.includes('Stored "v052 Doc Delete"'), created);
  const doc = (await v052ReadDocIndex(room)).docs.find((entry) => entry.title === 'v052 Doc Delete');
  assert.ok(doc);
  const archived = await call('room_doc_write', { room, doc: doc.id, archived: true }, SESSION.backend);
  assert.ok(archived.includes('metadata only'), archived);
  const read = await call('room_doc_read', { room, doc: doc.id }, SESSION.backend);
  assert.ok(read.includes('delete body'), read);
  assert.ok(read.includes('(still readable)'), read);
  const removedByLead = await call('room_doc_delete', { room, doc: doc.id }, SESSION.lead);
  assert.ok(removedByLead.includes('Deleted "v052 Doc Delete"'), removedByLead);
  assert.ok(!(await v052ReadDocIndex(room)).docs.some((entry) => entry.id === doc.id));
  await assert.rejects(fs.access(path.join(tempDir, 'workspace', room, `${doc.id}.md`)));

  const createdOwn = await call('room_doc_write', { room, title: 'v052 Doc Delete Own', content: 'delete body own' }, SESSION.backend);
  assert.ok(createdOwn.includes('Stored "v052 Doc Delete Own"'), createdOwn);
  const ownDoc = (await v052ReadDocIndex(room)).docs.find((entry) => entry.title === 'v052 Doc Delete Own');
  const ownArchived = await call('room_doc_write', { room, doc: ownDoc.id, archived: true }, SESSION.backend);
  assert.ok(ownArchived.includes('metadata only'), ownArchived);
  const removedByAuthor = await call('room_doc_delete', { room, doc: ownDoc.id }, SESSION.backend);
  assert.ok(removedByAuthor.includes('Deleted "v052 Doc Delete Own"'), removedByAuthor);
});

await check('v0.5.2: room_ticket_read lists bound documents sorted by updatedAt and marks archive state', async () => {
  const room = v052RoomId;
  const tickets = await v052ReadTickets(room);
  const openTicket = tickets.tickets.find((ticket) => ticket.title === 'v052 doc open');
  const doneTicket = tickets.tickets.find((ticket) => ticket.title === 'v052 doc done');
  const index = await v052ReadDocIndex(room);
  const doneDocs = index.docs.filter((doc) => doc.ticketId === doneTicket.id).sort((a, b) => b.updatedAt - a.updatedAt);
  assert.ok(doneDocs.length >= 2, 'expected at least two archived bound docs');
  const doneRead = await call('room_ticket_read', { room, ticket: doneTicket.id }, SESSION.lead);
  assert.ok(doneRead.includes(`Bound documents (${doneDocs.length}):`), doneRead);
  const doneLines = doneRead.split('\n');
  let previousLineIndex = -1;
  for (const doc of doneDocs) {
    const line = doneLines.find((entry) => entry.startsWith(`- "${doc.title}" (${doc.id}, `));
    assert.ok(line, `missing bound doc line for ${doc.title}:\n${doneRead}`);
    assert.ok(
      line.includes(`rev ${doc.rev}, ${v052FormatBytes(doc.bytes)}, archived ${new Date(doc.archivedAt).toLocaleString()} , updated ${new Date(doc.updatedAt).toLocaleString()})`),
      line,
    );
    const lineIndex = doneLines.indexOf(line);
    assert.ok(lineIndex > previousLineIndex, 'bound documents should be ordered by updatedAt desc');
    previousLineIndex = lineIndex;
  }
  const openDocs = index.docs.filter((doc) => doc.ticketId === openTicket.id).sort((a, b) => b.updatedAt - a.updatedAt);
  assert.ok(openDocs.length >= 1);
  const openRead = await call('room_ticket_read', { room, ticket: openTicket.id }, SESSION.lead);
  assert.ok(openRead.includes(`Bound documents (${openDocs.length}):`), openRead);
  for (const doc of openDocs) {
    const line = openRead.split('\n').find((entry) => entry.startsWith(`- "${doc.title}" (${doc.id}, `));
    assert.ok(line, `missing bound doc line for ${doc.title}:\n${openRead}`);
    assert.ok(
      line.includes(`rev ${doc.rev}, ${v052FormatBytes(doc.bytes)}, active, updated ${new Date(doc.updatedAt).toLocaleString()})`),
      line,
    );
  }
  const dueFlowTicket = tickets.tickets.find((ticket) => ticket.title === 'v052 due flow');
  const noneRead = await call('room_ticket_read', { room, ticket: dueFlowTicket.id }, SESSION.lead);
  assert.ok(noneRead.includes('Bound documents: none'), noneRead);
});

await check('v0.5.2: legacy docs and tickets without new fields read as null and stay editable', async () => {
  const room = v052RoomId;
  const indexPath = v052DocIndexFile(room);
  const ticketsPath = v052TicketsFile(room);
  const rawIndex = await fs.readFile(indexPath, 'utf8');
  const rawTickets = await fs.readFile(ticketsPath, 'utf8');
  const index = JSON.parse(rawIndex);
  const tickets = JSON.parse(rawTickets);
  const legacyDoc = {
    id: 'd_legacy_v052',
    title: 'v052 legacy doc',
    format: 'markdown',
    summary: 'legacy',
    rev: 1,
    bytes: 11,
    createdAt: 1,
    updatedAt: 1,
    author: { kind: 'agent', handle: 'backend' },
    updatedBy: { kind: 'agent', handle: 'backend' },
  };
  const createdAt = Date.now();
  const legacyTicket = {
    id: 't_legacy_v052',
    roomId: room,
    num: tickets.next,
    title: 'v052 legacy ticket',
    description: '',
    status: 'open',
    priority: 'normal',
    assignee: null,
    createdBy: { kind: 'agent', handle: 'backend' },
    createdAt,
    updatedAt: createdAt,
    version: 1,
    events: [{ ts: createdAt, kind: 'created', by: { kind: 'agent', handle: 'backend' }, text: 'Created the ticket.' }],
  };
  index.docs.push(legacyDoc);
  tickets.tickets.push(legacyTicket);
  tickets.next += 1;
  await fs.writeFile(indexPath, JSON.stringify(index, null, 2), 'utf8');
  await fs.writeFile(ticketsPath, JSON.stringify(tickets, null, 2), 'utf8');
  await fs.writeFile(path.join(tempDir, 'workspace', room, 'd_legacy_v052.md'), 'legacy body', 'utf8');
  try {
    const list = await call('room_docs', { room }, SESSION.lead);
    const line = list.split('\n').find((entry) => entry.includes('"v052 legacy doc"'));
    assert.ok(line && !line.includes(' · ticket ') && !line.includes(' · archived '), line ?? list);
    const read = await call('room_doc_read', { room, doc: legacyDoc.id }, SESSION.lead);
    assert.ok(read.includes('Ticket: unbound'), read);
    assert.ok(!read.includes('Archived:'), read);
    assert.ok(read.includes('legacy body'), read);
    const ticketRead = await call('room_ticket_read', { room, ticket: legacyTicket.id }, SESSION.lead);
    assert.ok(ticketRead.split('\n').includes('due: none'), ticketRead);
    assert.ok(ticketRead.includes('Bound documents: none'), ticketRead);
    const update = await call('room_doc_write', { room, doc: legacyDoc.id, archived: true }, SESSION.lead);
    assert.ok(update.includes('metadata only, revision 1'), update);
  } finally {
    await fs.writeFile(indexPath, rawIndex, 'utf8');
    await fs.writeFile(ticketsPath, rawTickets, 'utf8');
    await fs.rm(path.join(tempDir, 'workspace', room, 'd_legacy_v052.md'), { force: true });
  }
});

await check('v0.5.2: plugin local due rejects nonexistent and repeated DST hours', async () => {
  const childRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-dst-'));
  try {
    const leadsDir = path.join(childRoot, 'leads');
    await fs.mkdir(leadsDir, { recursive: true });
    await fs.writeFile(path.join(leadsDir, 'ses_dstowner.md'), '# Lead brief\n', 'utf8');
    const scriptPath = path.join(childRoot, 'run.mjs');
    const script = [
      "import { pathToFileURL } from 'node:url';",
      "const plugin = (await import(pathToFileURL(process.env.PLUGIN_PATH).href)).default;",
      'const registered = [];',
      'await plugin.setup({ tool: { transform: async (fn) => fn({ add: (tool) => registered.push(tool) }) } });',
      'const tools = new Map(registered.map((tool) => [tool.name, tool]));',
      "const call = async (name, input, sessionID) => (await tools.get(name).execute(input, { sessionID })).content;",
      "const owner = 'ses_dstowner';",
      "await call('room_create', { name: 'dst-room', handle: 'owner' }, owner);",
      'const cases = JSON.parse(process.env.DST_CASES);',
      'const out = {};',
      'for (const [label, due] of Object.entries(cases)) {',
      "  out[label] = await call('room_ticket_create', { room: 'dst-room', title: label, due }, owner);",
      '}',
      'console.log(JSON.stringify(out));',
    ].join('\n');
    await fs.writeFile(scriptPath, script, 'utf8');
    const run = (zone, cases) => {
      const stdout = execFileSync(process.execPath, [scriptPath], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          TZ: zone,
          OPENCHAMBER_AGENT_ROOMS_DIR: path.join(childRoot, `store-${zone.replace(/[^A-Za-z]/g, '')}`),
          OPENCHAMBER_AGENT_ROOMS_LEADS_DIR: leadsDir,
          OPENCHAMBER_AGENT_ROOMS_WAKE_AGENT_MODE: 'off',
          PLUGIN_PATH: path.resolve('plugin/index.js'),
          DST_CASES: JSON.stringify(cases),
        },
        encoding: 'utf8',
      });
      return JSON.parse(stdout.trim().split('\n').filter(Boolean).pop());
    };

    const newYork = run('America/New_York', {
      missing: '2026-03-08 02:00',
      ambiguous: '2026-11-01 01:00',
      valid: '2026-11-01 02:00',
      iso: '2026-03-08T02:00:00-05:00',
    });
    assert.equal(newYork.missing, `Agent Rooms: ${v052DueLocalError('2026-03-08 02:00')}`);
    assert.equal(newYork.ambiguous, `Agent Rooms: ${v052DueLocalError('2026-11-01 01:00')}`);
    assert.ok(newYork.valid.startsWith('Created #'), newYork.valid);
    assert.ok(newYork.iso.startsWith('Created #'), newYork.iso);

    const lordHowe = run('Australia/Lord_Howe', {
      missing: '2026-10-04 02:00',
      valid: '2026-10-04 01:00',
    });
    assert.equal(lordHowe.missing, `Agent Rooms: ${v052DueLocalError('2026-10-04 02:00')}`);
    assert.ok(lordHowe.valid.startsWith('Created #'), lordHowe.valid);
  } finally {
    await fs.rm(childRoot, { recursive: true, force: true });
  }
});

await check('v0.5.2 plugin cascade: bound docs follow done/cancelled/reopen/done and terminal keeps first archivedAt', async () => {
  const roomName = 'v052-plugin-cascade';
  const created = await call('room_create', { name: roomName, handle: 'lead' }, SESSION.lead);
  assert.ok(created.includes(`Created #${roomName}`), created);
  const room = (await readStore()).rooms.find((entry) => entry.name === roomName);
  assert.ok(room, 'cascade fixture room missing');
  const roomIdValue = room.id;
  const ticketCreated = await call('room_ticket_create', { room: roomIdValue, title: 'v052 cascade ticket' }, SESSION.lead);
  assert.ok(ticketCreated.includes('Created #'), ticketCreated);
  const ticket = (await v052ReadTickets(roomIdValue)).tickets.find((entry) => entry.title === 'v052 cascade ticket');
  assert.ok(ticket);
  const docCreated = await call('room_doc_write', {
    room: roomIdValue,
    title: 'v052 cascade doc',
    content: 'cascade body',
  }, SESSION.lead);
  assert.ok(docCreated.includes('Stored "v052 cascade doc"'), docCreated);
  const initialDoc = (await v052ReadDocIndex(roomIdValue)).docs.find((entry) => entry.title === 'v052 cascade doc');
  assert.ok(initialDoc);
  const bound = await call('room_doc_write', {
    room: roomIdValue,
    doc: initialDoc.id,
    ticket: `#${ticket.num}`,
  }, SESSION.lead);
  assert.ok(bound.includes(`Ticket: #${ticket.num}`), bound);
  let doc = (await v052ReadDocIndex(roomIdValue)).docs.find((entry) => entry.id === initialDoc.id);
  assert.equal(doc.rev, 1);
  assert.equal(doc.ticketId, ticket.id);
  assert.equal(doc.archivedAt, null);

  const baselineMessages = await readRoomFile(roomIdValue);
  const baselineDocEvents = v052DocEvents(baselineMessages.messages).length;
  const baselineWakes = v052SystemWakes(baselineMessages.messages).length;
  assert.equal(baselineWakes, 0);
  let ticketEventCount = (await v052ReadTickets(roomIdValue)).tickets.find((entry) => entry.id === ticket.id).events.length;
  let messageCount = baselineMessages.messages.length;

  await sleep(10);
  const done = await call('room_ticket_update', { room: roomIdValue, ticket: ticket.id, status: 'done' }, SESSION.lead);
  assert.ok(done.includes(`Updated #${ticket.num}`), done);
  let currentTicket = (await v052ReadTickets(roomIdValue)).tickets.find((entry) => entry.id === ticket.id);
  assert.equal(currentTicket.status, 'done');
  assert.equal(currentTicket.events.length, ticketEventCount + 1);
  assert.equal(currentTicket.events.at(-1).kind, 'status');
  ticketEventCount = currentTicket.events.length;
  let index = await v052ReadDocIndex(roomIdValue);
  doc = index.docs.find((entry) => entry.id === initialDoc.id);
  assert.ok(Number.isSafeInteger(doc.archivedAt) && doc.archivedAt > 0, 'done must archive the bound document');
  assert.equal(doc.rev, 1, 'cascade must not bump rev');
  const firstArchivedAt = doc.archivedAt;
  assert.ok(doc.updatedAt > initialDoc.updatedAt, 'cascade must bump updatedAt');
  let messages = await readRoomFile(roomIdValue);
  assert.equal(messages.messages.length, messageCount + 1, 'status-only writes one ticket signal; cascade adds no message');
  messageCount = messages.messages.length;
  assert.equal(v052DocEvents(messages.messages).length, baselineDocEvents, 'cascade must not append a doc event');
  assert.equal(v052SystemWakes(messages.messages).length, baselineWakes, 'status-only done by the creator must not wake');

  await sleep(10);
  const rawIndexBeforeCancelled = await fs.readFile(v052DocIndexFile(roomIdValue), 'utf8');
  const cancelled = await call('room_ticket_update', { room: roomIdValue, ticket: ticket.id, status: 'cancelled' }, SESSION.lead);
  assert.ok(cancelled.includes(`Updated #${ticket.num}`), cancelled);
  const rawIndexCancelled = await fs.readFile(v052DocIndexFile(roomIdValue), 'utf8');
  assert.equal(rawIndexCancelled, rawIndexBeforeCancelled, 'terminal to terminal must leave the doc index untouched');
  doc = JSON.parse(rawIndexCancelled).docs.find((entry) => entry.id === initialDoc.id);
  assert.equal(doc.archivedAt, firstArchivedAt, 'terminal to terminal keeps the first archivedAt');
  assert.equal(doc.rev, 1);
  currentTicket = (await v052ReadTickets(roomIdValue)).tickets.find((entry) => entry.id === ticket.id);
  assert.equal(currentTicket.status, 'cancelled');
  assert.equal(currentTicket.events.length, ticketEventCount + 1);
  assert.equal(currentTicket.events.at(-1).kind, 'status');
  ticketEventCount = currentTicket.events.length;
  messages = await readRoomFile(roomIdValue);
  assert.equal(messages.messages.length, messageCount + 1);
  messageCount = messages.messages.length;
  assert.equal(v052DocEvents(messages.messages).length, baselineDocEvents);

  await sleep(10);
  const reopened = await call('room_ticket_update', { room: roomIdValue, ticket: ticket.id, status: 'open' }, SESSION.lead);
  assert.ok(reopened.includes(`Updated #${ticket.num}`), reopened);
  doc = (await v052ReadDocIndex(roomIdValue)).docs.find((entry) => entry.id === initialDoc.id);
  assert.equal(doc.archivedAt, null, 'reopening restores the bound document to active');
  assert.equal(doc.rev, 1);
  currentTicket = (await v052ReadTickets(roomIdValue)).tickets.find((entry) => entry.id === ticket.id);
  assert.equal(currentTicket.status, 'open');
  assert.equal(currentTicket.events.length, ticketEventCount + 1);
  assert.equal(currentTicket.events.at(-1).kind, 'status');
  ticketEventCount = currentTicket.events.length;
  messages = await readRoomFile(roomIdValue);
  assert.equal(messages.messages.length, messageCount + 1);
  messageCount = messages.messages.length;
  assert.equal(v052DocEvents(messages.messages).length, baselineDocEvents);

  await sleep(10);
  const doneAgain = await call('room_ticket_update', { room: roomIdValue, ticket: ticket.id, status: 'done' }, SESSION.lead);
  assert.ok(doneAgain.includes(`Updated #${ticket.num}`), doneAgain);
  doc = (await v052ReadDocIndex(roomIdValue)).docs.find((entry) => entry.id === initialDoc.id);
  assert.ok(Number.isSafeInteger(doc.archivedAt) && doc.archivedAt > firstArchivedAt, 'done again takes a new archivedAt');
  assert.equal(doc.rev, 1);
  currentTicket = (await v052ReadTickets(roomIdValue)).tickets.find((entry) => entry.id === ticket.id);
  assert.equal(currentTicket.status, 'done');
  assert.equal(currentTicket.events.length, ticketEventCount + 1);
  assert.equal(currentTicket.events.at(-1).kind, 'status');
  messages = await readRoomFile(roomIdValue);
  assert.equal(messages.messages.length, messageCount + 1);
  assert.equal(v052DocEvents(messages.messages).length, baselineDocEvents);
  assert.equal(v052SystemWakes(messages.messages).length, baselineWakes);
});

await check('v0.5.2 plugin combined status+due writes two events without wake and same metadata is a raw-byte no-op', async () => {
  const roomName = 'v052-plugin-combined';
  const created = await call('room_create', { name: roomName, handle: 'lead' }, SESSION.lead);
  assert.ok(created.includes(`Created #${roomName}`), created);
  const room = (await readStore()).rooms.find((entry) => entry.name === roomName);
  assert.ok(room);
  const roomIdValue = room.id;
  const added = await call('room_add', { room: roomIdValue, sessionId: SESSION.backend, handle: 'backend' }, SESSION.lead);
  assert.ok(added.includes(`Added ${SESSION.backend} as @backend`), added);
  const ticketCreated = await call('room_ticket_create', { room: roomIdValue, title: 'v052 combined' }, SESSION.lead);
  assert.ok(ticketCreated.includes('Created #'), ticketCreated);
  const ticket = (await v052ReadTickets(roomIdValue)).tickets.find((entry) => entry.title === 'v052 combined');
  assert.ok(ticket);
  const docCreated = await call('room_doc_write', {
    room: roomIdValue,
    title: 'v052 combined doc',
    content: 'combined body',
  }, SESSION.lead);
  assert.ok(docCreated.includes('Stored "v052 combined doc"'), docCreated);
  const docBefore = (await v052ReadDocIndex(roomIdValue)).docs.find((entry) => entry.title === 'v052 combined doc');
  assert.ok(docBefore);
  const bound = await call('room_doc_write', {
    room: roomIdValue,
    doc: docBefore.id,
    ticket: `#${ticket.num}`,
  }, SESSION.lead);
  assert.ok(bound.includes(`Ticket: #${ticket.num}`), bound);

  const dueIso = '2026-12-27T18:00:00+08:00';
  const dueTs = Date.UTC(2026, 11, 27, 10, 0, 0);
  const beforeMessages = await readRoomFile(roomIdValue);
  const wakesBefore = v052SystemWakes(beforeMessages.messages).length;
  const docEventsBefore = v052DocEvents(beforeMessages.messages).length;
  const ticketBefore = (await v052ReadTickets(roomIdValue)).tickets.find((entry) => entry.id === ticket.id);
  const combined = await call('room_ticket_update', {
    room: roomIdValue,
    ticket: ticket.id,
    status: 'done',
    due: dueIso,
  }, SESSION.backend);
  assert.ok(combined.startsWith(`Updated #${ticket.num} "v052 combined"`), combined);
  assert.ok(combined.includes(`, due ${v052DueText(dueTs)}`), combined);
  assert.equal(combined.includes('已请求唤醒'), false, 'combined due update must not request a wake');
  const ticketAfter = (await v052ReadTickets(roomIdValue)).tickets.find((entry) => entry.id === ticket.id);
  assert.equal(ticketAfter.status, 'done');
  assert.equal(ticketAfter.dueAt, dueTs);
  assert.equal(ticketAfter.events.length, ticketBefore.events.length + 2);
  assert.deepEqual(ticketAfter.events.slice(-2).map((event) => event.kind), ['status', 'due']);
  assert.equal(ticketAfter.events.at(-1).text, `Due set to ${v052DueText(dueTs)}.`);
  const afterMessages = await readRoomFile(roomIdValue);
  assert.equal(afterMessages.messages.length, beforeMessages.messages.length + 1, 'combined update writes one ticket signal');
  assert.equal(v052SystemWakes(afterMessages.messages).length, wakesBefore, 'due in combined update suppresses systemWake');
  assert.equal(v052DocEvents(afterMessages.messages).length, docEventsBefore, 'cascade writes no doc event');
  const docAfter = (await v052ReadDocIndex(roomIdValue)).docs.find((entry) => entry.id === docBefore.id);
  assert.ok(Number.isSafeInteger(docAfter.archivedAt) && docAfter.archivedAt > 0, 'final status done archives bound doc');
  assert.equal(docAfter.rev, 1);

  const rawTickets = await fs.readFile(v052TicketsFile(roomIdValue), 'utf8');
  const rawMessages = (await readRoomFile(roomIdValue)).raw;
  const rawIndex = await fs.readFile(v052DocIndexFile(roomIdValue), 'utf8');
  const rawRooms = await fs.readFile(path.join(tempDir, 'rooms.json'), 'utf8');
  const fingerprintsBefore = {
    tickets: sha256(rawTickets),
    messages: sha256(rawMessages),
    index: sha256(rawIndex),
    rooms: sha256(rawRooms),
  };
  const noopInputs = [
    { status: 'done', due: '2026-12-27T10:00:00Z' },
    { status: 'done' },
    { due: '2026-12-27T18:00:00+08:00' },
  ];
  for (const input of noopInputs) {
    const noop = await call('room_ticket_update', { room: roomIdValue, ticket: ticket.id, ...input }, SESSION.backend);
    assert.ok(noop.startsWith(`No change: #${ticket.num} "v052 combined"`), noop);
    assert.ok(noop.includes(`, due ${v052DueText(dueTs)}`), noop);
    const ticketsRawAfter = await fs.readFile(v052TicketsFile(roomIdValue), 'utf8');
    const messagesRawAfter = (await readRoomFile(roomIdValue)).raw;
    const indexRawAfter = await fs.readFile(v052DocIndexFile(roomIdValue), 'utf8');
    const roomsRawAfter = await fs.readFile(path.join(tempDir, 'rooms.json'), 'utf8');
    assert.equal(ticketsRawAfter, rawTickets, `no-op ${JSON.stringify(input)} must keep ticket raw bytes`);
    assert.equal(messagesRawAfter, rawMessages, `no-op ${JSON.stringify(input)} must keep message raw bytes`);
    assert.equal(indexRawAfter, rawIndex, `no-op ${JSON.stringify(input)} must keep doc index raw bytes`);
    assert.equal(roomsRawAfter, rawRooms, `no-op ${JSON.stringify(input)} must keep rooms raw bytes`);
    assert.deepEqual({
      tickets: sha256(ticketsRawAfter),
      messages: sha256(messagesRawAfter),
      index: sha256(indexRawAfter),
      rooms: sha256(roomsRawAfter),
    }, fingerprintsBefore, `no-op ${JSON.stringify(input)} must keep sync fingerprints unchanged`);
  }
  const ticketFinal = (await v052ReadTickets(roomIdValue)).tickets.find((entry) => entry.id === ticket.id);
  assert.equal(ticketFinal.updatedAt, ticketAfter.updatedAt);
  assert.equal(ticketFinal.version, ticketAfter.version);
  assert.equal(ticketFinal.events.length, ticketAfter.events.length);
});

await check('v0.5.2 plugin archived duplicate-name error verbatim and archived docs count toward the 1000 cap', async () => {
  const roomName = 'v052-plugin-docs';
  const roomCreated = await call('room_create', { name: roomName, handle: 'lead' }, SESSION.lead);
  assert.ok(roomCreated.includes(`Created #${roomName}`), roomCreated);
  const room = (await readStore()).rooms.find((entry) => entry.name === roomName);
  assert.ok(room);
  const roomIdValue = room.id;
  const stored = await call('room_doc_write', {
    room: roomIdValue,
    title: 'v052 archived duplicate',
    content: 'original body',
  }, SESSION.lead);
  assert.ok(stored.includes('Stored "v052 archived duplicate"'), stored);
  let duplicateDoc = (await v052ReadDocIndex(roomIdValue)).docs.find((entry) => entry.title === 'v052 archived duplicate');
  assert.ok(duplicateDoc);
  const archived = await call('room_doc_write', { room: roomIdValue, doc: duplicateDoc.id, archived: true }, SESSION.lead);
  assert.ok(archived.includes('metadata only'), archived);
  duplicateDoc = (await v052ReadDocIndex(roomIdValue)).docs.find((entry) => entry.id === duplicateDoc.id);
  assert.ok(Number.isSafeInteger(duplicateDoc.archivedAt));
  const beforeDuplicate = await snapshotFiles(tempDir);
  const duplicateAttempt = await call('room_doc_write', {
    room: roomIdValue,
    title: 'v052 archived duplicate',
    content: 'duplicate body',
  }, SESSION.lead);
  assert.equal(
    duplicateAttempt,
    `Agent Rooms: a document named "v052 archived duplicate" already exists (${duplicateDoc.id}) and is archived. Restore it from Archived or use another title.`,
  );
  assert.deepEqual(await snapshotFiles(tempDir), beforeDuplicate, 'archived duplicate rejection must not write any file');

  const capRoomName = 'v052-plugin-cap-archived';
  const capRoomCreated = await call('room_create', { name: capRoomName, handle: 'lead' }, SESSION.lead);
  assert.ok(capRoomCreated.includes(`Created #${capRoomName}`), capRoomCreated);
  const capRoom = (await readStore()).rooms.find((entry) => entry.name === capRoomName);
  assert.ok(capRoom);
  const capWorkspace = path.join(tempDir, 'workspace', capRoom.id);
  const capIndexPath = path.join(capWorkspace, 'index.json');
  let originalCapRaw = null;
  try {
    await fs.mkdir(capWorkspace, { recursive: true });
    originalCapRaw = await fs.readFile(capIndexPath, 'utf8').catch((error) => {
      if (error?.code === 'ENOENT') return null;
      throw error;
    });
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  let createdCapId = null;
  try {
    const seeded = {
      v: 1,
      docs: Array.from({ length: 999 }, (_, index) => ({
        id: `d_v052arch_${index.toString(36)}`,
        title: `V052 Arch Seed ${index}`,
        format: 'markdown',
        summary: '',
        rev: 1,
        bytes: 0,
        createdAt: 1,
        updatedAt: 1,
        author: { kind: 'agent', handle: 'lead' },
        updatedBy: { kind: 'agent', handle: 'lead' },
        ticketId: null,
        ...(index % 2 === 0 ? { archivedAt: 1 } : {}),
      })),
    };
    assert.equal(seeded.docs.length, 999);
    assert.equal(seeded.docs.filter((doc) => doc.archivedAt != null).length, 500);
    await fs.writeFile(capIndexPath, JSON.stringify(seeded, null, 2), 'utf8');
    const allowed = await call('room_doc_write', {
      room: capRoom.id,
      title: 'V052 Archived Cap 1000th',
      content: 'allowed at cap with archived docs',
    }, SESSION.lead);
    assert.ok(allowed.includes('Stored "V052 Archived Cap 1000th"'), allowed);
    const atCap = JSON.parse(await fs.readFile(capIndexPath, 'utf8'));
    assert.equal(atCap.docs.length, 1000);
    createdCapId = atCap.docs.find((doc) => doc.title === 'V052 Archived Cap 1000th')?.id ?? null;
    assert.ok(createdCapId);
    const rawAtCap = await fs.readFile(capIndexPath, 'utf8');
    const rejected = await call('room_doc_write', {
      room: capRoom.id,
      title: 'V052 Archived Cap 1001st',
      content: 'rejected at cap with archived docs',
    }, SESSION.lead);
    assert.equal(
      rejected,
      `Agent Rooms: #${capRoomName} already has 1000 documents (archived documents still count toward the limit). Delete archived documents first.`,
    );
    assert.equal(await fs.readFile(capIndexPath, 'utf8'), rawAtCap, '1001st rejection must not rewrite the doc index');
    const list = await call('room_docs', { room: capRoom.id, archived: true }, SESSION.lead);
    assert.ok(list.includes('archived') && list.includes('V052 Arch Seed 0'), 'archived seed documents remain listed');
  } finally {
    if (originalCapRaw === null) await fs.rm(capIndexPath, { force: true });
    else await fs.writeFile(capIndexPath, originalCapRaw, 'utf8');
    if (createdCapId) await fs.rm(path.join(capWorkspace, `${createdCapId}.md`), { force: true });
  }
});

await check('v0.5.2 plugin I2 local boundary matrix across UTC+8, UTC-5 and UTC+05:30 plus Lord Howe DST errors', async () => {
  const childRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-plugin-zones-'));
  try {
    const leadsDir = path.join(childRoot, 'leads');
    await fs.mkdir(leadsDir, { recursive: true });
    await fs.writeFile(path.join(leadsDir, 'ses_zoneowner.md'), '# Lead brief\n', 'utf8');
    const scriptPath = path.join(childRoot, 'run-zones.mjs');
    const script = [
      "import { promises as fs } from 'node:fs';",
      "import path from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      "const plugin = (await import(pathToFileURL(process.env.PLUGIN_PATH).href)).default;",
      'const registered = [];',
      'await plugin.setup({ tool: { transform: async (fn) => fn({ add: (tool) => registered.push(tool) }) } });',
      'const tools = new Map(registered.map((tool) => [tool.name, tool]));',
      "const call = async (name, input, sessionID) => (await tools.get(name).execute(input, { sessionID })).content;",
      "const owner = 'ses_zoneowner';",
      "await call('room_create', { name: 'zone-room', handle: 'owner' }, owner);",
      "const store = JSON.parse(await fs.readFile(path.join(process.env.OPENCHAMBER_AGENT_ROOMS_DIR, 'rooms.json'), 'utf8'));",
      "const room = store.rooms.find((entry) => entry.name === 'zone-room');",
      "const ticketsFile = path.join(process.env.OPENCHAMBER_AGENT_ROOMS_DIR, 'tickets', room.id + '.json');",
      "const messagesFile = path.join(process.env.OPENCHAMBER_AGENT_ROOMS_DIR, 'messages', room.id + '.jsonl');",
      "const snapshot = async () => ({ tickets: await fs.readFile(ticketsFile, 'utf8').catch(() => ''), messages: await fs.readFile(messagesFile, 'utf8').catch(() => '') });",
      'const cases = JSON.parse(process.env.ZONE_CASES);',
      'const out = {};',
      'for (const [label, due] of Object.entries(cases)) {',
      '  const before = await snapshot();',
      "  const result = await call('room_ticket_create', { room: 'zone-room', title: label, due }, owner);",
      '  const after = await snapshot();',
      '  let dueAt = null;',
      "  if (!result.startsWith('Agent Rooms:')) {",
      '    const stored = JSON.parse(after.tickets);',
      '    dueAt = stored.tickets.find((ticket) => ticket.title === label)?.dueAt ?? null;',
      '  }',
      '  out[label] = { result, dueAt, rawUnchanged: before.tickets === after.tickets && before.messages === after.messages };',
      '}',
      'console.log(JSON.stringify(out));',
    ].join('\n');
    await fs.writeFile(scriptPath, script, 'utf8');
    const run = (zone, cases) => {
      const stdout = execFileSync(process.execPath, [scriptPath], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          TZ: zone,
          OPENCHAMBER_AGENT_ROOMS_DIR: path.join(childRoot, `store-${zone.replace(/[^A-Za-z]/g, '')}`),
          OPENCHAMBER_AGENT_ROOMS_LEADS_DIR: leadsDir,
          OPENCHAMBER_AGENT_ROOMS_WAKE_AGENT_MODE: 'off',
          PLUGIN_PATH: path.resolve('plugin/index.js'),
          ZONE_CASES: JSON.stringify(cases),
        },
        encoding: 'utf8',
      });
      return JSON.parse(stdout.trim().split('\n').filter(Boolean).pop());
    };

    const shanghai = run('Asia/Shanghai', { lower: '2000-01-01 00:00', upper: '2099-12-31 23:00' });
    assert.equal(shanghai.lower.result, `Agent Rooms: ${V052_DUE_RANGE_ERROR}`);
    assert.equal(shanghai.lower.dueAt, null);
    assert.equal(shanghai.lower.rawUnchanged, true);
    assert.ok(shanghai.upper.result.startsWith('Created #'), shanghai.upper.result);
    assert.equal(shanghai.upper.dueAt, Date.UTC(2099, 11, 31, 15, 0));
    assert.equal(shanghai.upper.rawUnchanged, false);

    const newYork = run('America/New_York', { lower: '2000-01-01 00:00', upper: '2099-12-31 23:00' });
    assert.ok(newYork.lower.result.startsWith('Created #'), newYork.lower.result);
    assert.equal(newYork.lower.dueAt, Date.UTC(2000, 0, 1, 5, 0));
    assert.equal(newYork.lower.rawUnchanged, false);
    assert.equal(newYork.upper.result, `Agent Rooms: ${V052_DUE_RANGE_ERROR}`);
    assert.equal(newYork.upper.dueAt, null);
    assert.equal(newYork.upper.rawUnchanged, true);

    const kolkata = run('Asia/Kolkata', { lower: '2000-01-01 00:00', upper: '2099-12-31 23:00' });
    assert.equal(kolkata.lower.result, `Agent Rooms: ${V052_DUE_RANGE_ERROR}`);
    assert.equal(kolkata.lower.dueAt, null);
    assert.equal(kolkata.lower.rawUnchanged, true);
    assert.ok(kolkata.upper.result.startsWith('Created #'), kolkata.upper.result);
    assert.equal(kolkata.upper.dueAt, Date.UTC(2099, 11, 31, 17, 30));
    assert.equal(kolkata.upper.rawUnchanged, false);

    const lordHowe = run('Australia/Lord_Howe', {
      missing: '2026-10-04 02:00',
      repeated: '2026-04-05 01:00',
      autumnValid: '2026-04-05 02:00',
      springValid: '2026-10-04 01:00',
    });
    assert.equal(lordHowe.missing.result, `Agent Rooms: ${v052DueLocalError('2026-10-04 02:00')}`);
    assert.equal(lordHowe.missing.rawUnchanged, true);
    assert.equal(lordHowe.repeated.result, `Agent Rooms: ${v052DueLocalError('2026-04-05 01:00')}`);
    assert.equal(lordHowe.repeated.rawUnchanged, true);
    assert.ok(lordHowe.autumnValid.result.startsWith('Created #'), lordHowe.autumnValid.result);
    assert.equal(lordHowe.autumnValid.dueAt, Date.UTC(2026, 3, 4, 15, 30));
    assert.ok(lordHowe.springValid.result.startsWith('Created #'), lordHowe.springValid.result);
    assert.equal(lordHowe.springValid.dueAt, Date.UTC(2026, 9, 3, 14, 30));
  } finally {
    await fs.rm(childRoot, { recursive: true, force: true });
  }
});

await check('v0.5.2 plugin I3 Kolkata tool output and persisted history use UTC+05:30 and stay static after UTC restart', async () => {
  const childRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-plugin-kolkata-'));
  try {
    const leadsDir = path.join(childRoot, 'leads');
    await fs.mkdir(leadsDir, { recursive: true });
    await fs.writeFile(path.join(leadsDir, 'ses_tzowner.md'), '# Lead brief\n', 'utf8');
    const storeDir = path.join(childRoot, 'store');
    const scriptPath = path.join(childRoot, 'run-history.mjs');
    const script = [
      "import { promises as fs } from 'node:fs';",
      "import path from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      "const plugin = (await import(pathToFileURL(process.env.PLUGIN_PATH).href)).default;",
      'const registered = [];',
      'await plugin.setup({ tool: { transform: async (fn) => fn({ add: (tool) => registered.push(tool) }) } });',
      'const tools = new Map(registered.map((tool) => [tool.name, tool]));',
      "const call = async (name, input, sessionID) => (await tools.get(name).execute(input, { sessionID })).content;",
      "const owner = 'ses_tzowner';",
      'const phase = process.env.PHASE;',
      'const storeDir = process.env.OPENCHAMBER_AGENT_ROOMS_DIR;',
      "const readRooms = async () => JSON.parse(await fs.readFile(path.join(storeDir, 'rooms.json'), 'utf8'));",
      "if (phase === 'set') {",
      "  await call('room_create', { name: 'tz-history', handle: 'owner' }, owner);",
      "  const room = (await readRooms()).rooms.find((entry) => entry.name === 'tz-history');",
      "  await call('room_ticket_create', { room: room.id, title: 'tz history ticket' }, owner);",
      "  let stored = JSON.parse(await fs.readFile(path.join(storeDir, 'tickets', room.id + '.json'), 'utf8'));",
      "  const ticket = stored.tickets.find((entry) => entry.title === 'tz history ticket');",
      "  const set = await call('room_ticket_update', { room: room.id, ticket: ticket.id, due: '2026-12-27T12:30:00Z' }, owner);",
      "  const changed = await call('room_ticket_update', { room: room.id, ticket: ticket.id, due: '2026-12-28T12:45:00Z' }, owner);",
      "  const read = await call('room_ticket_read', { room: room.id, ticket: ticket.id }, owner);",
      "  stored = JSON.parse(await fs.readFile(path.join(storeDir, 'tickets', room.id + '.json'), 'utf8'));",
      "  const raw = await fs.readFile(path.join(storeDir, 'tickets', room.id + '.json'), 'utf8');",
      "  const messagesRaw = await fs.readFile(path.join(storeDir, 'messages', room.id + '.jsonl'), 'utf8');",
      "  const messages = messagesRaw.split('\\n').filter(Boolean).map((line) => JSON.parse(line));",
      '  console.log(JSON.stringify({ roomId: room.id, ticketId: ticket.id, set, changed, read, raw, events: stored.tickets.find((entry) => entry.id === ticket.id).events.map((event) => event.text), systemWakes: messages.filter((message) => message.systemWake !== undefined).length }));',
      '} else {',
      "  const room = (await readRooms()).rooms.find((entry) => entry.name === 'tz-history');",
      "  const read = await call('room_ticket_read', { room: room.id, ticket: process.env.TICKET_ID }, owner);",
      "  const raw = await fs.readFile(path.join(storeDir, 'tickets', room.id + '.json'), 'utf8');",
      '  const stored = JSON.parse(raw);',
      '  console.log(JSON.stringify({ read, raw, events: stored.tickets.find((entry) => entry.id === process.env.TICKET_ID).events.map((event) => event.text) }));',
      '}',
    ].join('\n');
    await fs.writeFile(scriptPath, script, 'utf8');
    const baseEnv = {
      ...process.env,
      OPENCHAMBER_AGENT_ROOMS_DIR: storeDir,
      OPENCHAMBER_AGENT_ROOMS_LEADS_DIR: leadsDir,
      OPENCHAMBER_AGENT_ROOMS_WAKE_AGENT_MODE: 'off',
      PLUGIN_PATH: path.resolve('plugin/index.js'),
    };
    const run = (env) => {
      const stdout = execFileSync(process.execPath, [scriptPath], {
        cwd: process.cwd(),
        env: { ...baseEnv, ...env },
        encoding: 'utf8',
      });
      return JSON.parse(stdout.trim().split('\n').filter(Boolean).pop());
    };
    const kolkata = run({ TZ: 'Asia/Kolkata', PHASE: 'set' });
    assert.ok(kolkata.set.includes(', due 2026-12-27 18:00 (UTC+05:30)'), kolkata.set);
    assert.ok(kolkata.changed.includes(', due 2026-12-28 18:15 (UTC+05:30)'), kolkata.changed);
    assert.ok(kolkata.read.split('\n').includes('due: 2026-12-28 18:15 (UTC+05:30)'), kolkata.read);
    assert.deepEqual(kolkata.events.slice(-2), [
      'Due set to 2026-12-27 18:00 (UTC+05:30).',
      'Due changed from 2026-12-27 18:00 (UTC+05:30) to 2026-12-28 18:15 (UTC+05:30).',
    ]);
    assert.equal(kolkata.systemWakes, 0);
    const utc = run({ TZ: 'UTC', PHASE: 'read', TICKET_ID: kolkata.ticketId });
    const utcDueLine = utc.read.split('\n').find((line) => line.startsWith('due: '));
    assert.equal(utcDueLine, 'due: 2026-12-28 12:45 (UTC+00:00)', 'tool output recomputes local fields at render time');
    assert.ok(utc.read.includes('Due set to 2026-12-27 18:00 (UTC+05:30).'), utc.read);
    assert.ok(utc.read.includes('Due changed from 2026-12-27 18:00 (UTC+05:30) to 2026-12-28 18:15 (UTC+05:30).'), utc.read);
    assert.deepEqual(utc.events.slice(-2), kolkata.events.slice(-2), 'persisted history text stays static after timezone change');
    assert.equal(utc.raw, kolkata.raw, 'reading history in another timezone must not rewrite the ticket file');
  } finally {
    await fs.rm(childRoot, { recursive: true, force: true });
  }
});

const failures = checks.filter((entry) => !entry.ok);
console.log('');
if (failures.length) {
  console.log(`Kept for inspection: ${tempDir}`);
} else {
  await fs.rm(tempDir, { recursive: true, force: true });
  console.log(`Removed temp dir: ${tempDir}`);
}
console.log(`${checks.length - failures.length}/${checks.length} checks passed, ${failures.length} failed.`);
if (failures.length) {
  console.log('Failed checks:');
  for (const failure of failures) console.log(`  - ${failure.name}`);
}

process.exitCode = failures.length ? 1 : 0;
