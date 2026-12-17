// Run after npm run build with node --test tests/message-update.test.cjs
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { readFileSync } = require("node:fs");

const rawJid = "123:2@s.whatsapp.net";
const jid = "123@s.whatsapp.net";
const row = {
	pkId: 42,
	sessionId: "test",
	remoteJid: jid,
	id: "original",
	key: { id: "original", remoteJid: rawJid, fromMe: false },
	status: 1,
	message: { conversation: "example" },
};

function fixture({ previous = row, recreate = false } = {}) {
	const queries = [];
	const upserts = [];
	const events = [];
	const errors = [];
	const resets = [];
	const tx = {
		message: {
			findFirst: async ({ where }) => {
				queries.push(where);
				const matches = previous && Object.entries(where).every(([key, value]) => previous[key] === value);
				return matches ? previous : null;
			},
			upsert: async (args) => {
				upserts.push(args);
				assert.equal(Object.hasOwn(args.create, "pkId"), false);
				assert.equal(Object.hasOwn(args.update, "pkId"), false);
				return { pkId: recreate ? 73 : previous.pkId };
			},
		},
		chat: { updateMany: async (args) => resets.push(args) },
	};
	const prisma = { ...tx, $transaction: async (callback) => callback(tx) };
	const load = (path, mocks) => {
		const output = {};
		const code = readFileSync(require.resolve(path), "utf8");
		new Function("exports", "require", code)(output, (id) => mocks[id] ?? require(id));
		return output;
	};
	const utils = load("../dist/utils/prisma.js", { "../config/database": { prisma } });
	const { default: messageHandler } = load("../dist/whatsapp/store/handlers/message.js", {
		"../../../config/database": { prisma },
		"../../../utils": {
			...utils,
			logger: { debug() {}, info() {}, error(error) { errors.push(error); } },
			emitEvent(...args) { events.push(args); },
		},
	});
	const ev = new EventEmitter();
	messageHandler("test", ev).listen();
	const update = async (key, update) => ev.listeners("messages.update")[0]([{ key, update }]);
	return { update, queries, upserts, events, errors, resets };
}

test("update uses the stored message identity even if its JSON key has a device JID", async () => {
	const { update, upserts, events, errors, resets } = fixture();
	await update({ id: row.id, remoteJid: jid }, { status: 2 });
	assert.deepEqual(errors, []);
	assert.equal(upserts.length, 1);
	const { where, create, update: patch } = upserts[0];
	assert.deepEqual(where.sessionId_remoteJid_id, { id: row.id, remoteJid: jid, sessionId: row.sessionId });
	assert.equal(create.key.remoteJid, jid);
	assert.equal(patch.status, 2);
	assert.equal(Object.hasOwn(patch, "message"), false);
	assert.deepEqual(resets[0].where, { id: jid, sessionId: row.sessionId });
	assert.equal(events[0][2].messages.pkId, row.pkId);
});

test("revoke preserves target message identity instead of using the protocol message ID", async () => {
	const { update, upserts, events, errors } = fixture();
	await update({ id: row.id, remoteJid: jid }, {
		messageStubType: 1,
		key: { id: "revoke-command", remoteJid: rawJid, fromMe: true },
	});
	assert.deepEqual(errors, []);
	const { where, update: patch } = upserts[0];
	assert.equal(where.sessionId_remoteJid_id.id, row.id);
	assert.equal(patch.key.id, row.id);
	assert.equal(patch.key.fromMe, row.key.fromMe);
	assert.equal(events[0][2].messages.id, row.id);
	assert.equal(patch.messageStubType, 1);
});

test("a device JID finds a normalized row and recreates it without reusing its primary key", async () => {
	const { update, queries, upserts, events, errors } = fixture({ recreate: true });
	await update({ id: row.id, remoteJid: rawJid }, { status: 3 });
	assert.deepEqual(errors, []);
	assert.deepEqual(queries.map(query => query.remoteJid), [rawJid, jid]);
	assert.equal(upserts[0].create.remoteJid, jid);
	assert.equal(events[0][2].messages.pkId, 73);
});

test("same-ID key updates retain metadata and use legacy exact JIDs when present", async () => {
	const { update, queries, upserts, errors } = fixture({
		previous: { ...row, remoteJid: rawJid },
	});
	await update({ id: row.id, remoteJid: rawJid }, { key: { id: row.id, server_id: 123 } });
	assert.deepEqual(errors, []);
	assert.equal(queries.length, 1);
	assert.equal(upserts[0].where.sessionId_remoteJid_id.remoteJid, rawJid);
	assert.equal(upserts[0].update.key.server_id, 123);
});

test("incomplete and unknown message keys do not write another session's message", async () => {
	const { update, queries, upserts, errors, events } = fixture({
		previous: { ...row, sessionId: "other" },
	});
	await update({ remoteJid: jid }, { status: 2 });
	assert.equal(queries.length, 0);
	await update({ id: row.id, remoteJid: jid }, { status: 2 });
	assert.equal(queries[0].sessionId, "test");
	assert.deepEqual(upserts, []);
	assert.deepEqual(errors, []);
	assert.deepEqual(events, []);
});
