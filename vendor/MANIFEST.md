# Vendored portal catalog

- Source: https://github.com/AienTech/dossier-portals
- Commit: `829ab9ac9d0495a38f09ad3ce29a7cb930278a56`
- License: CC0 1.0 Universal. See [LICENSE](dossier-portals/LICENSE).
- Integration: The server reads each `portals/*/portal.json` and its adjacent
  `catalog.json` from this snapshot. Docker and desktop bundles carry the same files.
- Refresh: verify the new upstream snapshot, replace the catalog directory with
  its tracked contents, and update this manifest. Runtime never fetches upstream
  catalog data by default. Set `DOSSIER_PORTAL_CATALOG_URL` to a compatible API
  base URL to use its `/portals` endpoint instead.
