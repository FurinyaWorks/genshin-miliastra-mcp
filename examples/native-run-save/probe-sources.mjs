import {readFileSync} from 'node:fs';

const source = file => readFileSync(new URL(file, import.meta.url), 'utf8');

function clientScript(name) {
  const file = name + '.lua';
  return {name, file, source: source(file)};
}

// Use a length confirmed against the experiment's template. This does not read an editor declaration from a GIL.
export function runSaveProbeSources(length) {
  if (!Number.isInteger(length) || length < 1 || length > 1000) {
    throw new RangeError('The declared experiment length must be an integer from 1 to 1000.');
  }
  return {
    playerGraphCode: source('run_save_player.ts').replace('__MCP_RUN_SAVE_MAX_LENGTH__', length + 'n'),
    bridgeScript: clientScript('run_save_bridge'),
    probeScript: {
      ...clientScript('run_save_probe'),
      variables: [{name: 'length', type: 'integer', value: length, public: false}],
    },
  };
}
