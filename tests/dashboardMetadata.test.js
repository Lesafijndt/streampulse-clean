import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMediaMetadataPatch, getMetadataLookupKey, isGenericMediaTitle, videoNeedsMetadataLookup } from '../src/mediaMetadata.js';
import { createDurationLookupOutcome, persistentDurationRetries, shouldRetryDurationLookup } from '../src/durationLookup.js';
import { lookupDashboardMetadata } from '../src/providerDurationProbe.js';
import { buildWaitingDurationPatch } from '../scripts/waiting-duration-patch.mjs';

const video = { id: 'yt-one', timestamp: 10, url: 'https://youtu.be/abcdefghijk', platform: 'youtube', title: 'YouTube Media (abcdefghijk)', durationSec: 123, duration: '02:03', durationSource: 'player', status: 'playing', upvotes: 17, playedAt: 20, requestedBy: 'viewer' };

test('reload keeps only active bounded failure cooldowns and drops local locks', () => {
  const now = 120000;
  const error = createDurationLookupOutcome({status: 'error', at: now});
  const unavailable = createDurationLookupOutcome({status: 'unavailable', at: now});
  assert.deepEqual(persistentDurationRetries({
    error, unavailable, pending: {status: 'pending'}, legacy: 'pending', success: {status: 'found'},
    deferred: {status: 'deferred'}, expired: {...error, nextRetryAt: now}, skewed: {...error, nextRetryAt: now + 86400000}
  }, now), {error, unavailable});
  assert.deepEqual(persistentDurationRetries(null), {});
});

const waiting = {...video, status: 'queue', durationSec: undefined, duration: '', durationSource: 'unknown'};
test('one-time duration repair only fills the exact waiting request and cannot overwrite other fields', () => {
  const row = {...waiting, channelRoom: '2o3a'};
  const entry = {...row, durationSec: 144, durationProvider: 'youtube-player-web', title: 'Changed', status:'watched'};
  assert.deepEqual(buildWaitingDurationPatch(row,entry), {durationSec:144, duration:'2:24',durationSource:'metadata',durationProvider:'youtube-player-web'});
  for (const changed of [null,{...row,status:'playing'},{...row,status:'watched'},{...row,url:'other'},
    {...row,channelRoom:'other'},{...row,timestamp:11},{...row,durationSec:155}]) {
    assert.deepEqual(buildWaitingDurationPatch(changed,entry),{});
  }
});
test('queued YouTube duration survives an HTTP error, timeout, or partial metadata without a stored video ID', async () => {
  for (const request of [async () => Response.json({error:'busy', durationSec:999}, {status:503}),
    async () => { throw new DOMException('timeout','TimeoutError'); }, async () => Response.json({title:'Actual title'})]) {
    let probes = 0;
    const metadata = await lookupDashboardMetadata(waiting, {request, probe: async id => {
      assert.equal(id, 'abcdefghijk'); probes++; return 41;
    }});
    assert.equal(probes, 1);
    assert.equal(metadata.durationSec, 41);
    assert.equal(metadata.durationProvider, 'youtube-cued-player');
  }
});

test('no competing playback probe or fabricated duration when the lookup cannot be completed', async () => {
  const request = async () => Response.json({error:'busy'}, {status:503});
  const probe = async () => assert.fail('no probe expected');
  for (const item of [video, {...waiting,status:'playing'}, {...waiting,status:'watched'}, {...waiting,platform:'tiktok'}]) {
    await assert.rejects(lookupDashboardMetadata(item, {request,probe}), /busy/);
  }
  await assert.rejects(lookupDashboardMetadata(waiting, {request,probe: async () => null}), /busy/);
  assert.equal((await lookupDashboardMetadata(waiting, {request: async () => Response.json({durationSec:22}),probe})).durationSec,22);
});

test('placeholder title remains eligible when the player already supplied duration', () => {
  assert.equal(videoNeedsMetadataLookup(video), true);
  assert.equal(isGenericMediaTitle('TikTok Short Clip'), true);
  assert.equal(isGenericMediaTitle('YouTube Media (abcdefghijk)'), true);
  assert.equal(isGenericMediaTitle('Video incredible'), false);
  const patch = buildMediaMetadataPatch(video, video, { title: 'Actual creator title', durationSec: 125, thumbnailUrl: 'https://cdn.example/image.jpg', status: 'watched', upvotes: 0 });
  assert.deepEqual(patch, { title: 'Actual creator title', thumbnail: 'https://cdn.example/image.jpg' });
  const updated = { ...video, ...patch };
  assert.equal(videoNeedsMetadataLookup(updated), false);
  for (const key of ['status', 'upvotes', 'playedAt', 'requestedBy', 'durationSec']) assert.equal(updated[key], video[key]);
});

test('custom titles survive and empty or generic responses never replace a title', () => {
  for (const title of ['', 'YouTube Media', 'TikTok Short Clip']) assert.equal(buildMediaMetadataPatch(video, video, { title }).title, undefined);
  assert.equal(buildMediaMetadataPatch(video, { ...video, title: 'My custom title' }, { title: 'Provider title' }).title, undefined);
});

test('late response cannot patch replacement generation, URL, or deleted row', () => {
  for (const current of [null, { ...video, timestamp: 11 }, { ...video, playedAt: 21 }, { ...video, url: 'https://youtu.be/other' }]) {
    assert.deepEqual(buildMediaMetadataPatch(video, current, { title: 'Actual title', durationSec: 200 }), {});
  }
});

test('title retries have their own bounded backoff unaffected by found player duration', () => {
  const key = getMetadataLookupKey(video);
  assert.notEqual(key, video.id);
  assert.notEqual(key, getMetadataLookupKey({ ...video, timestamp: 11 }));
  const outcomes = { [video.id]: createDurationLookupOutcome({ status: 'found', at: 0 }) };
  assert.equal(shouldRetryDurationLookup(outcomes[key], 0), true);
  outcomes[key] = createDurationLookupOutcome({ status: 'unavailable', at: 1000 });
  assert.equal(shouldRetryDurationLookup(outcomes[key], 60_999), false);
  assert.equal(shouldRetryDurationLookup(outcomes[key], 61_000), true);
  const next = createDurationLookupOutcome({ status: 'error', previous: outcomes[key], at: 61_000 });
  assert.equal(next.nextRetryAt, 361_000);
});

test('real missing duration is filled alongside title without unrelated queue writes', () => {
  const missing = { ...video, duration: '', durationSec: undefined, durationSource: 'unknown' };
  assert.deepEqual(buildMediaMetadataPatch(missing, missing, { title: 'Actual title', durationSec: 89, durationProvider: 'youtube', generation: 'bad' }), {
    title: 'Actual title', durationSec: 89, duration: '1:29', durationSource: 'metadata', durationProvider: 'youtube'
  });
});
