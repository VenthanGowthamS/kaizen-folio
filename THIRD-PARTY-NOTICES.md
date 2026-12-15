# Third-party notices

Kaizen Folio is MIT licensed (see LICENSE). It bundles or depends on these open-source projects, each under its own licence:

| Project | Licence | Used for |
|---|---|---|
| express | MIT | web server |
| multer | MIT | photo/recording uploads |
| bcryptjs | BSD-3-Clause (Copyright (c) 2012 Nevins Bartolomeo, 2013 Daniel Wirtz) | password hashing; also bundled in `public/engine.js` |
| sql.js | MIT | SQLite in the browser (`public/sql-wasm.wasm`, `public/engine.js`) |
| buffer | MIT | Node Buffer in the browser engine |
| esbuild | MIT | build tool for `public/engine.js` (dev only) |

SQLite itself is in the public domain.
