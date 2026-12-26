import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  DEFAULT_POLICY,
  NOT_JSON,
  NO_VERSION,
  POLICY_INVALID,
  UNSUPPORTED_VERSION,
  WEAKENING,
  applyOverrides,
  defaultPolicy,
  matchPaths,
  parsePolicy,
  resolveDepth,
  sha256,
  v1Keys,
} from '../src/index.ts';
import type { PolicyError } from '../src/index.ts';

const parse = (object: unknown) => parsePolicy(JSON.stringify(object));
const fails = (code: string, paths?: string[]) => (error: PolicyError) => {
  assert.equal(error.code, code, error.message);
  if (paths)
    assert.deepEqual(
      error.errors.map((x) => x.path),
      paths
    );
  return true;
};
// A policy with these review settings, resolved.
const policyWith = (review: Record<string, unknown>) => parse({ version: 1, review }).policy;
// The paths that match any of the globs.
const hit = (paths: string[], globs: string[]) => matchPaths(paths, globs).map((m) => m.path);

test('a minimal policy is version 1 with every default filled in', () => {
  const p = parse({ version: 1 });
  assert.deepEqual(p.policy, DEFAULT_POLICY);
  assert.deepEqual(p.warnings, []);
  assert.equal(p.source.digest, sha256('{"version":1}'));
});

test('settings fill in section by section, and a list replaces the default', () => {
  const p = parse({
    version: 1,
    review: { deepPaths: ['src/auth/**'] },
    escalation: { categories: ['policy'] },
  });
  assert.deepEqual(p.policy.review.deepPaths, ['src/auth/**']);
  assert.equal(p.policy.review.minReviewers, DEFAULT_POLICY.review.minReviewers);
  assert.deepEqual(p.policy.escalation.categories, ['policy']);
  assert.deepEqual(p.policy.escalation.paths, DEFAULT_POLICY.escalation.paths);
});

test('fail closed: not JSON, no version, unsupported versions', () => {
  assert.throws(() => parsePolicy('{ version: 1 }'), fails(NOT_JSON));
  assert.throws(
    () => parse({ review: { minReviewers: 2 } }),
    fails(NO_VERSION),
    'a versionless file that is not the old format'
  );
  assert.throws(() => parse([]), fails(NO_VERSION));
  assert.throws(() => parse({ version: 2 }), fails(UNSUPPORTED_VERSION));
  assert.throws(() => parse({ version: '1' }), fails(UNSUPPORTED_VERSION));
  assert.throws(() => parse({ version: 0 }), fails(UNSUPPORTED_VERSION));
});

test('fail closed: every invalid setting is reported, with its path', () => {
  assert.throws(
    () =>
      parse({
        version: 1,
        reviews: {},
        review: {
          minDepth: 'thorough',
          deepPaths: ['/etc/**', 'a', 'a'],
          requiredLenses: ['Security'],
          minReviewers: 0,
        },
        independence: { minFamilies: 1.5, verifier: 'author', secondVerifierForBlockers: 'yes' },
        evidence: { finding: ['vibes'] },
        thresholds: { report: 1.2, classify: 'high' },
        escalation: { paths: [''], categories: ['urgent'] },
        actions: { post: 'no', merge: { enabled: true }, deploy: true },
      }),
    fails(POLICY_INVALID, [
      'reviews',
      'review.minDepth',
      'review.deepPaths[0]',
      'review.deepPaths[2]',
      'review.requiredLenses[0]',
      'review.minReviewers',
      'independence.minFamilies',
      'independence.verifier',
      'independence.secondVerifierForBlockers',
      'evidence.finding[0]',
      'thresholds.report',
      'thresholds.classify',
      'escalation.paths[0]',
      'escalation.categories[0]',
      'actions.post',
      'actions.deploy',
      'actions.merge.rules',
    ])
  );
});

test('turning merge eligibility on needs at least one rule', () => {
  assert.throws(
    () => parse({ version: 1, actions: { merge: { enabled: true } } }),
    (error: PolicyError) =>
      error.code === POLICY_INVALID &&
      error.errors[0]?.path === 'actions.merge.rules' &&
      /is required/.test(error.errors[0].message)
  );
  assert.throws(
    () =>
      parse({
        version: 1,
        actions: {
          merge: {
            rules: [
              { name: 'a', categories: ['docs'], authors: ['x'], paths: ['*'] },
              { name: 'a', categories: ['docs'], authors: ['x'], paths: ['*'] },
            ],
          },
        },
      }),
    (error: PolicyError) => error.errors[0]?.path === 'actions.merge.rules[1].name'
  );
});

test('the old unversioned file reads as version 1, with a warning that says how to update it', () => {
  const p = parse({ review: { depth: 'deep', deepPaths: ['src/auth/**'] } });
  assert.equal(p.policy.review.defaultDepth, 'deep');
  assert.deepEqual(p.policy.review.deepPaths, ['src/auth/**']);
  assert.equal(p.warnings[0]?.code, 'policy/version-0');
  assert.match(String(p.warnings[0]?.message), /add "version": 1/);
  assert.throws(
    () => parse({ review: { depth: 'thorough' } }),
    fails(POLICY_INVALID, ['review.defaultDepth']),
    'and is validated like version 1'
  );
});

test('digests: the source digest is of the bytes, the effective digest of the resolved policy', () => {
  const a = parsePolicy('{"version":1,"review":{"minReviewers":2}}');
  const b = parsePolicy('{ "review": { "minReviewers": 2 }, "version": 1 }');
  assert.notEqual(a.source.digest, b.source.digest);
  assert.equal(a.effectiveDigest, b.effectiveDigest);
  assert.notEqual(a.effectiveDigest, defaultPolicy().effectiveDigest);
});

test('overrides may only tighten; each weakening is named and none is applied', () => {
  const base = parse({
    version: 1,
    review: { minDepth: 'standard', deepPaths: ['src/auth/**'], minReviewers: 2 },
    actions: { post: true },
  });
  const tighter = applyOverrides(base, {
    review: { minDepth: 'deep', deepPaths: ['infra/**'], minReviewers: 3, defaultDepth: 'quick' },
    independence: { verifier: 'family', secondVerifierForBlockers: true },
    thresholds: { report: 0.5, classify: 0.9 },
    actions: { post: false },
  });
  assert.equal(tighter.policy.review.minDepth, 'deep');
  assert.deepEqual(tighter.policy.review.deepPaths, ['src/auth/**', 'infra/**'], 'lists only grow');
  assert.equal(tighter.policy.actions.post, false);
  assert.equal(
    tighter.policy.review.defaultDepth,
    'quick',
    'defaultDepth is a default, not a limit'
  );
  assert.notEqual(tighter.effectiveDigest, base.effectiveDigest);
  assert.ok(tighter.overrides.every((o) => o.source === 'flags'));

  assert.throws(
    () =>
      applyOverrides(base, {
        review: { minDepth: 'quick', minReviewers: 1 },
        independence: { minFamilies: 1, verifier: 'model' },
        thresholds: { report: 0.9, classify: 0.5 },
      }),
    fails(WEAKENING, [
      'review.minDepth',
      'review.minReviewers',
      'independence.minFamilies',
      'independence.verifier',
      'thresholds.report',
      'thresholds.classify',
    ])
  );
  const offPost = parse({ version: 1 });
  assert.throws(
    () => applyOverrides(offPost, { actions: { post: true } }),
    fails(WEAKENING, ['actions.post'])
  );
  assert.throws(() => applyOverrides(base, { version: 1 }), fails(POLICY_INVALID));
  assert.equal(
    applyOverrides(base, { review: { maxRounds: 1 } }).policy.review.maxRounds,
    1,
    'a run may lower the round cap'
  );
  assert.throws(
    () => applyOverrides(base, { review: { maxRounds: 9 } }),
    fails(WEAKENING, ['review.maxRounds']),
    'but not raise it'
  );
  assert.throws(
    () => applyOverrides(base, { review: { minDepth: 'max' } }),
    fails(POLICY_INVALID, ['review.minDepth'])
  );
});

test('depth: flag, then policy default, then user default, then the suggestion; floors only raise', () => {
  assert.deepEqual(resolveDepth(policyWith({}), { suggested: 'quick' }), {
    depth: 'quick',
    chosen: 'quick',
    source: 'suggested from the diff',
    raisedBy: [],
  });
  assert.equal(
    resolveDepth(policyWith({}), { user: 'deep', suggested: 'quick' }).source,
    'user default'
  );
  assert.equal(
    resolveDepth(policyWith({ defaultDepth: 'standard' }), { user: 'deep' }).depth,
    'standard',
    "the repo's default beats the user's"
  );
  assert.equal(
    resolveDepth(policyWith({ defaultDepth: 'deep' }), { flag: 'quick' }).depth,
    'quick',
    'a flag beats a default'
  );
  const floored = resolveDepth(policyWith({ minDepth: 'standard' }), { flag: 'quick' });
  assert.equal(floored.depth, 'standard');
  assert.deepEqual(floored.raisedBy, [{ rule: 'review.minDepth', from: 'quick', to: 'standard' }]);
  const deep = resolveDepth(policyWith({ deepPaths: ['src/auth/**'] }), {
    flag: 'quick',
    changedPaths: ['README.md', 'src/auth/café.js'],
  });
  assert.equal(deep.depth, 'deep');
  assert.deepEqual(deep.raisedBy.at(-1), {
    rule: 'review.deepPaths',
    from: 'quick',
    to: 'deep',
    path: 'src/auth/café.js',
    glob: 'src/auth/**',
  });
  assert.throws(() => resolveDepth(policyWith({}), { flag: 'max' }), fails(POLICY_INVALID));
});

test('globs: ** crosses folders, * and ? stay within one', () => {
  assert.deepEqual(hit(['a.js', 'src/a.js', 'src/x/a.js'], ['src/**']), ['src/a.js', 'src/x/a.js']);
  assert.deepEqual(hit(['a.js', 'src/a.js', 'src/x/a.js'], ['**/a.js']), [
    'a.js',
    'src/a.js',
    'src/x/a.js',
  ]);
  assert.deepEqual(hit(['src/a.js', 'src/x/a.js'], ['src/*.js']), ['src/a.js']);
  assert.deepEqual(hit(['a1.md', 'a12.md'], ['a?.md']), ['a1.md']);
  assert.deepEqual(hit(['src.js'], ['src/**']), [], 'a folder glob does not match a sibling file');
});

test('the JSON Schema for editors names the same settings as the validator', () => {
  // The parts of a JSON Schema node this test reads.
  interface SchemaNode {
    type?: string;
    properties: Record<string, SchemaNode>;
  }
  const schema = JSON.parse(
    readFileSync(new URL('../schema/policy-v1.schema.json', import.meta.url), 'utf8')
  ) as SchemaNode;
  const fromSchema = (node: SchemaNode): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(node.properties)
        .filter(([k]) => k !== '$schema')
        .map(([k, v]) => [k, v.type === 'object' ? fromSchema(v) : null])
    );
  const strip = (o: object): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(o)
        .filter(([k]) => k !== '$schema')
        .map(([k, v]) => [k, typeof v === 'object' ? strip(v as object) : null])
    );
  assert.deepEqual(fromSchema(schema), strip(v1Keys()));
});

test('$schema is not part of the policy: changing the URL keeps the digest', () => {
  const a = parse({ version: 1, $schema: 'https://a.example/s.json' });
  const b = parse({ version: 1, $schema: 'https://b.example/s.json' });
  assert.equal(a.effectiveDigest, b.effectiveDigest);
  // Policy has no $schema field; this checks none slips through at runtime.
  assert.equal((a.policy as unknown as Record<string, unknown>).$schema, undefined);
  assert.equal(a.declared?.$schema, 'https://a.example/s.json', 'the file as written is kept');
});

test('the example policy is valid, and $schema is allowed', () => {
  const p = parsePolicy(readFileSync(new URL('../examples/agent-review.json', import.meta.url)));
  assert.equal(p.policy.review.minDepth, 'standard');
  assert.equal(p.policy.actions.merge.enabled, false);
  assert.throws(() => parse({ version: 1, $schema: 5 }), fails(POLICY_INVALID, ['$schema']));
});

test('host names the code host, and only github or gitlab', () => {
  const p = parse({
    version: 1,
    host: { kind: 'gitlab', cli: 'glab', url: 'https://gitlab.example.com' },
  });
  assert.deepEqual(p.policy.host, {
    kind: 'gitlab',
    cli: 'glab',
    url: 'https://gitlab.example.com',
  });
  const plain = parse({ version: 1 });
  assert.equal(plain.policy.host, undefined, 'host has no default');
  assert.equal(plain.effectiveDigest, defaultPolicy().effectiveDigest);

  assert.throws(
    () => parse({ version: 1, host: { kind: 'bitbucket' } }),
    (error: PolicyError) => {
      fails(POLICY_INVALID, ['host.kind'])(error);
      assert.match(error.message, /host\.kind: must be one of github, gitlab, got "bitbucket"/);
      return true;
    }
  );
  assert.throws(() => parse({ version: 1, host: {} }), fails(POLICY_INVALID, ['host.kind']));
  assert.throws(
    () => parse({ version: 1, host: { kind: 'github', token: 'x' } }),
    fails(POLICY_INVALID, ['host.token'])
  );
  assert.throws(
    () => parse({ version: 1, host: { kind: 'gitlab', cli: 'glab --x' } }),
    fails(POLICY_INVALID, ['host.cli'])
  );
  for (const url of ['gitlab.example.com', 'ssh://gitlab.example.com', 'https://me:pw@x.test'])
    assert.throws(
      () => parse({ version: 1, host: { kind: 'gitlab', url } }),
      fails(POLICY_INVALID, ['host.url']),
      url
    );
});

test('a run cannot override host', () => {
  const base = parse({ version: 1, host: { kind: 'github' } });
  assert.throws(
    () => applyOverrides(base, { host: { kind: 'gitlab' } }),
    fails(WEAKENING, ['host.kind'])
  );
});
