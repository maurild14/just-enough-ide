# 0032: Keep actions tied to visible selections and reviewed changes

> Purpose: define what Files, Search and Git can act on after editing, navigation or a refresh · Status: current · Last reviewed: 2026-12-11

Status: accepted

Date: 2026-12-11

## Context

A folder opened below the repository root can hide paths that Git will commit. Search drafts can differ from the submitted results, and an index into a sorted list can silently select another file after Back. At small pane sizes a user could confirm a replacement without seeing the change.

## Decision

- Keep repository-wide Git commit semantics. Show changes outside the project folder and require explicit approval when a nested project would commit outside paths. Recheck the root, folder, branch and HEAD, staged versus smart mode and literal path set. Sensitive-path approval still applies independently. An unconfirmed change of scope stops the operation.
- Unstage both names of a rename and preserve the working tree, including before the first commit. Refuse unsupported discard groups before asking. Show conflicts and empty or renamed files explicitly. Reserve `branch:*` for all branches and interpret `branch:all` literally.
- Explicit Sync fetches tracking information before deciding which steps to run. Check the branch and upstream again. Preserve the existing divergence choices. Report a push failure separately after a successful commit.
- Search actions use the submitted query and filters. Cancel restores their previous values. Clear edits only the active field. Keep Quick Open selection by path. Only offer replacement actions with outstanding work. Build Ask from the reviewed files and changed line numbers still pending.
- A compact review must show the literal edit or block application until it fits. Reveal the edit within long lines. Align engine offsets with original UTF-8 text, preserve byte-order marks and line endings, and omit identical edits. Complete ripgrep results can recover exact hits covered by case variants. Git grep retains its first-match limit.
- Never act on a hidden Files selection. An explicit path may leave a filter. Keep the 500-entry limit per directory and let users search from the overflow row. Clamp line targets consistently in preview and the editor. Offer Markdown source only where switching modes is available. Fit CSV columns within the visible width before formatting.

## Consequences

An explicit Sync with an upstream adds a network operation. A nested commit may need a second confirmation for sensitive paths. The preview and Apply still compare complete file contents. Path approval covers the set of paths and commit strategy, without providing an atomic snapshot of Git or the filesystem.

Regression tests exercise both hosts, temporary repositories, a local bare remote, compact reviews, cancellation and selection changes. Physical terminal behavior still needs the release checks in [manual QA](../qa.md).
