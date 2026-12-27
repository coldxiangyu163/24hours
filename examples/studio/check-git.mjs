// Optional local object verification for the two studio consumers. All Git
// arguments are separate, and the checkout is supplied by the operator.
import { spawnSync } from 'node:child_process';
import { devNull } from 'node:os';
import { resolve } from 'node:path';

const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
class Difference extends Error {}
function requireMatch(ok, code) {
  if (!ok) throw new Difference(code);
}

function localReader(directory) {
  let cwd = resolve(directory);
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
  };
  const run = (args, allowOne = false, input) => {
    const r = spawnSync('git', ['--no-pager', '--no-replace-objects', '--no-optional-locks',
      '--literal-pathspecs', '-c', 'protocol.allow=never', '-c', 'core.fsmonitor=false',
      '-c', 'log.showSignature=false', ...args], { cwd, env, input, timeout: 15_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
    if (allowOne && r.status === 1) return undefined;
    if (r.status !== 0 || r.error) throw new Error('git_unavailable');
    return new TextDecoder('utf8', { fatal: true }).decode(r.stdout);
  };
  cwd = run(['rev-parse', '--show-toplevel']).replace(/\r?\n$/, '');
  return run;
}

function commitInfo(run, id) {
  requireMatch(sha(id), 'commit_id');
  const [actual, tree, ...parents] = run(['show', '--no-patch', '--no-notes', '--format=%H %T %P', id, '--']).trim().split(' ');
  requireMatch(actual === id && sha(tree) && parents.every(sha), 'commit_object');
  return { tree, parents };
}

const diffOptions = ['--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none'];
function checkArtifacts(run, receipt) {
  const { baseSha: base, candidateSha: head, allowedPaths, artifacts } = receipt;
  const changes = run(['diff', '--raw', '-z', '--no-abbrev', ...diffOptions, base, head, '--']).split('\0');
  requireMatch(changes.pop() === '' && changes.length === 2 * artifacts.length && changes.length > 0, 'file_count');
  const expected = new Map(artifacts.map(file => [file.path, file]));
  const objects = new Set();
  for (let i = 0; i < changes.length; i += 2) {
    const match = /^:(?:100644|100755|000000) (?:100644|100755|000000) ([a-f0-9]{40}) ([a-f0-9]{40}) ([AMD])$/.exec(changes[i]);
    const path = changes[i + 1], file = expected.get(path);
    requireMatch(match && file && allowedPaths.includes(path), 'file_scope');
    const [, before, after, action] = match;
    requireMatch(file.change === ({ A: 'add', M: 'modify', D: 'delete' })[action] &&
      (action === 'D' ? file.blob === undefined : file.blob === after), 'file_object');
    if (action !== 'A') objects.add(before);
    if (action !== 'D') objects.add(after);
    expected.delete(path);
  }
  const log = run(['log', '-m', '--format=', '--name-only', '-z', '--full-history', ...diffOptions, base + '..' + head, '--']);
  const names = log.split('\0').filter(Boolean);
  requireMatch(!expected.size && log.endsWith('\0') && names.length && names.every(p => allowedPaths.includes(p)), 'history_scope');
  return objects;
}

function checkTests(run, receipt, objects) {
  const expected = new Map();
  for (const m of receipt.measurements) {
    for (const file of m.tests) {
      requireMatch(!expected.has(file.path) || expected.get(file.path) === file.blob, 'test_identity');
      expected.set(file.path, file.blob);
      objects.add(file.blob);
    }
  }
  const paths = [...expected.keys()];
  // Bound argument length even when a plan uses many long non-ASCII paths.
  for (let i = 0; i < paths.length; i += 12) {
    const batch = paths.slice(i, i + 12);
    const output = run(['ls-tree', '--full-tree', '-z', receipt.baseSha, '--', ...batch]);
    const found = new Map();
    for (const entry of output.split('\0').filter(Boolean)) {
      const match = /^100(?:644|755) blob ([a-f0-9]{40})\t(.+)$/.exec(entry);
      requireMatch(match, 'test_type');
      found.set(match[2], match[1]);
    }
    requireMatch(batch.every(path => found.get(path) === expected.get(path)), 'test_object');
  }
  return expected.size;
}

function checkStep(run, receipt) {
  const { candidateSha, baseSha, mergeReceipt: merge } = receipt;
  const candidate = commitInfo(run, candidateSha);
  requireMatch(sha(baseSha) && run(['merge-base', '--is-ancestor', baseSha, candidateSha], true) !== undefined, 'candidate_history');
  requireMatch(!receipt.candidateTreeSha || receipt.candidateTreeSha === candidate.tree, 'candidate_tree');
  const objects = checkArtifacts(run, receipt);
  const tests = checkTests(run, receipt, objects);
  // ls-tree and raw diffs can name objects missing from a partial clone.
  const ids = [...objects];
  const rows = run(['cat-file', '--batch-check'], false, ids.join('\n') + '\n').trimEnd().split('\n');
  if (rows.length !== ids.length || !ids.every((id, i) => rows[i].startsWith(id + ' blob '))) {
    throw new Error('git_unavailable');
  }
  if (merge) {
    const result = commitInfo(run, merge.mergedSha);
    requireMatch(result.tree === candidate.tree && (!merge.checks?.treeSha || merge.checks.treeSha === result.tree), 'integrated_tree');
    const parents = merge.strategy === 'merge' ? [baseSha, candidateSha] : [baseSha];
    requireMatch(merge.strategy === 'ff-only' ? merge.mergedSha === candidateSha :
      result.parents.length === parents.length && result.parents.every((parent, i) => parent === parents[i]), 'integration_parents');
  }
  return { externalId: receipt.externalId, tree: candidate.tree, files: receipt.artifacts.length, tests };
}

/** The recorded result may be valid even if the working checkout has since moved. */
export function checkRepository(directory, branch, receipts) {
  const steps = [];
  let step;
  try {
    const run = localReader(directory);
    const ref = 'refs/heads/' + branch;
    run(['check-ref-format', ref]);
    requireMatch(receipts.length > 0, 'empty');
    for (const receipt of receipts) {
      step = receipt.externalId;
      requireMatch(receipt.targetBranch === branch, 'target_branch');
      steps.push(checkStep(run, receipt));
    }
    step = undefined;
    const last = receipts.at(-1);
    if (!last.mergeReceipt) return { verified: true, current: false, state: 'not_merged', steps };
    const expected = last.mergeReceipt.mergedSha;
    const target = () => run(['show-ref', '--verify', '--hash', ref]).trim();
    const current = () => run(['symbolic-ref', '--quiet', 'HEAD'], true)?.trim();
    const head = target(), checkout = current();
    const dirty = run(['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=none']).length > 0;
    const state = !sha(head) || target() !== head || current() !== checkout ? 'unknown' :
      head !== expected ? 'moved' : checkout !== ref ? 'other_branch' : dirty ? 'dirty' : 'aligned';
    return { verified: true, current: state === 'aligned', state, observedTargetSha: head, steps };
  } catch (error) {
    return { verified: false, current: false, state: error instanceof Difference ? 'mismatch' : 'unknown',
      issue: error instanceof Difference ? error.message : 'git_unavailable', step, steps };
  }
}
