import { buildMediaMetadataPatch } from '../src/mediaMetadata.js';

// A stable media ID can be reused when a viewer requests a previously watched URL.
export function buildWaitingDurationPatch(row, entry) {
  if (row?.channelRoom !== '2o3a' || row.status !== 'queue' || row.url !== entry.url ||
      !Number.isFinite(entry.timestamp) || row.timestamp !== entry.timestamp) return {};
  return buildMediaMetadataPatch(row, row, {
    durationSec: entry.durationSec, durationProvider: entry.durationProvider,
  });
}
