# role-skills Specification

## Purpose

Load versioned Markdown skills for implementers, reviewers, and verifiers into matching agent prompts.

## Requirements

### Requirement: FR-RS-01 Skills as versioned files
The system SHALL read skills from `.silka/skills/<role>/<name>.md` with role directories `implementer`, `reviewer`, or `verifier` and frontmatter keys `role` and `scope`. It SHALL continue to read legacy role directories and `rol` / `alcance` frontmatter. Invalid skills are reported without preventing task launch.

#### Scenario: Invalid Skill (RS-01)
- **WHEN** a skill does not declare role in its header
- **THEN** is ignored, its path is shown and the task is launched equally

### Requirement: FR-RS-02 Injection by role and scope
The system SHALL prepend only the skills for the task's role whose scope matches, up to the
size cap (3 KB by default), and reference those that do not fit, reusing the memory selection.

#### Scenario: Only the role and scope (RS-02)
- **WHEN** an implementation task has scope `src/silka/ui/`
- **THEN** the prompt includes matching implementer skills and no reviewer skills

#### Scenario: Context budget respected (RS-03)
- **WHEN** the applicable skills exceed the limit
- **THEN** the prompt includes the first ones up to the cap and references the rest

### Requirement: FR-RS-03 List skills
The system SHALL offer `silka skills ls` with role, scope and size of each skill, and `--json` for the manager.

#### Scenario: List skills (RS-04)
- **WHEN** there are two valid skills and one invalid
- **THEN** `silka skills ls` shows the two valid and marks the invalid with its cause

### Requirement: FR-RS-04 Only content reading
The system SHALL treat the skills as text: MUST NOT run any of its content or read paths outside of
`.silka/skills/`.

#### Scenario: Path outside the workspace (RS-05)
- **WHEN** the name of a skill tries to leave the folder with `..`
- **THEN** is rejected and the file is not read
