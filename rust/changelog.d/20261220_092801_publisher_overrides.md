### Fixed

- Verify npm trusted publishers against the requested workflow and environment so matching configurations avoid repair or duplicate attachment, including after a token-first release.
- Keep setup dry-run JSON parseable by omitting the text summary and dry-run reminder in JSON mode.
