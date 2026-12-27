# Context

You are splitting GitHub issue #{{ISSUE_NUMBER}} in the agent-review
repository: {{ISSUE_TITLE}}. The factory gave it to an implementing agent
twice, and neither attempt landed, so the issue is likely too large for one
pull request. Read `AGENTS.md` first. You are on a branch made from the current
main, and you may read any file, but you cannot edit files or commit, and you
must not try.

# The issue

{{ISSUE_BODY}}

# Why the attempts failed

{{ATTEMPTS}}

# What to do

Split the issue into two or three smaller issues that together do everything
it asks, and nothing it does not. Read the code the issue touches first, so
that each piece is a change one pull request can make, and so that the pieces
avoid what made the attempts fail.

- Each piece has a title, a body that says what to change and why, and a
  "Done when" check that a reviewer can verify.
- Order the pieces so that each depends only on pieces before it. Name those
  pieces in `dependsOn`, by their position in your list, counting from 1.
- Keep the issue's rules, such as what may not change, in every piece they
  apply to.
- Write as the owner's craft rules below ask: plain, active sentences, no em
  dashes and no emoji.

!`cat .sandcastle/craft.md`

# Answer

End your final message with the pieces as a JSON list inside a `<split>` tag,
and nothing after it. For example:

<split>
[
  {
    "title": "Read the new option from the policy file",
    "body": "What to change, and why.",
    "doneWhen": "a policy with the option set loads and the value reaches the workflow.",
    "dependsOn": []
  },
  {
    "title": "Show the option in the status output",
    "body": "What to change, and why.",
    "doneWhen": "the status command prints the option's value.",
    "dependsOn": [1]
  }
]
</split>
