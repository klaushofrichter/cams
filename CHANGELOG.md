# Changelog

Versions are generated at deploy time as `vYYYY.MM.DD.N` (America/Chicago) and
published as [GitHub releases](https://github.com/klaushofrichter/cams/releases).

<!-- Anything under Unreleased is prepended to the next release's notes by
     deploy-production.yml, then cleared. This file is not an archive. -->

## [Unreleased]


### Fixed
- A cam-proxy with a pinned site CA: a corrected TLS name for the same address and token takes effect at once; before, the connection kept checking the old name until cams restarted. (Also the cause of an intermittent unit-test failure.)
