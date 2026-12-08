import fs from 'node:fs';
import path from 'node:path';
import {fail, sha} from '../adapter.mjs';
import {inspectAchievementBytes} from './achievements.mjs';
import {issuedAchievementTransferSchema} from './issued-achievement-transfer.mjs';
import {assertIsolatedSaveWorkspace, publishVerifiedSaveCopy} from './save-copy.mjs';
import {container, field, fields, replace, wrap} from './wire.mjs';

export const achievementActivationTransferSchema = issuedAchievementTransferSchema.omit({serials: true});

const prefix = 'ACHIEVEMENT_ACTIVATION';
const editor = 'CNRELWin7.2.0';
const beforeMetadata = field(1, 2, Buffer.from([23]));
const afterMetadata = field(1, 2, Buffer.from([23, 83]));
const enabledFlag = field(5, 0, 1);

const without = (parts, ...ids) => Buffer.concat(parts.filter(row => !ids.includes(row.id)).map(row => row.raw));
const sameLayout = (a, b) => a.length === b.length && a.every((part, index) =>
  part.id === b[index].id && part.wire === b[index].wire);

function singleMessage(parts, id) {
  const matches = parts.filter(part => part.id === id);
  return matches.length === 1 && matches[0].wire === 2 ? matches[0].data : null;
}

function readSave(mapPath, bytes, levelIdentity) {
  const state = inspectAchievementBytes(mapPath, bytes);
  if (state.levelIdentity !== levelIdentity) {
    fail(prefix + '_IDENTITY_MISMATCH', 'Each input must retain the declared embedded level identity.', {mapPath, actual: state.levelIdentity});
  }
  const root = container(bytes);
  const parts = fields(root);
  const title = singleMessage(parts, 2);
  const metadata = singleMessage(parts, 21);
  const peripheral = singleMessage(parts, 25);
  const domain = peripheral && singleMessage(fields(peripheral), 3);
  const opaque = singleMessage(parts, 46);
  if (state.editorVersion !== editor || !title?.length || !metadata || !domain || !opaque || !state.configuration) {
    fail(prefix + '_LAYOUT_UNSUPPORTED', 'Expected the CN 7.2 activation context of a readable GIL.', {mapPath});
  }
  return {mapPath, bytes, state, root, parts, title, metadata, peripheral, domain, opaque};
}

function readInput({mapPath, sha256}, levelIdentity) {
  const file = path.resolve(mapPath);
  let bytes;
  try {
    if (path.extname(file).toLowerCase() === '.gil' && fs.statSync(file).isFile()) bytes = fs.readFileSync(file);
  } catch {
    // Keep unreadable files and unsupported paths on the same error boundary.
  }
  if (!bytes) fail('INVALID_MAP_PATH', 'Expected a readable .gil save.', {mapPath: file});
  if (sha(bytes) !== sha256) fail(prefix + '_HASH_MISMATCH', 'Input SHA-256 does not match the declared hash.', {mapPath: file});
  return readSave(file, bytes, levelIdentity);
}

function observedOpaqueRows(bytes) {
  try {
    const records = fields(bytes);
    if (records.length !== 5 || records.some(row => row.id !== 1 || row.wire !== 2)) return null;
    const pairs = records.map(record => fields(record.data));
    if (pairs.some(pair => pair.length !== 2 || pair.some((row, index) => row.id !== index + 1 || row.wire !== 0))) return null;
    return {records, firstPair: pairs[0]};
  } catch {
    return null;
  }
}

function validateWitness(before, after) {
  const unsupported = reason => fail(prefix + '_WITNESS_UNSUPPORTED', reason,
    {witnessBefore: before.mapPath, witnessAfter: after.mapPath});
  if (!sameLayout(before.parts, after.parts) || !without(before.parts, 21, 25, 46).equals(without(after.parts, 21, 25, 46))) {
    unsupported('The same-level witness must retain its title and all other root fields.');
  }
  if (!before.metadata.equals(beforeMetadata) || !after.metadata.equals(afterMetadata)) {
    unsupported('Expected the observed packed f21.f1 transition from [23] to [23,83].');
  }
  const {configuration: prior} = before.state;
  const {configuration: next} = after.state;
  const ordinaryRows = fields(before.domain).slice(2);
  if (prior.enabled !== false || next.enabled !== true || prior.allowRoomSettlement !== false ||
      next.allowRoomSettlement !== false || !ordinaryRows.length || ordinaryRows.some(row => row.id !== 4) ||
      prior.ordinary.some(record => record.serial < 2) ||
      !after.peripheral.equals(replace(before.peripheral, 3, 2, Buffer.concat([before.domain, enabledFlag])))) {
    unsupported('Expected an established ordinary achievement domain with only its total switch appended.');
  }
  const earlierOpaque = observedOpaqueRows(before.opaque);
  const laterOpaque = observedOpaqueRows(after.opaque);
  if (!earlierOpaque || !laterOpaque ||
      earlierOpaque.firstPair.every((row, index) => row.value === laterOpaque.firstPair[index].value) ||
      earlierOpaque.records.slice(1).some((row, index) => !row.raw.equals(laterOpaque.records[index + 1].raw))) {
    unsupported('Expected five observed f46 pairs with a change limited to the first pair.');
  }
}

export function copyAchievementActivation(args, workspace) {
  const parsed = achievementActivationTransferSchema.safeParse(args);
  if (!parsed.success) fail('INVALID_ACHIEVEMENT_ACTIVATION_TRANSFER', 'Invalid achievement activation transfer request.', {issues: parsed.error.issues});
  const {mapPath, sourceSha256, levelIdentity, witnessBefore, witnessAfter, outputName} = parsed.data;
  const directory = assertIsolatedSaveWorkspace(workspace);
  const target = readInput({mapPath, sha256: sourceSha256}, levelIdentity);
  const before = readInput(witnessBefore, levelIdentity);
  const after = readInput(witnessAfter, levelIdentity);
  validateWitness(before, after);
  if (!target.title.equals(before.title)) {
    fail(prefix + '_IDENTITY_MISMATCH', 'The target title differs from its same-level witness.', {mapPath: target.mapPath});
  }
  const matches = witness => target.metadata.equals(witness.metadata) && target.domain.equals(witness.domain);
  const alreadyEnabled = matches(after);
  if ((!alreadyEnabled && !matches(before)) || ![before, after].some(witness => target.opaque.equals(witness.opaque))) {
    fail(prefix + '_TARGET_UNSUPPORTED', 'The target lacks the witnessed achievement domain, metadata or f46 context.');
  }
  const bytes = alreadyEnabled ? target.bytes : wrap(target.bytes, replace(
    replace(target.root, 21, 2, after.metadata), 25, 2, replace(target.peripheral, 3, 2, after.domain)));
  const outputSha256 = sha(bytes);
  return publishVerifiedSaveCopy({workspace: directory, outputName, bytes, outputSha256,
    basename: 'achievement-activation', errorPrefix: prefix,
    verify(output, readBytes) {
      const result = readSave(output, readBytes, levelIdentity);
      if (!bytes.equals(readBytes) || !result.metadata.equals(after.metadata) || !result.domain.equals(after.domain) ||
          !without(result.parts, 21, 25).equals(without(target.parts, 21, 25)) ||
          !without(fields(result.peripheral), 3).equals(without(fields(target.peripheral), 3))) {
        fail(prefix + '_VERIFY_FAILED', 'Readback could not verify the activation and unchanged target fields.');
      }
      const outputStat = fs.statSync(output, {bigint: true, throwIfNoEntry: false});
      for (const input of [target, before, after]) {
        if (outputStat) {
          const inputStat = fs.statSync(input.mapPath, {bigint: true});
          if (inputStat.dev === outputStat.dev && inputStat.ino === outputStat.ino) {
            fail(prefix + '_OUTPUT_CONFLICT', 'The GIL output must be separate from each input.', {mapPath: output});
          }
        }
        if (sha(fs.readFileSync(input.mapPath)) !== input.state.sourceSha256) {
          fail(prefix + '_HASH_MISMATCH', 'An input changed before the copy was published.', {mapPath: input.mapPath});
        }
      }
      return {mapPath: output, sourceSha256, outputSha256, levelIdentity, configuration: result.state.configuration,
        verification: {scope: 'offline-gil-activation-transfer', schemaVersion: 1, witnessOrigin: 'caller-supplied',
          witnessBeforeSha256: before.state.sourceSha256, witnessAfterSha256: after.state.sourceSha256,
          changedRootFields: alreadyEnabled ? [] : [21, 25], officialImport: 'unknown', achievementActivation: 'unknown'}};
    }});
}
