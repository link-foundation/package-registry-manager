At `959923c18d116307d883ea371b24a786dcb3531c`, gh-manager still depends on browser-commander `^0.17.0`. That range resolves to 0.17.2 which brings better-sqlite3 12 and deprecated prebuild-install 7.1.3. We observed this in [downstream CI](https://github.com/link-foundation/package-registry-manager/actions/runs/50612553856) using gh-manager at `cab12f0404d1bc90c72eacea533ce3d5ae8f4894`.

### Reproduce

In a clean checkout run `npm install --ignore-scripts` followed by `npm explain prebuild-install`. The deprecation appears even when lifecycle scripts are disabled. The old native dependency may need an install script to supply its binding.

### Workaround and fix

A consuming application can temporarily override better-sqlite3 to 13.2.0 and verify that the browser's resolved database opens an in-memory connection on each supported Node version. npm only applies overrides from the root package. For a permanent fix update gh-manager's browser-commander dependency to a compatible release using better-sqlite3 13, adapt browser calls and Node engine declarations where needed and run browser and SQLite smoke tests after a clean install with scripts disabled. [Downstream test and workaround](https://github.com/link-foundation/package-registry-manager/pull/131).
