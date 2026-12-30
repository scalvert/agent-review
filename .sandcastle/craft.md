# Craft rules

These are the owner's standards for code in this repository. The implementer
follows them and the reviewer checks them. A change that breaks one of them is
not done, even when every check passes.

## Code

- Use the repository's existing pattern, or a maintained library already in
  `package.json`, before writing new code for the same job.
- Keep a change to what its issue asks. Do not refactor, rename or reformat
  code the issue does not touch.
- Name things by what they are, in full words. Avoid abbreviations such as
  `dir`, `args` or `cb`; the linter enforces many of them.
- Every command that changes state checks its preconditions and fails with a
  message that states the reason and what to do about it.
- Use version ranges for dependencies, never exact pins.

## Comments

- A comment explains why the code is the way it is, for a reader a year from
  now. It does not describe what the code does line by line, how the author got
  there, what was fixed or what an earlier version did.
- Document exported functions, types and constants with JSDoc, including each
  parameter and the return value.
- Delete a comment that the code already says.

## Tests

- A test proves behavior a user or caller can see, through the public entry
  point, and its name states that behavior as a sentence.
- Tests run the TypeScript source, never the build in `dist/`. Only the package
  smoke test checks the build.
- A slow or flaky test is fixed at its cause. Never make a check pass with a
  longer timeout, a skip, a retry, a looser assertion or a deleted test.
- A fix for a bug comes with a test that fails without the fix.
- Tests use temporary directories only, never a real state directory.

## Commits

- Every commit message and pull request title is a conventional commit: a
  type, an optional scope in parentheses and a lowercase imperative
  description, such as `feat: add the threads command` or
  `chore(factory): retry before alerting`. A squash merge makes the pull
  request title the commit on main, and the changelog lists it.

## Prose

This covers docs, comments, error messages, commit messages and pull request
descriptions.

- Plain, active sentences: "the parser drops the header", not "the header is
  dropped". Name the actor.
- Lead with the point. One idea per sentence. Vary sentence length and say how
  ideas relate (because, although, so) instead of stacking short fragments.
- No em dashes, emoji or invented labels for findings or decisions.
- Do not grade your own work ("improved", "streamlined", "robust"). Say what
  changed.
