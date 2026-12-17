// Run after npm run build with node --test tests/session-lifecycle.test.cjs
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { readFileSync } = require("node:fs");
const { setImmediate: tick } = require("node:timers/promises");

const tables = ["chat", "contact", "message", "groupMetadata", "label", "session"];
const removed = tables.map(table => [table, "test"]);

function fixture(retries = 0) {
	const events = [];
	const sockets = [];
	const deleted = [];
	const timers = [];
	const stored = new Set();
	const prisma = { $transaction: async (queries) => Promise.all(queries) };
	for (const table of tables) {
		prisma[table] = { deleteMany: ({ where }) => {
			if (table === "session") stored.delete(where.sessionId);
			return deleted.push([table, where.sessionId]);
		} };
	}
	prisma.session.upsert = async ({ create }) => stored.add(create.sessionId);
	prisma.session.findFirst = async ({ where }) => stored.has(where.sessionId) ? { pkId: 1 } : null;
	const mocks = {
		baileys: {
			__esModule: true,
			DisconnectReason: { loggedOut: 401, connectionReplaced: 440, restartRequired: 515 },
			makeCacheableSignalKeyStore() {},
			default() {
				const socket = { ev: new EventEmitter(), end: async () => {}, logout: async () => {} };
				sockets.push(socket);
				return socket;
			},
		},
		"./store": {
			Store: class { unlisten() {} },
			useSession: async () => ({ state: {}, saveCreds() {} }),
		},
		"../config/database": { prisma },
		"../config/env": { MAX_RECONNECT_RETRIES: retries },
		"../types": { WAStatus: { Disconected: "disconnected" } },
		"../utils": { logger: { info() {}, warn() {}, error() {} }, emitEvent(...args) { events.push(args); } },
		qrcode: { toDataURL: async () => "qr" },
	};
	const output = {};
	const code = readFileSync(require.resolve("../dist/whatsapp/service.js"), "utf8");
	new Function("exports", "require", "setTimeout", "clearTimeout", code)(
		output, (id) => mocks[id], (fn) => timers.push(fn), (id) => timers.splice(id - 1, 1),
	);
	const service = output.default;
	service.whatsappVersion = { version: [] };
	const start = (options) => service.createSession({ sessionId: "test", ...options });
	const close = (statusCode) => sockets.at(-1).ev.emit("connection.update", {
		connection: "close", lastDisconnect: { error: { output: { statusCode } } },
	});
	return { service, sockets, timers, deleted, start, close, events, mocks, prisma, stored };
}

for (const code of [408, 440, 401]) {
	test(code === 401 ? "logout clears all session data" : "close " + code + " preserves history", async () => {
		const { service, deleted, timers, start, close } = fixture();
		await start();
		close(code);
		await tick();
		assert.equal(service.sessionExists("test"), false);
		assert.deepEqual(deleted, code === 401 ? removed : []);
		assert.equal(timers.length, 0);
	});
}

test("515 replaces the QR socket once and ignores stale close events", async () => {
	const { service, sockets, timers, deleted, start, close } = fixture();
	const res = { end() { this.writableEnded = true; }, write() {} };
	await Promise.all([start({ SSE: true, res }), start()]);
	assert.equal(sockets.length, 1);
	close(515);
	close(401);
	assert.equal(res.writableEnded, true);
	assert.equal(timers.length, 1);
	timers.shift()();
	await tick();
	assert.equal(sockets.length, 2);
	sockets[1].ev.emit("connection.update", { connection: "open" });
	await tick();
	assert.equal(service.sessionExists("test"), true);
	assert.deepEqual(deleted, []);
});

test("failed logout keeps credentials and successful logout waits before deleting", async () => {
	const { service, sockets, deleted, start, close, events } = fixture();
	await start();
	sockets[0].logout = async () => { throw new Error("428"); };
	await assert.rejects(service.deleteSession("test"), /428/);
	assert.equal(service.sessionExists("test"), true);
	assert.deepEqual(deleted, []);
	sockets[0].logout = async () => {
		close(401);
		await tick();
		assert.deepEqual(deleted, []);
	};
	await service.deleteSession("test");
	assert.equal(service.sessionExists("test"), false);
	assert.deepEqual(deleted, removed);
	assert.deepEqual(events, [["connection.update", "test", { status: "disconnected" }]]);
});

test("delete cancels pending reconnect without logging out a closed socket", async () => {
	const { service, sockets, timers, deleted, start, close, events } = fixture(1);
	await start();
	sockets[0].logout = async () => assert.fail("socket already closed");
	close(408);
	assert.equal(timers.length, 1);
	await service.deleteSession("test");
	assert.equal(timers.length, 0);
	assert.equal(service.sessionExists("test"), false);
	assert.deepEqual(deleted, removed);
	assert.deepEqual(events, [["connection.update", "test", { status: "disconnected" }]]);
});

test("expired QR stops the socket without deleting data", async () => {
	const { service, sockets, start, deleted } = fixture();
	await start({ SSE: true, res: { writableEnded: true } });
	sockets[0].ev.emit("connection.update", { qr: "expired" });
	await tick();
	assert.equal(service.sessionExists("test"), false);
	assert.deepEqual(deleted, []);
});

test("failed reconnect releases the session so it can be started again", async () => {
	const { service, sockets, timers, start, close, mocks, deleted } = fixture(1);
	await start();
	close(408);
	const store = mocks["./store"];
	const useSession = store.useSession;
	store.useSession = async () => { throw new Error("database unavailable"); };
	await timers.shift()();
	assert.equal(service.sessionExists("test"), false);
	assert.deepEqual(deleted, []);
	store.useSession = useSession;
	await start();
	assert.equal(sockets.length, 2);
	assert.equal(service.sessionExists("test"), true);
});

test("failed logout processes a close event received during logout", async () => {
	const { service, sockets, timers, start, close, deleted } = fixture(1);
	await start();
	sockets[0].logout = async () => {
		close(408);
		throw new Error("connection closed");
	};
	await assert.rejects(service.deleteSession("test"), /connection closed/);
	assert.equal(timers.length, 1);
	await timers.shift()();
	assert.equal(sockets.length, 2);
	assert.equal(service.sessionExists("test"), true);
	assert.deepEqual(deleted, []);
});

test("a session preserved after retries run out can be deleted", async () => {
	const { service, start, close, deleted, stored } = fixture();
	await start();
	close(408);
	await tick();
	assert.equal(service.sessionExists("test"), false);
	assert.equal(stored.has("test"), true);

	const controller = {};
	const controllerCode = readFileSync(require.resolve("../dist/controllers/session.js"), "utf8");
	new Function("exports", "require", controllerCode)(controller, (id) => ({
		"../whatsapp/service": service,
		"../utils": { logger: { error() {} } },
	})[id]);
	const apiKeyValidator = () => {};
	const routes = {};
	const routeCode = readFileSync(require.resolve("../dist/routes/sessions.js"), "utf8");
	const routeMocks = {
		"../controllers": { session: controller },
		"../middlewares/session-validator": () => assert.fail("offline session is rejected"),
		"../middlewares/request-validator": () => {},
		"../middlewares/api-key-validator": { apiKeyValidator, apiKeyValidatorParam: apiKeyValidator },
	};
	new Function("exports", "require", routeCode)(routes, (id) => routeMocks[id] ?? require(id));
	const deleteRoute = routes.default.stack.find(layer => layer.route?.methods.delete).route;
	assert.deepEqual(deleteRoute.stack.map(layer => layer.handle), [apiKeyValidator, controller.del]);
	const request = { params: { sessionId: "test" } };
	const response = {
		status(code) { this.statusCode = code; return this; },
		json(body) { this.body = body; },
	};
	await controller.del(request, response);
	assert.equal(response.statusCode, 200);
	assert.deepEqual(deleted, removed);
	assert.equal(stored.has("test"), false);
	await controller.del(request, response);
	assert.equal(response.statusCode, 404);
});

test("SSE startup failure emits an error before ending the stream", async () => {
	const { service, start, prisma } = fixture();
	const chunks = [];
	const res = {
		headersSent: true,
		write(chunk) { chunks.push(chunk); },
		end() { this.writableEnded = true; },
	};
	prisma.session.upsert = async () => { throw new Error("database unavailable"); };
	await start({ SSE: true, res });
	assert.deepEqual(chunks, ['data: {"error":"Unable to create session"}\n\n']);
	assert.equal(res.writableEnded, true);
	assert.equal(service.sessionExists("test"), false);
});

test("a close during startup waits for configuration persistence before cleanup", async () => {
	const { service, start, close, deleted, prisma, stored } = fixture();
	const upsert = prisma.session.upsert;
	let finish;
	const pending = new Promise(resolve => { finish = resolve; });
	prisma.session.upsert = async (args) => {
		await pending;
		return upsert(args);
	};
	const startup = start();
	await tick();
	close(401);
	assert.deepEqual(deleted, []);
	await assert.rejects(service.deleteSession("test"), /Session unavailable/);
	finish();
	await startup;
	await tick();
	assert.equal(stored.has("test"), false);
	assert.equal(service.sessionExists("test"), false);
	assert.deepEqual(deleted, removed);
});
