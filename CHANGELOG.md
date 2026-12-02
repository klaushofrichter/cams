# Changelog

Versions are generated at deploy time as `vYYYY.MM.DD.N` (America/Chicago) and
published as [GitHub releases](https://github.com/klaushofrichter/cams/releases).

<!-- Anything under Unreleased is prepended to the next release's notes by
     deploy-production.yml, then cleared. This file is not an archive. -->

## [Unreleased]

- Internal cleanup: one shared object guard, one pin helper for the recordings cache (no behaviour change).
- Fixed: a day list fetched while a recording change arrived is no longer cached as current, and a full or unwritable cache disk no longer makes playback switch to the FTP copy.

