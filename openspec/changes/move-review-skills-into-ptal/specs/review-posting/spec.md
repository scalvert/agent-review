# Spec Delta

## Purpose

Posting a finished review to the code host the way a person reviews: one review, with each reported finding on the line it is about, and only when the repository's trusted policy allows the harness to post.

## ADDED Requirements

### Requirement: review post needs the trusted policy's consent

`ptal review post` SHALL refuse unless the trusted policy for the change sets `actions.post` to `true`, and the refusal SHALL say where that policy was read from. It SHALL also refuse until the review is `reported` or `complete` for the current head.

#### Scenario: Posting is off

- **WHEN** the trusted policy leaves `actions.post` at its default and an agent runs `ptal review post`
- **THEN** nothing reaches the host, and the command exits non-zero with the policy's source

#### Scenario: The head moved after the report

- **WHEN** the pull request's head differs from the head the report was made at
- **THEN** the command refuses and says that a new round is needed

### Requirement: One comment-only review with line comments

`review post` SHALL submit one review per call. Each reported finding that has a file and line in the change SHALL become a comment on that line. A finding without such a line SHALL go in the review's body. The review SHALL neither approve nor request changes.

#### Scenario: Three findings, one without a line

- **WHEN** a report has three findings and one of them names no changed line
- **THEN** the host shows one review with two line comments, the third finding in its body, and no approval state

### Requirement: Posted text reads like a person's review

A line comment SHALL say what is wrong, why it matters, and the fix, and SHALL NOT carry the harness's internal finding numbers or candidate keys. The review's body MAY say how the review ran, such as the lenses and the model families used.

#### Scenario: Reading a posted comment

- **WHEN** a reviewer reads a posted line comment
- **THEN** it contains no text such as `finding 3` or `candidate 7`

### Requirement: Posting is recorded and not repeated

After the host accepts the review, `review post` SHALL record each thread with the same effect as `review link`. Running it again for the same head SHALL post nothing and SHALL print the earlier review's URL.

#### Scenario: A retry after a lost response

- **WHEN** `review post` runs twice for the same head
- **THEN** the host has one review, and the second run prints the first review's URL
