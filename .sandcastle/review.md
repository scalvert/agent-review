# Context

You are reviewing pull request #{{PR_NUMBER}} in the agent-review repository:
{{PR_TITLE}}. Another agent wrote it to implement the issue below. You did not
write it. Read `AGENTS.md` first.

The change is the diff between `origin/{{BASE_BRANCH}}` and this branch. Run
`git diff origin/{{BASE_BRANCH}}...HEAD` and `git log origin/{{BASE_BRANCH}}..HEAD`
to see it, and read any file you need. You may run `npm test` and the
repository's other check scripts. You cannot edit files or commit, and you
must not try.

# The issue it implements

{{ISSUE_TEXT}}

# What to check

- Does the change do what the issue asks, including its "Done when" line?
- Is anything wrong: a bug, a missed case, a broken contract, a test weakened
  to pass, a JSON output shape or stored schema changed without the issue
  asking for it?
- Does it break a rule in AGENTS.md, or do work the issue did not ask for?

Report only problems that should stop the merge. Leave out style preferences
and nits. Check each finding against the code before you report it.

# Verdict

End your final message with exactly one of these two lines, and nothing after
it:

- `<verdict>APPROVE</verdict>` when nothing should stop the merge.
- `<verdict>CHANGES</verdict>` when something should. Before the verdict, list
  each finding as: the file and line, what is wrong, and what would fix it.
