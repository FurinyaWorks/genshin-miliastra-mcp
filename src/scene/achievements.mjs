import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {z} from 'zod';
import {fail, sha} from '../adapter.mjs';
import {publishVerifiedSaveCopy} from './save-copy.mjs';
import {container, field, fields, one, replace, wrap} from './wire.mjs';

const achievementPath = 'f25.f3';
const officialGuide = 'https://act.mihoyo.com/ys/ugc/tutorial/detail/mh65jrr2yj3i';
const cn72 = 'CNRELWin7.2.0';
const observedEditorVersions = ['CNRELWin7.1.0', cn72];
const descriptionField = 4;
const ultimateIconField = 501;
const maxUltimateIconWireBytes = 2 * 1024 * 1024;
const utf8 = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});
const iconMarkers = [0xe0, 0xdb, 0xdb, 0xc0, 0xc4, 0xc4, 0xc4, 0xc4, 0xda];
// Witnessed baseline frame: 1024 × 1024, 8-bit, three components, 4:2:0 sampling.
const iconFrame = Buffer.from('080400040003012200021101031101', 'hex');
const iconScan = Buffer.from('03010002110311003f00', 'hex');

function unsupported(fieldPath, message) {
  fail('ACHIEVEMENT_LAYOUT_UNSUPPORTED', message, {fieldPath});
}

function messageFields(data, fieldPath) {
  try {
    return fields(data);
  } catch {
    unsupported(fieldPath, 'Achievement configuration contains an invalid protobuf message.');
  }
}

function optionalField(parts, id, wire, prefix) {
  const matches = parts.filter(part => part.id === id);
  if (matches.length > 1 || matches.some(part => part.wire !== wire)) {
    unsupported(`${prefix}f${id}`, 'Expected a single field with the observed wire type.');
  }
  return matches[0];
}

function asText(part, fieldPath) {
  if (!part) return null;
  try {
    return utf8.decode(part.data);
  } catch {
    unsupported(fieldPath, 'Expected valid UTF-8 text.');
  }
}

function asInteger(part, fieldPath) {
  if (!part) return null;
  if (part.value > BigInt(Number.MAX_SAFE_INTEGER)) {
    unsupported(fieldPath, 'Expected an integer representable in a tool result.');
  }
  return Number(part.value);
}

function readMap(mapPath) {
  if (typeof mapPath !== 'string' || path.extname(mapPath).toLowerCase() !== '.gil') {
    fail('INVALID_MAP_PATH', 'mapPath must be an existing .gil save.', {mapPath});
  }
  const file = path.resolve(mapPath);
  try {
    if (fs.statSync(file).isFile()) return {file, bytes: fs.readFileSync(file)};
  } catch {
    // Expose the same structured path error for unreadable and missing files.
  }
  fail('INVALID_MAP_PATH', 'mapPath must be a readable .gil file.', {mapPath: file});
}

function readObservedSwitch(parts, id, unknownFieldPaths) {
  const matches = parts.filter(part => part.id === id);
  if (matches.length === 0) return false;
  if (matches.length !== 1 || matches[0].wire !== 0 || matches[0].value !== 1n) return null;
  unknownFieldPaths.delete(`${achievementPath}.f${id}`);
  return true;
}

function validIconHuffmanTable(table, id) {
  if (table.length < 18 || table[0] !== id) return false;
  let entries = 0, remaining = 1;
  for (const count of table.subarray(1, 17)) {
    remaining = remaining * 2 - count;
    if (remaining < 1) return false;
    entries += count;
  }
  return entries === table.length - 17 && entries <= 256;
}

function witnessedIconJpeg(bytes) {
  const end = bytes.length - 2;
  if (end < 4 || bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(end) !== 0xffd9) return false;
  const segments = [];
  let cursor = 2;
  for (const marker of iconMarkers) {
    if (cursor + 4 > end || bytes[cursor] !== 0xff || bytes[cursor + 1] !== marker) return false;
    const size = bytes.readUInt16BE(cursor + 2);
    const next = cursor + 2 + size;
    if (size < 2 || next >= end) return false;
    segments.push(bytes.subarray(cursor + 4, next));
    cursor = next;
  }
  const [jfif, luma, chroma, frame, ...tablesAndScan] = segments;
  const scan = tablesAndScan.pop();
  if (jfif.length !== 14 || jfif.subarray(0, 5).toString('latin1') !== 'JFIF\0' ||
      jfif.readUInt16BE(12) !== 0 || !frame.equals(iconFrame) || !scan.equals(iconScan)) return false;
  if (![luma, chroma].every((table, id) => table.length === 65 && table[0] === id &&
      table.subarray(1).every(value => value !== 0))) return false;
  const tableIds = [0x00, 0x10, 0x01, 0x11];
  if (!tablesAndScan.every((table, index) => validIconHuffmanTable(table, tableIds[index]))) return false;
  // A single baseline scan can contain literal FF only as the stuffed sequence FF 00.
  for (; cursor < end; cursor++) {
    if (bytes[cursor] === 0xff && bytes[++cursor] !== 0) return false;
  }
  return true;
}

function readUltimateIcon(parts) {
  const matches = parts.filter(part => part.id === ultimateIconField);
  const [part] = matches;
  if (matches.length !== 1 || part.wire !== 2 || part.data.length > maxUltimateIconWireBytes) return null;
  try {
    // The official editor stores JPEG byte values as UTF-8 encoded Latin-1 code points.
    const encoded = utf8.decode(part.data);
    if (/[^\u0000-\u00ff]/u.test(encoded)) return null;
    const bytes = Buffer.from(encoded, 'latin1');
    if (!Buffer.from(bytes.toString('latin1'), 'utf8').equals(part.data) || !witnessedIconJpeg(bytes)) return null;
    return {mimeType: 'image/jpeg', sha256: sha(bytes), width: 1024, height: 1024, byteLength: bytes.length};
  } catch {
    return null;
  }
}

function readAchievementConfiguration(parts, editorVersion, readUltimateMetadata) {
  const ultimateName = asText(optionalField(parts, 3, 2, `${achievementPath}.`), `${achievementPath}.f3`);
  const unknownFieldPaths = new Set(parts.filter(part => ![3, 4].includes(part.id)).map(part => `${achievementPath}.f${part.id}`));
  const ordinaryRecords = new Map();
  const ordinary = parts.filter(part => part.id === 4).map((part, index) => {
    const entryPath = `${achievementPath}.f4[${index}]`;
    if (part.wire !== 2) unsupported(entryPath, 'Expected an ordinary achievement record.');
    const entry = messageFields(part.data, entryPath);
    const serial = asInteger(optionalField(entry, 1, 0, `${entryPath}.`), `${entryPath}.f1`);
    if (serial === null || serial === 0 || ordinaryRecords.has(serial)) {
      unsupported(`${entryPath}.f1`, 'Expected a unique positive native achievement serial.');
    }
    ordinaryRecords.set(serial, part.raw);
    const name = asText(optionalField(entry, 2, 2, `${entryPath}.`), `${entryPath}.f2`);
    const rarityCode = asInteger(optionalField(entry, 3, 0, `${entryPath}.`), `${entryPath}.f3`);
    const threshold = asInteger(optionalField(entry, 6, 0, `${entryPath}.`), `${entryPath}.f6`);
    const description = editorVersion === cn72
      ? asText(optionalField(entry, descriptionField, 2, `${entryPath}.`), `${entryPath}.f${descriptionField}`)
      : null;
    for (const field of entry) {
      if (![1, 2, 3, 6].includes(field.id) && !(editorVersion === cn72 && field.id === descriptionField)) {
        unknownFieldPaths.add(`${entryPath}.f${field.id}`);
      }
    }
    const defaultGold = editorVersion === cn72 && rarityCode === null && name !== null && threshold !== null &&
      entry.every(field => [1, 2, descriptionField, 6].includes(field.id));
    return {serial, name, rarity: rarityCode === 1 || defaultGold ? 'gold' : null, rarityCode, threshold, description};
  });
  const icon = readUltimateMetadata && editorVersion === cn72 ? readUltimateIcon(parts) : null;
  const switchContext = parts.filter(part => ![4, 5, 6].includes(part.id) && !(icon && part.id === ultimateIconField));
  const [marker, title] = switchContext;
  // Both official switch pairs share this nonempty CN 7.2 domain layout.
  const observedSwitchLayout = editorVersion === cn72 && switchContext.length === 2 &&
    marker.id === 2 && marker.wire === 0 && marker.value === 1n &&
    title.id === 3 && Boolean(ultimateName) && ordinary.length > 0;
  if (observedSwitchLayout && icon) unknownFieldPaths.delete(`${achievementPath}.f${ultimateIconField}`);
  return {
    configuration: {
      enabled: observedSwitchLayout ? readObservedSwitch(parts, 5, unknownFieldPaths) : null,
      allowRoomSettlement: observedSwitchLayout ? readObservedSwitch(parts, 6, unknownFieldPaths) : null,
      ordinary,
      ultimate: ultimateName === null ? null : {name: ultimateName, serial: null, icon: observedSwitchLayout ? icon : null},
    },
    ordinaryRecords,
    unknownFieldPaths: [...unknownFieldPaths],
  };
}

function readAchievementSnapshot(file, bytes, sourceSha256, readUltimateMetadata = false) {
  let payload;
  try {
    payload = container(bytes);
    // The shared container reader accepts assets as well as level saves.
    if (bytes.readUInt32BE(12) !== 2) throw new Error('Unexpected GIL container kind');
  } catch {
    fail('INVALID_GIL', 'mapPath is not a supported GIL container.', {mapPath: file});
  }
  const root = fields(payload);
  const levelId = optionalField(root, 1, 0, '')?.value;
  const version = optionalField(root, 29, 2, '');
  const editorVersion = version ? asText(optionalField(messageFields(version.data, 'f29'), 1, 2, 'f29.'), 'f29.f1') : null;
  const peripheral = optionalField(root, 25, 2, '');
  const domain = peripheral && optionalField(messageFields(peripheral.data, 'f25'), 3, 2, 'f25.');
  const decoded = domain ? readAchievementConfiguration(messageFields(domain.data, achievementPath), editorVersion, readUltimateMetadata) : null;
  return {
    inspection: {
      mapPath: file,
      sourceSha256,
      levelIdentity: levelId > 0n ? levelId.toString() : null,
      editorVersion,
      configuration: decoded?.configuration ?? null,
      verification: {
        scope: 'offline-gil',
        status: decoded ? 'sample-backed-fields' : 'domain-absent',
        protobufPath: achievementPath,
        schemaVersion: 2,
        officialGuide,
        unknownFieldPaths: decoded?.unknownFieldPaths ?? [],
      },
    },
    domainBytes: domain?.raw ?? null,
    ordinaryRecords: decoded?.ordinaryRecords ?? new Map(),
  };
}

function inspectBytes(file, bytes, {readUltimateMetadata = false} = {}) {
  return readAchievementSnapshot(file, bytes, sha(bytes), readUltimateMetadata).inspection;
}

// Cross-checked against the official screenshot and teaching GIL. Unresolved fields stay null.
export function inspectAchievements({mapPath}) {
  const {file, bytes} = readMap(mapPath);
  return inspectBytes(file, bytes, {readUltimateMetadata: true});
}

export {inspectBytes as inspectAchievementBytes};

const sourceSha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
const levelIdentitySchema = z.string().regex(/^[1-9]\d*$/);
const roundtripSource = z.object({
  mapPath: z.string().min(1),
  sourceSha256: sourceSha256Schema,
  levelIdentity: levelIdentitySchema,
}).strict();
export const achievementRoundtripSchema = z.object({candidate: roundtripSource, readback: roundtripSource}).strict();

function readRoundtripInput(input, side) {
  const {file, bytes} = readMap(input.mapPath);
  const sourceSha256 = sha(bytes);
  if (sourceSha256 !== input.sourceSha256) {
    fail('ACHIEVEMENT_ROUNDTRIP_HASH_MISMATCH', 'The GIL SHA-256 does not match the declared input.', {side, mapPath: file, sourceSha256});
  }
  const {inspection, domainBytes, ordinaryRecords} = readAchievementSnapshot(file, bytes, sourceSha256);
  const {levelIdentity, editorVersion} = inspection;
  if (levelIdentity !== input.levelIdentity) {
    fail('ACHIEVEMENT_ROUNDTRIP_IDENTITY_MISMATCH', 'The GIL does not match the declared embedded level identity.', {side, mapPath: file, levelIdentity});
  }
  return {
    snapshot: {mapPath: file, sourceSha256, levelIdentity, editorVersion, domainSha256: domainBytes ? sha(domainBytes) : null},
    domainBytes,
    ordinaryRecords,
  };
}

export function compareAchievementRoundtrip({candidate, readback}) {
  const before = readRoundtripInput(candidate, 'candidate');
  const after = readRoundtripInput(readback, 'readback');
  const previousSerials = [...before.ordinaryRecords.keys()].sort((a, b) => a - b);
  const currentSerials = [...after.ordinaryRecords.keys()].sort((a, b) => a - b);
  let status = 'domain-absent';
  if (before.domainBytes && after.domainBytes) {
    status = before.domainBytes.equals(after.domainBytes) ? 'byte-identical' : 'changed';
  }
  return {
    status,
    levelIdentityChanged: before.snapshot.levelIdentity !== after.snapshot.levelIdentity,
    candidate: before.snapshot,
    readback: after.snapshot,
    ordinary: {
      added: currentSerials.filter(serial => !before.ordinaryRecords.has(serial)),
      removed: previousSerials.filter(serial => !after.ordinaryRecords.has(serial)),
      changed: previousSerials.filter(serial => after.ordinaryRecords.has(serial) &&
        !before.ordinaryRecords.get(serial).equals(after.ordinaryRecords.get(serial))),
    },
    verification: {
      scope: 'offline-gil', protobufPath: achievementPath, officialImport: 'unknown', achievementActivation: 'unknown',
    },
  };
}

const stableKey = z.string().min(1).max(100).regex(/^\S+$/u);
export const achievementMappingSchema = z.object({
  sourceSha256: sourceSha256Schema,
  levelIdentity: levelIdentitySchema,
  configVersion: stableKey,
  serials: z.array(z.object({key: stableKey, serial: z.number().int().positive().safe()}).strict()).min(1),
}).strict();
const validText = value => value.isWellFormed() && !/[\p{Cc}]/u.test(value);
const definitionSchema = z.object({
  key: stableKey,
  // Trial bounds. The editor's full supported range still needs its own evidence.
  name: z.string().min(1).max(20).refine(value => value.trim() && validText(value)).optional(),
  threshold: z.number().int().min(1).max(10).optional(),
  description: z.string().max(20).refine(validText).optional(),
}).strict();

export const achievementApplySchema = z.object({
  mapPath: z.string().min(1),
  testCopyConfirmed: z.literal(true),
  mapping: achievementMappingSchema,
  definitions: z.array(definitionSchema).min(1),
  outputName: z.string().regex(/^[A-Za-z0-9_-]{1,60}$/).optional(),
}).strict();

function planUpdates(ordinary, bindings, definitions, editorVersion) {
  const native = new Map(ordinary.map(record => [record.serial, record]));
  const bindingByKey = new Map();
  const boundSerials = new Set();
  for (const {key, serial} of bindings) {
    if (bindingByKey.has(key) || boundSerials.has(serial) || !native.has(serial)) {
      fail('ACHIEVEMENT_BINDING_REQUIRED', 'Each business key must bind to a different native serial present in this GIL.', {key, serial});
    }
    bindingByKey.set(key, serial);
    boundSerials.add(serial);
  }
  const updates = new Map();
  for (const {key, name, threshold, description} of definitions) {
    const serial = bindingByKey.get(key);
    if (serial === undefined || updates.has(serial)) {
      fail('ACHIEVEMENT_BINDING_REQUIRED', 'Each update requires a unique business key with a native serial binding.', {key});
    }
    if (name === undefined && threshold === undefined && description === undefined) {
      fail('INVALID_ACHIEVEMENT_CONFIG', 'Each update needs a name, threshold, or description.', {key});
    }
    if (description !== undefined && editorVersion !== cn72) {
      fail('ACHIEVEMENT_LAYOUT_UNSUPPORTED', 'Offline description updates require the observed CNRELWin7.2.0 layout.', {key, serial, editorVersion});
    }
    const prior = native.get(serial);
    const update = {};
    for (const [property, value] of Object.entries({name, threshold, description: description === '' ? null : description})) {
      if (value === undefined || value === prior[property]) continue;
      if (prior[property] === null && property !== 'description') {
        fail('ACHIEVEMENT_LAYOUT_UNSUPPORTED', 'An offline update can only replace an existing observed field.', {key, serial, property});
      }
      update[property] = value;
    }
    updates.set(serial, {key, serial, update});
  }
  return updates;
}

function updateDescription(data, description) {
  const parts = fields(data);
  const existing = parts.findIndex(part => part.id === descriptionField);
  const index = existing >= 0 ? existing : parts.findIndex(part => part.id > descriptionField);
  const raw = parts.map(part => part.raw);
  const encoded = description === null ? [] : [field(descriptionField, 2, Buffer.from(description, 'utf8'))];
  raw.splice(index < 0 ? raw.length : index, existing < 0 ? 0 : 1, ...encoded);
  return Buffer.concat(raw);
}

function updateBytes(seed, updates) {
  const payload = container(seed);
  const peripheral = one(payload, 25);
  const domain = one(peripheral, 3);
  const ordinary = fields(domain).map(part => {
    if (part.id !== 4) return part.raw;
    const update = updates.get(Number(one(part.data, 1, 0)))?.update;
    if (!update || !Object.keys(update).length) return part.raw;
    let data = part.data;
    if (update.name !== undefined) data = replace(data, 2, 2, Buffer.from(update.name, 'utf8'));
    if (update.threshold !== undefined) data = replace(data, 6, 0, update.threshold);
    if (update.description !== undefined) data = updateDescription(data, update.description);
    return field(4, 2, data);
  });
  return wrap(seed, replace(payload, 25, 2, replace(peripheral, 3, 2, Buffer.concat(ordinary))));
}


// Restricted offline update of fields already present on registered ordinary records. The caller owns the manifest.
export function applyAchievements(args, workspace) {
  const parsed = achievementApplySchema.safeParse(args);
  if (!parsed.success) fail('INVALID_ACHIEVEMENT_CONFIG', 'Invalid offline achievement update.', {issues: parsed.error.issues});
  const {mapPath, mapping, definitions, outputName} = parsed.data;
  const {file, bytes} = readMap(mapPath);
  const before = inspectBytes(file, bytes);
  if (before.sourceSha256 !== mapping.sourceSha256) {
    fail('ACHIEVEMENT_SOURCE_CHANGED', 'The mapping was established on a different GIL revision.', {sourceSha256: before.sourceSha256});
  }
  if (before.levelIdentity !== mapping.levelIdentity) {
    fail('ACHIEVEMENT_LEVEL_MISMATCH', 'The mapping level identity does not match the embedded GIL level identity.', {levelIdentity: before.levelIdentity});
  }
  if (!before.configuration || !observedEditorVersions.includes(before.editorVersion)) {
    fail('ACHIEVEMENT_LAYOUT_UNSUPPORTED', 'Offline updates require an existing achievement domain in an observed editor layout.', {
      editorVersion: before.editorVersion,
      observedEditorVersions,
    });
  }
  const updates = planUpdates(before.configuration.ordinary, mapping.serials, definitions, before.editorVersion);
  const changes = [...updates.values()].map(({key, serial, update}) => ({key, serial, fields: Object.keys(update)})).filter(change => change.fields.length);
  const candidate = changes.length ? updateBytes(bytes, updates) : bytes;
  const outputSha256 = sha(candidate);
  const expected = {
    levelIdentity: before.levelIdentity,
    configuration: {
      ...before.configuration,
      ordinary: before.configuration.ordinary.map(record => ({...record, ...updates.get(record.serial)?.update})),
    },
  };
  const result = publishVerifiedSaveCopy({workspace, outputName, bytes: candidate, outputSha256,
    basename: 'achievements', errorPrefix: 'ACHIEVEMENT',
    verify(output, bytes) {
      const readback = inspectBytes(output, bytes);
      if (readback.sourceSha256 !== outputSha256 || readback.levelIdentity !== expected.levelIdentity ||
          !isDeepStrictEqual(readback.configuration, expected.configuration)) {
        fail('ACHIEVEMENT_READBACK_MISMATCH', 'The staged GIL does not match the expected configuration.');
      }
      return readback;
    },
  });
  return {
    mapPath: result.mapPath,
    source: before.mapPath,
    sourceSha256: before.sourceSha256,
    outputSha256,
    mapping: {...mapping, sourceSha256: outputSha256},
    changes,
    configuration: result.configuration,
    verification: {...result.verification, status: 'static-readback-verified', runId: randomUUID(), runtime: 'unknown'},
  };
}
