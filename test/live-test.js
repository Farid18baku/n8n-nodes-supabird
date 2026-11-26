/**
 * Live test: loads the BUILT nodes (dist/) and runs their real code against https://api.supabird.io/v1
 * with a minimal stand-in for n8n's execution context (HTTP goes through fetch, the credential's
 * `authenticate` template is applied). The API key is never stored in this repo:
 *
 *   SUPABIRD_KEY_FILE=path/to/key.txt node test/live-test.js [--ideas]
 *   (or SUPABIRD_API_KEY=... node test/live-test.js)
 *
 * Without --ideas the (credit-spending) /v1/ideas call is skipped.
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const key = (
	process.env.SUPABIRD_API_KEY ||
	(process.env.SUPABIRD_KEY_FILE ? fs.readFileSync(process.env.SUPABIRD_KEY_FILE, 'utf8') : '')
).trim();
if (!key) {
	console.error('Set SUPABIRD_API_KEY or SUPABIRD_KEY_FILE');
	process.exit(2);
}
const runIdeas = process.argv.includes('--ideas');

const { SupaBirdApi } = require('../dist/credentials/SupaBirdApi.credentials.js');
const { SupaBird } = require('../dist/nodes/SupaBird/SupaBird.node.js');
const { SupaBirdTrigger } = require('../dist/nodes/SupaBirdTrigger/SupaBirdTrigger.node.js');

const credential = new SupaBirdApi();
const scrub = (s) => String(s).split(key).join('<key>');

async function http(options, apiKey) {
	const url = new URL(options.url);
	for (const [k, v] of Object.entries(options.qs || {})) url.searchParams.set(k, String(v));
	const headers = { Accept: 'application/json', ...(options.headers || {}) };
	// apply the credential's `authenticate` template: '=Bearer {{$credentials.apiKey}}'
	for (const [k, v] of Object.entries(credential.authenticate.properties.headers)) {
		headers[k] = v.replace(/^=/, '').replace('{{$credentials.apiKey}}', apiKey);
	}
	const init = { method: options.method || 'GET', headers };
	if (options.body !== undefined) {
		init.body = JSON.stringify(options.body);
		headers['Content-Type'] = 'application/json';
	}
	const res = await fetch(url, init);
	const text = await res.text();
	let body;
	try {
		body = text ? JSON.parse(text) : {};
	} catch {
		body = { raw: text };
	}
	const outHeaders = {};
	res.headers.forEach((v, k) => (outHeaders[k] = v));
	if (!options.ignoreHttpStatusErrors && res.status >= 400) {
		throw new Error(`HTTP ${res.status}`);
	}
	return options.returnFullResponse ? { statusCode: res.status, headers: outHeaders, body } : body;
}

function makeContext(params, extra = {}) {
	const staticData = extra.staticData || {};
	const ctx = {
		getInputData: () => [{ json: {} }],
		getNodeParameter(name, _i, fallback) {
			// poll/loadOptions call getNodeParameter(name, fallback); execute calls (name, i, fallback)
			const hasIndex = typeof _i === 'number';
			const fb = hasIndex ? fallback : _i;
			const parts = name.split('.');
			let v = params;
			for (const p of parts) v = v == null ? undefined : v[p];
			return v === undefined ? fb : v;
		},
		getNode: () => ({ name: 'SupaBird', type: 'n8n-nodes-supabird.supaBird', typeVersion: 1 }),
		getTimezone: () => 'Europe/Berlin',
		continueOnFail: () => false,
		getMode: () => extra.mode || 'trigger',
		getWorkflowStaticData: () => staticData,
		helpers: {
			httpRequestWithAuthentication: async (_cred, options) => http(options, extra.apiKey || key),
			returnJsonArray: (a) => (Array.isArray(a) ? a : [a]).map((json) => ({ json })),
			constructExecutionMetaData: (items, { itemData }) =>
				items.map((it) => ({ ...it, pairedItem: itemData })),
		},
	};
	return ctx;
}

const node = new SupaBird();
const trigger = new SupaBirdTrigger();
async function run(params) {
	const out = await node.execute.call(makeContext(params));
	return out[0].map((i) => i.json);
}
async function poll(params, staticData, mode = 'trigger') {
	return trigger.poll.call(makeContext(params, { staticData, mode }));
}

let passed = 0;
const step = async (name, fn) => {
	try {
		const r = await fn();
		passed++;
		console.log(`PASS ${name}${r ? ' - ' + scrub(r) : ''}`);
	} catch (e) {
		console.log(`FAIL ${name} - ${scrub(e.stack || e.message)}`);
		throw e;
	}
};

(async () => {
	const createdPostIds = [];
	const createdSlotIds = [];
	try {
		await step('credential test GET /me', async () => {
			const t = credential.test.request;
			const me = await http({ method: t.method, url: t.baseURL + t.url }, key);
			assert(me.name && me.plan !== undefined, 'unexpected /me body');
			return `${me.name} (@${me.x_username}), plan ${me.plan}`;
		});

		await step('invalid key maps to a clear 401 error (no key echoed)', async () => {
			let err;
			try {
				await node.execute.call(
					makeContext(
						{ resource: 'socialSet', operation: 'getAll' },
						{ apiKey: 'sb_live_invalid_key_for_test' },
					),
				);
			} catch (e) {
				err = e;
			}
			assert(err, 'expected an error');
			assert(/not valid/i.test(err.message), err.message);
			return err.message;
		});

		let socialSetId;
		await step('loadOptions getSocialSets', async () => {
			const opts = await node.methods.loadOptions.getSocialSets.call(makeContext({}));
			assert(opts.length >= 1 && opts[0].value && opts[0].name);
			socialSetId = opts[0].value;
			return JSON.stringify(opts);
		});

		await step('Social Set / Get Many', async () => {
			const sets = await run({ resource: 'socialSet', operation: 'getAll' });
			assert(sets.length >= 1 && sets[0].id);
			return `${sets.length} set(s): ${sets.map((s) => s.name).join(', ')}`;
		});

		// ---- triggers: first run, before anything exists ----
		const scheduledState = {};
		const draftState = {};
		await step('Trigger first run emits nothing (scheduled, draft)', async () => {
			assert.strictEqual(await poll({ event: 'scheduledPost' }, scheduledState), null);
			assert.strictEqual(await poll({ event: 'draft' }, draftState), null);
			assert.strictEqual(scheduledState.initialized, true);
			return `scheduled seen=${scheduledState.seenIds.length}, drafts seen=${draftState.seenIds.length}`;
		});

		// ---- create a post 12 days out ----
		const when = new Date(Date.now() + 12 * 24 * 3600 * 1000);
		when.setUTCHours(15, 0, 0, 0);
		let postId;
		await step('Post / Create (scheduled_at +12 days, X only default)', async () => {
			const r = await run({
				resource: 'post',
				operation: 'create',
				contentType: 'post',
				text: 'Integration test post, do not publish.',
				when: 'scheduledAt',
				scheduledAt: when.toISOString(),
				networks: [],
				additionalFields: {},
			});
			assert.strictEqual(r.length, 1);
			assert(r[0].id && r[0].status === 'scheduled', JSON.stringify(r[0]));
			postId = r[0].id;
			createdPostIds.push(postId);
			return `id=${postId} status=${r[0].status} at=${r[0].scheduled_at}`;
		});

		await step('Post / Get', async () => {
			const r = await run({ resource: 'post', operation: 'get', postId });
			assert.strictEqual(r[0].id, postId);
			return `status=${r[0].status}, waiting_for_url=${JSON.stringify(r[0].waiting_for_url)}`;
		});

		await step('Trigger New Scheduled Post emits the new post once (dedupe)', async () => {
			const first = await poll({ event: 'scheduledPost' }, scheduledState);
			assert(first && first[0].length === 1 && first[0][0].json.id === postId, 'expected 1 new item');
			const second = await poll({ event: 'scheduledPost' }, scheduledState);
			assert.strictEqual(second, null, 'second poll must not re-emit');
			return `emitted ${first[0][0].json.id}, second poll null`;
		});

		await step('Trigger manual mode returns latest item without state', async () => {
			const st = {};
			const r = await poll({ event: 'scheduledPost' }, st, 'manual');
			assert(r && r[0].length === 1 && r[0][0].json.id === postId);
			assert.strictEqual(st.initialized, undefined);
			return 'ok';
		});

		await step('Trigger first run on published + saved ideas (empty lists on test account)', async () => {
			const a = await poll({ event: 'publishedPost' }, {});
			const b = await poll({ event: 'savedIdea' }, {});
			assert.strictEqual(a, null);
			assert.strictEqual(b, null);
			return 'both null';
		});

		await step('Post / Unschedule', async () => {
			const r = await run({ resource: 'post', operation: 'unschedule', postId });
			assert.strictEqual(r[0].status, 'unscheduled', JSON.stringify(r[0]));
			createdPostIds.pop();
			return r[0].message;
		});

		await step('Trigger New Draft emits the unscheduled post', async () => {
			const r = await poll({ event: 'draft' }, draftState);
			assert(r && r[0].some((i) => i.json.id === postId), 'draft not emitted');
			return `emitted ${r[0].length} item(s)`;
		});

		await step('Posting Slot / Add (then removed directly via API)', async () => {
			const r = await run({
				resource: 'postingSlot',
				operation: 'add',
				weekday: 'sunday',
				localTime: '03:17',
				additionalFields: { tagName: 'n8n-test' },
			});
			createdSlotIds.push('sunday-0317');
			assert(r[0].created_slot && r[0].created_slot.id === 'sunday-0317', 'slot not found in calendar');
			return `created_slot=${JSON.stringify(r[0].created_slot)}`;
		});

		await step('Validation errors (thread < 2 parts, bad time)', async () => {
			let e1, e2;
			try {
				await run({
					resource: 'post', operation: 'create', contentType: 'thread',
					threadParts: { parts: [{ text: 'only one' }] }, when: 'nextSlot', networks: [], additionalFields: {},
				});
			} catch (e) { e1 = e; }
			try {
				await run({ resource: 'postingSlot', operation: 'add', weekday: 'monday', localTime: '9am', additionalFields: {} });
			} catch (e) { e2 = e; }
			assert(e1 && /2 and 25/.test(e1.message) && e2 && /HH:MM/.test(e2.message));
			return 'ok (no API calls made)';
		});

		if (runIdeas) {
			await step('Idea / Generate (single /v1/ideas call, 202 job polling)', async () => {
				const t0 = Date.now();
				const r = await run({
					resource: 'idea',
					operation: 'generate',
					writingStyle: 'creators',
					creators: 'levelsio',
					numberOfPosts: 5,
					additionalFields: { instructions: 'Integration test, keep ideas short.' },
				});
				assert(r.length >= 1 && r[0].content, JSON.stringify(r).slice(0, 300));
				return `${r.length} ideas in ${Math.round((Date.now() - t0) / 1000)}s, first: "${String(r[0].content).slice(0, 80)}"`;
			});
		} else {
			console.log('SKIP Idea / Generate (run with --ideas)');
		}
	} finally {
		// cleanup, always
		for (const id of createdPostIds) {
			try {
				await http({ method: 'DELETE', url: `https://api.supabird.io/v1/posts/${id}` }, key);
				console.log(`cleanup: unscheduled ${id}`);
			} catch (e) {
				console.log(`cleanup FAILED for post ${id}: ${e.message}`);
			}
		}
		for (const id of createdSlotIds) {
			try {
				await http({ method: 'DELETE', url: `https://api.supabird.io/v1/posting-slots/${id}` }, key);
				console.log(`cleanup: deleted slot ${id}`);
			} catch (e) {
				console.log(`cleanup FAILED for slot ${id}: ${e.message}`);
			}
		}
		try {
			const sched = await http({ url: 'https://api.supabird.io/v1/posts/scheduled', qs: { limit: 5 } }, key);
			console.log(`final scheduled list length: ${sched.data.length}`);
			if (sched.data.length) process.exitCode = 1;
		} catch (e) {
			console.log('final check failed: ' + e.message);
		}
	}
	console.log(`\n${passed} steps passed`);
})().catch((e) => {
	console.error('TEST RUN FAILED');
	process.exitCode = 1;
});
