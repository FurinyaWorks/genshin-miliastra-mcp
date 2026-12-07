import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {z} from 'zod';
import {sha} from '../../src/adapter.mjs';
import {
  achievementRoundtripSchema, compareAchievementRoundtrip, inspectAchievementBytes,
} from '../../src/scene/achievements.mjs';
import {graphSlot, playerTemplateOf, readLevel} from '../../src/scene/native-save-graph.mjs';

const source = achievementRoundtripSchema.shape.candidate;
const positiveInteger = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const uint32 = positiveInteger.max(0xffffffff);
const manifestSchema = z.object({
  candidate: source,
  readback: source.optional(),
  allowRoomSettlement: z.boolean(),
  ultimateIconSha256: source.shape.sourceSha256.optional(),
  ordinary: z.array(z.object({serial: positiveInteger, threshold: positiveInteger}).strict()).min(1),
  graph: z.object({id: uint32, sha256: source.shape.sourceSha256, playerTemplateId: uint32}).strict(),
}).strict();

function inspectProbe(input, role, {graph, ordinary, allowRoomSettlement, ultimateIconSha256}) {
  assert(path.extname(input.mapPath).toLowerCase() === '.gil', `${role} path must end in .gil.`);
  const bytes = fs.readFileSync(input.mapPath);
  const inspection = inspectAchievementBytes(input.mapPath, bytes, {readUltimateMetadata: true});
  assert(inspection.sourceSha256 === input.sourceSha256, `${role} GIL SHA-256 differs from the manifest.`);
  assert(inspection.levelIdentity === input.levelIdentity, `${role} embedded level ID differs from the manifest.`);
  const {configuration} = inspection;
  assert(configuration?.enabled === true, `${role} achievement switch is off or unverified.`);
  assert(configuration.allowRoomSettlement === allowRoomSettlement, `${role} room settlement switch differs from the manifest.`);
  if (ultimateIconSha256 !== undefined) {
    assert(configuration.ultimate?.icon?.sha256 === ultimateIconSha256, `${role} ultimate icon SHA-256 is absent or differs from the manifest.`);
  }
  const registered = new Map(configuration.ordinary.map(record => [record.serial, record]));
  for (const {serial, threshold} of ordinary) {
    const record = registered.get(serial);
    assert(record, `Ordinary serial ${serial} is absent from the ${role} GIL.`);
    assert(record.threshold === threshold, `Ordinary serial ${serial} threshold differs in the ${role} GIL.`);
  }
  const {payload} = readLevel(bytes);
  const graphSha256 = sha(graphSlot(payload, graph.id).bytes);
  assert(graphSha256 === graph.sha256, `${role} player graph SHA-256 differs from the manifest.`);
  const playerTemplateId = playerTemplateOf(payload, graph.id);
  assert(playerTemplateId === graph.playerTemplateId, `${role} player template ID differs from the manifest.`);
  return {...inspection, graph: {id: graph.id, sha256: graphSha256, playerTemplateId}};
}

export function verifyAchievementCandidate(manifestPath) {
  const manifest = manifestSchema.parse(JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/u, '')));
  assert(new Set(manifest.ordinary.map(record => record.serial)).size === manifest.ordinary.length,
    'Each expected ordinary serial must appear once in the manifest.');
  const locate = input => ({...input, mapPath: path.resolve(path.dirname(manifestPath), input.mapPath)});
  const candidateInput = locate(manifest.candidate);
  const candidate = inspectProbe(candidateInput, 'candidate', manifest);
  let compared;
  if (manifest.readback) {
    const readbackInput = locate(manifest.readback);
    const readback = inspectProbe(readbackInput, 'readback', manifest);
    const roundtrip = compareAchievementRoundtrip({candidate: candidateInput, readback: readbackInput});
    assert(roundtrip.status === 'byte-identical', `Achievement domain changed: ${roundtrip.status}.`);
    compared = {readback, roundtrip};
  }
  const {configuration} = candidate;
  return {
    status: compared ? 'readback-matches' : 'candidate-matches',
    candidate,
    ...compared,
    ultimate: {
      ordinaryCount: configuration.ordinary.length,
      name: configuration.ultimate?.name ?? null,
      serial: configuration.ultimate?.serial ?? null,
      icon: configuration.ultimate?.icon ?? null,
      officialEligibility: 'unknown', completion: 'unknown', claim: 'unknown',
    },
    verification: {
      scope: 'offline-gil', officialImport: 'unknown', achievementActivation: 'unknown',
      ordinaryCompletion: 'unknown', ordinarySettlement: 'unknown',
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3) {
    console.error('Usage: node scripts/dev/verify-achievement-candidate.mjs manifest.json');
    process.exitCode = 2;
  } else {
    try {
      console.log(JSON.stringify(verifyAchievementCandidate(process.argv[2]), null, 2));
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
