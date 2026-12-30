const test = require('node:test');
const assert = require('node:assert/strict');
const { loadService } = require('./helpers/load-service.cjs');

const beforeMidnight = new Date(2025, 5, 20, 23, 59, 59, 999).getTime();
const videoId = 8;
const schema = collectionName => ({ collectionName, schemaInstance: {} });
const sameDay = (record, key) =>
	record.UUID === key.UUID && record.videoId === key.videoId && record.watchDate === key.watchDate;

function watchFixture() {
	const video = { videoId, watchedCount: 100, uploaderInfo: { uid: 10 } };
	const controls = {
		now: beforeMidnight, published: true, removedBeforeUpdate: false, updateFailure: null, insertFailure: null,
		increments: 0, sessions: 0, errors: [],
	};
	const watchRecords = [];
	const matchesPublishedVideo = where => controls.published && where.videoId === videoId && where.pendingReview === false;
	const db = {
		selectDataByAggregateFromMongoDB: async (_schema, _collection, pipeline) => ({
			success: true, result: matchesPublishedVideo(pipeline[0].$match) ? [structuredClone(video)] : [],
		}),
		selectDataFromMongoDB: async (_where, _projection, _schema, collection) => {
			assert.equal(collection, 'following', 'a repeated view uses the count already loaded with the details');
			return { success: true, result: [] };
		},
		insertIfNotExist: async (where, record, _schema, collection, options) => {
			assert.equal(options?.session, undefined);
			assert.equal(collection, 'video-watch-record');
			assert.deepEqual({ ...where }, { UUID: record.UUID, videoId, watchDate: record.watchDate });
			if (controls.insertFailure) throw controls.insertFailure;
			const matched = watchRecords.some(existing => sameDay(existing, where));
			if (!matched) watchRecords.push(record);
			return { success: !matched, result: { acknowledged: true, matchedCount: Number(matched) } };
		},
		findOneAndUpdateWithOperators4MongoDB: async (where, update, _schema, collection, options) => {
			assert.equal(options?.session, undefined);
			assert.equal(collection, 'video');
			assert.deepEqual({ ...where }, { videoId, pendingReview: false });
			assert.deepEqual({ ...update.$inc }, { watchedCount: 1 });
			controls.increments++;
			assert.equal(controls.increments, watchRecords.length, 'only newly inserted watches may increment');
			if (controls.updateFailure) throw controls.updateFailure;
			if (controls.removedBeforeUpdate) return { success: false };
			video.watchedCount++;
			return { success: true, result: { watchedCount: video.watchedCount } };
		},
	};
	const mongoose = {
		async startSession() {
			controls.sessions++;
			throw new Error('a video view should not start a transaction');
		},
	};
	const { getVideoByKvidService } = loadService('src/service/VideoService.ts', {
		mongoose,
		'../cloudflare/index.js': {},
		'../common/DateTool.js': loadService('src/common/DateTool.ts'),
		'../common/ObjectTool.js': {},
		'../common/RandomTool.js': {},
		'../dbPool/DbClusterPool.js': db,
		'../dbPool/schema/FeedSchema.js': { FollowingSchema: schema('following') },
		'../dbPool/schema/UserSchema.js': {},
		'../dbPool/schema/VideoSchema.js': { VideoSchema: schema('video') },
		'../dbPool/schema/VideoWatchRecordSchema.js': { VideoWatchRecordSchema: schema('video-watch-record') },
		'../elasticsearchPool/ElasticsearchClusterPool.js': {},
		'../elasticsearchPool/template/VideoDocument.js': {},
		'./BlockService.js': { checkBlockUserService: async () => ({}), checkIsBlockedByOtherUserService: async () => ({}) },
		'./BrowsingHistoryService.js': { createOrUpdateBrowsingHistoryService: async () => {} },
		'./SequenceValueService.js': {},
		'./UserService.js': {
			checkUserTokenByUuidService: async (uuid, token) => ({ success: !!uuid && token === 'token' }),
			getUserUid: async uuid => ({ viewer: 1, other: 2 })[uuid],
		},
		'./VideoVoteService.js': {
			checkUserHasDownvoted: async () => false, checkUserHasUpvoted: async () => false,
			getVideoDownvoteCount: async () => 0, getVideoUpvoteCount: async () => 0,
		},
		'./loggingService.js': { logging: (_level, message, error) => controls.errors.push(error ?? message) },
	}, { Date: class extends Date { constructor() { super(controls.now); } } });
	return {
		view: (uuid = 'viewer', token = 'token') => getVideoByKvidService({ videoId }, uuid, token),
		controls, watchRecords, count: () => video.watchedCount,
	};
}

test('video details count the first signed-in view per server-local day', async () => {
	const { view, controls, watchRecords, count } = watchFixture();
	const firstWatchTime = beforeMidnight - 60000;
	controls.now = firstWatchTime;
	assert.equal((await view()).video.watchedCount, 101);
	controls.now = beforeMidnight;
	assert.equal((await view()).video.watchedCount, 101);
	assert.equal(watchRecords.length, 1);
	assert.equal(watchRecords[0].watchDate, '2025-06-20');
	assert.equal(watchRecords[0].watchDateTime, firstWatchTime);

	const afterMidnight = beforeMidnight + 1;
	controls.now = afterMidnight;
	assert.equal((await view()).video.watchedCount, 102);
	assert.equal(count(), 102);
	assert.equal(watchRecords[1].watchDate, '2025-06-21');
	assert.equal(watchRecords[1].watchDateTime, afterMidnight);
	assert.deepEqual(controls.errors, []);
	assert.equal(controls.sessions, 0);
});

test('concurrent requests for the same daily key increment once without a session', async () => {
	const { view, controls, watchRecords, count } = watchFixture();
	const responses = await Promise.all(Array.from({ length: 8 }, () => view()));
	assert.ok(responses.every(response => response.success && [100, 101].includes(response.video.watchedCount)));
	assert.ok(responses.some(response => response.video.watchedCount === 101));
	assert.equal((await view()).video.watchedCount, 101);
	assert.equal(watchRecords.length, 1);
	assert.equal(count(), 101);
	assert.equal(controls.increments, 1);
	assert.equal(controls.sessions, 0);
	assert.deepEqual(controls.errors, []);
});

test('an unsuccessful watch insert leaves the counter alone and the next view can count', async () => {
	const { view, controls, watchRecords, count } = watchFixture();
	const failure = new Error('simulated insert failure');
	controls.insertFailure = failure;
	assert.equal((await view()).video.watchedCount, 100);
	assert.deepEqual(controls.errors, [failure]);
	assert.equal(watchRecords.length, 0);
	assert.equal(controls.increments, 0);
	controls.insertFailure = null;
	assert.equal((await view()).video.watchedCount, 101);
	assert.equal(watchRecords.length, 1);
	assert.equal(count(), 101);
});

test('a failed increment leaves the daily watch intact and does not retry or break details', async () => {
	const { view, controls, watchRecords, count } = watchFixture();
	const failure = new Error('simulated counter write failure');
	controls.updateFailure = failure;
	const result = await view();
	assert.equal(result.success, true);
	assert.equal(result.video.watchedCount, 100);
	assert.deepEqual(controls.errors, [failure]);
	assert.equal(watchRecords.length, 1);
	controls.updateFailure = null;
	assert.equal((await view()).video.watchedCount, 100);
	assert.equal(controls.increments, 1);
	assert.equal(count(), 100);
	controls.now = beforeMidnight + 1;
	assert.equal((await view()).video.watchedCount, 101);
	assert.equal(controls.increments, 2);
	assert.equal(watchRecords.length, 2);
	assert.deepEqual(controls.errors, [failure]);
});

test('a missing viewer UID skips both writes without breaking the detail response', async () => {
	const { view, controls, watchRecords } = watchFixture();
	const result = await view('missing');
	assert.equal(result.success, true);
	assert.equal(result.video.watchedCount, 100);
	assert.equal(watchRecords.length, 0);
	assert.equal(controls.increments, 0);
	assert.equal(controls.errors.length, 1);
});

test('a video removed after the detail query gets no increment or retry', async () => {
	const { view, controls, count, watchRecords } = watchFixture();
	controls.removedBeforeUpdate = true;
	assert.equal((await view()).video.watchedCount, 100);
	assert.equal(count(), 100);
	assert.equal(watchRecords.length, 1);
	assert.equal(controls.increments, 1);
	assert.equal(controls.errors.length, 1);
});

test('another signed-in viewer counts separately for the same video and date', async () => {
	const { view, watchRecords, count } = watchFixture();
	assert.equal((await view()).video.watchedCount, 101);
	assert.equal((await view('other')).video.watchedCount, 102);
	assert.equal((await view('other')).video.watchedCount, 102);
	assert.equal(watchRecords.length, 2);
	assert.equal(count(), 102);
});

test('anonymous and unpublished video details do not count watches', async () => {
	const { view, controls, watchRecords, count } = watchFixture();
	assert.equal((await view('viewer', '')).video.watchedCount, 100);
	controls.published = false;
	assert.equal((await view()).success, false);
	assert.equal(watchRecords.length, 0);
	assert.equal(count(), 100);
});
