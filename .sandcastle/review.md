# Context

You are reviewing pull request #{{PR_NUMBER}} in the agent-review repository:
{{PR_TITLE}}. Another agent wrote it to implement the issue below. You did not
write it. Read `AGENTS.md` first.

The change is the diff between `origin/{{BASE_BRANCH}}` and this branch. Run
`git diff origin/{{BASE_BRANCH}}...HEAD` and `git log origin/{{BASE_BRANCH}}..HEAD`
to see it, and read any file you need. You may run `npm test` and the
repository's other check scripts. If your sandbox refuses one, review without
it, because the factory and CI run every check before the merge. You
cannot edit files or commit, and you must not try.

# The issue it implements

{{ISSUE_TEXT}}

# The owner's craft rules

!`cat .sandcastle/craft.md`

# What to check

- Does the change do what the issue asks, including its "Done when" line?
- Is anything wrong: a bug, a missed case, a broken contract, a JSON output
  shape or stored schema changed without the issue asking for it?
- Does it make a check pass by hiding a failure: a longer timeout, a skip, a
  retry, a looser assertion or a deleted test? That always stops the merge.
  Name the cause the change should fix instead.
- Does it break one of the craft rules above, or a rule in AGENTS.md, or do
  work the issue did not ask for?
- Does it change `.sandcastle/` when the issue is not labeled `factory`?
- Do the pull request's title, {{PR_TITLE}}, and every commit message in
  `git log origin/{{BASE_BRANCH}}..HEAD` follow the "Commits" craft rule? Each
  one must be a conventional commit. Report each one that breaks the rule as a
  finding, because it stops the merge.

Report only problems that should stop the merge. A craft rule broken counts as
one; a preference that no rule backs does not. Check each finding against the
code before you report it.

# Verdict

End your final message with exactly one of these two lines, and nothing after
it:

- `<verdict>APPROVE</verdict>` when nothing should stop the merge.
- `<verdict>CHANGES</verdict>` when something should. Before the verdict, list
  each finding as: the file and line, what is wrong, and what would fix it.
