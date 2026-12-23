# Releasing

Maintainers keep these provider settings in sync with
[`ci.yml`](../.github/workflows/ci.yml); the release fails without them.

- GitHub Environment `release`: holds the credentials `ci.yml` reads, no approval, `main` only.
- `putio-ci` GitHub App: Contents read and write on `putio-cli` and `putdotio/homebrew-tap`.
- npm Trusted Publishing for `@putdotio/cli`: owner `putdotio`, repository `putio-cli`, workflow `ci.yml`, environment `release`.
